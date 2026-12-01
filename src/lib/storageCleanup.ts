import { supabase } from '../supabaseClient';

export interface StorageFileEntry {
  path: string;
  size: number;
}

export interface OrphanCommitFolder {
  commitHash: string;
  fileCount: number;
  totalBytes: number;
  paths: string[];
}

function toSafeSize(val: unknown): number {
  const n = typeof val === 'number' ? val : typeof val === 'string' ? Number(val) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Recursively lists every file object inside `prefix` in a Supabase Storage bucket.
 * Handles pagination (limit 1000) and nested folders (e.g. `<repoId>/<commitHash>/chunks/part-*`).
 */
export async function listAllStorageFiles(
  bucket: string,
  prefix = '',
): Promise<StorageFileEntry[]> {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');

  const results: StorageFileEntry[] = [];
  const PAGE_SIZE = 1000;
  let offset = 0;

  while (true) {
    const { data, error } = await supabase.storage
      .from(bucket)
      .list(cleanPrefix, { limit: PAGE_SIZE, offset });

    if (error || !data || data.length === 0) break;

    for (const item of data) {
      if (!item?.name || item.name === '.emptyFolderPlaceholder') continue;
      const fullPath = cleanPrefix ? `${cleanPrefix}/${item.name}` : item.name;
      if (item.id === null) {
        // Subfolder (e.g. commitHash/ or chunks/) — recurse
        const nested = await listAllStorageFiles(bucket, fullPath);
        results.push(...nested);
      } else {
        results.push({
          path: fullPath,
          size: toSafeSize((item.metadata as { size?: unknown } | null)?.size),
        });
      }
    }

    if (data.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  return results;
}

/**
 * Deletes a list of storage object paths in safe batches of 100.
 */
export async function removeStoragePaths(
  bucket: string,
  paths: string[],
): Promise<{ deletedCount: number; error: string | null }> {
  const uniquePaths = Array.from(new Set(paths.filter(Boolean)));
  if (uniquePaths.length === 0) return { deletedCount: 0, error: null };

  let deletedCount = 0;
  let lastError: string | null = null;

  for (let i = 0; i < uniquePaths.length; i += 100) {
    const batch = uniquePaths.slice(i, i + 100);
    const { error } = await supabase.storage.from(bucket).remove(batch);
    if (error) {
      lastError = error.message;
    } else {
      deletedCount += batch.length;
    }
  }

  return { deletedCount, error: lastError };
}

/**
 * Recursively removes ALL files (source.zip, file-index.json, manifest.json,
 * chunks/part-*, etc.) under `prefix` in the given bucket.
 */
export async function removeStoragePrefix(
  bucket: string,
  prefix: string,
): Promise<{ deletedCount: number; freedBytes: number; error: string | null }> {
  const files = await listAllStorageFiles(bucket, prefix);
  if (files.length === 0) {
    return { deletedCount: 0, freedBytes: 0, error: null };
  }

  const freedBytes = files.reduce((sum, f) => sum + f.size, 0);
  const { deletedCount, error } = await removeStoragePaths(
    bucket,
    files.map((f) => f.path),
  );

  return { deletedCount, freedBytes, error };
}

/**
 * Inspects `<repoId>/` in `repo-storage` and compares commit folders against
 * `validCommitHashes` from `public.commits`. Returns total actual bucket bytes
 * for that repo plus any orphaned commit folders that have no matching DB commit row.
 */
export async function inspectRepoStorageBucket(
  repoId: string,
  validCommitHashes: Set<string>,
): Promise<{
  totalBucketBytes: number;
  orphanFolders: OrphanCommitFolder[];
  orphanBytes: number;
}> {
  if (!repoId) {
    return { totalBucketBytes: 0, orphanFolders: [], orphanBytes: 0 };
  }

  const { data: topEntries, error } = await supabase.storage
    .from('repo-storage')
    .list(repoId, { limit: 1000 });

  if (error || !topEntries || topEntries.length === 0) {
    return { totalBucketBytes: 0, orphanFolders: [], orphanBytes: 0 };
  }

  let totalBucketBytes = 0;
  const orphanFolders: OrphanCommitFolder[] = [];
  let orphanBytes = 0;

  for (const entry of topEntries) {
    if (!entry?.name || entry.name === '.emptyFolderPlaceholder') continue;
    if (entry.id !== null) {
      // Direct file at <repoId>/<name>
      const sz = toSafeSize((entry.metadata as { size?: unknown } | null)?.size);
      totalBucketBytes += sz;
      continue;
    }

    const commitHash = entry.name;
    const files = await listAllStorageFiles('repo-storage', `${repoId}/${commitHash}`);
    const folderBytes = files.reduce((sum, f) => sum + f.size, 0);
    totalBucketBytes += folderBytes;

    if (!validCommitHashes.has(commitHash) && files.length > 0) {
      orphanFolders.push({
        commitHash,
        fileCount: files.length,
        totalBytes: folderBytes,
        paths: files.map((f) => f.path),
      });
      orphanBytes += folderBytes;
    }
  }

  return { totalBucketBytes, orphanFolders, orphanBytes };
}

export type StorageBucketName = 'repo-storage' | 'updates' | 'alias-jsons';
export type OrphanCategory = 'commit' | 'release' | 'alias' | 'junk';

export interface ReleaseStorageRef {
  id?: string;
  repository_id?: string | null;
  version?: string | null;
  filename?: string | null;
  public_url?: string | null;
}

/**
 * Extracts the exact object path inside the `updates` bucket from a Supabase public/signed URL.
 */
export function extractUpdatesStoragePath(publicUrl?: string | null): string | null {
  if (!publicUrl || typeof publicUrl !== 'string') return null;
  const match = publicUrl.match(/\/storage\/v1\/object\/(?:public|sign)\/updates\/([^?#]+)/i);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]).replace(/^\/+/, '');
  } catch {
    return match[1].replace(/^\/+/, '');
  }
}

/**
 * Returns all candidate object paths in `updates` bucket for a release row
 * (covers both `releases/<repoId>/<version>/<filename>` and legacy `<version>/<filename>`).
 */
export function getReleaseCandidatePaths(release: ReleaseStorageRef): string[] {
  const paths = new Set<string>();
  const fromUrl = extractUpdatesStoragePath(release.public_url);
  if (fromUrl) paths.add(fromUrl);

  const ver = release.version?.trim();
  const fname = release.filename?.trim();
  const repoId = release.repository_id?.trim();

  if (repoId && ver && fname) {
    paths.add(`releases/${repoId}/${ver}/${fname}`);
  }
  if (ver && fname) {
    paths.add(`${ver}/${fname}`);
  }
  return Array.from(paths);
}

/**
 * Safely deletes storage objects in `updates` for a deleted release,
 * skipping any path still referenced by another active release row.
 */
export async function deleteReleaseStorageSafely(
  release: ReleaseStorageRef,
  otherActiveReleases: ReleaseStorageRef[] = [],
): Promise<{ deletedCount: number; error: string | null }> {
  const candidatePaths = getReleaseCandidatePaths(release);
  if (candidatePaths.length === 0) return { deletedCount: 0, error: null };

  const protectedPaths = new Set<string>();
  for (const other of otherActiveReleases) {
    if (release.id && other.id === release.id) continue;
    for (const p of getReleaseCandidatePaths(other)) {
      protectedPaths.add(p);
    }
  }

  const pathsToDelete = candidatePaths.filter((p) => !protectedPaths.has(p));
  if (pathsToDelete.length === 0) return { deletedCount: 0, error: null };

  return removeStoragePaths('updates', pathsToDelete);
}

export interface BucketOrphanItem {
  id: string; // `${bucket}:${displayPath}`
  bucket: StorageBucketName;
  category: OrphanCategory;
  reason: string;
  repoId: string | null;
  repoName: string | null;
  repoDeleted: boolean;
  commitHash: string | null;
  displayPath: string;
  fileCount: number;
  totalBytes: number;
  paths: string[];
  hasChunks: boolean;
  chunkCount: number;
  hasSourceZip: boolean;
  hasFileIndex: boolean;
  hasManifest: boolean;
}

function buildRepoOrphanItem(
  repoId: string | null,
  repoName: string | null,
  repoDeleted: boolean,
  commitHash: string | null,
  displayPath: string,
  category: OrphanCategory,
  reason: string,
  files: StorageFileEntry[],
): BucketOrphanItem {
  let hasChunks = false;
  let chunkCount = 0;
  let hasSourceZip = false;
  let hasFileIndex = false;
  let hasManifest = false;
  let totalBytes = 0;

  for (const f of files) {
    totalBytes += f.size;
    if (f.path.includes('/chunks/')) {
      hasChunks = true;
      chunkCount += 1;
    } else if (f.path.endsWith('/source.zip')) {
      hasSourceZip = true;
    } else if (f.path.endsWith('/file-index.json')) {
      hasFileIndex = true;
    } else if (f.path.endsWith('/manifest.json')) {
      hasManifest = true;
    }
  }

  return {
    id: `repo-storage:${displayPath}`,
    bucket: 'repo-storage',
    category,
    reason,
    repoId,
    repoName,
    repoDeleted,
    commitHash,
    displayPath,
    fileCount: files.length,
    totalBytes,
    paths: files.map((f) => f.path),
    hasChunks,
    chunkCount,
    hasSourceZip,
    hasFileIndex,
    hasManifest,
  };
}

/**
 * Scans `repo-storage`, `updates`, and `alias-jsons` buckets against ALL active database tables
 * (`repositories`, `commits`, `releases`, `link_aliases`).
 * Active/referenced objects are strictly protected and never included in `orphans`.
 */
export async function scanAllBucketOrphans(params: {
  repoNameMap: Map<string, string>;
  validCommitsByRepo: Map<string, Set<string>>;
  activeReleases: ReleaseStorageRef[];
  activeAliases: { repository_id?: string | null; slug?: string | null; target_url?: string | null }[];
}): Promise<{
  totalBucketBytes: number;
  activeBucketBytes: number;
  orphanBytes: number;
  repoStorageBytes: number;
  updatesBucketBytes: number;
  aliasBucketBytes: number;
  orphans: BucketOrphanItem[];
}> {
  const { repoNameMap, validCommitsByRepo, activeReleases, activeAliases } = params;

  const topRepoIds = new Set<string>(repoNameMap.keys());
  const rootLooseFiles: StorageFileEntry[] = [];

  const PAGE_SIZE = 1000;
  let offset = 0;
  while (true) {
    const { data: rootEntries, error } = await supabase.storage
      .from('repo-storage')
      .list('', { limit: PAGE_SIZE, offset });
    if (error || !rootEntries || rootEntries.length === 0) break;
    for (const entry of rootEntries) {
      if (!entry?.name || entry.name === '.emptyFolderPlaceholder') continue;
      if (entry.id === null) {
        topRepoIds.add(entry.name);
      } else {
        // Loose unreferenced file directly at root of repo-storage
        rootLooseFiles.push({
          path: entry.name,
          size: toSafeSize((entry.metadata as { size?: unknown } | null)?.size),
        });
      }
    }
    if (rootEntries.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  let repoStorageBytes = 0;
  let orphanBytes = 0;
  const orphans: BucketOrphanItem[] = [];

  for (const lf of rootLooseFiles) {
    repoStorageBytes += lf.size;
    orphanBytes += lf.size;
    orphans.push(
      buildRepoOrphanItem(
        null,
        null,
        false,
        null,
        lf.path,
        'junk',
        'Unreferenced file at root of repo-storage',
        [lf],
      ),
    );
  }

  // 1. Scan `repo-storage` per repo folder
  const repoIdList = Array.from(topRepoIds);
  const BATCH_SIZE = 3;

  for (let i = 0; i < repoIdList.length; i += BATCH_SIZE) {
    const batch = repoIdList.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (repoId) => {
        const repoExists = repoNameMap.has(repoId);
        const repoName = repoNameMap.get(repoId) ?? `Deleted Repo (${repoId.slice(0, 8)})`;
        const validHashes = validCommitsByRepo.get(repoId) ?? new Set<string>();

        const { data: entries, error } = await supabase.storage
          .from('repo-storage')
          .list(repoId, { limit: 1000 });

        if (error || !entries || entries.length === 0) {
          return { repoBytes: 0, repoOrphans: [] as BucketOrphanItem[] };
        }

        let repoBytes = 0;
        const repoOrphans: BucketOrphanItem[] = [];
        const looseFiles: StorageFileEntry[] = [];

        for (const entry of entries) {
          if (!entry?.name || entry.name === '.emptyFolderPlaceholder') continue;
          if (entry.id !== null) {
            const sz = toSafeSize((entry.metadata as { size?: unknown } | null)?.size);
            repoBytes += sz;
            looseFiles.push({ path: `${repoId}/${entry.name}`, size: sz });
            continue;
          }

          const commitHash = entry.name;
          const files = await listAllStorageFiles('repo-storage', `${repoId}/${commitHash}`);
          const folderBytes = files.reduce((sum, f) => sum + f.size, 0);
          repoBytes += folderBytes;

          if ((!repoExists || !validHashes.has(commitHash)) && files.length > 0) {
            repoOrphans.push(
              buildRepoOrphanItem(
                repoId,
                repoName,
                !repoExists,
                commitHash,
                `${repoId}/${commitHash}`,
                'commit',
                !repoExists
                  ? 'Repository deleted from database'
                  : 'Commit deleted or aborted (not in commits table)',
                files,
              ),
            );
          }
        }

        if (looseFiles.length > 0) {
          repoOrphans.push(
            buildRepoOrphanItem(
              repoId,
              repoName,
              !repoExists,
              null,
              `${repoId}/(loose files)`,
              'junk',
              !repoExists
                ? 'Loose files from deleted repository'
                : 'Unreferenced loose files inside repository folder',
              looseFiles,
            ),
          );
        }

        return { repoBytes, repoOrphans };
      }),
    );

    for (const res of batchResults) {
      repoStorageBytes += res.repoBytes;
      for (const orph of res.repoOrphans) {
        orphanBytes += orph.totalBytes;
        orphans.push(orph);
      }
    }
  }

  // 2. Scan `updates` bucket (Releases & stray release files)
  const activeUpdatesPaths = new Set<string>();
  for (const rel of activeReleases) {
    for (const p of getReleaseCandidatePaths(rel)) {
      activeUpdatesPaths.add(p);
    }
  }

  let updatesBucketBytes = 0;
  const updateFiles = await listAllStorageFiles('updates', '');
  for (const uf of updateFiles) {
    updatesBucketBytes += uf.size;
    if (!activeUpdatesPaths.has(uf.path)) {
      const repoMatch = uf.path.match(/^releases\/([^/]+)\//);
      const relRepoId = repoMatch?.[1] ?? null;
      const relRepoExists = relRepoId ? repoNameMap.has(relRepoId) : false;
      const relRepoName = relRepoId
        ? repoNameMap.get(relRepoId) ?? `Deleted Repo (${relRepoId.slice(0, 8)})`
        : null;

      orphanBytes += uf.size;
      orphans.push({
        id: `updates:${uf.path}`,
        bucket: 'updates',
        category: uf.path.startsWith('releases/') || uf.path.includes('/') ? 'release' : 'junk',
        reason: relRepoId && !relRepoExists
          ? 'Release file from deleted repository'
          : 'Release file deleted or unlinked from releases table',
        repoId: relRepoId,
        repoName: relRepoName,
        repoDeleted: Boolean(relRepoId && !relRepoExists),
        commitHash: null,
        displayPath: uf.path,
        fileCount: 1,
        totalBytes: uf.size,
        paths: [uf.path],
        hasChunks: false,
        chunkCount: 0,
        hasSourceZip: false,
        hasFileIndex: false,
        hasManifest: false,
      });
    }
  }

  // 3. Scan `alias-jsons` bucket against `link_aliases`
  const activeAliasPaths = new Set<string>();
  for (const al of activeAliases) {
    const slug = al.slug?.trim();
    const repoId = al.repository_id?.trim();
    if (slug) {
      activeAliasPaths.add(`${slug}.json`);
      if (repoId) activeAliasPaths.add(`${repoId}/${slug}.json`);
    }
    const targetMatch = al.target_url?.match(/\/storage\/v1\/object\/(?:public|sign)\/alias-jsons\/([^?#]+)/i);
    if (targetMatch?.[1]) {
      try {
        activeAliasPaths.add(decodeURIComponent(targetMatch[1]).replace(/^\/+/, ''));
      } catch {
        activeAliasPaths.add(targetMatch[1].replace(/^\/+/, ''));
      }
    }
  }

  let aliasBucketBytes = 0;
  const aliasFiles = await listAllStorageFiles('alias-jsons', '');
  for (const af of aliasFiles) {
    aliasBucketBytes += af.size;
    if (!activeAliasPaths.has(af.path)) {
      orphanBytes += af.size;
      orphans.push({
        id: `alias-jsons:${af.path}`,
        bucket: 'alias-jsons',
        category: 'alias',
        reason: 'Alias JSON not referenced in link_aliases table',
        repoId: null,
        repoName: null,
        repoDeleted: false,
        commitHash: null,
        displayPath: af.path,
        fileCount: 1,
        totalBytes: af.size,
        paths: [af.path],
        hasChunks: false,
        chunkCount: 0,
        hasSourceZip: false,
        hasFileIndex: false,
        hasManifest: false,
      });
    }
  }

  orphans.sort((a, b) => b.totalBytes - a.totalBytes);
  const totalBucketBytes = repoStorageBytes + updatesBucketBytes + aliasBucketBytes;

  return {
    totalBucketBytes,
    activeBucketBytes: Math.max(0, totalBucketBytes - orphanBytes),
    orphanBytes,
    repoStorageBytes,
    updatesBucketBytes,
    aliasBucketBytes,
    orphans,
  };
}

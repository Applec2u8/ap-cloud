import { supabase } from '../supabaseClient';
import { unzip, zip as rezip } from 'fflate';
import type { VisibilityMap } from '../hooks/useFileVisibility';
import { getEffectiveVisibility } from '../hooks/useFileVisibility';
import { downloadRepoArchiveBytes } from './repoArchive';
import { fetchCommitFileIndex } from './fileIndex';
import {
  downloadDriveCommitArchiveBytes,
  downloadDriveFilteredZipBytes,
} from './gdriveClient';
import {
  downloadMegaCommitArchiveBytes,
  downloadMegaFilteredZipBytes,
} from './megaClient';

function unzipBytesAsync(uint8: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    unzip(uint8, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

function triggerZipDownload(bytes: Uint8Array, filename: string): void {
  const downloadBlob = new Blob([bytes as unknown as BlobPart], { type: 'application/zip' });
  const url = URL.createObjectURL(downloadBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Downloads a source.zip from Supabase Storage, filters out all private
 * files/folders based on the visibilityMap, repacks into a new ZIP, and
 * triggers a browser download.
 *
 * Falls back to a direct signed URL redirect if there are no private
 * paths (avoids unnecessary unzip/rezip overhead).
 *
 * @param repoId        Repository UUID
 * @param commitHash    Full commit hash
 * @param repoName      Used as the downloaded filename
 * @param visibilityMap Map of { path: boolean } from useFileVisibility
 * @param isAdmin       If true, skips filtering entirely
 */
export async function downloadFilteredZip(
  repoId: string,
  commitHash: string,
  repoName: string,
  visibilityMap: VisibilityMap,
  isAdmin: boolean,
): Promise<void> {
  const storagePath = `${repoId}/${commitHash}/source.zip`;
  const hasPrivate = Object.values(visibilityMap).some((v) => v === false);
  const downloadFilename = `${repoName}-${commitHash.slice(0, 7)}.zip`;

  // Resolve commit storage_provider so Google Drive commits use Drive gateway cleanly
  const { data: commitMeta } = await supabase
    .from('commits')
    .select('storage_provider')
    .eq('repo_id', repoId)
    .eq('commit_hash', commitHash)
    .maybeSingle();
  const rootProvider = commitMeta?.storage_provider ?? 'supabase';

  // Check if this commit uses delta inheritance (file-index.json with source_commit entries)
  const fileIndex = await fetchCommitFileIndex(repoId, commitHash, rootProvider).catch(() => null);
  const inheritedEntries =
    fileIndex?.files?.filter(
      (entry) =>
        entry.storage_source === 'source_commit' &&
        Boolean(entry.origin_commit_hash) &&
        entry.origin_commit_hash !== commitHash,
    ) ?? [];

  if (inheritedEntries.length > 0 && fileIndex) {
    // Reconstruct complete commit archive (own delta + inherited source_commit archives)
    const uniqueOrigins = Array.from(
      new Set(inheritedEntries.map((entry) => entry.origin_commit_hash)),
    );

    const { data: originRows } = await supabase
      .from('commits')
      .select('commit_hash, storage_provider')
      .eq('repo_id', repoId)
      .in('commit_hash', uniqueOrigins);
    const providerMap = new Map<string, string>();
    for (const r of originRows ?? []) {
      providerMap.set(r.commit_hash, r.storage_provider ?? 'supabase');
    }

    const downloadForHash = async (hash: string, provider: string) => {
      if (provider === 'mega') {
        if (!isAdmin && hasPrivate) {
          return downloadMegaFilteredZipBytes(repoId, hash);
        }
        return downloadMegaCommitArchiveBytes(repoId, hash);
      }
      if (provider === 'google_drive') {
        if (!isAdmin && hasPrivate) {
          return downloadDriveFilteredZipBytes(repoId, hash);
        }
        return downloadDriveCommitArchiveBytes(repoId, hash);
      }
      return downloadRepoArchiveBytes(repoId, hash);
    };

    const [ownBytes, originArchives] = await Promise.all([
      downloadForHash(commitHash, rootProvider),
      Promise.all(
        uniqueOrigins.map(async (originHash) => {
          const bytes = await downloadForHash(
            originHash,
            providerMap.get(originHash) ?? 'supabase',
          );
          const entries = await unzipBytesAsync(bytes);
          return [originHash, entries] as const;
        }),
      ),
    ]);

    const ownEntries = await unzipBytesAsync(ownBytes);
    const originMap = new Map<string, Record<string, Uint8Array>>(originArchives);
    const assembled: Record<string, Uint8Array> = {};

    for (const entry of fileIndex.files) {
      if (!isAdmin && hasPrivate && !getEffectiveVisibility(entry.path, visibilityMap)) {
        continue;
      }
      if (entry.storage_source === 'source_commit' && entry.origin_commit_hash) {
        const inherited = originMap.get(entry.origin_commit_hash)?.[entry.path];
        if (inherited) {
          assembled[entry.path] = inherited;
          continue;
        }
      }
      if (ownEntries[entry.path]) {
        assembled[entry.path] = ownEntries[entry.path];
      }
    }

    const repacked = await new Promise<Uint8Array>((resolve, reject) => {
      rezip(assembled, { level: 0 }, (err, result) => (err ? reject(err) : resolve(result)));
    });
    triggerZipDownload(repacked, downloadFilename);
    return;
  }

  if (rootProvider === 'mega') {
    const megaBytes =
      !isAdmin && hasPrivate
        ? await downloadMegaFilteredZipBytes(repoId, commitHash)
        : await downloadMegaCommitArchiveBytes(repoId, commitHash);
    triggerZipDownload(megaBytes, downloadFilename);
    return;
  }

  if (rootProvider === 'google_drive') {
    const driveBytes =
      !isAdmin && hasPrivate
        ? await downloadDriveFilteredZipBytes(repoId, commitHash)
        : await downloadDriveCommitArchiveBytes(repoId, commitHash);
    triggerZipDownload(driveBytes, downloadFilename);
    return;
  }

  // Admins or repos with no private paths → just redirect to signed URL if source.zip exists
  if (isAdmin || !hasPrivate) {
    const { data } = await supabase.storage
      .from('repo-storage')
      .createSignedUrl(storagePath, 60);
    if (data?.signedUrl) {
      // Verify source.zip actually exists before opening (otherwise fall through to chunked manifest)
      const headRes = await fetch(data.signedUrl, { method: 'HEAD' }).catch(() => null);
      if (headRes?.ok) {
        window.open(data.signedUrl, '_blank');
        return;
      }
    }
  }

  // Download (supports both source.zip and >50 MB chunked manifest.json)
  const uint8 = await downloadRepoArchiveBytes(repoId, commitHash);

  // If no private paths (e.g. chunked manifest download for admin/public), download directly
  if (isAdmin || !hasPrivate) {
    triggerZipDownload(uint8, downloadFilename);
    return;
  }

  // Unzip original
  const unzipped = await unzipBytesAsync(uint8);

  // Filter: keep only entries where the path (without trailing slash) is public
  const filtered: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(unzipped)) {
    // Directories end with "/" — strip for visibility check
    const checkPath = name.endsWith('/') ? name.slice(0, -1) : name;
    if (getEffectiveVisibility(checkPath, visibilityMap)) {
      filtered[name] = content;
    }
  }

  // Repack into new ZIP
  const repacked = await new Promise<Uint8Array>((resolve, reject) => {
    rezip(filtered, { level: 0 }, (err, result) => (err ? reject(err) : resolve(result)));
  });

  triggerZipDownload(repacked, downloadFilename);
}

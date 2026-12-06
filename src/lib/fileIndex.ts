import { supabase } from '../supabaseClient';
import type { Commit, RepoFile } from '../context/RepoContext';
import type { VisibilityMap } from '../hooks/useFileVisibility';
import { getEffectiveVisibility } from '../hooks/useFileVisibility';
import { fetchDriveCommitIndexRaw } from './gdriveClient';
import { fetchMegaCommitIndexRaw } from './megaClient';

export type FileChangeStatus = 'added' | 'modified' | 'unchanged';
export type FileStorageSource = 'storage' | 'chunk' | 'source_commit';

export interface CommitFileIndexEntry {
  path: string;
  file_name: string;
  folder_path: string;
  size_bytes: number;
  status: FileChangeStatus;
  origin_commit_hash: string;
  origin_commit_id?: string | null;
  content_hash: string;
  storage_source: FileStorageSource;
  storage_path: string;
  visibility: 'public' | 'private';
}

export interface CommitFileIndexSummary {
  total_files: number;
  total_folders: number;
  total_size_bytes: number;
  added_count: number;
  modified_count: number;
  unchanged_count: number;
  upload_bytes: number;
  saved_bytes: number;
}

export interface CommitFileIndex {
  version: 1;
  repo_id: string;
  commit_hash: string;
  commit_id?: string | null;
  parent_commit_hash?: string | null;
  storage_mode: 'direct' | 'merged' | 'chunked';
  chunk_count: number;
  created_at: string;
  summary: CommitFileIndexSummary;
  files: CommitFileIndexEntry[];
}

export interface DiffFileItem {
  path: string;
  file: File;
  sizeBytes: number;
  status: FileChangeStatus;
  contentHash: string;
  originCommitHash: string | null;
  previousSizeBytes?: number;
}

export interface FileIndexDiffResult {
  hasPreviousIndex: boolean;
  parentCommitHash: string | null;
  items: DiffFileItem[];
  addedFiles: DiffFileItem[];
  modifiedFiles: DiffFileItem[];
  unchangedFiles: DiffFileItem[];
  totalProjectBytes: number;
  uploadBytes: number;
  savedBytes: number;
}

function splitPathParts(fullPath: string): { fileName: string; folderPath: string } {
  const idx = fullPath.lastIndexOf('/');
  if (idx < 0) {
    return { fileName: fullPath, folderPath: '' };
  }
  return {
    fileName: fullPath.slice(idx + 1),
    folderPath: fullPath.slice(0, idx),
  };
}

function countUniqueFolders(paths: string[]): number {
  const folders = new Set<string>();
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      folders.add(parts.slice(0, i).join('/'));
    }
  }
  return folders.size;
}

/**
 * Computes lowercase SHA-256 hex digest using Web Crypto API.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? (bytes.buffer as ArrayBuffer)
        : (bytes.slice().buffer as ArrayBuffer);
    const digest = await crypto.subtle.digest('SHA-256', buf);
    const arr = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < arr.length; i++) {
      hex += arr[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
  return `len-${bytes.byteLength}`;
}

const MAX_FILE_INDEX_CACHE = 40;
const fileIndexCache = new Map<string, CommitFileIndex>();
const inFlightIndexRequests = new Map<string, Promise<CommitFileIndex | null>>();

export function invalidateCommitFileIndexCache(repoId?: string, commitHash?: string): void {
  if (!repoId) {
    fileIndexCache.clear();
    return;
  }
  if (commitHash) {
    fileIndexCache.delete(`${repoId}/${commitHash}`);
    return;
  }
  const prefix = `${repoId}/`;
  for (const key of fileIndexCache.keys()) {
    if (key.startsWith(prefix)) fileIndexCache.delete(key);
  }
}

export function seedCommitFileIndexCache(
  repoId: string,
  commitHash: string,
  index: CommitFileIndex,
): void {
  if (!repoId || !commitHash) return;
  const cacheKey = `${repoId}/${commitHash}`;
  if (fileIndexCache.size >= MAX_FILE_INDEX_CACHE) {
    const oldestKey = fileIndexCache.keys().next().value;
    if (oldestKey) fileIndexCache.delete(oldestKey);
  }
  fileIndexCache.set(cacheKey, index);
}

/**
 * Downloads `<repoId>/<commitHash>/file-index.json` from repo-storage or Google Drive.
 * Uses bounded in-memory session cache + in-flight deduplication.
 * Returns null gracefully for legacy commits without a persisted File Index.
 */
export async function fetchCommitFileIndex(
  repoId: string,
  commitHash: string,
  storageProvider?: string | null,
): Promise<CommitFileIndex | null> {
  if (!repoId || !commitHash) return null;
  const cacheKey = `${repoId}/${commitHash}`;
  const cached = fileIndexCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    fileIndexCache.delete(cacheKey);
    fileIndexCache.set(cacheKey, cached);
    return cached;
  }

  const inflight = inFlightIndexRequests.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<CommitFileIndex | null> => {
    try {
      let parsed: CommitFileIndex | null = null;

      if (storageProvider === 'mega') {
        const raw = await fetchMegaCommitIndexRaw(repoId, commitHash);
        if (raw && typeof raw === 'object' && Array.isArray((raw as CommitFileIndex).files)) {
          parsed = raw as CommitFileIndex;
        }
      } else if (storageProvider === 'google_drive') {
        const raw = await fetchDriveCommitIndexRaw(repoId, commitHash);
        if (raw && typeof raw === 'object' && Array.isArray((raw as CommitFileIndex).files)) {
          parsed = raw as CommitFileIndex;
        }
      } else {
        const indexPath = `${repoId}/${commitHash}/file-index.json`;
        const { data, error } = await supabase.storage.from('repo-storage').download(indexPath);
        if (!error && data) {
          parsed = JSON.parse(await data.text()) as CommitFileIndex;
        } else if (!storageProvider) {
          // If caller didn't know provider, check if commit is stored on MEGA or Google Drive
          const { data: commitRow } = await supabase
            .from('commits')
            .select('storage_provider')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle();
          if (commitRow?.storage_provider === 'mega') {
            const raw = await fetchMegaCommitIndexRaw(repoId, commitHash);
            if (raw && typeof raw === 'object' && Array.isArray((raw as CommitFileIndex).files)) {
              parsed = raw as CommitFileIndex;
            }
          } else if (commitRow?.storage_provider === 'google_drive') {
            const raw = await fetchDriveCommitIndexRaw(repoId, commitHash);
            if (raw && typeof raw === 'object' && Array.isArray((raw as CommitFileIndex).files)) {
              parsed = raw as CommitFileIndex;
            }
          }
        }
      }

      if (!parsed || !Array.isArray(parsed.files)) return null;

      if (fileIndexCache.size >= MAX_FILE_INDEX_CACHE) {
        const oldestKey = fileIndexCache.keys().next().value;
        if (oldestKey) fileIndexCache.delete(oldestKey);
      }
      fileIndexCache.set(cacheKey, parsed);
      return parsed;
    } catch {
      return null;
    } finally {
      inFlightIndexRequests.delete(cacheKey);
    }
  })();

  inFlightIndexRequests.set(cacheKey, task);
  return task;
}

/**
 * Uploads `<repoId>/<commitHash>/file-index.json` to repo-storage.
 */
export async function saveCommitFileIndex(
  repoId: string,
  commitHash: string,
  index: CommitFileIndex,
): Promise<void> {
  if (!repoId || !commitHash) return;
  const indexPath = `${repoId}/${commitHash}/file-index.json`;
  const blob = new Blob([JSON.stringify(index)], { type: 'application/json' });
  const { error } = await supabase.storage.from('repo-storage').upload(indexPath, blob, {
    contentType: 'application/json',
    upsert: true,
  });
  if (error) {
    throw new Error(`Failed to save file-index.json: ${error.message}`);
  }
}

/**
 * Builds an in-memory CommitFileIndex for legacy commits that do not have file-index.json yet,
 * so the Map view and index diffing work seamlessly with all historical commits.
 */
export async function synthesizeLegacyFileIndex(params: {
  repoId: string;
  commit: Commit;
  files: RepoFile[];
  visibilityMap: VisibilityMap;
  computeHashes?: boolean;
}): Promise<CommitFileIndex> {
  const { repoId, commit, files, visibilityMap, computeHashes = false } = params;
  const storageMode: 'direct' | 'merged' | 'chunked' =
    commit.storage_mode === 'chunked'
      ? 'chunked'
      : commit.storage_mode === 'merged'
        ? 'merged'
        : 'direct';
  const chunkCount = Math.max(1, commit.chunk_count ?? 1);
  const storageSource: FileStorageSource = storageMode === 'chunked' ? 'chunk' : 'storage';
  const storagePath =
    storageMode === 'chunked'
      ? `${repoId}/${commit.commit_hash}/chunks/part-{i}`
      : `${repoId}/${commit.commit_hash}/source.zip`;

  const entries: CommitFileIndexEntry[] = [];
  let totalSize = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const sizeBytes = f.size ?? f.content?.byteLength ?? 0;
    totalSize += sizeBytes;
    const { fileName, folderPath } = splitPathParts(f.path);
    const isPublic = getEffectiveVisibility(f.path, visibilityMap);
    const contentHash =
      computeHashes && f.content ? await sha256Hex(f.content) : `size:${sizeBytes}`;

    entries.push({
      path: f.path,
      file_name: fileName,
      folder_path: folderPath,
      size_bytes: sizeBytes,
      status: 'added',
      origin_commit_hash: commit.commit_hash,
      origin_commit_id: commit.id,
      content_hash: contentHash,
      storage_source: storageSource,
      storage_path: storagePath,
      visibility: isPublic ? 'public' : 'private',
    });

    if (computeHashes && i > 0 && i % 40 === 0) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }

  return {
    version: 1,
    repo_id: repoId,
    commit_hash: commit.commit_hash,
    commit_id: commit.id,
    parent_commit_hash: null,
    storage_mode: storageMode,
    chunk_count: chunkCount,
    created_at: commit.created_at,
    summary: {
      total_files: entries.length,
      total_folders: countUniqueFolders(entries.map((e) => e.path)),
      total_size_bytes: totalSize,
      added_count: entries.length,
      modified_count: 0,
      unchanged_count: 0,
      upload_bytes: totalSize,
      saved_bytes: 0,
    },
    files: entries,
  };
}

/**
 * Compares selected local files against a previous CommitFileIndex:
 * - Fast path: checks path & size_bytes first
 * - When path & size match, hashes file bytes with SHA-256 (yielding periodically so UI never freezes)
 *   to distinguish true `unchanged` vs `modified`.
 */
export async function compareFilesWithIndex(params: {
  localFiles: { path: string; file: File }[];
  prevIndex: CommitFileIndex | null;
  keepMissingFromPrev?: boolean;
  onProgress?: (processed: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<FileIndexDiffResult> {
  const { localFiles, prevIndex, keepMissingFromPrev = false, onProgress, signal } = params;
  const prevMap = new Map<string, CommitFileIndexEntry>();
  if (prevIndex) {
    for (const entry of prevIndex.files) {
      prevMap.set(entry.path, entry);
    }
  }

  const items: DiffFileItem[] = [];
  const addedFiles: DiffFileItem[] = [];
  const modifiedFiles: DiffFileItem[] = [];
  const unchangedFiles: DiffFileItem[] = [];

  let totalProjectBytes = 0;
  let uploadBytes = 0;
  let savedBytes = 0;
  let lastYieldAt = Date.now();

  for (let i = 0; i < localFiles.length; i++) {
    if (signal?.aborted) {
      throw new DOMException('Comparison cancelled by user', 'AbortError');
    }

    const { path, file } = localFiles[i];
    const sizeBytes = typeof file.size === 'number' ? file.size : 0;
    totalProjectBytes += sizeBytes;

    const prev = prevMap.get(path);
    let status: FileChangeStatus = 'added';
    let contentHash = '';
    let originCommitHash: string | null = null;

    if (!prev) {
      status = 'added';
      uploadBytes += sizeBytes;
    } else if (prev.size_bytes !== sizeBytes) {
      status = 'modified';
      uploadBytes += sizeBytes;
    } else if (prev.content_hash && !prev.content_hash.startsWith('size:')) {
      // Same path & size — verify content hash with SHA-256
      const buf = new Uint8Array(await file.arrayBuffer());
      contentHash = await sha256Hex(buf);
      if (contentHash === prev.content_hash) {
        status = 'unchanged';
        originCommitHash = prev.origin_commit_hash;
        savedBytes += sizeBytes;
      } else {
        status = 'modified';
        uploadBytes += sizeBytes;
      }
    } else {
      // Legacy prevIndex without SHA-256 hash — treat matching size as modified for safety
      // unless exact hash was recorded
      status = 'modified';
      uploadBytes += sizeBytes;
    }

    const item: DiffFileItem = {
      path,
      file,
      sizeBytes,
      status,
      contentHash,
      originCommitHash,
      previousSizeBytes: prev?.size_bytes,
    };

    items.push(item);
    if (status === 'added') addedFiles.push(item);
    else if (status === 'modified') modifiedFiles.push(item);
    else unchangedFiles.push(item);

    onProgress?.(i + 1, localFiles.length);

    const now = Date.now();
    if (now - lastYieldAt >= 16) {
      lastYieldAt = now;
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }

  // When uploading individual files/photos on mobile (rather than a full project folder),
  // carry forward all existing files from prevIndex that were not re-selected so they stay in the repo.
  if (keepMissingFromPrev && prevIndex) {
    const selectedPaths = new Set(localFiles.map((f) => f.path));
    for (const prev of prevIndex.files) {
      if (selectedPaths.has(prev.path)) continue;
      const item: DiffFileItem = {
        path: prev.path,
        file: new File([], prev.path.split('/').pop() || 'file'),
        sizeBytes: prev.size_bytes,
        status: 'unchanged',
        contentHash: prev.content_hash,
        originCommitHash: prev.origin_commit_hash,
        previousSizeBytes: prev.size_bytes,
      };
      items.push(item);
      unchangedFiles.push(item);
      totalProjectBytes += prev.size_bytes;
      savedBytes += prev.size_bytes;
    }
  }

  return {
    hasPreviousIndex: !!prevIndex,
    parentCommitHash: prevIndex?.commit_hash ?? null,
    items,
    addedFiles,
    modifiedFiles,
    unchangedFiles,
    totalProjectBytes,
    uploadBytes,
    savedBytes,
  };
}

/**
 * Builds the final CommitFileIndex for a newly uploaded commit.
 */
export async function buildCommitFileIndex(params: {
  repoId: string;
  commitHash: string;
  parentCommitHash?: string | null;
  storageMode: 'direct' | 'merged' | 'chunked';
  chunkCount: number;
  diffItems?: DiffFileItem[] | null;
  fallbackFiles?: { path: string; file: File }[];
  visibilityMap?: VisibilityMap;
  forceFullUpload?: boolean;
}): Promise<CommitFileIndex> {
  const {
    repoId,
    commitHash,
    parentCommitHash = null,
    storageMode,
    chunkCount,
    diffItems,
    fallbackFiles = [],
    visibilityMap = {},
    forceFullUpload = false,
  } = params;

  const ownStorageSource: FileStorageSource = storageMode === 'chunked' ? 'chunk' : 'storage';
  const ownStoragePath =
    storageMode === 'chunked'
      ? `${repoId}/${commitHash}/chunks/part-{i}`
      : `${repoId}/${commitHash}/source.zip`;

  const sourceList: DiffFileItem[] =
    diffItems && diffItems.length > 0
      ? diffItems
      : fallbackFiles.map((f) => ({
          path: f.path,
          file: f.file,
          sizeBytes: f.file.size,
          status: 'added' as FileChangeStatus,
          contentHash: '',
          originCommitHash: null,
        }));

  const entries: CommitFileIndexEntry[] = [];
  let totalSize = 0;
  let addedCount = 0;
  let modifiedCount = 0;
  let unchangedCount = 0;
  let uploadBytes = 0;
  let savedBytes = 0;
  let lastYieldAt = Date.now();

  for (let i = 0; i < sourceList.length; i++) {
    const item = sourceList[i];
    const effectiveStatus: FileChangeStatus = forceFullUpload
      ? item.status === 'unchanged'
        ? 'modified'
        : item.status
      : item.status;

    let hash = item.contentHash;
    if (!hash) {
      const buf = new Uint8Array(await item.file.arrayBuffer());
      hash = await sha256Hex(buf);
    }

    const isUnchanged = effectiveStatus === 'unchanged' && !!item.originCommitHash;
    const originHash = isUnchanged ? item.originCommitHash! : commitHash;
    const storageSource: FileStorageSource = isUnchanged ? 'source_commit' : ownStorageSource;
    const storagePath = isUnchanged
      ? `${repoId}/${originHash}/source.zip`
      : ownStoragePath;

    const { fileName, folderPath } = splitPathParts(item.path);
    const isPublic = getEffectiveVisibility(item.path, visibilityMap);

    entries.push({
      path: item.path,
      file_name: fileName,
      folder_path: folderPath,
      size_bytes: item.sizeBytes,
      status: effectiveStatus,
      origin_commit_hash: originHash,
      origin_commit_id: null,
      content_hash: hash,
      storage_source: storageSource,
      storage_path: storagePath,
      visibility: isPublic ? 'public' : 'private',
    });

    totalSize += item.sizeBytes;
    if (effectiveStatus === 'added') {
      addedCount++;
      uploadBytes += item.sizeBytes;
    } else if (effectiveStatus === 'modified') {
      modifiedCount++;
      uploadBytes += item.sizeBytes;
    } else {
      unchangedCount++;
      savedBytes += item.sizeBytes;
    }

    const now = Date.now();
    if (now - lastYieldAt >= 16) {
      lastYieldAt = now;
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }

  return {
    version: 1,
    repo_id: repoId,
    commit_hash: commitHash,
    commit_id: null,
    parent_commit_hash: parentCommitHash,
    storage_mode: storageMode,
    chunk_count: Math.max(1, chunkCount),
    created_at: new Date().toISOString(),
    summary: {
      total_files: entries.length,
      total_folders: countUniqueFolders(entries.map((e) => e.path)),
      total_size_bytes: totalSize,
      added_count: addedCount,
      modified_count: modifiedCount,
      unchanged_count: unchangedCount,
      upload_bytes: uploadBytes,
      saved_bytes: savedBytes,
    },
    files: entries,
  };
}

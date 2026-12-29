import React, { createContext, useContext, useState, useCallback, useRef } from 'react';
import { supabase } from '../supabaseClient';
import { downloadRepoArchiveBytes } from '../lib/repoArchive';
import { unzipBytesInWorker } from '../lib/archiveWorkerClient';
import { fetchCommitFileIndex, type FileStorageSource } from '../lib/fileIndex';
import {
  downloadDriveCommitArchiveBytes,
  downloadDriveSingleFileBytes,
} from '../lib/gdriveClient';
import {
  downloadMegaCommitArchiveBytes,
  downloadMegaSingleFileBytes,
} from '../lib/megaClient';

export interface RepoFile {
  path: string;
  size?: number;
  content?: Uint8Array;
  isLoaded?: boolean;
  originCommitHash?: string;
  storageSource?: FileStorageSource;
}

export interface Commit {
  id: string;
  commit_hash: string;
  message: string;
  created_at: string;
  archive_size?: number | null;
  chunk_count?: number | null;
  storage_mode?: string | null;
  file_index_summary?: {
    total_files?: number;
    total_folders?: number;
    total_size_bytes?: number;
    upload_bytes?: number;
    saved_bytes?: number;
  } | null;
  storage_provider?: 'supabase' | 'google_drive' | 'mega' | null;
  drive_folder_id?: string | null;
  drive_archive_file_id?: string | null;
  drive_index_file_id?: string | null;
  drive_manifest_file_id?: string | null;
  mega_folder_id?: string | null;
  mega_archive_node_id?: string | null;
  mega_index_node_id?: string | null;
  mega_manifest_node_id?: string | null;
}

export interface RepoInfo {
  id: string;
  owner_id?: string | null;
  name: string;
  description: string | null;
  visibility: 'public' | 'private';
  default_branch: string;
  repo_type?: 'project' | 'sync';
  app_sync_enabled?: boolean;
  drive_folder_id?: string | null;
  mega_folder_id?: string | null;
  created_at: string;
}

interface RepoContextValue {
  repoInfo: RepoInfo | null;
  commits: Commit[];
  activeCommit: Commit | null;
  files: RepoFile[];
  loadingRepo: boolean;
  loadingFiles: boolean;
  repoError: string | null;
  filesError: string | null;
  loadRepo: (repoName: string) => Promise<RepoInfo | null>;
  loadCommits: (repoId: string) => Promise<Commit[]>;
  loadFiles: (repoId: string, commit: Commit) => Promise<void>;
  ensureFileContent: (repoId: string, commit: Commit, filePath: string) => Promise<RepoFile | null>;
  selectCommit: (commit: Commit) => void;
  clearActiveCommit: () => void;
  setRepoInfo: React.Dispatch<React.SetStateAction<RepoInfo | null>>;
  setCommits: React.Dispatch<React.SetStateAction<Commit[]>>;
}

const RepoContext = createContext<RepoContextValue | null>(null);

export const useRepo = () => {
  const ctx = useContext(RepoContext);
  if (!ctx) throw new Error('useRepo must be used inside RepoProvider');
  return ctx;
};

// ─── IndexedDB archive cache (persists ZIP bytes <= 40 MB across page refresh) ────
const ARCHIVE_IDB_NAME = 'ap_cloud_archive_cache_v1';
const ARCHIVE_IDB_VERSION = 2;
const ARCHIVE_IDB_STORE = 'archives';
const ARCHIVE_META_STORE = 'archive_meta';
const ARCHIVE_CACHE_MAX = 5;
const ARCHIVE_CACHE_MAX_BYTES = 40 * 1024 * 1024; // 40 MB cap to prevent Main Thread IDB stalls

interface CachedArchiveRecord {
  key: string;
  bytes: Blob | Uint8Array;
  cachedAt: number;
}

interface CachedArchiveMeta {
  key: string;
  cachedAt: number;
}

function openArchiveDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(ARCHIVE_IDB_NAME, ARCHIVE_IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ARCHIVE_IDB_STORE)) {
        db.createObjectStore(ARCHIVE_IDB_STORE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(ARCHIVE_META_STORE)) {
        db.createObjectStore(ARCHIVE_META_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getArchiveFromIdb(cacheKey: string): Promise<Uint8Array | null> {
  try {
    const db = await openArchiveDb();
    const record = await new Promise<CachedArchiveRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(ARCHIVE_IDB_STORE, 'readonly');
      const req = tx.objectStore(ARCHIVE_IDB_STORE).get(cacheKey);
      req.onsuccess = () => resolve(req.result as CachedArchiveRecord | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!record?.bytes) return null;
    if (record.bytes instanceof Blob) {
      return new Uint8Array(await record.bytes.arrayBuffer());
    }
    return record.bytes;
  } catch {
    return null;
  }
}

async function deleteArchiveFromIdb(cacheKey: string): Promise<void> {
  try {
    const db = await openArchiveDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([ARCHIVE_IDB_STORE, ARCHIVE_META_STORE], 'readwrite');
      tx.objectStore(ARCHIVE_IDB_STORE).delete(cacheKey);
      tx.objectStore(ARCHIVE_META_STORE).delete(cacheKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore — best-effort cache invalidation
  }
}

async function saveArchiveToIdb(cacheKey: string, data: Blob | Uint8Array): Promise<void> {
  try {
    const byteSize = data instanceof Blob ? data.size : data.byteLength;
    if (byteSize <= 0 || byteSize > ARCHIVE_CACHE_MAX_BYTES) {
      return;
    }

    const stored = data instanceof Blob ? data : new Blob([data as unknown as BlobPart], { type: 'application/zip' });
    const db = await openArchiveDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([ARCHIVE_IDB_STORE, ARCHIVE_META_STORE], 'readwrite');
      const store = tx.objectStore(ARCHIVE_IDB_STORE);
      const metaStore = tx.objectStore(ARCHIVE_META_STORE);

      // Read lightweight metadata only (never loads ZIP Blobs into RAM)
      const metaReq = metaStore.getAll();
      metaReq.onsuccess = () => {
        const allMeta = (metaReq.result as CachedArchiveMeta[]) ?? [];
        if (allMeta.length >= ARCHIVE_CACHE_MAX) {
          allMeta.sort((a, b) => a.cachedAt - b.cachedAt);
          const toDelete = allMeta.slice(0, allMeta.length - ARCHIVE_CACHE_MAX + 1);
          for (const item of toDelete) {
            if (item.key !== cacheKey) {
              store.delete(item.key);
              metaStore.delete(item.key);
            }
          }
        }
        const now = Date.now();
        metaStore.put({ key: cacheKey, cachedAt: now } satisfies CachedArchiveMeta);
        store.put({ key: cacheKey, bytes: stored, cachedAt: now } satisfies CachedArchiveRecord);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Quota or IDB unavailable — ignore gracefully
  }
}

function unzipBytes(uint8: Uint8Array): Promise<RepoFile[]> {
  return unzipBytesInWorker(uint8, true);
}

// ─── Download + unzip a single commit's own archive (with IndexedDB cache) ───
async function downloadOwnArchiveFiles(
  repoId: string,
  commitHash: string,
  storageMode?: string | null,
  storageProvider?: string | null,
): Promise<RepoFile[]> {
  const cacheKey = `${repoId}/${commitHash}`;

  // 1. Check IndexedDB cache first (0 network bytes on page refresh / BlobPage reload)
  const cachedBytes = await getArchiveFromIdb(cacheKey);
  if (cachedBytes && cachedBytes.byteLength > 0) {
    try {
      return await unzipBytes(cachedBytes);
    } catch {
      // Cached archive is corrupted — delete it so we don't serve bad data again on next refresh
      void deleteArchiveFromIdb(cacheKey);
      // Fall through to re-download a fresh copy
    }
  }

  let uint8: Uint8Array | null = null;

  if (storageProvider === 'mega') {
    uint8 = await downloadMegaCommitArchiveBytes(repoId, commitHash);
  } else if (storageProvider === 'google_drive') {
    uint8 = await downloadDriveCommitArchiveBytes(repoId, commitHash);
  } else {
    const zipPath = `${repoId}/${commitHash}/source.zip`;

    // 2. Classic fast path: direct Storage download for source.zip (old commits & <= 50 MB)
    if (storageMode !== 'chunked') {
      try {
        const { data, error } = await supabase.storage.from('repo-storage').download(zipPath);
        if (!error && data) {
          uint8 = new Uint8Array(await data.arrayBuffer());
        }
      } catch {
        // ignore — fall through to chunked path
      }
    }

    // 3. Fallback for chunked archives (>50 MB, stored as chunks/part-* + manifest.json)
    if (!uint8) {
      uint8 = await downloadRepoArchiveBytes(repoId, commitHash, { storageMode });
    }
  }

  // Snapshot Blob before unzipBytes transfers uint8.buffer, then defer IDB write until after UI paints
  const archiveBlob =
    uint8.byteLength > 0 && uint8.byteLength <= ARCHIVE_CACHE_MAX_BYTES
      ? new Blob([uint8 as unknown as BlobPart], { type: 'application/zip' })
      : null;

  const extracted = await unzipBytes(uint8);

  if (archiveBlob) {
    setTimeout(() => {
      void saveArchiveToIdb(cacheKey, archiveBlob);
    }, 1200);
  }

  return extracted;
}

// ─── Download + assemble complete commit (own delta + inherited source_commit files) ─
async function downloadAndUnzip(
  repoId: string,
  commitHash: string,
  storageMode?: string | null,
  storageProvider?: string | null,
): Promise<RepoFile[]> {
  const [ownFiles, fileIndex] = await Promise.all([
    downloadOwnArchiveFiles(repoId, commitHash, storageMode, storageProvider),
    fetchCommitFileIndex(repoId, commitHash, storageProvider).catch(() => null),
  ]);

  if (!fileIndex || !Array.isArray(fileIndex.files) || fileIndex.files.length === 0) {
    return ownFiles;
  }

  const inheritedEntries = fileIndex.files.filter(
    (entry) =>
      entry.storage_source === 'source_commit' &&
      Boolean(entry.origin_commit_hash) &&
      entry.origin_commit_hash !== commitHash,
  );

  // Fast path: full commit or legacy commit with no inherited references
  if (inheritedEntries.length === 0) {
    return ownFiles;
  }

  const uniqueOrigins = Array.from(
    new Set(inheritedEntries.map((entry) => entry.origin_commit_hash)),
  );

  const originMaps = new Map<string, Map<string, RepoFile>>();
  await Promise.all(
    uniqueOrigins.map(async (originHash) => {
      try {
        const originFiles = await downloadOwnArchiveFiles(repoId, originHash);
        const byPath = new Map<string, RepoFile>();
        for (const f of originFiles) {
          byPath.set(f.path, f);
        }
        originMaps.set(originHash, byPath);
      } catch {
        // Ignore missing origin commit gracefully
      }
    }),
  );

  const ownByPath = new Map<string, RepoFile>();
  for (const f of ownFiles) {
    ownByPath.set(f.path, f);
  }

  const assembled: RepoFile[] = [];
  const seenPaths = new Set<string>();

  for (const entry of fileIndex.files) {
    if (seenPaths.has(entry.path)) continue;
    if (entry.storage_source === 'source_commit' && entry.origin_commit_hash) {
      const inherited = originMaps.get(entry.origin_commit_hash)?.get(entry.path);
      if (inherited) {
        assembled.push(inherited);
        seenPaths.add(entry.path);
        continue;
      }
    }
    const ownFile = ownByPath.get(entry.path);
    if (ownFile) {
      assembled.push(ownFile);
      seenPaths.add(entry.path);
    }
  }

  // Include any extra ownFiles not listed in index (defensive)
  for (const f of ownFiles) {
    if (!seenPaths.has(f.path)) {
      assembled.push(f);
      seenPaths.add(f.path);
    }
  }

  return assembled;
}

const MAX_MEMORY_FILE_CACHE = 12;

export const RepoProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [repoInfo, setRepoInfo] = useState<RepoInfo | null>(null);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [activeCommit, setActiveCommit] = useState<Commit | null>(null);
  const [files, setFiles] = useState<RepoFile[]>([]);
  const [loadingRepo, setLoadingRepo] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);

  // Bounded in-memory cache (avoids unbounded RAM growth across commits/repos)
  const fileCache = useRef<Map<string, RepoFile[]>>(new Map());
  // Deduplicate concurrent loads for the same commit
  const inFlightLoads = useRef<Map<string, Promise<RepoFile[]>>>(new Map());
  // Deduplicate concurrent origin archive downloads for lazy-loaded files
  const inFlightOriginLoads = useRef<Map<string, Promise<RepoFile[]>>>(new Map());
  const commitsRef = useRef<Commit[]>([]);
  commitsRef.current = commits;
  const activeCommitRef = useRef<Commit | null>(null);
  activeCommitRef.current = activeCommit;

  const setBoundedFileCache = useCallback((key: string, value: RepoFile[]) => {
    if (fileCache.current.has(key)) {
      fileCache.current.delete(key);
    } else if (fileCache.current.size >= MAX_MEMORY_FILE_CACHE) {
      const oldestKey = fileCache.current.keys().next().value;
      if (oldestKey) fileCache.current.delete(oldestKey);
    }
    fileCache.current.set(key, value);
  }, []);

  const loadRepo = useCallback(async (repoName: string): Promise<RepoInfo | null> => {
    setLoadingRepo(true);
    setRepoError(null);
    try {
      const { data, error } = await supabase
        .from('repositories').select('*').eq('name', repoName).single();
      if (error || !data) throw new Error(error?.message ?? 'Repository not found');
      setRepoInfo(data as RepoInfo);
      return data as RepoInfo;
    } catch (err: unknown) {
      setRepoError(err instanceof Error ? err.message : 'Failed to load repository');
      return null;
    } finally {
      setLoadingRepo(false);
    }
  }, []);

  const loadCommits = useCallback(async (repoId: string): Promise<Commit[]> => {
    const { data } = await supabase
      .from('commits').select('*').eq('repo_id', repoId).order('created_at', { ascending: false });
    const list = (data ?? []) as Commit[];
    setCommits(list);
    return list;
  }, []);

  const loadFiles = useCallback(async (repoId: string, commit: Commit): Promise<void> => {
    const cacheKey = `${repoId}/${commit.commit_hash}`;

    // 1. In-memory cache hit (fastest — same session, same tab, no reload)
    const cached = fileCache.current.get(cacheKey);
    if (cached) {
      setBoundedFileCache(cacheKey, cached);
      setFiles(cached);
      setActiveCommit(commit);
      setFilesError(null);
      return;
    }

    // 2. Try lightweight file-index.json first (0 archive bytes on Repo/Tree listing),
    //    falling back to full downloadAndUnzip ONLY for legacy commits without file-index.json.
    setLoadingFiles(true);
    setFilesError(null);
    setFiles([]);
    try {
      let pending = inFlightLoads.current.get(cacheKey);
      if (!pending) {
        pending = (async () => {
          const fileIndex = await fetchCommitFileIndex(
            repoId,
            commit.commit_hash,
            commit.storage_provider,
          ).catch(() => null);
          if (fileIndex && Array.isArray(fileIndex.files) && fileIndex.files.length > 0) {
            const seen = new Set<string>();
            const lazyFiles: RepoFile[] = [];
            for (const entry of fileIndex.files) {
              if (!entry?.path || seen.has(entry.path)) continue;
              seen.add(entry.path);
              lazyFiles.push({
                path: entry.path,
                size: typeof entry.size_bytes === 'number' ? entry.size_bytes : undefined,
                isLoaded: false,
                originCommitHash: entry.origin_commit_hash || commit.commit_hash,
                storageSource: entry.storage_source,
              });
            }
            return lazyFiles;
          }
          // Legacy commit without file-index.json: preserve full download fallback
          return downloadAndUnzip(
            repoId,
            commit.commit_hash,
            commit.storage_mode,
            commit.storage_provider,
          );
        })();
        inFlightLoads.current.set(cacheKey, pending);
      }
      const repoFiles = await pending;
      setBoundedFileCache(cacheKey, repoFiles);
      setFiles(repoFiles);
      setActiveCommit(commit);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      const isNetwork = /fetch|network|Failed to fetch/i.test(msg);
      setFilesError(
        isNetwork
          ? 'Network error or missing archive: could not fetch commit files. Check your connection or verify the commit archive exists, then click Retry.'
          : msg,
      );
    } finally {
      inFlightLoads.current.delete(cacheKey);
      setLoadingFiles(false);
    }
  }, [setBoundedFileCache]);

  const ensureFileContent = useCallback(async (
    repoId: string,
    commit: Commit,
    filePath: string,
  ): Promise<RepoFile | null> => {
    if (!repoId || !commit?.commit_hash || !filePath) return null;
    const cacheKey = `${repoId}/${commit.commit_hash}`;
    const currentList = fileCache.current.get(cacheKey) ?? [];
    const existing = currentList.find((f) => f.path === filePath);
    if (existing?.content !== undefined) {
      return existing;
    }

    let targetOriginHash = existing?.originCommitHash || commit.commit_hash;
    if (!existing) {
      const fileIndex = await fetchCommitFileIndex(repoId, commit.commit_hash).catch(() => null);
      const entry = fileIndex?.files?.find((e) => e.path === filePath);
      if (entry?.storage_source === 'source_commit' && entry.origin_commit_hash) {
        targetOriginHash = entry.origin_commit_hash;
      }
    }

    const originCommitMeta =
      targetOriginHash === commit.commit_hash
        ? commit
        : commitsRef.current.find((c) => c.commit_hash === targetOriginHash);
    const originKey = `${repoId}/${targetOriginHash}`;
    const targetStorageMode = originCommitMeta?.storage_mode;
    const targetStorageProvider = originCommitMeta?.storage_provider;

    let originPending = inFlightOriginLoads.current.get(originKey);
    if (!originPending) {
      originPending = downloadOwnArchiveFiles(
        repoId,
        targetOriginHash,
        targetStorageMode,
        targetStorageProvider,
      ).catch(async (err) => {
        // Fallback for non-admin users when raw archive stream is blocked due to private files
        if (targetStorageProvider === 'mega') {
          const singleBytes = await downloadMegaSingleFileBytes(
            repoId,
            targetOriginHash,
            filePath,
          );
          return [{ path: filePath, size: singleBytes.byteLength, content: singleBytes }];
        }
        if (targetStorageProvider === 'google_drive') {
          const singleBytes = await downloadDriveSingleFileBytes(
            repoId,
            targetOriginHash,
            filePath,
          );
          return [{ path: filePath, size: singleBytes.byteLength, content: singleBytes }];
        }
        throw err;
      });
      inFlightOriginLoads.current.set(originKey, originPending);
    }

    let originFiles: RepoFile[];
    try {
      originFiles = await originPending;
    } finally {
      inFlightOriginLoads.current.delete(originKey);
    }

    const originMap = new Map<string, RepoFile>();
    for (const f of originFiles) {
      originMap.set(f.path, f);
    }

    const latestList = fileCache.current.get(cacheKey);
    if (latestList && latestList.length > 0) {
      const updated = latestList.map((item) => {
        const belongsToOrigin =
          item.originCommitHash === targetOriginHash ||
          (!item.originCommitHash && targetOriginHash === commit.commit_hash);
        if (!belongsToOrigin || item.content !== undefined) return item;
        const matched = originMap.get(item.path);
        if (!matched) return item;
        return {
          ...item,
          size: matched.size ?? item.size,
          content: matched.content,
          isLoaded: true,
        };
      });
      setBoundedFileCache(cacheKey, updated);
      if (activeCommitRef.current?.commit_hash === commit.commit_hash) {
        setFiles(updated);
      }
      return updated.find((f) => f.path === filePath) ?? originMap.get(filePath) ?? null;
    }

    return originMap.get(filePath) ?? null;
  }, [setBoundedFileCache]);

  const selectCommit = useCallback((commit: Commit) => {
    setActiveCommit(commit);
  }, []);

  const clearActiveCommit = useCallback(() => {
    setActiveCommit(null);
    setFiles([]);
  }, []);

  return (
    <RepoContext.Provider value={{
      repoInfo, commits, activeCommit, files,
      loadingRepo, loadingFiles, repoError, filesError,
      loadRepo, loadCommits, loadFiles, ensureFileContent, selectCommit, clearActiveCommit, setRepoInfo, setCommits,
    }}>
      {children}
    </RepoContext.Provider>
  );
};

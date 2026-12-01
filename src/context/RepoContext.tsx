import React, { createContext, useContext, useState, useCallback, useRef } from 'react';
import { supabase } from '../supabaseClient';
import { downloadRepoArchiveBytes } from '../lib/repoArchive';
import { unzipBytesInWorker } from '../lib/archiveWorkerClient';
import { fetchCommitFileIndex } from '../lib/fileIndex';

export interface RepoFile {
  path: string;
  size?: number;
  content?: Uint8Array;
}

export interface Commit {
  id: string;
  commit_hash: string;
  message: string;
  created_at: string;
  archive_size?: number | null;
  chunk_count?: number | null;
  storage_mode?: string | null;
}

export interface RepoInfo {
  id: string;
  name: string;
  description: string | null;
  visibility: 'public' | 'private';
  default_branch: string;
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

  const zipPath = `${repoId}/${commitHash}/source.zip`;
  let uint8: Uint8Array | null = null;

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
    uint8 = await downloadRepoArchiveBytes(repoId, commitHash);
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
): Promise<RepoFile[]> {
  const [ownFiles, fileIndex] = await Promise.all([
    downloadOwnArchiveFiles(repoId, commitHash, storageMode),
    fetchCommitFileIndex(repoId, commitHash).catch(() => null),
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

export const RepoProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [repoInfo, setRepoInfo] = useState<RepoInfo | null>(null);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [activeCommit, setActiveCommit] = useState<Commit | null>(null);
  const [files, setFiles] = useState<RepoFile[]>([]);
  const [loadingRepo, setLoadingRepo] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);

  // In-memory cache: full file content (avoid re-unzipping in the same session)
  const fileCache = useRef<Map<string, RepoFile[]>>(new Map());
  // Deduplicate concurrent loads for the same commit (e.g. StrictMode double-mount or overlapping events)
  const inFlightLoads = useRef<Map<string, Promise<RepoFile[]>>>(new Map());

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
    if (fileCache.current.has(cacheKey)) {
      setFiles(fileCache.current.get(cacheKey)!);
      setActiveCommit(commit);
      setFilesError(null);
      return;
    }

    // 2. IndexedDB or Storage download + unzip (deduplicated if already in-flight)
    setLoadingFiles(true);
    setFilesError(null);
    setFiles([]);
    try {
      let pending = inFlightLoads.current.get(cacheKey);
      if (!pending) {
        pending = downloadAndUnzip(repoId, commit.commit_hash, commit.storage_mode);
        inFlightLoads.current.set(cacheKey, pending);
      }
      const repoFiles = await pending;
      fileCache.current.set(cacheKey, repoFiles);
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
  }, []);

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
      loadRepo, loadCommits, loadFiles, selectCommit, clearActiveCommit, setRepoInfo, setCommits,
    }}>
      {children}
    </RepoContext.Provider>
  );
};

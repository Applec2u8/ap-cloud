import React, { createContext, useContext, useState, useCallback, useRef } from 'react';
import { unzip } from 'fflate';
import { supabase } from '../supabaseClient';
import { downloadRepoArchiveBytes } from '../lib/repoArchive';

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

// ─── IndexedDB archive cache (persists full ZIP bytes across page refresh) ────
const ARCHIVE_IDB_NAME = 'ap_cloud_archive_cache_v1';
const ARCHIVE_IDB_STORE = 'archives';
const ARCHIVE_CACHE_MAX = 5;

interface CachedArchiveRecord {
  key: string;
  bytes: Uint8Array;
  cachedAt: number;
}

function openArchiveDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(ARCHIVE_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ARCHIVE_IDB_STORE)) {
        db.createObjectStore(ARCHIVE_IDB_STORE, { keyPath: 'key' });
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
    return record?.bytes ?? null;
  } catch {
    return null;
  }
}

async function saveArchiveToIdb(cacheKey: string, bytes: Uint8Array): Promise<void> {
  try {
    const db = await openArchiveDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(ARCHIVE_IDB_STORE, 'readwrite');
      const store = tx.objectStore(ARCHIVE_IDB_STORE);
      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const all = (getAllReq.result as CachedArchiveRecord[]) ?? [];
        if (all.length >= ARCHIVE_CACHE_MAX) {
          all.sort((a, b) => a.cachedAt - b.cachedAt);
          const toDelete = all.slice(0, all.length - ARCHIVE_CACHE_MAX + 1);
          for (const item of toDelete) {
            if (item.key !== cacheKey) store.delete(item.key);
          }
        }
        store.put({ key: cacheKey, bytes, cachedAt: Date.now() } satisfies CachedArchiveRecord);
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
  return new Promise<RepoFile[]>((resolve, reject) => {
    unzip(uint8, (err, unzipped) => {
      if (err) return reject(err);
      const files = Object.entries(unzipped)
        .filter(([name]) => !name.endsWith('/'))
        .map(([filePath, content]) => ({
          path: filePath,
          size: content.byteLength,
          content,
        }));
      resolve(files);
    });
  });
}

// ─── Download + unzip archive, with IndexedDB persistence across refresh ───────
async function downloadAndUnzip(repoId: string, commitHash: string): Promise<RepoFile[]> {
  const cacheKey = `${repoId}/${commitHash}`;

  // 1. Check IndexedDB cache first (0 network bytes on page refresh / BlobPage reload)
  const cachedBytes = await getArchiveFromIdb(cacheKey);
  if (cachedBytes && cachedBytes.byteLength > 0) {
    try {
      return await unzipBytes(cachedBytes);
    } catch {
      // Cached archive corrupted — fall through to re-download
    }
  }

  const zipPath = `${repoId}/${commitHash}/source.zip`;
  let uint8: Uint8Array | null = null;

  // 2. Classic fast path: direct Storage download for source.zip (old commits & <= 50 MB)
  try {
    const { data, error } = await supabase.storage.from('repo-storage').download(zipPath);
    if (!error && data) {
      uint8 = new Uint8Array(await data.arrayBuffer());
    }
  } catch {
    // ignore — fall through to chunked path
  }

  // 3. Fallback for chunked archives (>50 MB, stored as chunks/part-* + manifest.json)
  if (!uint8) {
    uint8 = await downloadRepoArchiveBytes(repoId, commitHash);
  }

  // Save to IndexedDB for instant subsequent refreshes
  await saveArchiveToIdb(cacheKey, uint8);

  return unzipBytes(uint8);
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

    // 2. IndexedDB or Storage download + unzip
    setLoadingFiles(true);
    setFilesError(null);
    setFiles([]);
    try {
      const repoFiles = await downloadAndUnzip(repoId, commit.commit_hash);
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

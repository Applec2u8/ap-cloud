import React, {
  createContext, useContext, useState, useRef, useEffect, useCallback,
} from 'react';
import ignore from 'ignore';
import { zip } from 'fflate';
import { supabase, supabaseUrl } from '../supabaseClient';

const DEFAULT_IGNORES = ['node_modules', 'dist', '.git', '.next', '*.lock', 'package-lock.json'];
const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB
const LS_KEY = 'ap_cloud_upload_task_v1';
const IDB_NAME = 'ap_cloud_upload_db';
const IDB_STORE = 'zips';

export type UploadStatus =
  | 'preparing'
  | 'uploading'
  | 'merging'
  | 'committing'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface UploadTask {
  id: string;
  repoId: string;
  repoName: string;
  owner: string;
  commitMessage: string;
  commitHash: string;
  fileCount: number;
  totalBytes: number;
  totalChunks: number;
  uploadedChunks: number;
  progress: number;
  status: UploadStatus;
  statusText: string;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

interface UploadContextValue {
  task: UploadTask | null;
  isActive: boolean;
  startFolderUpload: (params: {
    owner: string;
    repoName: string;
    files: { path: string; file: File }[];
    commitMessage: string;
  }) => Promise<void>;
  cancelUpload: () => void;
  dismissTask: () => void;
}

const UploadContext = createContext<UploadContextValue | null>(null);

export const useUpload = () => {
  const ctx = useContext(UploadContext);
  if (!ctx) throw new Error('useUpload must be used inside UploadProvider');
  return ctx;
};

function generateCommitHash(): string {
  const arr = new Uint8Array(20);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .substring(0, 7);
}

// ─── IndexedDB helpers for persisting zipData across refresh ──────────────────
function openUploadDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveZipToIdb(taskId: string, data: Uint8Array): Promise<void> {
  try {
    const db = await openUploadDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(data, taskId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (e) {
    console.warn('IndexedDB save failed:', e);
  }
}

async function loadZipFromIdb(taskId: string): Promise<Uint8Array | null> {
  try {
    const db = await openUploadDb();
    const res = await new Promise<Uint8Array | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(taskId);
      req.onsuccess = () => resolve((req.result as Uint8Array) ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return res;
  } catch (e) {
    console.warn('IndexedDB load failed:', e);
    return null;
  }
}

async function deleteZipFromIdb(taskId: string): Promise<void> {
  try {
    const db = await openUploadDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(taskId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (e) {
    console.warn('IndexedDB delete failed:', e);
  }
}

function saveTaskToStorage(task: UploadTask | null) {
  try {
    if (!task) {
      localStorage.removeItem(LS_KEY);
    } else {
      localStorage.setItem(LS_KEY, JSON.stringify(task));
    }
  } catch {
    // ignore quota errors
  }
}

function loadTaskFromStorage(): UploadTask | null {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as UploadTask;
  } catch {
    return null;
  }
}

const isStatusActive = (status: UploadStatus) =>
  status === 'preparing' || status === 'uploading' || status === 'merging' || status === 'committing';

export const UploadProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [task, setTask] = useState<UploadTask | null>(() => loadTaskFromStorage());
  const abortControllerRef = useRef<AbortController | null>(null);
  const taskRef = useRef<UploadTask | null>(task);
  taskRef.current = task;
  const resumedRef = useRef(false);

  const updateTask = useCallback((updater: UploadTask | null | ((prev: UploadTask | null) => UploadTask | null)) => {
    setTask((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      saveTaskToStorage(next);
      return next;
    });
  }, []);

  const cleanupOrphanedChunks = useCallback(async (repoId: string, commitHash: string, count: number) => {
    if (!repoId || !commitHash || count <= 0) return;
    try {
      const filesToRemove = Array.from(
        { length: count },
        (_, i) => `${repoId}/${commitHash}/chunks/part-${i}`,
      );
      for (let i = 0; i < filesToRemove.length; i += 50) {
        await supabase.storage.from('repo-storage').remove(filesToRemove.slice(i, i + 50));
      }
    } catch (err) {
      console.error('Failed to cleanup chunks:', err);
    }
  }, []);

  const runChunkedPipeline = useCallback(
    async (initialTask: UploadTask, zipData: Uint8Array, startFromChunk = 0) => {
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      let currentUploaded = startFromChunk;

      try {
        const { data: sessionData } = await supabase.auth.getSession();
        const accessToken = sessionData?.session?.access_token;
        if (!accessToken) {
          throw new Error('Not authenticated — please sign in as Admin again.');
        }

        const anonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;
        const { repoId, commitHash, totalChunks, totalBytes, commitMessage, repoName } = initialTask;

        // 1. Upload remaining chunks with real AbortSignal support
        for (let i = startFromChunk; i < totalChunks; i++) {
          if (abortController.signal.aborted) {
            throw new DOMException('Upload cancelled by user', 'AbortError');
          }

          updateTask((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'uploading',
                  statusText: `Uploading chunk ${i + 1} / ${totalChunks}...`,
                  updatedAt: Date.now(),
                }
              : prev,
          );

          const chunk = zipData.slice(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, totalBytes));
          const chunkPath = `${repoId}/${commitHash}/chunks/part-${i}`;
          const uploadUrl = `${supabaseUrl}/storage/v1/object/repo-storage/${chunkPath}`;

          const res = await fetch(uploadUrl, {
            method: 'POST',
            headers: {
              apikey: anonKey,
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/octet-stream',
              'x-upsert': 'true',
            },
            body: chunk,
            signal: abortController.signal,
          });

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            let msg = errText;
            try {
              const j = JSON.parse(errText);
              msg = j.message || j.error || errText;
            } catch {
              // ignore
            }
            throw new Error(`Chunk ${i + 1}/${totalChunks} failed (${res.status}): ${msg}`);
          }

          currentUploaded = i + 1;
          const pct = Math.round((currentUploaded / totalChunks) * 85);

          updateTask((prev) =>
            prev
              ? {
                  ...prev,
                  uploadedChunks: currentUploaded,
                  progress: pct,
                  updatedAt: Date.now(),
                }
              : prev,
          );
        }

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        // 2. Merge chunks via Edge Function (with AbortSignal + detailed error extraction)
        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: 'merging',
                statusText: 'Merging chunks on server...',
                progress: 90,
                updatedAt: Date.now(),
              }
            : prev,
        );

        const mergeRes = await fetch(`${supabaseUrl}/functions/v1/merge-chunks`, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repoId,
            commitHash,
            totalChunks,
            totalSize: totalBytes,
          }),
          signal: abortController.signal,
        });

        if (!mergeRes.ok) {
          const errText = await mergeRes.text().catch(() => '');
          let msg = `Edge Function error (${mergeRes.status})`;
          try {
            const j = JSON.parse(errText);
            if (j.error) msg = j.error;
          } catch {
            if (errText) msg = errText;
          }
          throw new Error(msg);
        }

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        // 3. Record commit in DB
        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: 'committing',
                statusText: 'Recording commit...',
                progress: 96,
                updatedAt: Date.now(),
              }
            : prev,
        );

        const { error: commitErr } = await supabase.from('commits').insert({
          repo_id: repoId,
          commit_hash: commitHash,
          message: commitMessage,
        });
        if (commitErr) throw commitErr;

        await deleteZipFromIdb(initialTask.id);

        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: 'completed',
                statusText: 'Upload complete!',
                progress: 100,
                error: null,
                updatedAt: Date.now(),
              }
            : prev,
        );

        // Notify any active RepositoryPage / RepoContext listeners
        window.dispatchEvent(
          new CustomEvent('ap-cloud:upload-completed', {
            detail: { repoId, repoName, commitHash },
          }),
        );
      } catch (err: unknown) {
        const isAbort =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error &&
            (err.name === 'AbortError' || err.message === 'Upload cancelled by user'));

        if (isAbort) {
          updateTask((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'cancelled',
                  statusText: 'Cleaning up partial chunks...',
                  error: 'Upload cancelled by user.',
                  updatedAt: Date.now(),
                }
              : prev,
          );
          await cleanupOrphanedChunks(initialTask.repoId, initialTask.commitHash, currentUploaded);
          await deleteZipFromIdb(initialTask.id);
          updateTask((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'cancelled',
                  statusText: 'Upload cancelled.',
                  updatedAt: Date.now(),
                }
              : prev,
          );
        } else {
          const msg = err instanceof Error ? err.message : 'An error occurred during upload.';
          await deleteZipFromIdb(initialTask.id);
          updateTask((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'error',
                  statusText: 'Upload failed',
                  error: msg,
                  updatedAt: Date.now(),
                }
              : prev,
          );
        }
      } finally {
        if (abortControllerRef.current === abortController) {
          abortControllerRef.current = null;
        }
      }
    },
    [cleanupOrphanedChunks, updateTask],
  );

  // Resume interrupted upload after browser refresh
  useEffect(() => {
    if (resumedRef.current) return;
    resumedRef.current = true;

    const saved = loadTaskFromStorage();
    if (!saved || !isStatusActive(saved.status)) return;

    void (async () => {
      const zipData = await loadZipFromIdb(saved.id);
      if (!zipData) {
        updateTask({
          ...saved,
          status: 'error',
          statusText: 'Upload interrupted by page reload',
          error: 'Could not resume upload after reload (cached archive missing). Please re-upload.',
          updatedAt: Date.now(),
        });
        return;
      }

      const resumeChunk = saved.status === 'uploading' ? saved.uploadedChunks : saved.totalChunks;
      await runChunkedPipeline(saved, zipData, resumeChunk);
    })();
  }, [runChunkedPipeline, updateTask]);

  const startFolderUpload = useCallback(
    async ({
      owner,
      repoName,
      files,
      commitMessage,
    }: {
      owner: string;
      repoName: string;
      files: { path: string; file: File }[];
      commitMessage: string;
    }) => {
      if (taskRef.current && isStatusActive(taskRef.current.status)) {
        throw new Error('An upload is already in progress. Cancel or wait for it to finish.');
      }

      const tempId = `upload_${Date.now()}`;
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      const baseTask: UploadTask = {
        id: tempId,
        repoId: '',
        repoName,
        owner,
        commitMessage,
        commitHash: '',
        fileCount: files.length,
        totalBytes: 0,
        totalChunks: 0,
        uploadedChunks: 0,
        progress: 0,
        status: 'preparing',
        statusText: 'Analyzing files...',
        error: null,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      };
      updateTask(baseTask);

      try {
        // 1. Parse ap-cloud.json
        const configEntry = files.find((f) => f.path === 'ap-cloud.json');
        let customIgnores: string[] = [];
        if (configEntry) {
          try {
            const config = JSON.parse(await configEntry.file.text());
            if (Array.isArray(config.ignore)) customIgnores = config.ignore;
          } catch {
            console.warn('Failed to parse ap-cloud.json');
          }
        }

        // 2. Filter ignored files
        const ig = ignore().add(DEFAULT_IGNORES).add(customIgnores);
        const validFiles = files.filter((f) => {
          try {
            return !ig.ignores(f.path);
          } catch {
            return true;
          }
        });
        if (validFiles.length === 0) {
          throw new Error('No valid files after applying ignore rules.');
        }

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        updateTask((prev) =>
          prev
            ? {
                ...prev,
                fileCount: validFiles.length,
                statusText: `Zipping ${validFiles.length} files...`,
                updatedAt: Date.now(),
              }
            : prev,
        );

        // 3. Zip files
        const zipInput: Record<string, Uint8Array> = {};
        await Promise.all(
          validFiles.map(async (f) => {
            const buf = await f.file.arrayBuffer();
            zipInput[f.path] = new Uint8Array(buf);
          }),
        );

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        const zipData = await new Promise<Uint8Array>((resolve, reject) => {
          zip(zipInput, (err, data) => (err ? reject(err) : resolve(data)));
        });

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        // 4. Fetch repository ID
        const { data: repoData, error: repoErr } = await supabase
          .from('repositories')
          .select('id')
          .eq('name', repoName)
          .single();
        if (repoErr || !repoData) {
          throw new Error('Failed to find repository. Make sure it exists in the database.');
        }

        const commitHash = generateCommitHash();
        const totalChunks = Math.ceil(zipData.length / CHUNK_SIZE);

        const readyTask: UploadTask = {
          ...baseTask,
          repoId: repoData.id,
          commitHash,
          fileCount: validFiles.length,
          totalBytes: zipData.length,
          totalChunks,
          status: 'uploading',
          statusText: `Uploading chunk 1 / ${totalChunks}...`,
          updatedAt: Date.now(),
        };

        await saveZipToIdb(tempId, zipData);
        updateTask(readyTask);

        await runChunkedPipeline(readyTask, zipData, 0);
      } catch (err: unknown) {
        const isAbort =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.message === 'Upload cancelled by user');
        const msg = err instanceof Error ? err.message : 'Failed to prepare upload.';
        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: isAbort ? 'cancelled' : 'error',
                statusText: isAbort ? 'Upload cancelled.' : 'Upload failed',
                error: isAbort ? 'Upload cancelled by user.' : msg,
                updatedAt: Date.now(),
              }
            : prev,
        );
        abortControllerRef.current = null;
      }
    },
    [runChunkedPipeline, updateTask],
  );

  const cancelUpload = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    } else if (taskRef.current && isStatusActive(taskRef.current.status)) {
      updateTask((prev) =>
        prev
          ? {
              ...prev,
              status: 'cancelled',
              statusText: 'Upload cancelled.',
              error: 'Upload cancelled by user.',
              updatedAt: Date.now(),
            }
          : prev,
      );
      void deleteZipFromIdb(taskRef.current.id);
    }
  }, [updateTask]);

  const dismissTask = useCallback(() => {
    if (taskRef.current && isStatusActive(taskRef.current.status)) return;
    if (taskRef.current) {
      void deleteZipFromIdb(taskRef.current.id);
    }
    updateTask(null);
  }, [updateTask]);

  const isActive = !!task && isStatusActive(task.status);

  return (
    <UploadContext.Provider
      value={{ task, isActive, startFolderUpload, cancelUpload, dismissTask }}
    >
      {children}
    </UploadContext.Provider>
  );
};

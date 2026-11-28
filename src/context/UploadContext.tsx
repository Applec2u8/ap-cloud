import React, {
  createContext, useContext, useState, useRef, useEffect, useCallback,
} from 'react';
import { supabase, supabaseUrl } from '../supabaseClient';
import {
  CHUNK_SIZE_BYTES,
  DIRECT_UPLOAD_THRESHOLD_BYTES,
  prepareUploadArchive,
  type PreparedUploadArchive,
} from '../lib/uploadPrep';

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

export type CommitStorageMode = 'direct' | 'merged' | 'chunked';

export interface UploadTask {
  id: string;
  repoId: string;
  repoName: string;
  owner: string;
  commitMessage: string;
  commitHash: string;
  fileCount: number;
  fileManifest?: { path: string; size: number }[];
  totalBytes: number;
  totalChunks: number;
  uploadedChunks: number;
  storageMode?: CommitStorageMode;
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
    preparedArchive?: PreparedUploadArchive;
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

async function getFreshAccessToken(): Promise<string> {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData?.session?.access_token;
  if (!token) {
    throw new Error('Not authenticated — please sign in as Admin again.');
  }
  return token;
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

  /**
   * Cleans up all partial Storage objects for a failed or cancelled commit upload
   * so no orphan chunks, source.zip, manifest.json, or metadata remain in Storage.
   */
  const cleanupOrphanedArtifacts = useCallback(
    async (repoId: string, commitHash: string, chunkCount: number) => {
      if (!repoId || !commitHash) return;
      try {
        const filesToRemove = [
          `${repoId}/${commitHash}/source.zip`,
          `${repoId}/${commitHash}/manifest.json`,
          `${repoId}/${commitHash}/files.json`,
          `${repoId}/${commitHash}/commit-meta.json`,
        ];
        for (let i = 0; i < Math.max(0, chunkCount); i++) {
          filesToRemove.push(`${repoId}/${commitHash}/chunks/part-${i}`);
        }
        for (let i = 0; i < filesToRemove.length; i += 50) {
          await supabase.storage.from('repo-storage').remove(filesToRemove.slice(i, i + 50));
        }
      } catch (err) {
        console.error('Failed to cleanup orphaned upload artifacts:', err);
      }
    },
    [],
  );

  const runChunkedPipeline = useCallback(
    async (initialTask: UploadTask, zipData: Uint8Array, startFromChunk = 0) => {
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      let currentUploaded = startFromChunk;

      try {
        const anonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;
        const { repoId, commitHash, totalChunks, totalBytes, commitMessage, repoName } = initialTask;
        const isDirectSingleUpload =
          totalBytes <= DIRECT_UPLOAD_THRESHOLD_BYTES && totalChunks === 1;
        let finalStorageMode: CommitStorageMode = isDirectSingleUpload ? 'direct' : 'merged';

        if (isDirectSingleUpload) {
          // 1A. Direct single-request upload (<= 40 MB)
          if (abortController.signal.aborted) {
            throw new DOMException('Upload cancelled by user', 'AbortError');
          }

          const accessToken = await getFreshAccessToken();
          const sizeMb = (totalBytes / (1024 * 1024)).toFixed(2);
          updateTask((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'uploading',
                  statusText: `Uploading single archive (${sizeMb} MB)...`,
                  progress: 25,
                  updatedAt: Date.now(),
                }
              : prev,
          );

          const finalPath = `${repoId}/${commitHash}/source.zip`;
          const uploadUrl = `${supabaseUrl}/storage/v1/object/repo-storage/${finalPath}`;
          const res = await fetch(uploadUrl, {
            method: 'POST',
            headers: {
              apikey: anonKey,
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/zip',
              'x-upsert': 'true',
            },
            body: zipData as unknown as BodyInit,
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
            throw new Error(`Direct upload failed (${res.status}): ${msg}`);
          }

          currentUploaded = 1;
          updateTask((prev) =>
            prev
              ? {
                  ...prev,
                  uploadedChunks: 1,
                  progress: 90,
                  updatedAt: Date.now(),
                }
              : prev,
          );
        } else {
          // 1B. Chunked upload (> 40 MB, 5 MB per chunk) with AbortSignal support
          for (let i = startFromChunk; i < totalChunks; i++) {
            if (abortController.signal.aborted) {
              throw new DOMException('Upload cancelled by user', 'AbortError');
            }

            const accessToken = await getFreshAccessToken();
            updateTask((prev) =>
              prev
                ? {
                    ...prev,
                    status: 'uploading',
                    statusText: `Uploading chunk ${i + 1} / ${totalChunks} (5 MB each)...`,
                    updatedAt: Date.now(),
                  }
                : prev,
            );

            const chunk = zipData.slice(
              i * CHUNK_SIZE_BYTES,
              Math.min((i + 1) * CHUNK_SIZE_BYTES, totalBytes),
            );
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

          // 2. Merge chunks via Edge Function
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

          const mergeToken = await getFreshAccessToken();
          const mergeRes = await fetch(`${supabaseUrl}/functions/v1/merge-chunks`, {
            method: 'POST',
            headers: {
              apikey: anonKey,
              Authorization: `Bearer ${mergeToken}`,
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

            const isSizeLimit =
              mergeRes.status === 413 ||
              /exceeded the maximum allowed size|payload too large|entity too large/i.test(msg);

            if (isSizeLimit) {
              finalStorageMode = 'chunked';
              updateTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: 'merging',
                      statusText: 'Saving chunked manifest (>50 MB archive)...',
                      progress: 93,
                      storageMode: 'chunked',
                      updatedAt: Date.now(),
                    }
                  : prev,
              );

              const manifestPath = `${repoId}/${commitHash}/manifest.json`;
              const manifestBody = JSON.stringify({
                version: 1,
                chunked: true,
                totalChunks,
                totalSize: totalBytes,
                chunkPattern: 'chunks/part-{i}',
                createdAt: new Date().toISOString(),
              });

              const manifestRes = await fetch(
                `${supabaseUrl}/storage/v1/object/repo-storage/${manifestPath}`,
                {
                  method: 'POST',
                  headers: {
                    apikey: anonKey,
                    Authorization: `Bearer ${mergeToken}`,
                    'Content-Type': 'application/json',
                    'x-upsert': 'true',
                  },
                  body: manifestBody,
                  signal: abortController.signal,
                },
              );

              if (!manifestRes.ok) {
                const mErr = await manifestRes.text().catch(() => '');
                throw new Error(`${msg} (manifest fallback failed: ${mErr})`);
              }
            } else {
              throw new Error(msg);
            }
          } else {
            const mergeJson = (await mergeRes.json().catch(() => ({}))) as { chunked?: boolean };
            if (mergeJson.chunked) {
              finalStorageMode = 'chunked';
            }
          }
        }

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        // 3. Record commit metadata in DB (with safe fallback if optional columns don't exist yet)
        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: 'committing',
                statusText: 'Recording commit...',
                progress: 96,
                storageMode: finalStorageMode,
                updatedAt: Date.now(),
              }
            : prev,
        );

        const { error: commitErr } = await supabase.from('commits').insert({
          repo_id: repoId,
          commit_hash: commitHash,
          message: commitMessage,
          archive_size: totalBytes,
          chunk_count: totalChunks,
          storage_mode: finalStorageMode,
        });

        if (commitErr) {
          const isMissingCol =
            commitErr.code === '42703' ||
            commitErr.code === 'PGRST204' ||
            /column .* does not exist|schema cache/i.test(commitErr.message ?? '');

          if (isMissingCol) {
            const { error: fallbackErr } = await supabase.from('commits').insert({
              repo_id: repoId,
              commit_hash: commitHash,
              message: commitMessage,
            });
            if (fallbackErr) throw fallbackErr;
          } else {
            throw commitErr;
          }
        }

        await deleteZipFromIdb(initialTask.id);

        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: 'completed',
                statusText: 'Upload complete!',
                progress: 100,
                storageMode: finalStorageMode,
                error: null,
                updatedAt: Date.now(),
              }
            : prev,
        );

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
                  statusText: 'Cleaning up uploaded files...',
                  error: 'Upload cancelled by user.',
                  updatedAt: Date.now(),
                }
              : prev,
          );
          await cleanupOrphanedArtifacts(
            initialTask.repoId,
            initialTask.commitHash,
            Math.max(currentUploaded, initialTask.totalChunks),
          );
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
          await cleanupOrphanedArtifacts(
            initialTask.repoId,
            initialTask.commitHash,
            Math.max(currentUploaded, initialTask.totalChunks),
          );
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
    [cleanupOrphanedArtifacts, updateTask],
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
      preparedArchive,
    }: {
      owner: string;
      repoName: string;
      files: { path: string; file: File }[];
      commitMessage: string;
      preparedArchive?: PreparedUploadArchive;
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
        fileCount: preparedArchive?.validFilesCount ?? files.length,
        totalBytes: preparedArchive?.zipBytes ?? 0,
        totalChunks: preparedArchive?.chunkCount ?? 0,
        uploadedChunks: 0,
        storageMode: preparedArchive ? (preparedArchive.isDirect ? 'direct' : 'merged') : undefined,
        progress: 0,
        status: 'preparing',
        statusText: preparedArchive ? 'Preparing upload...' : 'Analyzing & zipping files...',
        error: null,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      };
      updateTask(baseTask);

      try {
        const archive = preparedArchive ?? (await prepareUploadArchive(files));

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        const { data: repoData, error: repoErr } = await supabase
          .from('repositories')
          .select('id')
          .eq('name', repoName)
          .single();
        if (repoErr || !repoData) {
          throw new Error('Failed to find repository. Make sure it exists in the database.');
        }

        const commitHash = generateCommitHash();
        const readyTask: UploadTask = {
          ...baseTask,
          repoId: repoData.id,
          commitHash,
          fileCount: archive.validFilesCount,
          fileManifest: archive.fileManifest,
          totalBytes: archive.zipBytes,
          totalChunks: archive.chunkCount,
          storageMode: archive.isDirect ? 'direct' : 'merged',
          status: 'uploading',
          statusText: archive.isDirect
            ? `Uploading single archive (${(archive.zipBytes / (1024 * 1024)).toFixed(2)} MB)...`
            : `Uploading chunk 1 / ${archive.chunkCount} (5 MB each)...`,
          updatedAt: Date.now(),
        };

        await saveZipToIdb(tempId, archive.zipData);
        updateTask(readyTask);

        await runChunkedPipeline(readyTask, archive.zipData, 0);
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
      const stale = taskRef.current;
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
      if (stale.repoId && stale.commitHash) {
        void cleanupOrphanedArtifacts(stale.repoId, stale.commitHash, stale.totalChunks);
      }
      void deleteZipFromIdb(stale.id);
    }
  }, [cleanupOrphanedArtifacts, updateTask]);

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

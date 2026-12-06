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
import {
  buildCommitFileIndex,
  saveCommitFileIndex,
  seedCommitFileIndexCache,
  type FileIndexDiffResult,
} from '../lib/fileIndex';
import type { VisibilityMap } from '../hooks/useFileVisibility';
import { removeStoragePrefix, removeStoragePaths } from '../lib/storageCleanup';
import { resolveUploadProvider } from '../lib/storageRouting';
import {
  deleteDriveFiles,
  initDriveCommitUpload,
  initDriveReleaseUpload,
  uploadBytesToDriveSession,
  uploadDriveSmallFile,
} from '../lib/gdriveClient';
import {
  deleteMegaNodes,
  uploadCommitToMega,
  uploadMegaSmallFile,
  uploadReleaseToMega,
} from '../lib/megaClient';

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
  kind?: 'commit' | 'release';
  repoId: string;
  repoName: string;
  owner: string;
  commitMessage: string;
  commitHash: string;
  fileCount: number;
  totalBytes: number;
  totalChunks: number;
  uploadedChunks: number;
  storageMode?: CommitStorageMode;
  /** Per-chunk byte sizes from the proportional plan. Used for chunk cutting during upload. */
  chunkSizes?: number[];
  progress: number;
  status: UploadStatus;
  statusText: string;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface StartReleaseUploadParams {
  repoId: string;
  repoName: string;
  owner: string;
  appName: string;
  version: string;
  releaseNotes: string;
  isPublic: boolean;
  isLatest: boolean;
  file: File;
  supabaseStoragePath: string;
  onSuccess?: () => void;
}

export interface StartFolderUploadParams {
  owner: string;
  repoName: string;
  files: { path: string; file: File }[];
  commitMessage: string;
  preparedArchive?: PreparedUploadArchive;
  indexDiff?: FileIndexDiffResult | null;
  forceFullUpload?: boolean;
  visibilityMap?: VisibilityMap;
}

interface UploadContextValue {
  task: UploadTask | null;
  isActive: boolean;
  canRetry: boolean;
  startFolderUpload: (params: StartFolderUploadParams) => Promise<void>;
  startReleaseUpload: (params: StartReleaseUploadParams) => Promise<void>;
  retryUpload: () => Promise<void>;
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
    throw new Error('Not authenticated â€” please sign in as Admin again.');
  }
  return token;
}

// â”€â”€â”€ IndexedDB helpers for persisting zipData across refresh â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
    const blob = new Blob([data as unknown as BlobPart], { type: 'application/zip' });
    const db = await openUploadDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(blob, taskId);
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
    const res = await new Promise<Blob | Uint8Array | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(taskId);
      req.onsuccess = () => resolve((req.result as Blob | Uint8Array) ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!res) return null;
    if (res instanceof Blob) {
      return new Uint8Array(await res.arrayBuffer());
    }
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

let lastLsWriteAt = 0;
let lastLsStatus: UploadStatus | null = null;

function saveTaskToStorage(task: UploadTask | null) {
  try {
    if (!task) {
      lastLsWriteAt = 0;
      lastLsStatus = null;
      localStorage.removeItem(LS_KEY);
      return;
    }
    const now = Date.now();
    const statusChanged = task.status !== lastLsStatus;
    if (!statusChanged && now - lastLsWriteAt < 500) {
      return;
    }
    lastLsWriteAt = now;
    lastLsStatus = task.status;
    localStorage.setItem(LS_KEY, JSON.stringify(task));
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
  const pendingIndexMetaRef = useRef<
    Map<
      string,
      {
        indexDiff?: FileIndexDiffResult | null;
        forceFullUpload?: boolean;
        visibilityMap?: VisibilityMap;
        files?: { path: string; file: File }[];
      }
    >
  >(new Map());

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
        const prefix = `${repoId}/${commitHash}`;
        await removeStoragePrefix('repo-storage', prefix);
        // Also explicitly sweep expected chunk paths in case listing lags behind a cancelled upload
        const explicitPaths = [
          `${prefix}/source.zip`,
          `${prefix}/manifest.json`,
          `${prefix}/file-index.json`,
          `${prefix}/files.json`,
          `${prefix}/commit-meta.json`,
        ];
        for (let i = 0; i < Math.max(0, chunkCount); i++) {
          explicitPaths.push(`${prefix}/chunks/part-${i}`);
        }
        await removeStoragePaths('repo-storage', explicitPaths);
      } catch (err) {
        console.error('Failed to cleanup orphaned upload artifacts:', err);
      }
    },
    [],
  );

  const runChunkedPipeline = useCallback(
    async (initialTask: UploadTask, initialZipData: Uint8Array, startFromChunk = 0) => {
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      let currentUploaded = startFromChunk;
      // Keep zipData alive throughout; individual chunk slices are created one at a time
      const zipData: Uint8Array = initialZipData;
      let driveCommitFolderId: string | null = null;
      let driveArchiveFileId: string | null = null;
      let driveIndexFileId: string | null = null;
      let usedGoogleDrive = false;
      let megaCommitFolderId: string | null = null;
      let megaArchiveNodeId: string | null = null;
      let megaIndexNodeId: string | null = null;
      let usedMega = false;

      try {
        const anonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;
        const { repoId, commitHash, totalChunks, totalBytes, commitMessage, repoName } = initialTask;
        const isDirectSingleUpload =
          totalBytes <= DIRECT_UPLOAD_THRESHOLD_BYTES && totalChunks === 1;
        let finalStorageMode: CommitStorageMode = isDirectSingleUpload ? 'direct' : 'merged';
        const chosenProvider = resolveUploadProvider(
          isDirectSingleUpload ? 'source_zip' : 'chunk_main_fresh',
        );

        if (chosenProvider === 'mega') {
          usedMega = true;
          const sizeMb = (totalBytes / (1024 * 1024)).toFixed(2);
          updateTask((prev) =>
            prev
              ? {
                ...prev,
                status: 'uploading',
                statusText: `Uploading to MEGA (${sizeMb} MB)...`,
                progress: 15,
                updatedAt: Date.now(),
              }
              : prev,
          );

          const megaRes = await uploadCommitToMega({
            repoId,
            commitHash,
            data: zipData,
            filename: 'source.zip',
            totalSize: totalBytes,
            signal: abortController.signal,
            onProgress: (pct, loaded) => {
              const upMb = (loaded / (1024 * 1024)).toFixed(1);
              updateTask((prev) =>
                prev
                  ? {
                    ...prev,
                    status: 'uploading',
                    statusText: `Uploading to MEGA (${upMb} / ${sizeMb} MB)...`,
                    progress: Math.min(90, 15 + Math.round(pct * 0.75)),
                    updatedAt: Date.now(),
                  }
                  : prev,
              );
            },
          });

          megaCommitFolderId = megaRes.commit_folder_id;
          megaArchiveNodeId = megaRes.file.nodeId;
          finalStorageMode = 'direct';
          currentUploaded = totalChunks;
          updateTask((prev) =>
            prev
              ? {
                ...prev,
                uploadedChunks: totalChunks,
                progress: 92,
                updatedAt: Date.now(),
              }
              : prev,
          );
        } else if (chosenProvider === 'google_drive') {
          usedGoogleDrive = true;
          const sizeMb = (totalBytes / (1024 * 1024)).toFixed(2);
          updateTask((prev) =>
            prev
              ? {
                ...prev,
                status: 'uploading',
                statusText: `Initializing Google Drive upload (${sizeMb} MB)...`,
                progress: 15,
                updatedAt: Date.now(),
              }
              : prev,
          );

          const initRes = await initDriveCommitUpload({
            repoId,
            commitHash,
            filename: 'source.zip',
            totalSize: totalBytes,
            mimeType: 'application/zip',
          });
          driveCommitFolderId = initRes.commit_folder_id;

          const uploadedArchive = await uploadBytesToDriveSession({
            sessionUrl: initRes.session_url,
            data: zipData,
            mimeType: 'application/zip',
            signal: abortController.signal,
            onProgress: (pct, uploadedBytes) => {
              const upMb = (uploadedBytes / (1024 * 1024)).toFixed(1);
              updateTask((prev) =>
                prev
                  ? {
                    ...prev,
                    status: 'uploading',
                    statusText: `Uploading to Google Drive (${upMb} / ${sizeMb} MB)...`,
                    progress: Math.min(90, 15 + Math.round(pct * 0.75)),
                    updatedAt: Date.now(),
                  }
                  : prev,
              );
            },
          });

          driveArchiveFileId = uploadedArchive.id;
          finalStorageMode = isDirectSingleUpload ? 'direct' : 'merged';
          currentUploaded = totalChunks;
          updateTask((prev) =>
            prev
              ? {
                ...prev,
                uploadedChunks: totalChunks,
                progress: 92,
                updatedAt: Date.now(),
              }
              : prev,
          );
        } else if (isDirectSingleUpload) {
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

          // Yield so React paints the uploading state before creating Blob & starting fetch
          await new Promise<void>((r) => setTimeout(r, 0));
          if (abortController.signal.aborted) {
            throw new DOMException('Upload cancelled by user', 'AbortError');
          }

          // Pass zipData directly into Blob (Blob constructor copies bytes without an extra slice() allocation)
          const directBlob = new Blob([zipData as Uint8Array<ArrayBuffer>], {
            type: 'application/zip',
          });
          const res = await fetch(uploadUrl, {
            method: 'POST',
            headers: {
              apikey: anonKey,
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/zip',
              'x-upsert': 'true',
            },
            body: directBlob,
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
          // 1B. Chunked upload (> 40 MB, proportional chunks) with AbortSignal support

          const CHUNK_TIMEOUT_MS = 300_000; // 5 min per chunk attempt (supports up to 45 MB chunks)
          const CHUNK_MAX_RETRIES = 3;
          const CHUNK_RETRY_DELAY_MS = 2_000;

          const uploadChunkWithRetry = async (
            url: string,
            headers: Record<string, string>,
            chunkData: Blob,
            userSignal: AbortSignal,
          ): Promise<void> => {
            let lastErr: Error | null = null;
            for (let attempt = 0; attempt < CHUNK_MAX_RETRIES; attempt++) {
              if (userSignal.aborted) {
                throw new DOMException('Upload cancelled by user', 'AbortError');
              }
              if (attempt > 0) {
                await new Promise<void>((r) => setTimeout(r, CHUNK_RETRY_DELAY_MS));
              }
              try {
                const timeoutSignal = AbortSignal.timeout(CHUNK_TIMEOUT_MS);
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const combined = (AbortSignal as any).any
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  ? (AbortSignal as any).any([userSignal, timeoutSignal])
                  : userSignal;
                const res = await fetch(url, {
                  method: 'POST',
                  headers,
                  body: chunkData as BodyInit,
                  signal: combined,
                });
                if (!res.ok) {
                  const errText = await res.text().catch(() => '');
                  let msg = errText;
                  try {
                    const j = JSON.parse(errText);
                    msg = j.message || j.error || errText;
                  } catch { /* ignore */ }
                  lastErr = new Error(`Chunk upload failed (${res.status}): ${msg}`);
                  continue; // retry
                }
                return; // success
              } catch (err) {
                if (err instanceof DOMException && err.name === 'AbortError' && userSignal.aborted) {
                  throw err;
                }
                lastErr = err instanceof Error ? err : new Error(String(err));
                // retry on timeout or network error
              }
            }
            throw lastErr ?? new Error('Chunk upload failed after retries');
          };

          // Build cumulative byte offsets from proportional chunkSizes plan.
          // Falls back to old fixed CHUNK_SIZE_BYTES if chunkSizes is missing (resume of old tasks).
          const chunkSizesArr = initialTask.chunkSizes ?? [];
          const chunkOffsets: number[] = [];
          const zipTotalBytes = zipData.byteLength;
          let cOff = 0;
          for (let j = 0; j < totalChunks; j++) {
            chunkOffsets.push(cOff);
            cOff += chunkSizesArr[j] ?? CHUNK_SIZE_BYTES;
          }

          const totalMb = (totalBytes / (1024 * 1024)).toFixed(2);

          for (let i = startFromChunk; i < totalChunks; i++) {
            if (abortController.signal.aborted) {
              throw new DOMException('Upload cancelled by user', 'AbortError');
            }

            // Compute byte range for this chunk
            const start = chunkOffsets[i] ?? (i * CHUNK_SIZE_BYTES);
            const end = i < totalChunks - 1
              ? (chunkOffsets[i + 1] ?? (start + CHUNK_SIZE_BYTES))
              : zipTotalBytes;

            const chunkMb = ((end - start) / (1024 * 1024)).toFixed(2);
            const currentPct = Math.round((i / totalChunks) * 85);
            updateTask((prev) =>
              prev
                ? {
                  ...prev,
                  status: 'uploading',
                  statusText: `Uploading chunk ${i + 1} / ${totalChunks} (${chunkMb} MB / ${totalMb} MB · ${currentPct}%)...`,
                  updatedAt: Date.now(),
                }
                : prev,
            );

            const chunkPath = `${repoId}/${commitHash}/chunks/part-${i}`;
            const uploadUrl = `${supabaseUrl}/storage/v1/object/repo-storage/${chunkPath}`;

            // Yield so React paints the updated chunk status before creating chunk Blob
            await new Promise<void>((r) => setTimeout(r, 0));
            if (abortController.signal.aborted) {
              throw new DOMException('Upload cancelled by user', 'AbortError');
            }

            // subarray() is a zero-copy view; Blob constructor internally copies bytes.
            // This avoids a synchronous 25+ MB memcopy on the main thread before each upload.
            const chunkView = zipData.subarray(start, end) as Uint8Array<ArrayBuffer>;
            const chunkBlob = new Blob([chunkView], { type: 'application/octet-stream' });

            const accessToken = await getFreshAccessToken();

            await uploadChunkWithRetry(
              uploadUrl,
              {
                apikey: anonKey,
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/octet-stream',
                'x-upsert': 'true',
              },
              chunkBlob,
              abortController.signal,
            );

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

            // Yield to event loop so browser paints progress & handles Cancel cleanly
            await new Promise<void>((r) => setTimeout(r, 0));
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

        // 3. Build & save File Index (single source of truth), then record commit metadata in DB
        updateTask((prev) =>
          prev
            ? {
              ...prev,
              status: 'committing',
              statusText: 'Saving file index & recording commit...',
              progress: 96,
              storageMode: finalStorageMode,
              updatedAt: Date.now(),
            }
            : prev,
        );

        const indexMeta = pendingIndexMetaRef.current.get(initialTask.id);
        let fileIndexSummary: Record<string, unknown> | null = null;
        let parentCommitHash: string | null = null;
        if (indexMeta && (indexMeta.indexDiff || (indexMeta.files && indexMeta.files.length > 0))) {
          const builtIndex = await buildCommitFileIndex({
            repoId,
            commitHash,
            parentCommitHash: indexMeta.indexDiff?.parentCommitHash ?? null,
            storageMode: finalStorageMode,
            chunkCount: totalChunks,
            diffItems: indexMeta.indexDiff?.items ?? null,
            fallbackFiles: indexMeta.files ?? [],
            visibilityMap: indexMeta.visibilityMap ?? {},
            forceFullUpload: indexMeta.forceFullUpload ?? false,
          });
          if (usedMega && megaCommitFolderId) {
            const uploadedIdx = await uploadMegaSmallFile({
              parentId: megaCommitFolderId,
              name: 'file-index.json',
              content: JSON.stringify(builtIndex),
            });
            megaIndexNodeId = uploadedIdx.nodeId;
          } else if (usedGoogleDrive && driveCommitFolderId) {
            const uploadedIdx = await uploadDriveSmallFile({
              parentId: driveCommitFolderId,
              name: 'file-index.json',
              content: JSON.stringify(builtIndex),
              mimeType: 'application/json',
            });
            driveIndexFileId = uploadedIdx.id;
          } else {
            await saveCommitFileIndex(repoId, commitHash, builtIndex);
          }
          fileIndexSummary = builtIndex.summary as unknown as Record<string, unknown>;
          parentCommitHash = builtIndex.parent_commit_hash ?? null;
          seedCommitFileIndexCache(repoId, commitHash, builtIndex);
        }

        const { error: commitErr } = await supabase.from('commits').insert({
          repo_id: repoId,
          commit_hash: commitHash,
          message: commitMessage,
          archive_size: totalBytes,
          chunk_count: totalChunks,
          storage_mode: finalStorageMode,
          ...(fileIndexSummary ? { file_index_summary: fileIndexSummary } : {}),
          ...(parentCommitHash ? { parent_commit_hash: parentCommitHash } : {}),
          ...(usedMega
            ? {
              storage_provider: 'mega',
              mega_folder_id: megaCommitFolderId,
              mega_archive_node_id: megaArchiveNodeId,
              mega_index_node_id: megaIndexNodeId,
            }
            : usedGoogleDrive
              ? {
                storage_provider: 'google_drive',
                drive_folder_id: driveCommitFolderId,
                drive_archive_file_id: driveArchiveFileId,
                drive_index_file_id: driveIndexFileId,
              }
              : { storage_provider: 'supabase' }),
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
              archive_size: totalBytes,
              chunk_count: totalChunks,
              storage_mode: finalStorageMode,
            });
            if (fallbackErr) {
              const isMissingSizeCol =
                fallbackErr.code === '42703' ||
                fallbackErr.code === 'PGRST204' ||
                /column .* does not exist|schema cache/i.test(fallbackErr.message ?? '');
              if (isMissingSizeCol) {
                const { error: minErr } = await supabase.from('commits').insert({
                  repo_id: repoId,
                  commit_hash: commitHash,
                  message: commitMessage,
                });
                if (minErr) throw minErr;
              } else {
                throw fallbackErr;
              }
            }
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
          if (megaCommitFolderId) {
            await deleteMegaNodes([megaCommitFolderId]).catch(() => undefined);
          }
          if (driveCommitFolderId) {
            await deleteDriveFiles([driveCommitFolderId]).catch(() => undefined);
          }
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
          if (megaCommitFolderId) {
            await deleteMegaNodes([megaCommitFolderId]).catch(() => undefined);
          }
          if (driveCommitFolderId) {
            await deleteDriveFiles([driveCommitFolderId]).catch(() => undefined);
          }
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
        pendingIndexMetaRef.current.delete(initialTask.id);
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
    async (params: StartFolderUploadParams) => {
      const {
        owner,
        repoName,
        files,
        commitMessage,
        preparedArchive,
        indexDiff,
        forceFullUpload,
        visibilityMap,
      } = params;
      if (taskRef.current && isStatusActive(taskRef.current.status)) {
        throw new Error('An upload is already in progress. Cancel or wait for it to finish.');
      }
      lastUploadRef.current = { kind: 'commit', params };
      setHasRetryablePayload(true);

      const tempId = `upload_${Date.now()}`;
      if (indexDiff || files.length > 0) {
        pendingIndexMetaRef.current.set(tempId, {
          indexDiff,
          forceFullUpload,
          visibilityMap,
          files,
        });
      }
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
        chunkSizes: preparedArchive?.chunkSizes,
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
        const archiveFiles =
          !forceFullUpload && indexDiff?.hasPreviousIndex
            ? [...indexDiff.addedFiles, ...indexDiff.modifiedFiles].map((item) => ({
              path: item.path,
              file: item.file,
            }))
            : files;
        const targetProvider = resolveUploadProvider('source_zip');
        const archive =
          preparedArchive ??
          (await prepareUploadArchive(archiveFiles, { provider: targetProvider }));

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
          totalBytes: archive.zipBytes,
          totalChunks: archive.chunkCount,
          chunkSizes: archive.chunkSizes,
          storageMode: archive.isDirect ? 'direct' : 'merged',
          status: 'uploading',
          statusText: archive.isDirect
            ? `Uploading single archive (${(archive.zipBytes / (1024 * 1024)).toFixed(2)} MB)...`
            : `Uploading chunk 1 / ${archive.chunkCount} (~${(archive.chunkSizeBytes / (1024 * 1024)).toFixed(2)} MB each)...`,
          updatedAt: Date.now(),
        };

        updateTask(readyTask);
        // Yield a paint frame so UI updates & Cancel button is responsive before network/IDB work
        await new Promise<void>((resolve) => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => setTimeout(resolve, 0));
          } else {
            setTimeout(resolve, 0);
          }
        });

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        // Only persist small archives (<= 10 MB) to IndexedDB to avoid 30-40 MB Blob IPC stalls on Main Thread
        if (archive.zipBytes <= 10 * 1024 * 1024) {
          void saveZipToIdb(tempId, archive.zipData);
        }

        // Yield another frame so progress bar + status text renders before the pipeline starts
        await new Promise<void>((r) => setTimeout(r, 0));
        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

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

  const lastUploadRef = useRef<
    | { kind: 'commit'; params: StartFolderUploadParams }
    | { kind: 'release'; params: StartReleaseUploadParams }
    | null
  >(null);
  const [hasRetryablePayload, setHasRetryablePayload] = useState(false);

  const startReleaseUpload = useCallback(
    async (params: StartReleaseUploadParams) => {
      const {
        repoId,
        repoName,
        owner,
        appName,
        version,
        releaseNotes,
        isPublic,
        isLatest,
        file,
        supabaseStoragePath,
        onSuccess,
      } = params;
      if (taskRef.current && isStatusActive(taskRef.current.status)) {
        throw new Error('An upload is already in progress. Cancel or wait for it to finish.');
      }
      lastUploadRef.current = { kind: 'release', params };
      setHasRetryablePayload(true);

      const tempId = `release_${Date.now()}`;
      const cleanVersion = version.trim();
      const safeName = file.name.replace(/\s+/g, '_');
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      const baseTask: UploadTask = {
        id: tempId,
        kind: 'release',
        repoId,
        repoName,
        owner,
        commitMessage: `Release v${cleanVersion} (${safeName})`,
        commitHash: cleanVersion,
        fileCount: 1,
        totalBytes: file.size,
        totalChunks: 1,
        uploadedChunks: 0,
        storageMode: 'direct',
        progress: 10,
        status: 'uploading',
        statusText: `Uploading release v${cleanVersion}...`,
        error: null,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      };
      updateTask(baseTask);

      let driveFileId: string | null = null;
      let megaNodeId: string | null = null;

      try {
        const releaseProvider = resolveUploadProvider('releases');
        let publicUrl = '';

        if (releaseProvider === 'mega') {
          const megaRes = await uploadReleaseToMega({
            repoId,
            version: cleanVersion,
            filename: safeName,
            file,
            onProgress: (pct) => {
              updateTask((prev) =>
                prev
                  ? {
                      ...prev,
                      progress: Math.min(85, 10 + Math.round(pct * 0.75)),
                      statusText: `Uploading to MEGA (${pct}%)...`,
                      updatedAt: Date.now(),
                    }
                  : prev,
              );
            },
          });
          megaNodeId = megaRes.file.nodeId;
          publicUrl = `${supabaseUrl}/functions/v1/latest-version?repo_id=${encodeURIComponent(
            repoId,
          )}&action=download`;
        } else if (releaseProvider === 'google_drive') {
          const initRes = await initDriveReleaseUpload({
            repoId,
            version: cleanVersion,
            filename: safeName,
            totalSize: file.size,
            mimeType: file.type || 'application/octet-stream',
          });
          const uploadedDrive = await uploadBytesToDriveSession({
            sessionUrl: initRes.session_url,
            data: file,
            mimeType: file.type || 'application/octet-stream',
            signal: abortController.signal,
            onProgress: (pct) => {
              updateTask((prev) =>
                prev
                  ? {
                      ...prev,
                      progress: Math.min(85, 10 + Math.round(pct * 0.75)),
                      statusText: `Uploading to Drive (${pct}%)...`,
                      updatedAt: Date.now(),
                    }
                  : prev,
              );
            },
          });
          driveFileId = uploadedDrive.id;
          publicUrl = `${supabaseUrl}/functions/v1/latest-version?repo_id=${encodeURIComponent(
            repoId,
          )}&action=download`;
        } else {
          const token = await getFreshAccessToken();
          const anonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;
          await new Promise<void>((resolve, reject) => {
            const req = new XMLHttpRequest();
            req.open('POST', `${supabaseUrl}/storage/v1/object/updates/${supabaseStoragePath}`);
            req.setRequestHeader('apikey', anonKey);
            req.setRequestHeader('Authorization', `Bearer ${token}`);
            req.setRequestHeader('x-upsert', 'true');
            const onAbort = () => {
              req.abort();
              reject(new DOMException('Upload cancelled by user', 'AbortError'));
            };
            if (abortController.signal.aborted) {
              onAbort();
              return;
            }
            abortController.signal.addEventListener('abort', onAbort, { once: true });
            req.upload.onprogress = (ev) => {
              if (ev.lengthComputable && ev.total > 0) {
                const pct = Math.round((ev.loaded / ev.total) * 100);
                updateTask((prev) =>
                  prev
                    ? {
                        ...prev,
                        progress: Math.min(85, 10 + Math.round(pct * 0.75)),
                        statusText: `Uploading release (${pct}%)...`,
                        updatedAt: Date.now(),
                      }
                    : prev,
                );
              }
            };
            req.onload = () => {
              abortController.signal.removeEventListener('abort', onAbort);
              if (req.status >= 200 && req.status < 300) resolve();
              else reject(new Error(`Storage upload failed (${req.status}): ${req.responseText}`));
            };
            req.onerror = () => {
              abortController.signal.removeEventListener('abort', onAbort);
              reject(new Error('Network error during release upload'));
            };
            req.send(file);
          });

          const { data: urlData } = supabase.storage.from('updates').getPublicUrl(supabaseStoragePath);
          publicUrl = urlData.publicUrl;
        }

        if (abortController.signal.aborted) {
          throw new DOMException('Upload cancelled by user', 'AbortError');
        }

        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: 'committing',
                statusText: 'Saving release metadata...',
                progress: 92,
                updatedAt: Date.now(),
              }
            : prev,
        );

        const { data: inserted, error: dbError } = await supabase
          .from('releases')
          .insert({
            app_name: appName.trim(),
            version: cleanVersion,
            filename: safeName,
            size: file.size,
            public_url: publicUrl,
            release_notes: releaseNotes.trim() || null,
            is_public: isPublic,
            is_latest: false,
            repository_id: repoId,
            storage_provider: releaseProvider,
            ...(driveFileId ? { drive_file_id: driveFileId } : {}),
            ...(megaNodeId ? { mega_node_id: megaNodeId } : {}),
          })
          .select('id')
          .single();

        if (dbError) {
          if (megaNodeId) await deleteMegaNodes([megaNodeId]).catch(() => undefined);
          if (driveFileId) await deleteDriveFiles([driveFileId]).catch(() => undefined);
          throw dbError;
        }

        if ((releaseProvider === 'google_drive' || releaseProvider === 'mega') && inserted?.id) {
          const finalProxyUrl = `${supabaseUrl}/functions/v1/latest-version?repo_id=${encodeURIComponent(
            repoId,
          )}&action=download&release_id=${encodeURIComponent(inserted.id)}`;
          await supabase.from('releases').update({ public_url: finalProxyUrl }).eq('id', inserted.id);
        }

        if (isLatest && inserted?.id) {
          const { error: latestErr } = await supabase.rpc('set_latest_release_for_repo', {
            target_release_id: inserted.id,
            target_repo_id: repoId,
          });
          if (latestErr) throw latestErr;
        }

        updateTask((prev) =>
          prev
            ? {
                ...prev,
                uploadedChunks: 1,
                progress: 100,
                status: 'completed',
                statusText: `Release v${cleanVersion} uploaded!`,
                updatedAt: Date.now(),
              }
            : prev,
        );

        window.dispatchEvent(
          new CustomEvent('ap-cloud:release-uploaded', {
            detail: { repoId, version: cleanVersion },
          }),
        );
        onSuccess?.();
        abortControllerRef.current = null;
      } catch (err: unknown) {
        const isAbort =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.message === 'Upload cancelled by user');
        const msg = err instanceof Error ? err.message : 'Release upload failed.';
        if (megaNodeId) await deleteMegaNodes([megaNodeId]).catch(() => undefined);
        if (driveFileId) await deleteDriveFiles([driveFileId]).catch(() => undefined);
        updateTask((prev) =>
          prev
            ? {
                ...prev,
                status: isAbort ? 'cancelled' : 'error',
                statusText: isAbort ? 'Upload cancelled.' : 'Release upload failed',
                error: isAbort ? 'Upload cancelled by user.' : msg,
                updatedAt: Date.now(),
              }
            : prev,
        );
        abortControllerRef.current = null;
        if (!isAbort) throw err;
      }
    },
    [updateTask],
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
    lastUploadRef.current = null;
    setHasRetryablePayload(false);
    updateTask(null);
  }, [updateTask]);

  const retryUpload = useCallback(async () => {
    if (taskRef.current && isStatusActive(taskRef.current.status)) return;
    const last = lastUploadRef.current;
    if (!last) return;

    if (taskRef.current) {
      void deleteZipFromIdb(taskRef.current.id);
    }
    taskRef.current = null;
    updateTask(null);

    if (last.kind === 'commit') {
      await startFolderUpload(last.params);
    } else {
      await startReleaseUpload(last.params);
    }
  }, [startFolderUpload, startReleaseUpload, updateTask]);

  const isActive = !!task && isStatusActive(task.status);
  const canRetry =
    hasRetryablePayload && !!task && (task.status === 'error' || task.status === 'cancelled');

  useEffect(() => {
    if (!isActive) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isActive]);

  return (
    <UploadContext.Provider
      value={{
        task,
        isActive,
        canRetry,
        startFolderUpload,
        startReleaseUpload,
        retryUpload,
        cancelUpload,
        dismissTask,
      }}
    >
      {children}
    </UploadContext.Provider>
  );
};

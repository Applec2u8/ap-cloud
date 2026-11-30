import { zip as fflateZip, unzip as fflateUnzip } from 'fflate';

export interface WorkerExtractedFile {
  path: string;
  size: number;
  content: Uint8Array;
}

export interface WorkerZipProgress {
  processedFiles: number;
  totalFiles: number;
  processedBytes: number;
  totalBytes: number;
  compressedBytes: number;
}

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  onProgress?: (p: WorkerZipProgress) => void;
  cleanup?: () => void;
}

let workerInstance: Worker | null = null;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!workerInstance) {
    workerInstance = new Worker(
      new URL('../workers/archiveWorker.ts', import.meta.url),
      { type: 'module' },
    );
    workerInstance.onmessage = (ev: MessageEvent) => {
      const data = ev.data as {
        id: number;
        type?: string;
        ok?: boolean;
        cancelled?: boolean;
        error?: string;
        zipBuffer?: ArrayBuffer;
        rawBytes?: number;
        files?: { path: string; size: number; buffer: ArrayBuffer }[];
        processedFiles?: number;
        totalFiles?: number;
        processedBytes?: number;
        totalBytes?: number;
        compressedBytes?: number;
      };
      const job = pendingJobs.get(data.id);
      if (!job) return;

      if (data.type === 'zip-progress') {
        job.onProgress?.({
          processedFiles: data.processedFiles ?? 0,
          totalFiles: data.totalFiles ?? 0,
          processedBytes: data.processedBytes ?? 0,
          totalBytes: data.totalBytes ?? 0,
          compressedBytes: data.compressedBytes ?? 0,
        });
        return;
      }

      pendingJobs.delete(data.id);
      job.cleanup?.();
      if (!data.ok) {
        if (data.cancelled) {
          job.reject(new DOMException(data.error || 'Archive preparation cancelled.', 'AbortError'));
        } else {
          job.reject(new Error(data.error || 'Archive worker failed'));
        }
        return;
      }
      job.resolve(data);
    };
    workerInstance.onerror = (ev) => {
      const err = new Error(ev.message || 'Archive worker crashed');
      for (const [, job] of pendingJobs) {
        job.cleanup?.();
        job.reject(err);
      }
      pendingJobs.clear();
      workerInstance?.terminate();
      workerInstance = null;
    };
  }
  return workerInstance;
}

function runWorkerRequest<T>(
  buildPayload: (id: number) => { message: unknown; transfer?: Transferable[] },
  options?: {
    onProgress?: (p: WorkerZipProgress) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<T> {
  const worker = getWorker();
  if (!worker) {
    return Promise.reject(new Error('Web Worker not available'));
  }
  if (options?.signal?.aborted) {
    return Promise.reject(new DOMException('Archive preparation cancelled.', 'AbortError'));
  }

  const id = nextJobId++;
  const timeoutMs = options?.timeoutMs ?? 300_000;

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          pendingJobs.delete(id);
          cleanup();
          // Terminate stalled worker so next attempt starts fresh
          workerInstance?.terminate();
          workerInstance = null;
          reject(new Error(`Archive processing timed out after ${Math.round(timeoutMs / 1000)}s.`));
        }, timeoutMs)
      : null;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      pendingJobs.delete(id);
      cleanup();
      try {
        workerInstance?.postMessage({ id, type: 'cancel' });
      } catch {
        // ignore
      }
      reject(new DOMException('Archive preparation cancelled.', 'AbortError'));
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
    };

    options?.signal?.addEventListener('abort', onAbort, { once: true });

    pendingJobs.set(id, {
      resolve: (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val as T);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
      onProgress: options?.onProgress,
      cleanup,
    });

    const { message, transfer } = buildPayload(id);
    if (transfer && transfer.length > 0) {
      worker.postMessage(message, transfer);
    } else {
      worker.postMessage(message);
    }
  });
}

/**
 * Compresses filtered files into a ZIP archive inside a dedicated Web Worker
 * with real-time progress, AbortSignal cancellation, and timeout protection.
 */
export async function zipFilesInWorker(
  entries: { path: string; file: File }[],
  options?: {
    onProgress?: (p: WorkerZipProgress) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{ zipData: Uint8Array; rawBytes: number }> {
  if (typeof Worker !== 'undefined') {
    const res = await runWorkerRequest<{ zipBuffer: ArrayBuffer; rawBytes: number }>(
      (id) => ({ message: { id, type: 'zip-files', entries } }),
      options,
    );
    return {
      zipData: new Uint8Array(res.zipBuffer),
      rawBytes: res.rawBytes,
    };
  }

  // Fallback for environments without Web Workers
  let rawBytes = 0;
  let totalBytes = 0;
  for (const f of entries) totalBytes += f.file.size;

  const zipInput: Record<string, Uint8Array> = {};
  for (let i = 0; i < entries.length; i++) {
    if (options?.signal?.aborted) {
      throw new DOMException('Archive preparation cancelled.', 'AbortError');
    }
    const f = entries[i];
    const buf = await f.file.arrayBuffer();
    zipInput[f.path] = new Uint8Array(buf);
    rawBytes += f.file.size;
    options?.onProgress?.({
      processedFiles: i + 1,
      totalFiles: entries.length,
      processedBytes: rawBytes,
      totalBytes,
      compressedBytes: rawBytes,
    });
    await new Promise<void>((r) => setTimeout(r, 0));
  }
  const zipData = await new Promise<Uint8Array>((resolve, reject) => {
    fflateZip(zipInput, { level: 1 }, (err, data) => (err ? reject(err) : resolve(data)));
  });
  return { zipData, rawBytes };
}

/**
 * Extracts a ZIP archive inside a dedicated Web Worker with zero-copy ArrayBuffer
 * transfers so opening large repositories never freezes the browser UI.
 */
export async function unzipBytesInWorker(
  uint8: Uint8Array,
  transferInput = true,
): Promise<WorkerExtractedFile[]> {
  if (typeof Worker !== 'undefined') {
    const isStandaloneBuffer =
      transferInput &&
      uint8.byteOffset === 0 &&
      uint8.byteLength === uint8.buffer.byteLength &&
      uint8.buffer instanceof ArrayBuffer;

    const zipBuffer = isStandaloneBuffer
      ? uint8.buffer
      : (uint8.slice().buffer as ArrayBuffer);

    const res = await runWorkerRequest<{
      files: { path: string; size: number; buffer: ArrayBuffer }[];
    }>(
      (id) => ({
        message: { id, type: 'unzip-bytes', zipBuffer },
        transfer: [zipBuffer],
      }),
      { timeoutMs: 120_000 },
    );

    return res.files.map((f) => ({
      path: f.path,
      size: f.size,
      content: new Uint8Array(f.buffer),
    }));
  }

  // Fallback for environments without Web Workers
  return new Promise<WorkerExtractedFile[]>((resolve, reject) => {
    fflateUnzip(uint8, (err, unzipped) => {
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

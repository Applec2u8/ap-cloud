import { Zip, ZipDeflate, unzipSync } from 'fflate';

interface ZipFilesRequest {
  id: number;
  type: 'zip-files';
  entries: { path: string; file: File }[];
}

interface UnzipBytesRequest {
  id: number;
  type: 'unzip-bytes';
  zipBuffer: ArrayBuffer;
}

interface CancelRequest {
  id: number;
  type: 'cancel';
}

type WorkerRequest = ZipFilesRequest | UnzipBytesRequest | CancelRequest;

interface WorkerScope {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
}

const workerScope = globalThis as unknown as WorkerScope;
const cancelledJobIds = new Set<number>();

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function handleZipFiles(req: ZipFilesRequest): Promise<void> {
  const { id, entries } = req;
  const chunks: Uint8Array[] = [];
  let compressedBytes = 0;
  let streamError: Error | null = null;

  const zipStream = new Zip((err, chunk) => {
    if (err) {
      streamError = err instanceof Error ? err : new Error(String(err));
      return;
    }
    if (chunk && chunk.byteLength > 0) {
      chunks.push(chunk);
      compressedBytes += chunk.byteLength;
    }
  });

  let totalBytes = 0;
  for (let i = 0; i < entries.length; i++) {
    totalBytes += entries[i].file.size;
  }

  let processedBytes = 0;
  let lastProgressAt = 0;
  let lastYieldAt = Date.now();

  // Read and compress one file at a time to avoid multi-hundred-MB RAM spikes
  for (let i = 0; i < entries.length; i++) {
    if (cancelledJobIds.has(id)) {
      cancelledJobIds.delete(id);
      workerScope.postMessage({ id, ok: false, cancelled: true, error: 'Archive preparation cancelled.' });
      return;
    }

    const item = entries[i];
    const buf = await item.file.arrayBuffer();
    const bytes = new Uint8Array(buf);

    if (cancelledJobIds.has(id)) {
      cancelledJobIds.delete(id);
      workerScope.postMessage({ id, ok: false, cancelled: true, error: 'Archive preparation cancelled.' });
      return;
    }

    const entry = new ZipDeflate(item.path, { level: 1 });
    zipStream.add(entry);
    entry.push(bytes, true);
    if (streamError) throw streamError;

    processedBytes += item.file.size;

    const now = Date.now();
    if (i === entries.length - 1 || now - lastProgressAt >= 80) {
      lastProgressAt = now;
      workerScope.postMessage({
        id,
        type: 'zip-progress',
        processedFiles: i + 1,
        totalFiles: entries.length,
        processedBytes,
        totalBytes,
        compressedBytes,
      });
    }

    // Yield periodically (~every 16ms) so cancel messages are handled without 4ms/file timer penalty
    if (now - lastYieldAt >= 16) {
      lastYieldAt = now;
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }

  zipStream.end();
  if (streamError) throw streamError;

  const zipData = concatChunks(chunks, compressedBytes);
  chunks.length = 0;
  const zipBuffer = zipData.buffer as ArrayBuffer;
  workerScope.postMessage(
    { id, ok: true, zipBuffer, rawBytes: processedBytes },
    [zipBuffer],
  );
}

function handleUnzipBytes(req: UnzipBytesRequest): void {
  const bytes = new Uint8Array(req.zipBuffer);
  // Validate ZIP magic bytes: PK\x03\x04 (local file header signature)
  if (
    bytes.byteLength < 4 ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x4b ||
    bytes[2] !== 0x03 ||
    bytes[3] !== 0x04
  ) {
    workerScope.postMessage({
      id: req.id,
      ok: false,
      error: `invalid zip data (${bytes.byteLength} bytes, bad magic bytes)`,
    });
    return;
  }
  const unzipped = unzipSync(bytes);
  const files: { path: string; size: number; buffer: ArrayBuffer }[] = [];
  const transfers: Transferable[] = [];
  const seenBuffers = new Set<ArrayBuffer>();

  for (const [path, content] of Object.entries(unzipped)) {
    if (path.endsWith('/')) continue;
    let buffer: ArrayBuffer;
    if (
      content.byteOffset === 0 &&
      content.byteLength === content.buffer.byteLength &&
      content.buffer instanceof ArrayBuffer &&
      !seenBuffers.has(content.buffer)
    ) {
      buffer = content.buffer;
    } else {
      buffer = content.slice().buffer as ArrayBuffer;
    }
    seenBuffers.add(buffer);
    transfers.push(buffer);
    files.push({ path, size: content.byteLength, buffer });
  }

  workerScope.postMessage({ id: req.id, ok: true, files }, transfers);
}

workerScope.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  if (req.type === 'cancel') {
    cancelledJobIds.add(req.id);
    return;
  }
  void (async () => {
    try {
      if (req.type === 'zip-files') {
        await handleZipFiles(req);
      } else if (req.type === 'unzip-bytes') {
        handleUnzipBytes(req);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({ id: req.id, ok: false, error: message });
    }
  })();
};

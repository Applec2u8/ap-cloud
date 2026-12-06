import { supabase } from '../supabaseClient';

export interface ArchiveProgress {
  phase: 'downloading' | 'extracting';
  percent: number;
  detail: string;
}

interface ChunkManifest {
  version: number;
  chunked: boolean;
  totalChunks: number;
  totalSize?: number | null;
  chunkPattern?: string;
}

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/**
 * Streams a signed URL with real-time byte progress.
 */
async function fetchWithProgress(
  url: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (!res.body || !contentLength) {
    const buf = new Uint8Array(await res.arrayBuffer());
    onProgress?.(buf.byteLength, buf.byteLength);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalReceived = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    chunks.push(value);
    totalReceived += value.byteLength;
    onProgress?.(totalReceived, contentLength > 0 ? contentLength : totalReceived);
  }

  // Concatenate all received chunks into a single Uint8Array
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(totalReceived);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export interface DownloadArchiveOptions {
  onProgress?: (p: ArchiveProgress) => void;
  storageMode?: string | null;
}

/**
 * Downloads a commit archive from `repo-storage`:
 *  1. Unless `storageMode === 'chunked'`, tries `<repoId>/<commitHash>/source.zip`
 *     via Signed URL streaming with fallback to `supabase.storage.download()`.
 *  2. Checks `<repoId>/<commitHash>/manifest.json` and downloads 5 MB chunks in parallel batches of 4.
 */
export async function downloadRepoArchiveBytes(
  repoId: string,
  commitHash: string,
  onProgressOrOptions?: ((p: ArchiveProgress) => void) | DownloadArchiveOptions,
): Promise<Uint8Array> {
  const onProgress =
    typeof onProgressOrOptions === 'function'
      ? onProgressOrOptions
      : onProgressOrOptions?.onProgress;
  const storageMode =
    typeof onProgressOrOptions === 'object' && onProgressOrOptions !== null
      ? onProgressOrOptions.storageMode
      : undefined;

  const zipPath = `${repoId}/${commitHash}/source.zip`;
  let lastError = 'Unknown error';

  if (storageMode !== 'chunked') {
    // 1. Try Signed URL streaming for source.zip (fastest + real-time progress + avoids CORS preflight)
    try {
      const { data: signedData, error: signErr } = await supabase.storage
        .from('repo-storage')
        .createSignedUrl(zipPath, 180);

      if (!signErr && signedData?.signedUrl) {
        onProgress?.({
          phase: 'downloading',
          percent: 5,
          detail: 'Connecting to storage...',
        });

        const bytes = await fetchWithProgress(signedData.signedUrl, (loaded, total) => {
          const pct = total > 0 ? Math.min(95, Math.round((loaded / total) * 95)) : 50;
          onProgress?.({
            phase: 'downloading',
            percent: pct,
            detail:
              total > 0
                ? `Downloading archive... ${formatMb(loaded)} / ${formatMb(total)} MB (${pct}%)`
                : `Downloading archive... ${formatMb(loaded)} MB`,
          });
        });
        return bytes;
      }
      if (signErr) lastError = signErr.message;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    // 2. Fallback: standard authenticated download for source.zip (in case signed URL was blocked)
    try {
      onProgress?.({
        phase: 'downloading',
        percent: 15,
        detail: 'Downloading archive...',
      });
      const { data, error } = await supabase.storage.from('repo-storage').download(zipPath);
      if (!error && data) {
        return new Uint8Array(await data.arrayBuffer());
      }
      if (error) lastError = error.message;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  // 3. Fallback: check for chunked manifest.json (>50 MB archives on Free Plan)
  const manifestPath = `${repoId}/${commitHash}/manifest.json`;
  const { data: manifestBlob, error: manifestErr } = await supabase.storage
    .from('repo-storage')
    .download(manifestPath);

  if (!manifestErr && manifestBlob) {
    const manifest = JSON.parse(await manifestBlob.text()) as ChunkManifest;
    if (manifest?.chunked && manifest.totalChunks > 0) {
      const totalChunks = manifest.totalChunks;
      const chunkBuffers: Uint8Array[] = new Array(totalChunks);
      let completedChunks = 0;
      let totalLength = 0;

      // Download in parallel batches of 4
      const CONCURRENCY = 4;
      for (let start = 0; start < totalChunks; start += CONCURRENCY) {
        const batchIndices = Array.from(
          { length: Math.min(CONCURRENCY, totalChunks - start) },
          (_, k) => start + k,
        );

        await Promise.all(
          batchIndices.map(async (idx) => {
            const chunkPath = `${repoId}/${commitHash}/chunks/part-${idx}`;
            const { data: signedChunk } = await supabase.storage
              .from('repo-storage')
              .createSignedUrl(chunkPath, 180);

            let bytes: Uint8Array;
            if (signedChunk?.signedUrl) {
              bytes = await fetchWithProgress(signedChunk.signedUrl);
            } else {
              const { data: cBlob, error: cErr } = await supabase.storage
                .from('repo-storage')
                .download(chunkPath);
              if (cErr || !cBlob) {
                throw new Error(`Missing chunk ${idx}: ${cErr?.message ?? 'no data'}`);
              }
              bytes = new Uint8Array(await cBlob.arrayBuffer());
            }

            chunkBuffers[idx] = bytes;
            totalLength += bytes.byteLength;
            completedChunks++;
            const pct = Math.round((completedChunks / totalChunks) * 90);
            onProgress?.({
              phase: 'downloading',
              percent: pct,
              detail: `Downloading parts ${completedChunks} / ${totalChunks} (${formatMb(totalLength)} MB)...`,
            });
          }),
        );
      }

      const merged = new Uint8Array(totalLength);
      let offset = 0;
      for (const buf of chunkBuffers) {
        merged.set(buf, offset);
        offset += buf.byteLength;
      }
      return merged;
    }
  }

  throw new Error(`Could not download zip: ${lastError}`);
}

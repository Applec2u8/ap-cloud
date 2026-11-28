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
  const res = await fetch(url, { cache: 'no-store' });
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
  const result = new Uint8Array(contentLength);
  let offset = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    // Guard in case server sends more than Content-Length
    if (offset + value.byteLength <= result.byteLength) {
      result.set(value, offset);
      offset += value.byteLength;
    } else {
      const grown = new Uint8Array(offset + value.byteLength);
      grown.set(result.subarray(0, offset));
      grown.set(value, offset);
      return grown;
    }
    onProgress?.(offset, contentLength);
  }

  return offset === contentLength ? result : result.subarray(0, offset);
}

/**
 * Downloads a commit archive from `repo-storage`:
 *  1. Tries `<repoId>/<commitHash>/source.zip` via Signed URL streaming (gives real-time MB progress)
 *     with fallback to `supabase.storage.download()`.
 *  2. If `source.zip` is missing (404), checks `<repoId>/<commitHash>/manifest.json`
 *     and downloads the 5 MB chunks in parallel batches of 4.
 */
export async function downloadRepoArchiveBytes(
  repoId: string,
  commitHash: string,
  onProgress?: (p: ArchiveProgress) => void,
): Promise<Uint8Array> {
  const zipPath = `${repoId}/${commitHash}/source.zip`;
  let lastError = 'Unknown error';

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

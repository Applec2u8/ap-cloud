import { supabase, supabaseUrl } from '../supabaseClient';
import { createMegaEncryptor, getMegaChunkRanges } from './megaCrypto';

const ANON_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;

export interface MegaStatusResult {
  mega_configured: boolean;
}

export interface MegaUploadedNode {
  nodeId: string;
  name: string;
  size: number;
  directory: boolean;
}

async function getOptionalAccessToken(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token ?? null;
  } catch {
    return null;
  }
}

async function requireAccessToken(): Promise<string> {
  const token = await getOptionalAccessToken();
  if (!token) throw new Error('Not authenticated — please sign in again.');
  return token;
}

export async function fetchMegaStatus(): Promise<MegaStatusResult | null> {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/mega-storage?action=status`, {
      headers: { apikey: ANON_KEY },
    });
    if (!res.ok) return null;
    return (await res.json()) as MegaStatusResult;
  } catch {
    return null;
  }
}

function uploadWithXhrOnce(options: {
  url: string;
  token: string;
  blob: Blob;
  headers: Record<string, string>;
  onProgress?: (percent: number, loaded: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<{ status: number; body: string }> {
  const { url, token, blob, headers, onProgress, signal } = options;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.timeout = 15 * 60 * 1000;
    xhr.setRequestHeader('apikey', ANON_KEY);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    for (const [k, v] of Object.entries(headers)) {
      xhr.setRequestHeader(k, v);
    }

    const onAbort = () => {
      xhr.abort();
      reject(new DOMException('Upload cancelled by user', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.round((ev.loaded / ev.total) * 100), ev.loaded, ev.total);
      }
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ status: xhr.status, body: xhr.responseText });
    };

    xhr.ontimeout = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('MEGA upload timed out while waiting for server response'));
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Network error during MEGA upload'));
    };

    xhr.send(blob);
  });
}

async function uploadWithXhr(options: {
  url: string;
  token: string;
  data: Uint8Array | Blob;
  headers: Record<string, string>;
  onProgress?: (percent: number, loaded: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const { url, token, data, headers, onProgress, signal } = options;
  const blob =
    data instanceof Blob
      ? data
      : new Blob([data as unknown as BlobPart], { type: 'application/octet-stream' });

  const maxAttempts = 2;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await uploadWithXhrOnce({ url, token, blob, headers, onProgress, signal });
      if (res.status >= 200 && res.status < 300) {
        return res.body;
      }
      const isTransientGateway = res.status === 502 || res.status === 503 || res.status === 504;
      const err = new Error(res.body || `MEGA upload failed (${res.status})`);
      if (!isTransientGateway || attempt === maxAttempts) {
        throw err;
      }
      lastError = err;
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isNetworkOrTimeout = /network error|timed out/i.test(msg);
      if (!isNetworkOrTimeout || attempt === maxAttempts) {
        throw err instanceof Error ? err : new Error(msg);
      }
      lastError = err instanceof Error ? err : new Error(msg);
    }

    if (signal?.aborted) {
      throw new DOMException('Upload cancelled by user', 'AbortError');
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  throw lastError ?? new Error('MEGA upload failed');
}

const MEGA_EDGE_UPLOAD_LIMIT_BYTES = 20 * 1024 * 1024; // <= 20 MB via Edge Function; > 20 MB direct browser -> MEGA

function uploadChunkDirectToMegaUrl(options: {
  url: string;
  data: Uint8Array;
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const { url, data, onProgress, signal } = options;
  // Omit Blob `type` so XHR does not attach `Content-Type: application/octet-stream`,
  // avoiding a CORS preflight that userstorage.mega.co.nz rejects.
  const blob = new Blob([data as unknown as BlobPart]);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.timeout = 10 * 60 * 1000;

    const onAbort = () => {
      xhr.abort();
      reject(new DOMException('Upload cancelled by user', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        onProgress?.(ev.loaded, ev.total);
      }
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.responseText);
      } else {
        reject(new Error(xhr.responseText || `MEGA direct upload failed (${xhr.status})`));
      }
    };

    xhr.ontimeout = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('MEGA direct upload timed out'));
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Network error during direct MEGA upload'));
    };

    xhr.send(blob);
  });
}

async function uploadDirectBrowserToMega(params: {
  kind: 'commit' | 'release';
  repoId: string;
  commitHash?: string;
  version?: string;
  filename: string;
  data: Uint8Array | Blob;
  totalSize: number;
  token: string;
  onProgress?: (percent: number, loaded: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<{ repo_folder_id: string; target_folder_id: string; file: MegaUploadedNode }> {
  const {
    kind, repoId, commitHash, version, filename,
    data, totalSize, token, onProgress, signal,
  } = params;

  const initRes = await fetch(`${supabaseUrl}/functions/v1/mega-storage?action=init-upload`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    signal,
    body: JSON.stringify({
      kind,
      repo_id: repoId,
      commit_hash: commitHash,
      version,
      total_size: totalSize,
    }),
  });

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    throw new Error(errText || `MEGA init-upload failed (${initRes.status})`);
  }

  const initData = (await initRes.json()) as {
    upload_url: string;
    repo_folder_id: string;
    target_folder_id: string;
  };
  const safeUploadUrl = initData.upload_url.replace(/^http:\/\//i, 'https://');

  const blob =
    data instanceof Blob
      ? data
      : new Blob([data as unknown as BlobPart], { type: 'application/octet-stream' });

  const ranges = getMegaChunkRanges(blob.size);
  const encryptor = await createMegaEncryptor(ranges.length);
  let completionHandle = '';

  try {
    for (let i = 0; i < ranges.length; i++) {
      if (signal?.aborted) {
        throw new DOMException('Upload cancelled by user', 'AbortError');
      }
      const { start, end } = ranges[i];
      const plainBuf = new Uint8Array(await blob.slice(start, end).arrayBuffer());
      const encryptedChunk = await encryptor.encryptChunk(i, start, plainBuf);

      const chunkUrl = `${safeUploadUrl}/${start}`;
      const resText = await uploadChunkDirectToMegaUrl({
        url: chunkUrl,
        data: encryptedChunk,
        signal,
        onProgress: (loaded) => {
          const overallLoaded = Math.min(totalSize, start + loaded);
          const overallPct = Math.min(96, Math.round((overallLoaded / Math.max(1, totalSize)) * 96));
          onProgress?.(overallPct, overallLoaded, totalSize);
        },
      });

      if (resText && resText.trim()) {
        completionHandle = resText.trim();
      }
    }

    if (!completionHandle) {
      throw new Error('MEGA did not return a completion handle after uploading chunks');
    }

    const keys = await encryptor.finalizeKeys();
    const completeRes = await fetch(`${supabaseUrl}/functions/v1/mega-storage?action=complete-upload`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      signal,
      body: JSON.stringify({
        target_folder_id: initData.target_folder_id,
        filename,
        completion_handle: completionHandle,
        aes_key_b64: keys.aesKeyB64,
        obfuscated_key_b64: keys.obfuscatedKeyB64,
        total_size: totalSize,
      }),
    });

    if (!completeRes.ok) {
      const errText = await completeRes.text().catch(() => '');
      throw new Error(errText || `MEGA complete-upload failed (${completeRes.status})`);
    }

    const completeData = (await completeRes.json()) as { file: MegaUploadedNode };
    onProgress?.(100, totalSize, totalSize);

    return {
      repo_folder_id: initData.repo_folder_id,
      target_folder_id: initData.target_folder_id,
      file: completeData.file,
    };
  } catch (err) {
    // Clean up empty MEGA commit/release folder if aborted or failed
    if (initData.target_folder_id) {
      await deleteMegaNodes([initData.target_folder_id]).catch(() => undefined);
    }
    throw err;
  }
}

export async function uploadCommitToMega(params: {
  repoId: string;
  commitHash: string;
  data: Uint8Array | Blob;
  filename?: string;
  totalSize: number;
  onProgress?: (percent: number, loaded: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<{ repo_folder_id: string; commit_folder_id: string; file: MegaUploadedNode }> {
  const token = await requireAccessToken();
  const filename = params.filename ?? 'source.zip';

  if (params.totalSize > MEGA_EDGE_UPLOAD_LIMIT_BYTES) {
    const directRes = await uploadDirectBrowserToMega({
      kind: 'commit',
      repoId: params.repoId,
      commitHash: params.commitHash,
      filename,
      data: params.data,
      totalSize: params.totalSize,
      token,
      onProgress: params.onProgress,
      signal: params.signal,
    });
    return {
      repo_folder_id: directRes.repo_folder_id,
      commit_folder_id: directRes.target_folder_id,
      file: directRes.file,
    };
  }

  const url = `${supabaseUrl}/functions/v1/mega-storage?action=upload-commit&repo_id=${encodeURIComponent(
    params.repoId,
  )}&commit_hash=${encodeURIComponent(params.commitHash)}&filename=${encodeURIComponent(
    filename,
  )}&total_size=${encodeURIComponent(String(params.totalSize))}`;

  const rawText = await uploadWithXhr({
    url,
    token,
    data: params.data,
    headers: { 'Content-Type': 'application/zip' },
    onProgress: params.onProgress,
    signal: params.signal,
  });

  return JSON.parse(rawText) as {
    repo_folder_id: string;
    commit_folder_id: string;
    file: MegaUploadedNode;
  };
}

export async function uploadReleaseToMega(params: {
  repoId: string;
  version: string;
  filename: string;
  file: File;
  onProgress?: (percent: number, loaded: number, total: number) => void;
}): Promise<{ repo_folder_id: string; release_folder_id: string; file: MegaUploadedNode }> {
  const token = await requireAccessToken();

  if (params.file.size > MEGA_EDGE_UPLOAD_LIMIT_BYTES) {
    const directRes = await uploadDirectBrowserToMega({
      kind: 'release',
      repoId: params.repoId,
      version: params.version,
      filename: params.filename,
      data: params.file,
      totalSize: params.file.size,
      token,
      onProgress: params.onProgress,
    });
    return {
      repo_folder_id: directRes.repo_folder_id,
      release_folder_id: directRes.target_folder_id,
      file: directRes.file,
    };
  }

  const url = `${supabaseUrl}/functions/v1/mega-storage?action=upload-release&repo_id=${encodeURIComponent(
    params.repoId,
  )}&version=${encodeURIComponent(params.version)}&filename=${encodeURIComponent(
    params.filename,
  )}&total_size=${encodeURIComponent(String(params.file.size))}`;

  const rawText = await uploadWithXhr({
    url,
    token,
    data: params.file,
    headers: { 'Content-Type': params.file.type || 'application/octet-stream' },
    onProgress: params.onProgress,
  });

  return JSON.parse(rawText) as {
    repo_folder_id: string;
    release_folder_id: string;
    file: MegaUploadedNode;
  };
}

export async function uploadMegaSmallFile(params: {
  parentId?: string;
  repoId?: string;
  kind?: 'alias';
  name: string;
  content: string;
}): Promise<MegaUploadedNode> {
  const token = await requireAccessToken();
  const res = await fetch(`${supabaseUrl}/functions/v1/mega-storage?action=upload-file`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      parent_id: params.parentId,
      repo_id: params.repoId,
      kind: params.kind,
      name: params.name,
      content: params.content,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MEGA upload-file failed (${res.status}): ${errText}`);
  }
  const data = (await res.json()) as { file: MegaUploadedNode };
  return data.file;
}

export async function deleteMegaNodes(nodeIds: Array<string | null | undefined>): Promise<void> {
  const cleanIds = nodeIds
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim());
  if (cleanIds.length === 0) return;

  const token = await requireAccessToken();
  const res = await fetch(`${supabaseUrl}/functions/v1/mega-storage?action=delete`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ node_ids: cleanIds }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MEGA delete failed (${res.status}): ${errText}`);
  }
}

export async function fetchMegaCommitIndexRaw(
  repoId: string,
  commitHash: string,
): Promise<unknown | null> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/mega-storage?action=index&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) return null;
  return res.json();
}

export async function downloadMegaCommitArchiveBytes(
  repoId: string,
  commitHash: string,
): Promise<Uint8Array> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/mega-storage?action=stream&kind=commit&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MEGA archive download failed (${res.status}): ${errText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function downloadMegaSingleFileBytes(
  repoId: string,
  commitHash: string,
  filePath: string,
): Promise<Uint8Array> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/mega-storage?action=file&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}&path=${encodeURIComponent(filePath)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MEGA file download failed (${res.status}): ${errText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function downloadMegaFilteredZipBytes(
  repoId: string,
  commitHash: string,
): Promise<Uint8Array> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/mega-storage?action=filtered-zip&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MEGA filtered ZIP download failed (${res.status}): ${errText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

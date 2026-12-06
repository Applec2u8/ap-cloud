import { supabase, supabaseUrl } from '../supabaseClient';

const ANON_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;
const DRIVE_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB resumable upload chunk

export interface DriveStatusResult {
  default_provider: 'supabase' | 'google_drive';
  google_drive_configured: boolean;
}

export interface DriveUploadedFile {
  id: string;
  name: string;
  size?: string;
  mimeType?: string;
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

export async function fetchDriveStatus(): Promise<DriveStatusResult | null> {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/gdrive-storage?action=status`, {
      headers: { apikey: ANON_KEY },
    });
    if (!res.ok) return null;
    return (await res.json()) as DriveStatusResult;
  } catch {
    return null;
  }
}

export async function initDriveCommitUpload(params: {
  repoId: string;
  commitHash: string;
  filename?: string;
  totalSize?: number;
  mimeType?: string;
}): Promise<{ repo_folder_id: string; commit_folder_id: string; session_url: string }> {
  const token = await requireAccessToken();
  const res = await fetch(
    `${supabaseUrl}/functions/v1/gdrive-storage?action=init-commit-upload`,
    {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        repo_id: params.repoId,
        commit_hash: params.commitHash,
        filename: params.filename ?? 'source.zip',
        total_size: params.totalSize,
        mime_type: params.mimeType ?? 'application/zip',
      }),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive init-commit-upload failed (${res.status}): ${errText}`);
  }
  return (await res.json()) as {
    repo_folder_id: string;
    commit_folder_id: string;
    session_url: string;
  };
}

export async function initDriveReleaseUpload(params: {
  repoId: string;
  version: string;
  filename: string;
  totalSize?: number;
  mimeType?: string;
}): Promise<{ repo_folder_id: string; release_folder_id: string; session_url: string }> {
  const token = await requireAccessToken();
  const res = await fetch(
    `${supabaseUrl}/functions/v1/gdrive-storage?action=init-release-upload`,
    {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        repo_id: params.repoId,
        version: params.version,
        filename: params.filename,
        total_size: params.totalSize,
        mime_type: params.mimeType ?? 'application/octet-stream',
      }),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive init-release-upload failed (${res.status}): ${errText}`);
  }
  return (await res.json()) as {
    repo_folder_id: string;
    release_folder_id: string;
    session_url: string;
  };
}

/**
 * Uploads binary bytes to a Google Drive Resumable Session URI in 5 MB chunks.
 * Automatically falls back to the Edge Function chunk proxy if browser CORS blocks direct PUT.
 */
export async function uploadBytesToDriveSession(options: {
  sessionUrl: string;
  data: Uint8Array | Blob;
  mimeType?: string;
  onProgress?: (percent: number, uploadedBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}): Promise<DriveUploadedFile> {
  const {
    sessionUrl,
    data,
    mimeType = 'application/octet-stream',
    onProgress,
    signal,
  } = options;

  const blob =
    data instanceof Blob ? data : new Blob([data as unknown as BlobPart], { type: mimeType });
  const totalBytes = blob.size;
  if (totalBytes <= 0) {
    throw new Error('Cannot upload an empty file to Google Drive');
  }

  let offset = 0;
  let useProxy = false;
  let authToken: string | null = null;

  while (offset < totalBytes) {
    if (signal?.aborted) {
      throw new DOMException('Upload cancelled by user', 'AbortError');
    }

    const endExclusive = Math.min(offset + DRIVE_CHUNK_SIZE, totalBytes);
    const endInclusive = endExclusive - 1;
    const slice = blob.slice(offset, endExclusive);

    if (!useProxy) {
      try {
        const directRes = await fetch(sessionUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': mimeType,
            'Content-Range': `bytes ${offset}-${endInclusive}/${totalBytes}`,
          },
          body: slice,
          signal,
        });

        if (directRes.status === 308) {
          offset = endExclusive;
          onProgress?.(Math.round((offset / totalBytes) * 100), offset, totalBytes);
          continue;
        }
        if (directRes.ok) {
          const file = (await directRes.json()) as DriveUploadedFile;
          onProgress?.(100, totalBytes, totalBytes);
          return file;
        }
        // Non-CORS HTTP failure
        const errText = await directRes.text().catch(() => '');
        throw new Error(`Drive upload failed (${directRes.status}): ${errText}`);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        // Network/CORS error on direct PUT — fall back to Edge Function chunk proxy
        useProxy = true;
      }
    }

    if (!authToken) {
      authToken = await requireAccessToken();
    }

    const proxyRes = await fetch(
      `${supabaseUrl}/functions/v1/gdrive-storage?action=upload-chunk`,
      {
        method: 'POST',
        headers: {
          apikey: ANON_KEY,
          Authorization: `Bearer ${authToken}`,
          'Content-Type': mimeType,
          'x-session-url': sessionUrl,
          'x-start-byte': String(offset),
          'x-end-byte': String(endInclusive),
          'x-total-size': String(totalBytes),
        },
        body: slice,
        signal,
      },
    );

    if (!proxyRes.ok) {
      const errText = await proxyRes.text().catch(() => '');
      throw new Error(`Drive proxy chunk upload failed (${proxyRes.status}): ${errText}`);
    }

    const result = (await proxyRes.json()) as {
      completed?: boolean;
      file?: DriveUploadedFile | null;
    };

    offset = endExclusive;
    onProgress?.(Math.round((offset / totalBytes) * 100), offset, totalBytes);

    if (result.completed && result.file) {
      return result.file;
    }
  }

  throw new Error('Google Drive resumable upload ended without returning file metadata');
}

export async function uploadDriveSmallFile(params: {
  parentId?: string;
  repoId?: string;
  kind?: 'alias';
  name: string;
  content: string;
  mimeType?: string;
  existingFileId?: string | null;
}): Promise<DriveUploadedFile> {
  const token = await requireAccessToken();
  const res = await fetch(`${supabaseUrl}/functions/v1/gdrive-storage?action=upload-file`, {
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
      mime_type: params.mimeType ?? 'application/json',
      existing_file_id: params.existingFileId ?? null,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive upload-file failed (${res.status}): ${errText}`);
  }
  const data = (await res.json()) as { file: DriveUploadedFile };
  return data.file;
}

export async function deleteDriveFiles(fileIds: Array<string | null | undefined>): Promise<void> {
  const cleanIds = fileIds
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim());
  if (cleanIds.length === 0) return;

  const token = await requireAccessToken();
  const res = await fetch(`${supabaseUrl}/functions/v1/gdrive-storage?action=delete`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file_ids: cleanIds }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive delete failed (${res.status}): ${errText}`);
  }
}

export async function fetchDriveCommitIndexRaw(
  repoId: string,
  commitHash: string,
): Promise<unknown | null> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/gdrive-storage?action=index&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) return null;
  return res.json();
}

export async function downloadDriveCommitArchiveBytes(
  repoId: string,
  commitHash: string,
): Promise<Uint8Array> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/gdrive-storage?action=stream&kind=commit&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive archive download failed (${res.status}): ${errText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function downloadDriveSingleFileBytes(
  repoId: string,
  commitHash: string,
  filePath: string,
): Promise<Uint8Array> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/gdrive-storage?action=file&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}&path=${encodeURIComponent(filePath)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive file download failed (${res.status}): ${errText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function downloadDriveFilteredZipBytes(
  repoId: string,
  commitHash: string,
): Promise<Uint8Array> {
  const token = await getOptionalAccessToken();
  const headers: Record<string, string> = { apikey: ANON_KEY };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = `${supabaseUrl}/functions/v1/gdrive-storage?action=filtered-zip&repo_id=${encodeURIComponent(
    repoId,
  )}&commit_hash=${encodeURIComponent(commitHash)}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive filtered ZIP download failed (${res.status}): ${errText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

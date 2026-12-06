// supabase/functions/_shared/gdrive.ts
// Shared Google Drive API v3 client for AP-Cloud Supabase Edge Functions.
//
// Security:
//   - Reads credentials exclusively from Edge Function Secrets (Deno.env):
//       GDRIVE_ROOT_FOLDER_ID
//       GDRIVE_SERVICE_ACCOUNT_EMAIL
//       GDRIVE_PRIVATE_KEY
//       STORAGE_DEFAULT_PROVIDER (optional: 'supabase' | 'google_drive', default 'supabase')
//   - Never creates public (`anyoneWithLink`) permissions on Drive files/folders.
//   - Never imported by or bundled into Frontend (`src/`).

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

const TOKEN_EXPIRY_BUFFER_MS = 120_000; // Refresh 2 minutes before expiry
const MAX_FOLDER_CACHE_ENTRIES = 500;

export type StorageProvider = 'supabase' | 'google_drive';

export interface DriveConfig {
  rootFolderId: string;
  serviceAccountEmail: string;
  privateKeyPem: string;
}

export interface DriveFileMetadata {
  id: string;
  name: string;
  size?: string;
  mimeType?: string;
  trashed?: boolean;
}

export interface DriveStreamResult {
  stream: ReadableStream<Uint8Array>;
  status: number;
  contentType: string;
  contentLength: number | null;
  contentRange: string | null;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
  email: string;
}

// Module-level caches (reused across warm Edge Function invocations)
let cachedToken: CachedToken | null = null;
let inflightTokenPromise: Promise<string> | null = null;
let cachedCryptoKey: { email: string; pem: string; key: CryptoKey } | null = null;

const folderCache = new Map<string, string>();
const inflightFolderCreates = new Map<string, Promise<string>>();

// ─── Env & Config Helpers ─────────────────────────────────────────────────────

export function getDefaultStorageProvider(): StorageProvider {
  const raw = (Deno.env.get('STORAGE_DEFAULT_PROVIDER') ?? '').trim().toLowerCase();
  return raw === 'google_drive' ? 'google_drive' : 'supabase';
}

export function isGoogleDriveConfigured(): boolean {
  const root = (Deno.env.get('GDRIVE_ROOT_FOLDER_ID') ?? '').trim();
  const email = (Deno.env.get('GDRIVE_SERVICE_ACCOUNT_EMAIL') ?? '').trim();
  const key = (Deno.env.get('GDRIVE_PRIVATE_KEY') ?? '').trim();
  return Boolean(root && email && key);
}

export function getDriveConfig(): DriveConfig {
  const rootFolderId = (Deno.env.get('GDRIVE_ROOT_FOLDER_ID') ?? '').trim();
  const serviceAccountEmail = (Deno.env.get('GDRIVE_SERVICE_ACCOUNT_EMAIL') ?? '').trim();
  const privateKeyPem = (Deno.env.get('GDRIVE_PRIVATE_KEY') ?? '').trim();

  const missing: string[] = [];
  if (!rootFolderId) missing.push('GDRIVE_ROOT_FOLDER_ID');
  if (!serviceAccountEmail) missing.push('GDRIVE_SERVICE_ACCOUNT_EMAIL');
  if (!privateKeyPem) missing.push('GDRIVE_PRIVATE_KEY');

  if (missing.length > 0) {
    throw new Error(
      `Missing required Google Drive environment variable(s): ${missing.join(', ')}`,
    );
  }

  return { rootFolderId, serviceAccountEmail, privateKeyPem };
}

// ─── JWT / OAuth2 Token Helpers (Web Crypto RS256) ────────────────────────────

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeJson(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  return base64UrlEncodeBytes(bytes);
}

function normalizePemPrivateKey(rawKey: string): string {
  let cleaned = rawKey.trim();
  // Strip accidental surrounding quotes from secret pastes
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1);
  }
  // Convert escaped `\n` sequences into real newlines
  return cleaned.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
}

function pemToPkcs8Bytes(pem: string): Uint8Array {
  const normalized = normalizePemPrivateKey(pem);
  const body = normalized
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');

  if (!body) {
    throw new Error('GDRIVE_PRIVATE_KEY is empty or invalid PEM format');
  }

  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getSigningKey(email: string, privateKeyPem: string): Promise<CryptoKey> {
  if (
    cachedCryptoKey &&
    cachedCryptoKey.email === email &&
    cachedCryptoKey.pem === privateKeyPem
  ) {
    return cachedCryptoKey.key;
  }

  const pkcs8 = pemToPkcs8Bytes(privateKeyPem);
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pkcs8 as unknown as BufferSource,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  cachedCryptoKey = { email, pem: privateKeyPem, key };
  return key;
}

async function createServiceAccountJwt(config: DriveConfig): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncodeJson({ alg: 'RS256', typ: 'JWT' });
  const claims = base64UrlEncodeJson({
    iss: config.serviceAccountEmail,
    scope: DRIVE_SCOPE,
    aud: OAUTH_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600,
  });

  const signingInput = `${header}.${claims}`;
  const key = await getSigningKey(config.serviceAccountEmail, config.privateKeyPem);
  const sigBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput),
  );

  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuffer))}`;
}

export async function getGoogleAccessToken(): Promise<string> {
  const config = getDriveConfig();
  const now = Date.now();

  if (
    cachedToken &&
    cachedToken.email === config.serviceAccountEmail &&
    cachedToken.expiresAtMs - TOKEN_EXPIRY_BUFFER_MS > now
  ) {
    return cachedToken.accessToken;
  }

  if (inflightTokenPromise) {
    return inflightTokenPromise;
  }

  inflightTokenPromise = (async () => {
    const assertion = await createServiceAccountJwt(config);
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });

    const res = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Google OAuth2 token exchange failed (${res.status}): ${errText}`);
    }

    const payload = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!payload.access_token) {
      throw new Error('Google OAuth2 response did not include access_token');
    }

    const expiresInSec = typeof payload.expires_in === 'number' && payload.expires_in > 0
      ? payload.expires_in
      : 3600;

    cachedToken = {
      accessToken: payload.access_token,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      email: config.serviceAccountEmail,
    };

    return payload.access_token;
  })();

  try {
    return await inflightTokenPromise;
  } finally {
    inflightTokenPromise = null;
  }
}

async function driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const token = await getGoogleAccessToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}

// ─── Folder Management (Idempotent + Cached) ──────────────────────────────────

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function cacheFolderId(cacheKey: string, folderId: string): void {
  if (folderCache.has(cacheKey)) {
    folderCache.delete(cacheKey);
  } else if (folderCache.size >= MAX_FOLDER_CACHE_ENTRIES) {
    const oldestKey = folderCache.keys().next().value;
    if (oldestKey) folderCache.delete(oldestKey);
  }
  folderCache.set(cacheKey, folderId);
}

export async function findFolderByName(
  name: string,
  parentId: string,
): Promise<string | null> {
  const cleanName = name.trim();
  const cleanParent = parentId.trim();
  if (!cleanName || !cleanParent) return null;

  const q =
    `'${escapeDriveQueryValue(cleanParent)}' in parents` +
    ` and name = '${escapeDriveQueryValue(cleanName)}'` +
    ` and mimeType = '${DRIVE_FOLDER_MIME}'` +
    ` and trashed = false`;

  const params = new URLSearchParams({
    q,
    fields: 'files(id,name)',
    pageSize: '1',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive findFolderByName failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { files?: Array<{ id?: string }> };
  return data.files?.[0]?.id ?? null;
}

export async function ensureFolder(name: string, parentId: string): Promise<string> {
  const cleanName = name.trim();
  const cleanParent = parentId.trim();
  if (!cleanName || !cleanParent) {
    throw new Error('ensureFolder requires non-empty name and parentId');
  }

  const cacheKey = `${cleanParent}/${cleanName}`;
  const cached = folderCache.get(cacheKey);
  if (cached) {
    cacheFolderId(cacheKey, cached);
    return cached;
  }

  const inflight = inflightFolderCreates.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    const existingId = await findFolderByName(cleanName, cleanParent);
    if (existingId) {
      cacheFolderId(cacheKey, existingId);
      return existingId;
    }

    const res = await driveFetch(
      `${DRIVE_API_BASE}/files?fields=id,name&supportsAllDrives=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: cleanName,
          mimeType: DRIVE_FOLDER_MIME,
          parents: [cleanParent],
        }),
      },
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Drive createFolder("${cleanName}") failed (${res.status}): ${errText}`);
    }

    const created = (await res.json()) as { id?: string };
    if (!created.id) {
      throw new Error(`Drive createFolder("${cleanName}") did not return an id`);
    }

    cacheFolderId(cacheKey, created.id);
    return created.id;
  })();

  inflightFolderCreates.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightFolderCreates.delete(cacheKey);
  }
}

export async function ensureFolderPath(
  segments: string[],
  rootFolderId?: string,
): Promise<string> {
  const baseRoot = (rootFolderId ?? getDriveConfig().rootFolderId).trim();
  let currentParent = baseRoot;
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    currentParent = await ensureFolder(seg, currentParent);
  }
  return currentParent;
}

export async function ensureRepoFolder(
  repoId: string,
  existingRepoFolderId?: string | null,
): Promise<string> {
  if (existingRepoFolderId && existingRepoFolderId.trim()) {
    return existingRepoFolderId.trim();
  }
  return ensureFolderPath(['repos', repoId]);
}

export async function ensureCommitFolder(
  repoId: string,
  commitHash: string,
  existingRepoFolderId?: string | null,
  existingCommitFolderId?: string | null,
): Promise<{ repoFolderId: string; commitFolderId: string }> {
  const repoFolderId = await ensureRepoFolder(repoId, existingRepoFolderId);
  if (existingCommitFolderId && existingCommitFolderId.trim()) {
    return { repoFolderId, commitFolderId: existingCommitFolderId.trim() };
  }
  const commitsFolderId = await ensureFolder('commits', repoFolderId);
  const commitFolderId = await ensureFolder(commitHash, commitsFolderId);
  return { repoFolderId, commitFolderId };
}

export async function ensureReleaseFolder(
  repoId: string,
  version: string,
  existingRepoFolderId?: string | null,
): Promise<{ repoFolderId: string; releaseFolderId: string }> {
  const repoFolderId = await ensureRepoFolder(repoId, existingRepoFolderId);
  const releasesFolderId = await ensureFolder('releases', repoFolderId);
  const releaseFolderId = await ensureFolder(version, releasesFolderId);
  return { repoFolderId, releaseFolderId };
}

export async function ensureAliasFolder(repoId: string): Promise<string> {
  return ensureFolderPath(['aliases', repoId]);
}

// ─── Upload Helpers (Multipart & Resumable Session) ───────────────────────────

export interface UploadFileOptions {
  name: string;
  parentId: string;
  content: Uint8Array | Blob | string;
  mimeType?: string;
  existingFileId?: string | null;
}

export async function uploadFile(options: UploadFileOptions): Promise<DriveFileMetadata> {
  const { name, parentId, content, mimeType = 'application/octet-stream', existingFileId } = options;
  const cleanName = name.trim();
  if (!cleanName || !parentId.trim()) {
    throw new Error('uploadFile requires non-empty name and parentId');
  }

  const metadata = existingFileId
    ? { name: cleanName, mimeType }
    : { name: cleanName, mimeType, parents: [parentId.trim()] };

  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json; charset=UTF-8' }),
  );
  const fileBlob =
    content instanceof Blob
      ? content
      : typeof content === 'string'
        ? new Blob([content], { type: mimeType })
        : new Blob([content as unknown as BlobPart], { type: mimeType });
  form.append('file', fileBlob);

  const targetUrl = existingFileId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=multipart&fields=id,name,size,mimeType&supportsAllDrives=true`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,size,mimeType&supportsAllDrives=true`;

  const res = await driveFetch(targetUrl, {
    method: existingFileId ? 'PATCH' : 'POST',
    body: form,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive uploadFile("${cleanName}") failed (${res.status}): ${errText}`);
  }

  return (await res.json()) as DriveFileMetadata;
}

export interface ResumableSessionOptions {
  name: string;
  parentId: string;
  mimeType?: string;
  totalSizeBytes?: number;
  origin?: string | null;
  existingFileId?: string | null;
}

/**
 * Initiates a Google Drive Resumable Upload Session and returns the one-file session URI.
 * Note: The session URI itself is pre-authenticated for uploading this single file and does
 * not expose the Service Account key or broad OAuth2 token.
 */
export async function createResumableUploadSession(
  options: ResumableSessionOptions,
): Promise<string> {
  const {
    name,
    parentId,
    mimeType = 'application/octet-stream',
    totalSizeBytes,
    origin,
    existingFileId,
  } = options;

  const cleanName = name.trim();
  if (!cleanName || !parentId.trim()) {
    throw new Error('createResumableUploadSession requires non-empty name and parentId');
  }

  const metadata = existingFileId
    ? { name: cleanName, mimeType }
    : { name: cleanName, mimeType, parents: [parentId.trim()] };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': mimeType,
  };
  if (typeof totalSizeBytes === 'number' && totalSizeBytes >= 0) {
    headers['X-Upload-Content-Length'] = String(totalSizeBytes);
  }
  if (origin && origin.trim()) {
    headers['Origin'] = origin.trim();
  }

  const targetUrl = existingFileId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=resumable&fields=id,name,size,mimeType&supportsAllDrives=true`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,size,mimeType&supportsAllDrives=true`;

  const res = await driveFetch(targetUrl, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers,
    body: JSON.stringify(metadata),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive createResumableUploadSession failed (${res.status}): ${errText}`);
  }

  const sessionUrl = res.headers.get('Location') ?? res.headers.get('location');
  if (!sessionUrl) {
    throw new Error('Drive resumable session response did not include Location header');
  }

  return sessionUrl;
}

export interface ResumableChunkOptions {
  sessionUrl: string;
  chunk: Uint8Array;
  startByte: number;
  endByteInclusive: number;
  totalSizeBytes: number;
  mimeType?: string;
}

export async function uploadChunkToResumableSession(
  options: ResumableChunkOptions,
): Promise<{ completed: boolean; file?: DriveFileMetadata }> {
  const {
    sessionUrl,
    chunk,
    startByte,
    endByteInclusive,
    totalSizeBytes,
    mimeType = 'application/octet-stream',
  } = options;

  if (startByte < 0 || endByteInclusive < startByte || totalSizeBytes <= 0) {
    throw new Error('Invalid byte range for resumable chunk upload');
  }

  const res = await fetch(sessionUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType,
      'Content-Range': `bytes ${startByte}-${endByteInclusive}/${totalSizeBytes}`,
    },
    body: chunk as unknown as BodyInit,
  });

  if (res.status === 308) {
    return { completed: false };
  }

  if (res.ok) {
    const file = (await res.json()) as DriveFileMetadata;
    return { completed: true, file };
  }

  const errText = await res.text().catch(() => '');
  throw new Error(`Drive resumable chunk PUT failed (${res.status}): ${errText}`);
}

// ─── Read / Stream / Range Download Helpers ───────────────────────────────────

export async function getFileMetadata(fileId: string): Promise<DriveFileMetadata | null> {
  const cleanId = fileId.trim();
  if (!cleanId) return null;

  const params = new URLSearchParams({
    fields: 'id,name,size,mimeType,trashed',
    supportsAllDrives: 'true',
  });
  const res = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(cleanId)}?${params.toString()}`);

  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive getFileMetadata failed (${res.status}): ${errText}`);
  }

  return (await res.json()) as DriveFileMetadata;
}

/**
 * Streams a file from Google Drive without buffering the entire payload into Edge Function RAM.
 * Supports optional HTTP Range header (`bytes=start-end`).
 */
export async function downloadFileStream(
  fileId: string,
  rangeHeader?: string | null,
): Promise<DriveStreamResult> {
  const cleanId = fileId.trim();
  if (!cleanId) {
    throw new Error('downloadFileStream requires a non-empty fileId');
  }

  const headers: Record<string, string> = {};
  if (rangeHeader && rangeHeader.trim()) {
    headers['Range'] = rangeHeader.trim();
  }

  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(cleanId)}?alt=media&supportsAllDrives=true`;
  const res = await driveFetch(url, { method: 'GET', headers });

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Drive downloadFileStream failed (${res.status}): ${errText}`);
  }

  const rawLength = res.headers.get('content-length');
  const parsedLength = rawLength ? Number(rawLength) : NaN;

  return {
    stream: res.body,
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    contentLength: Number.isFinite(parsedLength) ? parsedLength : null,
    contentRange: res.headers.get('content-range'),
  };
}

export async function downloadFileRange(
  fileId: string,
  startByte: number,
  endByteInclusive: number,
): Promise<Uint8Array> {
  if (startByte < 0 || endByteInclusive < startByte) {
    throw new Error('Invalid byte range for downloadFileRange');
  }
  const { stream } = await downloadFileStream(fileId, `bytes=${startByte}-${endByteInclusive}`);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function downloadFileBytes(fileId: string): Promise<Uint8Array> {
  const { stream } = await downloadFileStream(fileId);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ─── Delete / Rollback / Cleanup ──────────────────────────────────────────────

/**
 * Permanently deletes a file or folder (and all its descendants if a folder) on Google Drive.
 * Idempotent: treats HTTP 404 as already deleted.
 */
export async function deleteFileOrFolder(fileId: string): Promise<void> {
  const cleanId = fileId.trim();
  if (!cleanId) return;

  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(cleanId)}?supportsAllDrives=true`,
    { method: 'DELETE' },
  );

  // Evict any cached folder entries matching this ID
  for (const [key, cachedId] of folderCache.entries()) {
    if (cachedId === cleanId || key.startsWith(`${cleanId}/`)) {
      folderCache.delete(key);
    }
  }

  if (res.status === 404 || res.ok) {
    return;
  }

  const errText = await res.text().catch(() => '');
  throw new Error(`Drive deleteFileOrFolder("${cleanId}") failed (${res.status}): ${errText}`);
}

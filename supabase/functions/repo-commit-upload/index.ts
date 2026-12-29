// Supabase Edge Function: repo-commit-upload
// Deploy with: supabase functions deploy repo-commit-upload
//
// Direct background upload endpoint for creating a new repository commit
// without using the web UI.
//
// Authentication:
//   - Query param: ?repo_id=<uuid>&token=<apul_...>
//   - Or header:   x-upload-token: <apul_...>  /  Authorization: Bearer <apul_...>
//
// Supported modes:
//   A. Single-request upload (<= 50 MB):
//      1. multipart/form-data: single .zip or multiple files + optional "message", "commit_hash"
//      2. application/zip or application/octet-stream: raw ZIP bytes
//      3. application/json: { zip_base64 } or { files: [{ path, content, encoding? }] }
//   B. Multi-chunk upload (> 50 MB, unlimited total size):
//      1. Upload chunks (?action=chunk&commit_hash=<hex>&chunk_index=0&total_chunks=3
//         or headers x-action / x-commit-hash / x-chunk-index / x-total-chunks)
//         Each chunk <= 50 MB (recommended 25-45 MB). Does NOT create a commit yet.
//      2. Finalize (?action=finalize&commit_hash=<hex>&total_chunks=3&message=...)
//         Verifies all chunks exist & part-0 has valid ZIP header.
//         - If totalSize <= 50 MB: streams into source.zip and cleans up chunks.
//         - If totalSize > 50 MB: writes manifest.json (chunked mode) and keeps chunks.
//         - Only inserts into `commits` after storage is verified complete.
//         - Automatically rolls back & cleans up all chunks if any verification fails.
//      3. Abort (?action=abort&commit_hash=<hex> or DELETE):
//         Deletes any partial chunks/artifacts for that commit_hash without creating a commit.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { isRepoOwner, requireAuth } from '../_shared/auth.ts';
import {
  createResumableUploadSession,
  deleteFileOrFolder,
  downloadFileBytes,
  ensureCommitFolder,
  getDefaultStorageProvider,
  isGoogleDriveConfigured,
  uploadChunkToResumableSession,
  uploadFile,
} from '../_shared/gdrive.ts';
import {
  deleteMegaNode,
  downloadMegaBytes,
  ensureMegaCommitFolder,
  isMegaConfigured,
  uploadBytesToMega,
  uploadStreamToMega,
} from '../_shared/mega.ts';
import { unzipSync, zipSync } from 'https://esm.sh/fflate@0.8.2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, apikey, Content-Type, x-client-info, x-upload-token, x-commit-message, x-action, x-commit-hash, x-chunk-index, x-total-chunks, x-total-size, x-parent-commit, x-base-commit, x-upload-mode, x-storage-provider',
  'Access-Control-Expose-Headers':
    'X-AP-Upload-Status, X-AP-Commit-Hash, X-AP-Storage-Mode, X-AP-Storage-Provider, X-AP-Archive-Size, X-AP-Chunk-Index, X-AP-Chunk-Count, X-AP-File-Count, X-AP-Added-Count, X-AP-Modified-Count, X-AP-Unchanged-Count, X-AP-Index-Path',
};

type StorageProvider = 'supabase' | 'google_drive' | 'mega';

async function resolveCommitStorageProvider(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  requestedProvider: string,
  targetKind: 'source_zip' | 'chunk_main_fresh',
): Promise<StorageProvider> {
  const cleanReq = requestedProvider.trim().toLowerCase();
  let candidate: string =
    cleanReq === 'mega' || cleanReq === 'google_drive' || cleanReq === 'supabase'
      ? cleanReq
      : '';

  // Read admin-configured DB routing when request did not explicitly override
  if (!candidate) {
    try {
      const { data: settingsRow } = await supabase
        .from('app_access_settings')
        .select('storage_routing')
        .eq('id', 'default')
        .maybeSingle();

      const routing = settingsRow?.storage_routing as
        | {
            sourceZip?: string;
            chunkMainFresh?: string;
            overrideMode?: string;
          }
        | null
        | undefined;

      if (routing && typeof routing === 'object') {
        if (routing.overrideMode === 'all_mega') candidate = 'mega';
        else if (routing.overrideMode === 'all_google_drive') candidate = 'google_drive';
        else if (routing.overrideMode === 'all_supabase') candidate = 'supabase';
        else if (targetKind === 'chunk_main_fresh' && routing.chunkMainFresh) {
          candidate = routing.chunkMainFresh;
        } else if (routing.sourceZip) {
          candidate = routing.sourceZip;
        }
      }
    } catch {
      // Ignore gracefully if storage_routing column does not exist yet
    }
  }

  // Fallback to Edge Function env STORAGE_DEFAULT_PROVIDER
  if (!candidate) {
    const envProv = (Deno.env.get('STORAGE_DEFAULT_PROVIDER') ?? '').trim().toLowerCase();
    if (envProv === 'mega' || envProv === 'google_drive' || envProv === 'supabase') {
      candidate = envProv;
    } else {
      candidate = getDefaultStorageProvider();
    }
  }

  if (candidate === 'mega' && isMegaConfigured()) return 'mega';
  if (candidate === 'google_drive' && isGoogleDriveConfigured()) return 'google_drive';
  return 'supabase';
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB Supabase Storage single-object quota
const BUCKET = 'repo-storage';

function sanitizeHeaderValue(val: unknown): string {
  return String(val ?? '')
    .replace(/[\r\n]/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
}

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  const safeExtra: Record<string, string> = {};
  for (const [k, v] of Object.entries(extraHeaders)) {
    safeExtra[k] = sanitizeHeaderValue(v);
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...safeExtra },
  });
}

function generateCommitHash(): string {
  const arr = new Uint8Array(20);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .substring(0, 7);
}

function sanitizeZipPath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!normalized) return null;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some((p) => p === '..' || p === '.')) return null;
  return parts.join('/');
}

function decodeBase64(b64: string): Uint8Array {
  const cleaned = b64.includes(',') ? b64.split(',').pop()! : b64;
  const bin = atob(cleaned);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function isValidZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  );
}

function normalizeCommitHash(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-fA-F0-9]{7,40}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return '';
}

async function syncAppSaveSyncMetadata(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  repoId: string,
  zipBytes: Uint8Array | null,
  fallbackFolderPath?: string | null,
): Promise<void> {
  try {
    let manifestObj: Record<string, unknown> | null = null;
    let folderPath: string | null =
      typeof fallbackFolderPath === 'string' && fallbackFolderPath.trim()
        ? fallbackFolderPath.trim().slice(0, 1024)
        : null;

    if (zipBytes && zipBytes.byteLength > 0 && zipBytes.byteLength <= 15 * 1024 * 1024) {
      const entries = unzipSync(zipBytes);
      const manifestKey = Object.keys(entries).find(
        (k) => k.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === 'ap_savesync_manifest.json',
      );
      if (manifestKey && entries[manifestKey]) {
        const parsed = JSON.parse(new TextDecoder().decode(entries[manifestKey]));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          manifestObj = parsed as Record<string, unknown>;
          const candidatePath =
            manifestObj.local_folder_path ??
            manifestObj.localFolderPath ??
            manifestObj.folder_path ??
            manifestObj.folderPath ??
            manifestObj.save_path ??
            manifestObj.savePath;
          if (typeof candidatePath === 'string' && candidatePath.trim()) {
            folderPath = candidatePath.trim().slice(0, 1024);
          }
        }
      }
    }

    if (!manifestObj && !folderPath) return;

    const updates: Record<string, unknown> = {};
    if (folderPath) updates.local_folder_path = folderPath;
    if (manifestObj) updates.app_sync_manifest = manifestObj;

    await supabase.from('repositories').update(updates).eq('id', repoId);
  } catch {
    // Non-fatal: never break commit upload if manifest extraction fails
  }
}

async function cleanupCommitArtifacts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  repoId: string,
  commitHash: string,
  totalChunksHint = 0,
): Promise<void> {
  if (!repoId || !commitHash) return;
  try {
    const prefix = `${repoId}/${commitHash}`;
    const paths = new Set<string>([
      `${prefix}/source.zip`,
      `${prefix}/manifest.json`,
      `${prefix}/file-index.json`,
      `${prefix}/files.json`,
      `${prefix}/commit-meta.json`,
    ]);

    for (let i = 0; i < Math.max(0, totalChunksHint); i++) {
      paths.add(`${prefix}/chunks/part-${i}`);
    }

    const [{ data: rootListed }, { data: chunkListed }] = await Promise.all([
      supabase.storage.from(BUCKET).list(prefix, { limit: 1000 }),
      supabase.storage.from(BUCKET).list(`${prefix}/chunks`, { limit: 1000 }),
    ]);

    if (Array.isArray(rootListed)) {
      for (const item of rootListed) {
        if (item?.name && item.id !== null) paths.add(`${prefix}/${item.name}`);
      }
    }
    if (Array.isArray(chunkListed)) {
      for (const item of chunkListed) {
        if (item?.name) paths.add(`${prefix}/chunks/${item.name}`);
      }
    }

    const allPaths = Array.from(paths);
    for (let i = 0; i < allPaths.length; i += 50) {
      await supabase.storage.from(BUCKET).remove(allPaths.slice(i, i + 50));
    }
  } catch (err) {
    console.error('cleanupCommitArtifacts error:', err);
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : (bytes.slice().buffer as ArrayBuffer);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function isSha256Hex(val: unknown): val is string {
  return typeof val === 'string' && /^[a-f0-9]{64}$/i.test(val.trim());
}

/**
 * For <= 50 MB archives, computes SHA-256 for every entry so file-index.json
 * matches web Manual Upload hashes 1:1. Non-fatal on error.
 */
async function computeZipEntrySha256Map(zipBytes: Uint8Array): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const unzipped = unzipSync(zipBytes);
    for (const [name, content] of Object.entries(unzipped)) {
      if (!name || name.endsWith('/')) continue;
      map.set(name, await sha256Hex(content));
    }
  } catch {
    // Non-fatal fallback to CRC32 if archive is too large or unusual
  }
  return map;
}

/**
 * Reads the exact ZIP Central Directory across one or more chunks using the
 * End of Central Directory (PK\x05\x06) record, capped safely at 8 MB.
 */
async function readChunkedZipCentralDirectory(
  supabaseUrl: string,
  supabaseServiceKey: string,
  repoId: string,
  commitHash: string,
  chunkSizes: number[],
): Promise<ParsedZipEntryMeta[]> {
  if (!chunkSizes.length) return [];
  const totalChunks = chunkSizes.length;
  const totalArchiveSize = chunkSizes.reduce((s, n) => s + n, 0);
  const lastIdx = totalChunks - 1;
  const lastChunkUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${lastIdx}`;

  // 1. Fetch tail (up to 65 KB) of last chunk to find EOCD (PK\x05\x06)
  const tailSize = Math.min(65536, chunkSizes[lastIdx]);
  const tailStart = Math.max(0, chunkSizes[lastIdx] - tailSize);
  const eocdRes = await fetch(lastChunkUrl, {
    headers: {
      Authorization: `Bearer ${supabaseServiceKey}`,
      apikey: supabaseServiceKey,
      Range: `bytes=${tailStart}-${chunkSizes[lastIdx] - 1}`,
    },
  });
  if (!eocdRes.ok) return [];
  const tailBytes = new Uint8Array(await eocdRes.arrayBuffer());

  let cdSize = 0;
  let cdOffset = -1;
  const tailView = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);
  for (let i = tailBytes.length - 22; i >= 0; i--) {
    if (
      tailBytes[i] === 0x50 &&
      tailBytes[i + 1] === 0x4b &&
      tailBytes[i + 2] === 0x05 &&
      tailBytes[i + 3] === 0x06
    ) {
      cdSize = tailView.getUint32(i + 12, true);
      cdOffset = tailView.getUint32(i + 16, true);
      break;
    }
  }

  // Fallback if EOCD not found (e.g. ZIP64) — scan tail up to 512 KB
  if (cdOffset < 0 || cdSize <= 0 || cdSize > 8 * 1024 * 1024 || cdOffset + cdSize > totalArchiveSize) {
    const fallbackSize = Math.min(524288, chunkSizes[lastIdx]);
    const fbStart = Math.max(0, chunkSizes[lastIdx] - fallbackSize);
    const fbRes = await fetch(lastChunkUrl, {
      headers: {
        Authorization: `Bearer ${supabaseServiceKey}`,
        apikey: supabaseServiceKey,
        Range: `bytes=${fbStart}-${chunkSizes[lastIdx] - 1}`,
      },
    });
    if (!fbRes.ok) return [];
    return parseZipCentralDirectory(new Uint8Array(await fbRes.arrayBuffer()));
  }

  // 2. Fetch exact [cdOffset, cdOffset + cdSize - 1] across chunk boundaries
  const cdEnd = cdOffset + cdSize - 1;
  const segments: Uint8Array[] = [];
  let cursor = 0;
  for (let i = 0; i < totalChunks; i++) {
    const cStart = cursor;
    const cEnd = cursor + chunkSizes[i] - 1;
    cursor += chunkSizes[i];
    if (cEnd < cdOffset || cStart > cdEnd) continue;

    const localStart = Math.max(0, cdOffset - cStart);
    const localEnd = Math.min(chunkSizes[i] - 1, cdEnd - cStart);
    const cUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
    const segRes = await fetch(cUrl, {
      headers: {
        Authorization: `Bearer ${supabaseServiceKey}`,
        apikey: supabaseServiceKey,
        Range: `bytes=${localStart}-${localEnd}`,
      },
    });
    if (!segRes.ok) return [];
    segments.push(new Uint8Array(await segRes.arrayBuffer()));
  }

  if (segments.length === 0) return [];
  if (segments.length === 1) return parseZipCentralDirectory(segments[0]);

  const totalLen = segments.reduce((s, seg) => s + seg.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const seg of segments) {
    merged.set(seg, offset);
    offset += seg.byteLength;
  }
  return parseZipCentralDirectory(merged);
}

interface ParsedZipEntryMeta {
  path: string;
  sizeBytes: number;
  crcHex: string;
}

/**
 * Lightweight ZIP Central Directory parser (reads PK\x01\x02 headers from the tail of a ZIP
 * without decompressing any file contents — safe for 100-300 MB archives in Deno).
 */
function parseZipCentralDirectory(bytes: Uint8Array): ParsedZipEntryMeta[] {
  const results: ParsedZipEntryMeta[] = [];
  if (bytes.length < 22) return results;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();

  for (let i = 0; i <= bytes.length - 46; i++) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x01 &&
      bytes[i + 3] === 0x02
    ) {
      const crc32 = view.getUint32(i + 16, true) >>> 0;
      const uncompressedSize = view.getUint32(i + 24, true);
      const nameLen = view.getUint16(i + 28, true);
      const extraLen = view.getUint16(i + 30, true);
      const commentLen = view.getUint16(i + 32, true);
      const nameStart = i + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > bytes.length) break;

      const rawName = decoder.decode(bytes.subarray(nameStart, nameEnd));
      if (rawName && !rawName.endsWith('/')) {
        results.push({
          path: rawName,
          sizeBytes: uncompressedSize,
          crcHex: `crc32:${crc32.toString(16).padStart(8, '0')}`,
        });
      }
      i = nameEnd + extraLen + commentLen - 1;
    }
  }
  return results;
}

interface PrevIndexEntry {
  path: string;
  size_bytes: number;
  content_hash: string;
  origin_commit_hash: string;
}

async function fetchLatestParentIndex(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  repoId: string,
  excludeCommitHash?: string | null,
  parentCommitHint?: string | null,
): Promise<{
  parentCommitHash: string | null;
  prevMap: Map<string, PrevIndexEntry>;
  prevList: PrevIndexEntry[];
}> {
  const prevMap = new Map<string, PrevIndexEntry>();
  const prevList: PrevIndexEntry[] = [];
  let resolvedParent = parentCommitHint ?? null;

  if (!resolvedParent) {
    let q = supabase
      .from('commits')
      .select('commit_hash')
      .eq('repo_id', repoId)
      .order('created_at', { ascending: false })
      .limit(1);
    if (excludeCommitHash) {
      q = q.neq('commit_hash', excludeCommitHash);
    }
    const { data: prevCommit } = await q.maybeSingle();
    if (prevCommit?.commit_hash) resolvedParent = prevCommit.commit_hash;
  }

  if (resolvedParent) {
    let prevText: string | null = null;
    try {
      const { data: parentRow } = await supabase
        .from('commits')
        .select('storage_provider, mega_index_node_id, drive_index_file_id')
        .eq('repo_id', repoId)
        .eq('commit_hash', resolvedParent)
        .maybeSingle();

      if (parentRow?.storage_provider === 'mega' && parentRow?.mega_index_node_id) {
        const bytes = await downloadMegaBytes(parentRow.mega_index_node_id);
        prevText = new TextDecoder().decode(bytes);
      } else if (
        parentRow?.storage_provider === 'google_drive' &&
        parentRow?.drive_index_file_id
      ) {
        const bytes = await downloadFileBytes(parentRow.drive_index_file_id);
        prevText = new TextDecoder().decode(bytes);
      } else {
        const { data: prevIdxBlob } = await supabase.storage
          .from(BUCKET)
          .download(`${repoId}/${resolvedParent}/file-index.json`);
        if (prevIdxBlob) {
          prevText = await prevIdxBlob.text();
        }
      }
    } catch {
      // ignore missing parent index
    }

    if (prevText) {
      try {
        const parsed = JSON.parse(prevText);
        if (Array.isArray(parsed?.files)) {
          for (const f of parsed.files) {
            if (f?.path) {
              const norm: PrevIndexEntry = {
                path: f.path,
                size_bytes: Number(f.size_bytes ?? 0) || 0,
                content_hash: typeof f.content_hash === 'string' ? f.content_hash : '',
                origin_commit_hash:
                  typeof f.origin_commit_hash === 'string' && f.origin_commit_hash
                    ? f.origin_commit_hash
                    : resolvedParent,
              };
              prevMap.set(f.path, norm);
              prevList.push(norm);
            }
          }
        }
      } catch {
        // ignore invalid legacy index
      }
    }
  }

  return { parentCommitHash: resolvedParent, prevMap, prevList };
}

async function buildAndSaveEdgeFileIndex(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  params: {
    repoId: string;
    commitHash: string;
    parentCommitHash?: string | null;
    storageMode: 'direct' | 'merged' | 'chunked';
    chunkCount: number;
    entries: ParsedZipEntryMeta[];
    uploadMode?: 'delta' | 'full';
    inheritedPaths?: string[] | null;
    sha256Map?: Map<string, string> | null;
    driveCommitFolderId?: string | null;
    megaCommitFolderId?: string | null;
  },
) {
  const {
    repoId,
    commitHash,
    parentCommitHash = null,
    storageMode,
    chunkCount,
    entries,
    uploadMode = 'full',
    inheritedPaths = null,
    sha256Map = null,
  } = params;

  const { parentCommitHash: resolvedParent, prevMap, prevList } = await fetchLatestParentIndex(
    supabase,
    repoId,
    commitHash,
    parentCommitHash,
  );

  const { data: visRows } = await supabase
    .from('file_visibility')
    .select('path, is_public')
    .eq('repo_id', repoId);
  const visMap: Record<string, boolean> = {};
  for (const r of visRows ?? []) {
    visMap[r.path] = r.is_public;
  }
  const isPathPublic = (p: string) => {
    const parts = p.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const anc = parts.slice(0, i).join('/');
      if (anc in visMap && visMap[anc] === false) return false;
    }
    return p in visMap ? visMap[p] : true;
  };

  const ownSource = storageMode === 'chunked' ? 'chunk' : 'storage';
  const ownPath =
    storageMode === 'chunked'
      ? `${repoId}/${commitHash}/chunks/part-{i}`
      : `${repoId}/${commitHash}/source.zip`;

  const folders = new Set<string>();
  let totalSize = 0;
  let added = 0;
  let modified = 0;
  let unchanged = 0;
  let uploadBytes = 0;
  let savedBytes = 0;

  const uploadedPathSet = new Set<string>();
  const indexFiles = entries.map((e) => {
    uploadedPathSet.add(e.path);
    const slash = e.path.lastIndexOf('/');
    const fileName = slash >= 0 ? e.path.slice(slash + 1) : e.path;
    const folderPath = slash >= 0 ? e.path.slice(0, slash) : '';
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));

    const clientOrServerSha = sha256Map?.get(e.path);
    const effectiveHash = isSha256Hex(clientOrServerSha) ? clientOrServerSha.toLowerCase() : e.crcHex;

    const prev = prevMap.get(e.path);
    let status: 'added' | 'modified' | 'unchanged' = 'added';
    let originHash = commitHash;

    if (prev) {
      const sameSize = prev.size_bytes === e.sizeBytes;
      const hashMatches =
        (isSha256Hex(prev.content_hash) && isSha256Hex(effectiveHash) && prev.content_hash.toLowerCase() === effectiveHash) ||
        (prev.content_hash.startsWith('crc32:') && e.crcHex === prev.content_hash);

      if (sameSize && hashMatches) {
        status = 'unchanged';
        originHash = uploadMode === 'delta' ? (prev.origin_commit_hash || resolvedParent || commitHash) : commitHash;
      } else {
        status = 'modified';
      }
    }

    totalSize += e.sizeBytes;
    if (status === 'added') {
      added++;
      uploadBytes += e.sizeBytes;
    } else if (status === 'modified') {
      modified++;
      uploadBytes += e.sizeBytes;
    } else {
      unchanged++;
      if (uploadMode === 'delta') savedBytes += e.sizeBytes;
      else uploadBytes += e.sizeBytes;
    }

    const useSourceCommit = uploadMode === 'delta' && status === 'unchanged' && originHash !== commitHash;

    return {
      path: e.path,
      file_name: fileName,
      folder_path: folderPath,
      size_bytes: e.sizeBytes,
      status,
      origin_commit_hash: originHash,
      origin_commit_id: null,
      content_hash: effectiveHash,
      storage_source: useSourceCommit ? 'source_commit' : ownSource,
      storage_path: useSourceCommit ? `${repoId}/${originHash}/source.zip` : ownPath,
      visibility: isPathPublic(e.path) ? 'public' : 'private',
    };
  });

  // In delta mode (or when inheritedPaths is explicitly provided), carry over unchanged files from prevList
  if ((uploadMode === 'delta' || (inheritedPaths && inheritedPaths.length > 0)) && prevList.length > 0) {
    const allowedInheritSet = inheritedPaths && inheritedPaths.length > 0 ? new Set(inheritedPaths) : null;
    for (const prev of prevList) {
      if (uploadedPathSet.has(prev.path)) continue;
      if (allowedInheritSet && !allowedInheritSet.has(prev.path)) continue;

      const slash = prev.path.lastIndexOf('/');
      const fileName = slash >= 0 ? prev.path.slice(slash + 1) : prev.path;
      const folderPath = slash >= 0 ? prev.path.slice(0, slash) : '';
      const parts = prev.path.split('/');
      for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));

      const originHash = prev.origin_commit_hash || resolvedParent || commitHash;
      totalSize += prev.size_bytes;
      unchanged++;
      savedBytes += prev.size_bytes;

      indexFiles.push({
        path: prev.path,
        file_name: fileName,
        folder_path: folderPath,
        size_bytes: prev.size_bytes,
        status: 'unchanged',
        origin_commit_hash: originHash,
        origin_commit_id: null,
        content_hash: prev.content_hash,
        storage_source: 'source_commit',
        storage_path: `${repoId}/${originHash}/source.zip`,
        visibility: isPathPublic(prev.path) ? 'public' : 'private',
      });
    }
  }

  const summary = {
    total_files: indexFiles.length,
    total_folders: folders.size,
    total_size_bytes: totalSize,
    added_count: added,
    modified_count: modified,
    unchanged_count: unchanged,
    upload_bytes: uploadBytes,
    saved_bytes: savedBytes,
  };

  const fileIndex = {
    version: 1,
    repo_id: repoId,
    commit_hash: commitHash,
    commit_id: null,
    parent_commit_hash: resolvedParent,
    storage_mode: storageMode,
    chunk_count: Math.max(1, chunkCount),
    created_at: new Date().toISOString(),
    summary,
    files: indexFiles,
  };

  const indexPath = `${repoId}/${commitHash}/file-index.json`;
  const indexJson = JSON.stringify(fileIndex);
  let driveIndexFileId: string | null = null;
  let megaIndexNodeId: string | null = null;

  if (params.megaCommitFolderId) {
    const { commitFolder } = await ensureMegaCommitFolder(
      repoId,
      commitHash,
      null,
      params.megaCommitFolderId,
    );
    const uploadedIdx = await uploadBytesToMega({
      name: 'file-index.json',
      targetFolder: commitFolder,
      content: indexJson,
    });
    megaIndexNodeId = uploadedIdx.nodeId;
  } else if (params.driveCommitFolderId) {
    const uploadedIdx = await uploadFile({
      name: 'file-index.json',
      parentId: params.driveCommitFolderId,
      content: indexJson,
      mimeType: 'application/json',
    });
    driveIndexFileId = uploadedIdx.id;
  } else {
    await supabase.storage
      .from(BUCKET)
      .upload(indexPath, new Blob([indexJson], { type: 'application/json' }), {
        contentType: 'application/json',
        upsert: true,
      });
  }

  return {
    fileIndex,
    summary,
    parentCommitHash: resolvedParent,
    indexPath,
    driveIndexFileId,
    megaIndexNodeId,
  };
}

async function insertCommitRecord(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  params: {
    repoId: string;
    commitHash: string;
    message: string;
    archiveSize: number;
    chunkCount: number;
    storageMode: 'direct' | 'merged' | 'chunked';
    fileIndexSummary?: Record<string, unknown> | null;
    parentCommitHash?: string | null;
    storageProvider?: 'supabase' | 'google_drive' | 'mega';
    driveFolderId?: string | null;
    driveArchiveFileId?: string | null;
    driveIndexFileId?: string | null;
    megaFolderId?: string | null;
    megaArchiveNodeId?: string | null;
    megaIndexNodeId?: string | null;
  },
) {
  let { data: commitRow, error: commitErr } = await supabase
    .from('commits')
    .insert({
      repo_id: params.repoId,
      commit_hash: params.commitHash,
      message: params.message,
      archive_size: params.archiveSize,
      chunk_count: params.chunkCount,
      storage_mode: params.storageMode,
      ...(params.fileIndexSummary ? { file_index_summary: params.fileIndexSummary } : {}),
      ...(params.parentCommitHash ? { parent_commit_hash: params.parentCommitHash } : {}),
      ...(params.storageProvider ? { storage_provider: params.storageProvider } : {}),
      ...(params.driveFolderId ? { drive_folder_id: params.driveFolderId } : {}),
      ...(params.driveArchiveFileId ? { drive_archive_file_id: params.driveArchiveFileId } : {}),
      ...(params.driveIndexFileId ? { drive_index_file_id: params.driveIndexFileId } : {}),
      ...(params.megaFolderId ? { mega_folder_id: params.megaFolderId } : {}),
      ...(params.megaArchiveNodeId ? { mega_archive_node_id: params.megaArchiveNodeId } : {}),
      ...(params.megaIndexNodeId ? { mega_index_node_id: params.megaIndexNodeId } : {}),
    })
    .select('id, commit_hash, message, created_at')
    .single();

  if (
    commitErr &&
    (commitErr.code === '42703' ||
      commitErr.code === 'PGRST204' ||
      /column .* does not exist|schema cache/i.test(commitErr.message ?? ''))
  ) {
    const fallback = await supabase
      .from('commits')
      .insert({
        repo_id: params.repoId,
        commit_hash: params.commitHash,
        message: params.message,
      })
      .select('id, commit_hash, message, created_at')
      .single();
    commitRow = fallback.data;
    commitErr = fallback.error;
  }

  return { commitRow, commitErr };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (
    req.method !== 'GET' &&
    req.method !== 'POST' &&
    req.method !== 'PUT' &&
    req.method !== 'DELETE'
  ) {
    return jsonResponse({ error: 'Method Not Allowed. Use GET, POST, PUT, or DELETE.' }, 405);
  }

  try {
    const url = new URL(req.url);
    const repoId = (url.searchParams.get('repo_id') ?? url.searchParams.get('repo') ?? '').trim();

    const authHeader = req.headers.get('authorization') ?? '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = (
      url.searchParams.get('token') ??
      req.headers.get('x-upload-token') ??
      (bearerToken.startsWith('apul_') ? bearerToken : '')
    ).trim();

    if (!repoId) {
      return jsonResponse({ error: 'Missing required query parameter: repo_id' }, 400);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonResponse({ error: 'Server configuration error — missing Supabase env vars' }, 500);
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    let authorized = false;
    let linkRow: { id: string; is_active: boolean } | null = null;
    if (token) {
      // 1a. Validate upload token against repo_commit_links
      const { data: fetchedLink, error: linkErr } = await supabase
        .from('repo_commit_links')
        .select('id, is_active')
        .eq('repository_id', repoId)
        .eq('link_type', 'upload')
        .eq('token', token)
        .eq('is_active', true)
        .maybeSingle();

      if (linkErr || !fetchedLink) {
        return jsonResponse({ error: 'Unauthorized — invalid or revoked upload token' }, 401);
      }
      linkRow = fetchedLink;
      authorized = true;
    } else if (bearerToken) {
      // 1b. Validate Supabase Auth Bearer JWT for repository owner
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;
      if (!(await isRepoOwner(supabase, repoId, user.id))) {
        return jsonResponse({ error: 'Forbidden — you do not own this repository' }, 403);
      }
      authorized = true;
    }

    if (!authorized) {
      return jsonResponse({ error: 'Unauthorized — missing upload token or session' }, 401);
    }

    // 2. Verify repository exists & check App Sync status
    let repo: { id: string; name: string; app_sync_enabled?: boolean | null } | null = null;
    const { data: fullRepo, error: repoErr } = await supabase
      .from('repositories')
      .select('id, name, app_sync_enabled')
      .eq('id', repoId)
      .maybeSingle();

    if (repoErr) {
      const { data: minRepo, error: minErr } = await supabase
        .from('repositories')
        .select('id, name')
        .eq('id', repoId)
        .maybeSingle();
      if (minErr || !minRepo) {
        return jsonResponse({ error: 'Repository not found' }, 404);
      }
      repo = minRepo;
    } else if (!fullRepo) {
      return jsonResponse({ error: 'Repository not found' }, 404);
    } else {
      repo = fullRepo;
    }

    if (repo.app_sync_enabled === false) {
      return jsonResponse(
        {
          error:
            'App Sync is disabled for this repository. Enable App Sync in Repository Settings on AP-Cloud to resume uploads.',
          sync_status: 'disabled',
        },
        403,
      );
    }

    // 3. Detect chunked upload / finalize / abort mode
    const contentType = (req.headers.get('content-type') ?? '').toLowerCase();
    let commitMessage = (
      url.searchParams.get('message') ??
      req.headers.get('x-commit-message') ??
      ''
    ).trim();
    let customHash = (
      url.searchParams.get('commit_hash') ??
      url.searchParams.get('upload_id') ??
      req.headers.get('x-commit-hash') ??
      ''
    ).trim();

    const rawAction = (
      url.searchParams.get('action') ??
      req.headers.get('x-action') ??
      (req.method === 'DELETE' ? 'abort' : '')
    )
      .trim()
      .toLowerCase();

    const qChunkIdx = url.searchParams.get('chunk_index') ?? req.headers.get('x-chunk-index');
    const qTotalChunks = url.searchParams.get('total_chunks') ?? req.headers.get('x-total-chunks');
    const qTotalSize = url.searchParams.get('total_size') ?? req.headers.get('x-total-size');

    // Peek JSON body if needed for action/chunk metadata
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let parsedJsonBody: Record<string, any> | null = null;
    if (contentType.includes('application/json')) {
      parsedJsonBody = await req.json();
      if (typeof parsedJsonBody?.message === 'string' && parsedJsonBody.message.trim()) {
        commitMessage = parsedJsonBody.message.trim();
      }
      if (typeof parsedJsonBody?.commit_hash === 'string' && parsedJsonBody.commit_hash.trim()) {
        customHash = parsedJsonBody.commit_hash.trim();
      } else if (typeof parsedJsonBody?.upload_id === 'string' && parsedJsonBody.upload_id.trim()) {
        customHash = parsedJsonBody.upload_id.trim();
      }
    }

    const effectiveAction =
      rawAction ||
      (typeof parsedJsonBody?.action === 'string' ? parsedJsonBody.action.trim().toLowerCase() : '') ||
      (qChunkIdx !== null || parsedJsonBody?.chunk_index !== undefined ? 'chunk' : '');

    if (req.method === 'GET' && effectiveAction !== 'index' && effectiveAction !== 'diff') {
      return jsonResponse(
        { error: 'GET is only supported for ?action=index or ?action=diff. Use POST/PUT to upload.' },
        405,
      );
    }

    // Parse delta upload options (upload_mode=delta, inherited_paths, file_hashes)
    const rawUploadMode = (
      url.searchParams.get('upload_mode') ??
      url.searchParams.get('mode') ??
      req.headers.get('x-upload-mode') ??
      (typeof parsedJsonBody?.upload_mode === 'string' ? parsedJsonBody.upload_mode : '')
    )
      .trim()
      .toLowerCase();

    let inheritedPaths: string[] | null = Array.isArray(parsedJsonBody?.inherited_paths)
      ? parsedJsonBody.inherited_paths.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0)
      : null;
    if (!inheritedPaths) {
      const qInherit = url.searchParams.get('inherited_paths');
      if (qInherit) {
        try {
          const parsed = JSON.parse(qInherit);
          if (Array.isArray(parsed)) {
            inheritedPaths = parsed.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0);
          }
        } catch {
          // ignore malformed inherited_paths query param
        }
      }
    }

    const clientSha256Map = new Map<string, string>();
    if (parsedJsonBody?.file_hashes && typeof parsedJsonBody.file_hashes === 'object') {
      for (const [p, h] of Object.entries(parsedJsonBody.file_hashes as Record<string, unknown>)) {
        if (typeof p === 'string' && isSha256Hex(h)) {
          clientSha256Map.set(p, h.toLowerCase());
        }
      }
    }

    let uploadMode: 'delta' | 'full' =
      rawUploadMode === 'delta' ||
      parsedJsonBody?.delta === true ||
      (inheritedPaths !== null && inheritedPaths.length > 0)
        ? 'delta'
        : 'full';
    let formParentCommitHint = '';

    // ── Mode 0A: Fetch latest File Index (?action=index) via apul_ token ────
    if (effectiveAction === 'index') {
      const targetHash = normalizeCommitHash(customHash) || null;
      const { parentCommitHash, prevList } = await fetchLatestParentIndex(
        supabase,
        repoId,
        null,
        targetHash,
      );

      let commitMeta: { commit_hash: string; message: string; created_at: string } | null = null;
      if (parentCommitHash) {
        const { data: cRow } = await supabase
          .from('commits')
          .select('commit_hash, message, created_at')
          .eq('repo_id', repoId)
          .eq('commit_hash', parentCommitHash)
          .maybeSingle();
        commitMeta = cRow ?? null;
      }

      return jsonResponse({
        success: true,
        mode: 'index',
        repository_id: repoId,
        repository_name: repo.name,
        has_index: prevList.length > 0,
        commit_hash: parentCommitHash,
        commit_message: commitMeta?.message ?? null,
        created_at: commitMeta?.created_at ?? null,
        total_files: prevList.length,
        files: prevList,
      });
    }

    // ── Mode 0B: Server-side Diff Comparison (?action=diff) via apul_ token ──
    if (effectiveAction === 'diff') {
      const localList = Array.isArray(parsedJsonBody?.files) ? parsedJsonBody.files : [];
      const { parentCommitHash, prevMap, prevList } = await fetchLatestParentIndex(
        supabase,
        repoId,
        null,
        normalizeCommitHash(customHash) || null,
      );

      const added: { path: string; size_bytes: number }[] = [];
      const modified: { path: string; size_bytes: number; previous_size_bytes: number }[] = [];
      const unchanged: { path: string; size_bytes: number; origin_commit_hash: string }[] = [];

      for (const item of localList) {
        if (!item || typeof item.path !== 'string') continue;
        const clean = sanitizeZipPath(item.path);
        if (!clean) continue;
        const sizeBytes = Number(item.size_bytes ?? item.size ?? 0) || 0;
        const sha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
        const prev = prevMap.get(clean);

        if (!prev) {
          added.push({ path: clean, size_bytes: sizeBytes });
        } else if (prev.size_bytes !== sizeBytes) {
          modified.push({ path: clean, size_bytes: sizeBytes, previous_size_bytes: prev.size_bytes });
        } else if (isSha256Hex(sha) && isSha256Hex(prev.content_hash)) {
          if (sha === prev.content_hash.toLowerCase()) {
            unchanged.push({ path: clean, size_bytes: sizeBytes, origin_commit_hash: prev.origin_commit_hash });
          } else {
            modified.push({ path: clean, size_bytes: sizeBytes, previous_size_bytes: prev.size_bytes });
          }
        } else {
          // Matching size when no SHA-256 is supplied on one side
          unchanged.push({ path: clean, size_bytes: sizeBytes, origin_commit_hash: prev.origin_commit_hash });
        }
      }

      return jsonResponse({
        success: true,
        mode: 'diff',
        repository_id: repoId,
        repository_name: repo.name,
        has_previous_index: prevList.length > 0,
        parent_commit_hash: parentCommitHash,
        added,
        modified,
        unchanged,
        summary: {
          added_count: added.length,
          modified_count: modified.length,
          unchanged_count: unchanged.length,
          total_previous_files: prevList.length,
        },
      });
    }

    // ── Mode B3: Abort / cleanup partial chunks ──────────────────────────────
    if (effectiveAction === 'abort' || effectiveAction === 'cleanup') {
      const targetHash = normalizeCommitHash(customHash);
      if (!targetHash) {
        return jsonResponse({ error: 'Missing or invalid commit_hash for abort/cleanup' }, 400);
      }
      const totalHint = Number(qTotalChunks ?? parsedJsonBody?.total_chunks ?? 0) || 0;
      await cleanupCommitArtifacts(supabase, repoId, targetHash, totalHint);
      return jsonResponse(
        {
          success: true,
          mode: 'abort',
          commit_hash: targetHash,
          message: 'Partial upload artifacts cleaned up.',
        },
        200,
        {
          'X-AP-Upload-Status': 'aborted',
          'X-AP-Commit-Hash': targetHash,
        },
      );
    }

    // ── Mode B1: Upload single chunk (does NOT create commit row) ────────────
    if (effectiveAction === 'chunk') {
      const chunkIndex = Number(qChunkIdx ?? parsedJsonBody?.chunk_index);
      const totalChunks = Number(qTotalChunks ?? parsedJsonBody?.total_chunks);

      if (
        !Number.isInteger(totalChunks) ||
        totalChunks < 1 ||
        !Number.isInteger(chunkIndex) ||
        chunkIndex < 0 ||
        chunkIndex >= totalChunks
      ) {
        return jsonResponse(
          { error: 'Invalid chunk_index or total_chunks (must satisfy 0 <= chunk_index < total_chunks)' },
          400,
        );
      }

      let commitHash = normalizeCommitHash(customHash);
      if (!commitHash) {
        if (chunkIndex === 0) {
          commitHash = generateCommitHash();
        } else {
          return jsonResponse(
            { error: 'Missing or invalid commit_hash for chunk > 0 (pass the commit_hash returned from chunk 0)' },
            400,
          );
        }
      }

      let chunkBytes: Uint8Array;
      if (contentType.includes('multipart/form-data')) {
        const formData = await req.formData();
        const fileEntry = formData.get('file') ?? formData.get('chunk') ?? formData.get('archive');
        let fileObj: File | null = fileEntry instanceof File ? fileEntry : null;
        if (!fileObj) {
          for (const [, val] of formData.entries()) {
            if (val instanceof File) {
              fileObj = val;
              break;
            }
          }
        }
        if (!fileObj) {
          return jsonResponse({ error: 'Missing chunk file in multipart/form-data' }, 400);
        }
        chunkBytes = new Uint8Array(await fileObj.arrayBuffer());
      } else if (parsedJsonBody) {
        const b64 = typeof parsedJsonBody.chunk_base64 === 'string'
          ? parsedJsonBody.chunk_base64
          : typeof parsedJsonBody.zip_base64 === 'string'
            ? parsedJsonBody.zip_base64
            : '';
        if (!b64.trim()) {
          return jsonResponse({ error: 'Missing chunk_base64 in JSON payload' }, 400);
        }
        chunkBytes = decodeBase64(b64);
      } else {
        chunkBytes = new Uint8Array(await req.arrayBuffer());
      }

      if (chunkBytes.byteLength === 0) {
        return jsonResponse({ error: `Chunk ${chunkIndex} is empty` }, 400);
      }
      if (chunkBytes.byteLength > MAX_UPLOAD_BYTES) {
        return jsonResponse(
          { error: `Chunk ${chunkIndex} exceeds 50 MB single-object limit (${chunkBytes.byteLength} bytes)` },
          413,
        );
      }

      const chunkPath = `${repoId}/${commitHash}/chunks/part-${chunkIndex}`;
      const { error: chunkErr } = await supabase.storage
        .from(BUCKET)
        .upload(chunkPath, chunkBytes, {
          contentType: 'application/octet-stream',
          upsert: true,
        });

      if (chunkErr) {
        // Roll back any already-uploaded chunks for this failed upload session
        await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
        return jsonResponse(
          { error: `Chunk ${chunkIndex} upload failed (rolled back): ${chunkErr.message}` },
          500,
        );
      }

      return jsonResponse(
        {
          success: true,
          mode: 'chunk',
          repository_id: repoId,
          commit_hash: commitHash,
          chunk_index: chunkIndex,
          total_chunks: totalChunks,
          chunk_size: chunkBytes.byteLength,
          storage_path: chunkPath,
        },
        200,
        {
          'X-AP-Upload-Status': 'chunk-received',
          'X-AP-Commit-Hash': commitHash,
          'X-AP-Chunk-Index': String(chunkIndex),
          'X-AP-Chunk-Count': String(totalChunks),
          'X-AP-Archive-Size': String(chunkBytes.byteLength),
        },
      );
    }

    // ── Mode B2: Finalize chunked upload & create commit atomically ───────────
    if (effectiveAction === 'finalize' || effectiveAction === 'complete' || effectiveAction === 'merge') {
      const commitHash = normalizeCommitHash(customHash);
      const totalChunks = Number(qTotalChunks ?? parsedJsonBody?.total_chunks);
      const expectedTotalSizeRaw = Number(qTotalSize ?? parsedJsonBody?.total_size ?? 0);
      const expectedTotalSize =
        Number.isFinite(expectedTotalSizeRaw) && expectedTotalSizeRaw > 0
          ? expectedTotalSizeRaw
          : null;

      if (!commitHash) {
        return jsonResponse({ error: 'Missing or invalid commit_hash for finalize' }, 400);
      }
      if (!Number.isInteger(totalChunks) || totalChunks < 1) {
        return jsonResponse({ error: 'Invalid total_chunks for finalize' }, 400);
      }

      // 1. Verify ALL chunks exist and sum their byte sizes via HEAD
      let computedTotalSize = 0;
      const chunkSizes: number[] = [];
      const missingChunks: number[] = [];

      for (let i = 0; i < totalChunks; i++) {
        const chunkUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
        const headRes = await fetch(chunkUrl, {
          method: 'HEAD',
          headers: {
            Authorization: `Bearer ${supabaseServiceKey}`,
            apikey: supabaseServiceKey,
          },
        });
        if (!headRes.ok) {
          missingChunks.push(i);
          chunkSizes.push(0);
          continue;
        }
        const len = Number(headRes.headers.get('content-length') ?? '0');
        if (!Number.isFinite(len) || len <= 0) {
          missingChunks.push(i);
          chunkSizes.push(0);
          continue;
        }
        chunkSizes.push(len);
        computedTotalSize += len;
      }

      if (missingChunks.length > 0) {
        await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
        return jsonResponse(
          {
            error: `Incomplete chunked upload — missing chunk(s): ${missingChunks.join(', ')}. Partial upload has been rolled back.`,
          },
          400,
        );
      }

      if (expectedTotalSize !== null && computedTotalSize !== expectedTotalSize) {
        await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
        return jsonResponse(
          {
            error: `Size mismatch (expected ${expectedTotalSize} bytes, got ${computedTotalSize} bytes). Partial upload has been rolled back.`,
          },
          400,
        );
      }

      // 2. Validate ZIP magic bytes on part-0 (only reads first 4 bytes)
      const part0Url = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-0`;
      const magicRes = await fetch(part0Url, {
        headers: {
          Authorization: `Bearer ${supabaseServiceKey}`,
          apikey: supabaseServiceKey,
          Range: 'bytes=0-3',
        },
      });
      if (!magicRes.ok) {
        await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
        return jsonResponse({ error: 'Failed to verify ZIP header of chunk 0. Rolled back.' }, 500);
      }
      const magicBytes = new Uint8Array(await magicRes.arrayBuffer());
      if (!isValidZipMagic(magicBytes)) {
        await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
        return jsonResponse(
          { error: 'Invalid or corrupted ZIP archive header in chunk 0. Partial upload has been rolled back.' },
          400,
        );
      }

      const finalMessage = commitMessage || 'Automated chunked direct upload';
      const requestedFinalProvider =
        url.searchParams.get('storage_provider') ??
        req.headers.get('x-storage-provider') ??
        (typeof parsedJsonBody?.storage_provider === 'string'
          ? parsedJsonBody.storage_provider
          : '');
      const effectiveProvider = await resolveCommitStorageProvider(
        supabase,
        requestedFinalProvider,
        'chunk_main_fresh',
      );

      let finalStorageMode: 'merged' | 'chunked' = 'chunked';
      let finalStoragePath = `${repoId}/${commitHash}/manifest.json`;
      let finalMegaFolderId: string | null = null;
      let finalMegaArchiveNodeId: string | null = null;
      let finalDriveFolderId: string | null = null;
      let finalDriveArchiveFileId: string | null = null;
      let preParsedEntries: ParsedZipEntryMeta[] | null = null;

      if (effectiveProvider === 'mega') {
        try {
          preParsedEntries = await readChunkedZipCentralDirectory(
            supabaseUrl,
            supabaseServiceKey,
            repoId,
            commitHash,
            chunkSizes,
          );
        } catch {
          preParsedEntries = [];
        }

        try {
          const { data: repoMegaRow } = await supabase
            .from('repositories')
            .select('mega_folder_id')
            .eq('id', repoId)
            .maybeSingle();

          const { repoFolderId, commitFolderId, commitFolder } = await ensureMegaCommitFolder(
            repoId,
            commitHash,
            repoMegaRow?.mega_folder_id,
          );
          finalMegaFolderId = commitFolderId;

          if (repoMegaRow && !repoMegaRow.mega_folder_id && repoFolderId) {
            await supabase
              .from('repositories')
              .update({ mega_folder_id: repoFolderId })
              .eq('id', repoId);
          }

          const megaStream = new ReadableStream<Uint8Array>({
            async start(controller) {
              try {
                for (let i = 0; i < totalChunks; i++) {
                  const cUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
                  const cRes = await fetch(cUrl, {
                    headers: {
                      Authorization: `Bearer ${supabaseServiceKey}`,
                      apikey: supabaseServiceKey,
                    },
                  });
                  if (!cRes.ok || !cRes.body) {
                    throw new Error(`Failed to read chunk ${i} (${cRes.status})`);
                  }
                  const reader = cRes.body.getReader();
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value && value.byteLength > 0) controller.enqueue(value);
                  }
                }
                controller.close();
              } catch (e) {
                controller.error(e);
              }
            },
          });

          const uploaded = await uploadStreamToMega({
            name: 'source.zip',
            targetFolder: commitFolder,
            stream: megaStream,
            sizeBytes: computedTotalSize,
          });
          finalMegaArchiveNodeId = uploaded.nodeId;
          finalStorageMode = computedTotalSize > MAX_UPLOAD_BYTES ? 'chunked' : 'merged';
          finalStoragePath = `AP-Cloud/repos/${repoId}/commits/${commitHash}/source.zip`;

          const chunkPaths = Array.from(
            { length: totalChunks },
            (_, i) => `${repoId}/${commitHash}/chunks/part-${i}`,
          );
          await supabase.storage.from(BUCKET).remove(chunkPaths);
        } catch (megaErr: unknown) {
          if (finalMegaFolderId) {
            await deleteMegaNode(finalMegaFolderId).catch(() => undefined);
          }
          await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
          const mMsg = megaErr instanceof Error ? megaErr.message : String(megaErr);
          return jsonResponse({ error: `MEGA finalize failed (rolled back): ${mMsg}` }, 500);
        }
      } else if (effectiveProvider === 'google_drive') {
        try {
          preParsedEntries = await readChunkedZipCentralDirectory(
            supabaseUrl,
            supabaseServiceKey,
            repoId,
            commitHash,
            chunkSizes,
          );
        } catch {
          preParsedEntries = [];
        }

        try {
          const { data: repoDriveRow } = await supabase
            .from('repositories')
            .select('drive_folder_id')
            .eq('id', repoId)
            .maybeSingle();

          const { repoFolderId, commitFolderId } = await ensureCommitFolder(
            repoId,
            commitHash,
            repoDriveRow?.drive_folder_id,
          );
          finalDriveFolderId = commitFolderId;

          if (repoDriveRow && !repoDriveRow.drive_folder_id) {
            await supabase
              .from('repositories')
              .update({ drive_folder_id: repoFolderId })
              .eq('id', repoId);
          }

          const sessionUrl = await createResumableUploadSession({
            name: 'source.zip',
            parentId: commitFolderId,
            mimeType: 'application/zip',
            totalSizeBytes: computedTotalSize,
          });

          let offset = 0;
          for (let i = 0; i < totalChunks; i++) {
            const cUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
            const cRes = await fetch(cUrl, {
              headers: {
                Authorization: `Bearer ${supabaseServiceKey}`,
                apikey: supabaseServiceKey,
              },
            });
            if (!cRes.ok) throw new Error(`Failed to read chunk ${i} (${cRes.status})`);
            const chunkBytes = new Uint8Array(await cRes.arrayBuffer());
            const putRes = await uploadChunkToResumableSession({
              sessionUrl,
              chunk: chunkBytes,
              startByte: offset,
              endByteInclusive: offset + chunkBytes.byteLength - 1,
              totalSizeBytes: computedTotalSize,
              mimeType: 'application/zip',
            });
            offset += chunkBytes.byteLength;
            if (putRes.completed && putRes.file?.id) {
              finalDriveArchiveFileId = putRes.file.id;
            }
          }

          if (!finalDriveArchiveFileId) {
            throw new Error('Google Drive resumable upload did not return file ID');
          }

          finalStorageMode = computedTotalSize > MAX_UPLOAD_BYTES ? 'chunked' : 'merged';
          finalStoragePath = `AP-Cloud Storage/repos/${repoId}/commits/${commitHash}/source.zip`;

          const chunkPaths = Array.from(
            { length: totalChunks },
            (_, i) => `${repoId}/${commitHash}/chunks/part-${i}`,
          );
          await supabase.storage.from(BUCKET).remove(chunkPaths);
        } catch (driveErr: unknown) {
          if (finalDriveFolderId) {
            await deleteFileOrFolder(finalDriveFolderId).catch(() => undefined);
          }
          await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
          const dMsg = driveErr instanceof Error ? driveErr.message : String(driveErr);
          return jsonResponse({ error: `Google Drive finalize failed (rolled back): ${dMsg}` }, 500);
        }
      } else if (computedTotalSize > MAX_UPLOAD_BYTES) {
        // Save manifest.json and keep chunks intact (same format as Manual Upload > 50 MB)
        const manifest = JSON.stringify({
          version: 1,
          chunked: true,
          totalChunks,
          totalSize: computedTotalSize,
          chunkPattern: 'chunks/part-{i}',
          createdAt: new Date().toISOString(),
        });
        const { error: manifestErr } = await supabase.storage
          .from(BUCKET)
          .upload(finalStoragePath, new Blob([manifest], { type: 'application/json' }), {
            contentType: 'application/json',
            upsert: true,
          });
        if (manifestErr) {
          await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
          return jsonResponse(
            { error: `Failed to save manifest.json (rolled back): ${manifestErr.message}` },
            500,
          );
        }
      } else {
        // <= 50 MB: stream chunks sequentially into source.zip and clean up chunks
        finalStorageMode = 'merged';
        finalStoragePath = `${repoId}/${commitHash}/source.zip`;

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for (let i = 0; i < totalChunks; i++) {
                const cUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
                const res = await fetch(cUrl, {
                  headers: {
                    Authorization: `Bearer ${supabaseServiceKey}`,
                    apikey: supabaseServiceKey,
                  },
                });
                if (!res.ok || !res.body) {
                  throw new Error(`Missing chunk ${i} during merge`);
                }
                const reader = res.body.getReader();
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (value) controller.enqueue(value);
                }
              }
              controller.close();
            } catch (err) {
              controller.error(err);
            }
          },
        });

        const uploadUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${finalStoragePath}`;
        const uploadRes = await fetch(uploadUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${supabaseServiceKey}`,
            apikey: supabaseServiceKey,
            'Content-Type': 'application/zip',
            'Content-Length': String(computedTotalSize),
            'x-upsert': 'true',
          },
          body: stream,
          // @ts-ignore Deno duplex streaming
          duplex: 'half',
        });

        if (!uploadRes.ok) {
          const errText = await uploadRes.text().catch(() => '');
          await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
          return jsonResponse(
            { error: `Failed to merge chunks into source.zip (rolled back): ${errText}` },
            500,
          );
        }

        const chunkPaths = Array.from(
          { length: totalChunks },
          (_, i) => `${repoId}/${commitHash}/chunks/part-${i}`,
        );
        await supabase.storage.from(BUCKET).remove(chunkPaths);
      }

      // 2b. Extract File Index from exact ZIP Central Directory (handles > 50 MB / multi-chunk CD)
      const parentCommitHint = normalizeCommitHash(
        url.searchParams.get('parent_commit') ??
          url.searchParams.get('base_commit') ??
          url.searchParams.get('base_commit_hash') ??
          req.headers.get('x-parent-commit') ??
          req.headers.get('x-base-commit') ??
          (typeof parsedJsonBody?.parent_commit_hash === 'string'
            ? parsedJsonBody.parent_commit_hash
            : typeof parsedJsonBody?.base_commit_hash === 'string'
              ? parsedJsonBody.base_commit_hash
              : typeof parsedJsonBody?.base_commit === 'string'
                ? parsedJsonBody.base_commit
                : ''),
      ) || null;
      let parsedEntries: ParsedZipEntryMeta[] = preParsedEntries ?? [];
      if (preParsedEntries === null) {
        try {
          if (finalStorageMode === 'merged') {
            const { data: mergedBlob } = await supabase.storage.from(BUCKET).download(finalStoragePath);
            if (mergedBlob) {
              const mergedBytes = new Uint8Array(await mergedBlob.arrayBuffer());
              parsedEntries = parseZipCentralDirectory(mergedBytes);
              const serverShaMap = await computeZipEntrySha256Map(mergedBytes);
              for (const [k, v] of serverShaMap.entries()) {
                if (!clientSha256Map.has(k)) clientSha256Map.set(k, v);
              }
            }
          } else {
            parsedEntries = await readChunkedZipCentralDirectory(
              supabaseUrl,
              supabaseServiceKey,
              repoId,
              commitHash,
              chunkSizes,
            );
          }
        } catch {
          // non-fatal — index can still be saved with empty/minimal entries
        }
      }

      const indexMeta = await buildAndSaveEdgeFileIndex(supabase, {
        repoId,
        commitHash,
        parentCommitHash: parentCommitHint,
        storageMode: finalStorageMode,
        chunkCount: totalChunks,
        entries: parsedEntries,
        uploadMode,
        inheritedPaths,
        sha256Map: clientSha256Map,
        driveCommitFolderId: finalDriveFolderId,
        megaCommitFolderId: finalMegaFolderId,
      });

      // 3. Insert commit row ONLY after storage + file-index.json are 100% verified
      const { commitRow, commitErr } = await insertCommitRecord(supabase, {
        repoId,
        commitHash,
        message: finalMessage,
        archiveSize: computedTotalSize,
        chunkCount: totalChunks,
        storageMode: finalStorageMode,
        fileIndexSummary: indexMeta.summary as unknown as Record<string, unknown>,
        parentCommitHash: indexMeta.parentCommitHash,
        storageProvider: effectiveProvider,
        driveFolderId: finalDriveFolderId,
        driveArchiveFileId: finalDriveArchiveFileId,
        driveIndexFileId: indexMeta.driveIndexFileId,
        megaFolderId: finalMegaFolderId,
        megaArchiveNodeId: finalMegaArchiveNodeId,
        megaIndexNodeId: indexMeta.megaIndexNodeId,
      });

      if (commitErr) {
        if (finalMegaFolderId) await deleteMegaNode(finalMegaFolderId).catch(() => undefined);
        if (finalDriveFolderId) await deleteFileOrFolder(finalDriveFolderId).catch(() => undefined);
        await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
        return jsonResponse({ error: `Failed to record commit (rolled back): ${commitErr.message}` }, 500);
      }

      if (linkRow?.id) {
        supabase
          .from('repo_commit_links')
          .update({ last_used_at: new Date().toISOString() })
          .eq('id', linkRow.id)
          .then(() => undefined, (e) => console.error('last_used_at update err:', e));
      }

      void syncAppSaveSyncMetadata(
        supabase,
        repoId,
        null,
        req.headers.get('x-local-folder-path') ??
          (typeof parsedJsonBody?.local_folder_path === 'string'
            ? parsedJsonBody.local_folder_path
            : null),
      );

      const modeBStorageLocation =
        effectiveProvider === 'mega'
          ? `AP-Cloud/repos/${repoId}/commits/${commitHash}`
          : effectiveProvider === 'google_drive'
            ? `AP-Cloud Storage/repos/${repoId}/commits/${commitHash}`
            : `repo-storage/${repoId}/${commitHash}`;

      return jsonResponse(
        {
          success: true,
          mode: finalStorageMode,
          storage_provider: effectiveProvider,
          storage_location: modeBStorageLocation,
          ...(finalMegaFolderId ? { mega_folder_id: finalMegaFolderId } : {}),
          ...(finalMegaArchiveNodeId ? { mega_archive_node_id: finalMegaArchiveNodeId } : {}),
          ...(indexMeta.megaIndexNodeId ? { mega_index_node_id: indexMeta.megaIndexNodeId } : {}),
          ...(finalDriveFolderId ? { drive_folder_id: finalDriveFolderId } : {}),
          ...(finalDriveArchiveFileId ? { drive_archive_file_id: finalDriveArchiveFileId } : {}),
          ...(indexMeta.driveIndexFileId ? { drive_index_file_id: indexMeta.driveIndexFileId } : {}),
          repository_id: repoId,
          repository_name: repo.name,
          commit: commitRow,
          archive_size: computedTotalSize,
          chunk_count: totalChunks,
          storage_path: finalStoragePath,
          file_index_path: indexMeta.indexPath,
          file_index_summary: indexMeta.summary,
        },
        201,
        {
          'X-AP-Upload-Status': 'committed',
          'X-AP-Commit-Hash': commitHash,
          'X-AP-Storage-Mode': finalStorageMode,
          'X-AP-Storage-Provider': effectiveProvider,
          'X-AP-Archive-Size': String(computedTotalSize),
          'X-AP-Chunk-Count': String(totalChunks),
          'X-AP-File-Count': String(indexMeta.summary.total_files),
          'X-AP-Added-Count': String(indexMeta.summary.added_count),
          'X-AP-Modified-Count': String(indexMeta.summary.modified_count),
          'X-AP-Unchanged-Count': String(indexMeta.summary.unchanged_count),
          'X-AP-Index-Path': indexMeta.indexPath,
        },
      );
    }

    // ── Mode A: Single-request upload (<= 50 MB for Supabase; unrestricted single archive for MEGA) ────────
    const requestedProviderEarly =
      url.searchParams.get('storage_provider') ??
      req.headers.get('x-storage-provider') ??
      (typeof parsedJsonBody?.storage_provider === 'string'
        ? parsedJsonBody.storage_provider
        : '');
    const effectiveProviderEarly = await resolveCommitStorageProvider(
      supabase,
      requestedProviderEarly,
      'source_zip',
    );
    const enforceSupabaseSingleLimit = effectiveProviderEarly !== 'mega';
    let zipBytes: Uint8Array | null = null;

    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const msgField = formData.get('message');
      if (typeof msgField === 'string' && msgField.trim()) {
        commitMessage = msgField.trim();
      }
      const hashField = formData.get('commit_hash');
      if (typeof hashField === 'string' && hashField.trim()) {
        customHash = hashField.trim();
      }
      const modeField = formData.get('upload_mode') ?? formData.get('mode');
      if (typeof modeField === 'string' && modeField.trim().toLowerCase() === 'delta') {
        uploadMode = 'delta';
      }
      const parentField =
        formData.get('base_commit_hash') ??
        formData.get('base_commit') ??
        formData.get('parent_commit_hash') ??
        formData.get('parent_commit');
      if (typeof parentField === 'string' && parentField.trim()) {
        formParentCommitHint = parentField.trim();
      }
      const inheritField = formData.get('inherited_paths');
      if (typeof inheritField === 'string' && inheritField.trim()) {
        try {
          const parsed = JSON.parse(inheritField);
          if (Array.isArray(parsed)) {
            inheritedPaths = parsed.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0);
            if (inheritedPaths.length > 0) uploadMode = 'delta';
          }
        } catch {
          // ignore malformed inherited_paths form field
        }
      }
      const hashesField = formData.get('file_hashes');
      if (typeof hashesField === 'string' && hashesField.trim()) {
        try {
          const parsed = JSON.parse(hashesField) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') {
            for (const [p, h] of Object.entries(parsed)) {
              if (typeof p === 'string' && isSha256Hex(h)) {
                clientSha256Map.set(p, h.toLowerCase());
              }
            }
          }
        } catch {
          // ignore malformed file_hashes form field
        }
      }

      const uploadedFiles: { path: string; file: File }[] = [];
      for (const [key, value] of formData.entries()) {
        if (value instanceof File) {
          const rawPath = value.name || key;
          uploadedFiles.push({ path: rawPath, file: value });
        }
      }

      if (uploadedFiles.length === 0) {
        return jsonResponse({ error: 'No files found in multipart/form-data payload' }, 400);
      }

      // If a single .zip archive was uploaded, use it directly
      if (
        uploadedFiles.length === 1 &&
        (uploadedFiles[0].file.name.toLowerCase().endsWith('.zip') ||
          uploadedFiles[0].file.type === 'application/zip' ||
          uploadedFiles[0].file.type === 'application/x-zip-compressed')
      ) {
        const buf = new Uint8Array(await uploadedFiles[0].file.arrayBuffer());
        if (enforceSupabaseSingleLimit && buf.byteLength > MAX_UPLOAD_BYTES) {
          return jsonResponse(
            {
              error:
                'Archive exceeds 50 MB single-request limit. Use chunked direct upload (?action=chunk + ?action=finalize).',
            },
            413,
          );
        }
        zipBytes = buf;
      } else {
        // Pack multiple individual files into source.zip
        const zipInput: Record<string, Uint8Array> = {};
        let totalSize = 0;
        for (const item of uploadedFiles) {
          const clean = sanitizeZipPath(item.path);
          if (!clean) continue;
          const bytes = new Uint8Array(await item.file.arrayBuffer());
          totalSize += bytes.byteLength;
          if (enforceSupabaseSingleLimit && totalSize > MAX_UPLOAD_BYTES) {
            return jsonResponse(
              {
                error:
                  'Total upload exceeds 50 MB single-request limit. Zip locally and use chunked direct upload (?action=chunk + ?action=finalize).',
              },
              413,
            );
          }
          zipInput[clean] = bytes;
        }
        if (Object.keys(zipInput).length === 0) {
          return jsonResponse({ error: 'No valid file paths found in upload' }, 400);
        }
        zipBytes = zipSync(zipInput, { level: 6 });
      }
    } else if (parsedJsonBody) {
      if (typeof parsedJsonBody?.zip_base64 === 'string' && parsedJsonBody.zip_base64.trim()) {
        zipBytes = decodeBase64(parsedJsonBody.zip_base64);
      } else if (Array.isArray(parsedJsonBody?.files) && parsedJsonBody.files.length > 0) {
        const encoder = new TextEncoder();
        const zipInput: Record<string, Uint8Array> = {};
        let totalSize = 0;

        for (const entry of parsedJsonBody.files) {
          if (!entry || typeof entry.path !== 'string' || typeof entry.content !== 'string') {
            return jsonResponse({ error: 'Each file in files[] must have string "path" and "content"' }, 400);
          }
          const clean = sanitizeZipPath(entry.path);
          if (!clean) {
            return jsonResponse({ error: `Invalid file path: ${entry.path}` }, 400);
          }
          const bytes =
            entry.encoding === 'base64'
              ? decodeBase64(entry.content)
              : encoder.encode(entry.content);
          totalSize += bytes.byteLength;
          if (enforceSupabaseSingleLimit && totalSize > MAX_UPLOAD_BYTES) {
            return jsonResponse({ error: 'Total upload exceeds 50 MB single-request limit' }, 413);
          }
          zipInput[clean] = bytes;
        }
        zipBytes = zipSync(zipInput, { level: 6 });
      } else {
        return jsonResponse(
          { error: 'JSON payload must include either "zip_base64" or non-empty "files" array' },
          400,
        );
      }
    } else {
      // Raw binary ZIP (application/zip or application/octet-stream)
      const buf = new Uint8Array(await req.arrayBuffer());
      if (buf.byteLength === 0) {
        return jsonResponse({ error: 'Empty request body' }, 400);
      }
      if (enforceSupabaseSingleLimit && buf.byteLength > MAX_UPLOAD_BYTES) {
        return jsonResponse(
          {
            error:
              'Archive exceeds 50 MB single-request limit. Use chunked direct upload (?action=chunk + ?action=finalize).',
          },
          413,
        );
      }
      zipBytes = buf;
    }

    // 4. Lightweight ZIP header validation (avoids full unzipSync RAM spike in Deno)
    if (!isValidZipMagic(zipBytes)) {
      return jsonResponse({ error: 'Invalid or corrupted ZIP archive' }, 400);
    }

    // 5. Finalize commit hash & message
    const commitHash = normalizeCommitHash(customHash) || generateCommitHash();
    const finalMessage = commitMessage || 'Automated direct upload';

    // 6. Upload source.zip (MEGA / Google Drive / Supabase repo-storage)
    const effectiveProvider = effectiveProviderEarly;
    const useMega = effectiveProvider === 'mega';
    const useGoogleDrive = effectiveProvider === 'google_drive';
    const storagePath =
      effectiveProvider === 'mega'
        ? `AP-Cloud/repos/${repoId}/commits/${commitHash}/source.zip`
        : effectiveProvider === 'google_drive'
          ? `AP-Cloud Storage/repos/${repoId}/commits/${commitHash}/source.zip`
          : `${repoId}/${commitHash}/source.zip`;
    let driveCommitFolderId: string | null = null;
    let driveArchiveFileId: string | null = null;
    let megaCommitFolderId: string | null = null;
    let megaArchiveNodeId: string | null = null;

    if (useMega) {
      try {
        const { data: repoMegaRow } = await supabase
          .from('repositories')
          .select('mega_folder_id')
          .eq('id', repoId)
          .maybeSingle();

        const { repoFolderId, commitFolderId, commitFolder } = await ensureMegaCommitFolder(
          repoId,
          commitHash,
          repoMegaRow?.mega_folder_id,
        );
        megaCommitFolderId = commitFolderId;

        if (repoMegaRow && !repoMegaRow.mega_folder_id && repoFolderId) {
          await supabase
            .from('repositories')
            .update({ mega_folder_id: repoFolderId })
            .eq('id', repoId);
        }

        const uploadedArchive = await uploadBytesToMega({
          name: 'source.zip',
          targetFolder: commitFolder,
          content: zipBytes,
        });
        megaArchiveNodeId = uploadedArchive.nodeId;
      } catch (megaErr: unknown) {
        if (megaCommitFolderId) {
          await deleteMegaNode(megaCommitFolderId).catch(() => undefined);
        }
        const mMsg = megaErr instanceof Error ? megaErr.message : String(megaErr);
        return jsonResponse({ error: `MEGA upload failed: ${mMsg}` }, 500);
      }
    } else if (useGoogleDrive) {
      try {
        const { data: repoDriveRow } = await supabase
          .from('repositories')
          .select('drive_folder_id')
          .eq('id', repoId)
          .maybeSingle();

        const { repoFolderId, commitFolderId } = await ensureCommitFolder(
          repoId,
          commitHash,
          repoDriveRow?.drive_folder_id,
        );
        driveCommitFolderId = commitFolderId;

        if (repoDriveRow && !repoDriveRow.drive_folder_id) {
          await supabase
            .from('repositories')
            .update({ drive_folder_id: repoFolderId })
            .eq('id', repoId);
        }

        const uploadedArchive = await uploadFile({
          name: 'source.zip',
          parentId: commitFolderId,
          content: zipBytes,
          mimeType: 'application/zip',
        });
        driveArchiveFileId = uploadedArchive.id;
      } catch (driveErr: unknown) {
        if (driveCommitFolderId) {
          await deleteFileOrFolder(driveCommitFolderId).catch(() => undefined);
        }
        const dMsg = driveErr instanceof Error ? driveErr.message : String(driveErr);
        return jsonResponse({ error: `Google Drive upload failed: ${dMsg}` }, 500);
      }
    } else {
      const { error: uploadErr } = await supabase.storage
        .from(BUCKET)
        .upload(storagePath, zipBytes, {
          contentType: 'application/zip',
          upsert: true,
        });

      if (uploadErr) {
        return jsonResponse({ error: `Storage upload failed: ${uploadErr.message}` }, 500);
      }
    }

    // 6b. Build & save File Index from ZIP Central Directory + SHA-256
    const parentCommitHint = normalizeCommitHash(
      url.searchParams.get('parent_commit') ??
        url.searchParams.get('base_commit') ??
        url.searchParams.get('base_commit_hash') ??
        req.headers.get('x-parent-commit') ??
        req.headers.get('x-base-commit') ??
        formParentCommitHint ??
        (typeof parsedJsonBody?.parent_commit_hash === 'string'
          ? parsedJsonBody.parent_commit_hash
          : typeof parsedJsonBody?.base_commit_hash === 'string'
            ? parsedJsonBody.base_commit_hash
            : typeof parsedJsonBody?.base_commit === 'string'
              ? parsedJsonBody.base_commit
              : ''),
    ) || null;
    const singleEntries = parseZipCentralDirectory(zipBytes);
    const serverShaMap = await computeZipEntrySha256Map(zipBytes);
    for (const [k, v] of serverShaMap.entries()) {
      if (!clientSha256Map.has(k)) clientSha256Map.set(k, v);
    }
    const singleIndexMeta = await buildAndSaveEdgeFileIndex(supabase, {
      repoId,
      commitHash,
      parentCommitHash: parentCommitHint,
      storageMode: 'direct',
      chunkCount: 1,
      entries: singleEntries,
      uploadMode,
      inheritedPaths,
      sha256Map: clientSha256Map,
      driveCommitFolderId,
      megaCommitFolderId,
    });

    // 7. Insert commit record into commits table (with safe fallback if optional columns don't exist yet)
    const { commitRow, commitErr } = await insertCommitRecord(supabase, {
      repoId,
      commitHash,
      message: finalMessage,
      archiveSize: zipBytes.byteLength,
      chunkCount: 1,
      storageMode: 'direct',
      fileIndexSummary: singleIndexMeta.summary as unknown as Record<string, unknown>,
      parentCommitHash: singleIndexMeta.parentCommitHash,
      storageProvider: useMega ? 'mega' : useGoogleDrive ? 'google_drive' : 'supabase',
      driveFolderId: driveCommitFolderId,
      driveArchiveFileId,
      driveIndexFileId: singleIndexMeta.driveIndexFileId,
      megaFolderId: megaCommitFolderId,
      megaArchiveNodeId,
      megaIndexNodeId: singleIndexMeta.megaIndexNodeId,
    });

    if (commitErr) {
      // Best-effort cleanup of uploaded zip if DB insert fails
      if (megaCommitFolderId) {
        await deleteMegaNode(megaCommitFolderId).catch(() => undefined);
      } else if (driveCommitFolderId) {
        await deleteFileOrFolder(driveCommitFolderId).catch(() => undefined);
      } else {
        await cleanupCommitArtifacts(supabase, repoId, commitHash, 0);
      }
      return jsonResponse({ error: `Failed to record commit: ${commitErr.message}` }, 500);
    }

    // 8. Update last_used_at & sync AP Save Sync manifest metadata (non-blocking)
    if (linkRow?.id) {
      supabase
        .from('repo_commit_links')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', linkRow.id)
        .then(() => undefined, (e) => console.error('last_used_at update err:', e));
    }

    void syncAppSaveSyncMetadata(
      supabase,
      repoId,
      zipBytes,
      req.headers.get('x-local-folder-path') ??
        (typeof parsedJsonBody?.local_folder_path === 'string'
          ? parsedJsonBody.local_folder_path
          : null),
    );

    const modeAStorageLocation =
      effectiveProvider === 'mega'
        ? `AP-Cloud/repos/${repoId}/commits/${commitHash}`
        : effectiveProvider === 'google_drive'
          ? `AP-Cloud Storage/repos/${repoId}/commits/${commitHash}`
          : `repo-storage/${repoId}/${commitHash}`;

    return jsonResponse(
      {
        success: true,
        storage_provider: effectiveProvider,
        storage_location: modeAStorageLocation,
        ...(megaCommitFolderId ? { mega_folder_id: megaCommitFolderId } : {}),
        ...(megaArchiveNodeId ? { mega_archive_node_id: megaArchiveNodeId } : {}),
        ...(singleIndexMeta.megaIndexNodeId
          ? { mega_index_node_id: singleIndexMeta.megaIndexNodeId }
          : {}),
        ...(driveCommitFolderId ? { drive_folder_id: driveCommitFolderId } : {}),
        ...(driveArchiveFileId ? { drive_archive_file_id: driveArchiveFileId } : {}),
        ...(singleIndexMeta.driveIndexFileId
          ? { drive_index_file_id: singleIndexMeta.driveIndexFileId }
          : {}),
        repository_id: repoId,
        repository_name: repo.name,
        commit: commitRow,
        archive_size: zipBytes.byteLength,
        storage_path: storagePath,
        file_index_path: singleIndexMeta.indexPath,
        file_index_summary: singleIndexMeta.summary,
      },
      201,
      {
        'X-AP-Upload-Status': 'committed',
        'X-AP-Commit-Hash': commitHash,
        'X-AP-Storage-Mode': 'direct',
        'X-AP-Storage-Provider': effectiveProvider,
        'X-AP-Archive-Size': String(zipBytes.byteLength),
        'X-AP-Chunk-Count': '1',
        'X-AP-File-Count': String(singleIndexMeta.summary.total_files),
        'X-AP-Added-Count': String(singleIndexMeta.summary.added_count),
        'X-AP-Modified-Count': String(singleIndexMeta.summary.modified_count),
        'X-AP-Unchanged-Count': String(singleIndexMeta.summary.unchanged_count),
        'X-AP-Index-Path': singleIndexMeta.indexPath,
      },
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('repo-commit-upload error:', err);
    return jsonResponse({ error: msg }, 500);
  }
});

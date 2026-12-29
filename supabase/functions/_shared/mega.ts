// supabase/functions/_shared/mega.ts
// Shared MEGA storage client for AP-Cloud Supabase Edge Functions using npm:megajs@1.
//
// Security:
//   - Reads credentials exclusively from Supabase Edge Function Secrets (Deno.env):
//       MEGA_EMAIL
//       MEGA_PASSWORD
//       MEGA_ROOT_FOLDER (optional, default: 'AP-Cloud')
//   - Never hardcodes credentials or exposes them to Frontend (`src/`).

import { Storage } from 'npm:megajs@1';
import { Readable } from 'node:stream';

export interface MegaConfig {
  email: string;
  password: string;
  rootFolderName: string;
}

export interface MegaNodeInfo {
  nodeId: string;
  name: string;
  size: number;
  directory: boolean;
}

export interface MegaStreamResult {
  stream: ReadableStream<Uint8Array>;
  status: number;
  contentLength: number | null;
  contentRange: string | null;
  totalSize: number;
  name: string;
}

// Minimal typed view over megajs MutableFile / File objects
interface MegaFileLike {
  nodeId?: string;
  name?: string;
  size?: number;
  directory?: boolean;
  children?: MegaFileLike[];
  mkdir: (
    options: { name: string } | string,
    cb?: (err: Error | null, dir: MegaFileLike) => void,
  ) => Promise<MegaFileLike>;
  download: (
    options?: { start?: number; end?: number; returnCiphertext?: boolean },
  ) => NodeJS.ReadableStream;
  delete: (permanent?: boolean) => Promise<void>;
}

interface MegaStorageLike {
  ready: Promise<MegaStorageLike>;
  root: MegaFileLike;
  files: Record<string, MegaFileLike>;
  key?: Uint8Array;
  api?: {
    request: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  };
  upload: (
    options: { name: string; size?: number; target?: MegaFileLike; maxConnections?: number },
    data?: Uint8Array | NodeJS.ReadableStream,
  ) => { complete: Promise<MegaFileLike> };
  reload: (force?: boolean) => Promise<MegaStorageLike>;
}

const SESSION_MAX_AGE_MS = 20 * 60 * 1000; // Refresh session every 20 minutes
const MAX_FOLDER_CACHE = 500;

let cachedSession: { email: string; storage: MegaStorageLike; createdAt: number } | null = null;
let inflightLogin: Promise<MegaStorageLike> | null = null;
const folderCache = new Map<string, MegaFileLike>();
const inflightFolderCreates = new Map<string, Promise<MegaFileLike>>();

// ─── Env & Config Helpers ─────────────────────────────────────────────────────

export function isMegaConfigured(): boolean {
  const email = (Deno.env.get('MEGA_EMAIL') ?? '').trim();
  const password = Deno.env.get('MEGA_PASSWORD') ?? '';
  return Boolean(email && password);
}

export function getMegaConfig(): MegaConfig {
  const email = (Deno.env.get('MEGA_EMAIL') ?? '').trim();
  const password = Deno.env.get('MEGA_PASSWORD') ?? '';
  const rootFolderName = (Deno.env.get('MEGA_ROOT_FOLDER') ?? 'AP-Cloud').trim() || 'AP-Cloud';

  const missing: string[] = [];
  if (!email) missing.push('MEGA_EMAIL');
  if (!password) missing.push('MEGA_PASSWORD');

  if (missing.length > 0) {
    throw new Error(`Missing required MEGA environment variable(s): ${missing.join(', ')}`);
  }

  return { email, password, rootFolderName };
}

export async function getMegaStorage(): Promise<MegaStorageLike> {
  const config = getMegaConfig();
  const now = Date.now();

  if (
    cachedSession &&
    cachedSession.email === config.email &&
    now - cachedSession.createdAt < SESSION_MAX_AGE_MS
  ) {
    return cachedSession.storage;
  }

  if (inflightLogin) return inflightLogin;

  inflightLogin = (async () => {
    const storage = new Storage({
      email: config.email,
      password: config.password,
      userAgent: 'AP-Cloud-Edge/1.0',
      keepalive: false,
    }) as unknown as MegaStorageLike;

    await storage.ready;
    folderCache.clear();
    cachedSession = { email: config.email, storage, createdAt: Date.now() };
    return storage;
  })();

  try {
    return await inflightLogin;
  } catch (err) {
    cachedSession = null;
    throw err;
  } finally {
    inflightLogin = null;
  }
}

// ─── Folder Helpers (Idempotent + Cached) ─────────────────────────────────────

function cacheFolder(key: string, node: MegaFileLike): void {
  if (folderCache.has(key)) {
    folderCache.delete(key);
  } else if (folderCache.size >= MAX_FOLDER_CACHE) {
    const oldest = folderCache.keys().next().value;
    if (oldest) folderCache.delete(oldest);
  }
  folderCache.set(key, node);
}

function findChildFolder(parent: MegaFileLike, name: string): MegaFileLike | null {
  const children = parent.children ?? [];
  for (const child of children) {
    if (child.directory && child.name === name) {
      return child;
    }
  }
  return null;
}

export async function ensureMegaChildFolder(
  parent: MegaFileLike,
  name: string,
): Promise<MegaFileLike> {
  const cleanName = name.trim();
  if (!cleanName) throw new Error('ensureMegaChildFolder requires non-empty folder name');

  const parentKey = parent.nodeId ?? 'root';
  const cacheKey = `${parentKey}/${cleanName}`;
  const cached = folderCache.get(cacheKey);
  if (cached) return cached;

  const inflight = inflightFolderCreates.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    const existing = findChildFolder(parent, cleanName);
    if (existing) {
      cacheFolder(cacheKey, existing);
      return existing;
    }

    const created = await parent.mkdir({ name: cleanName });
    if (!created?.nodeId) {
      throw new Error(`MEGA mkdir("${cleanName}") did not return a nodeId`);
    }
    cacheFolder(cacheKey, created);
    return created;
  })();

  inflightFolderCreates.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightFolderCreates.delete(cacheKey);
  }
}

export async function findMegaNodeById(nodeId: string): Promise<MegaFileLike | null> {
  const cleanId = nodeId.trim();
  if (!cleanId) return null;

  const storage = await getMegaStorage();
  if (storage.files[cleanId]) return storage.files[cleanId];

  // Reload once in case the node was created by another invocation
  await storage.reload(true);
  return storage.files[cleanId] ?? null;
}

export async function ensureMegaRootFolder(): Promise<MegaFileLike> {
  const config = getMegaConfig();
  const storage = await getMegaStorage();
  return ensureMegaChildFolder(storage.root, config.rootFolderName);
}

export async function ensureMegaFolderPath(segments: string[]): Promise<MegaFileLike> {
  let current = await ensureMegaRootFolder();
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    current = await ensureMegaChildFolder(current, seg);
  }
  return current;
}

export async function ensureMegaRepoFolder(
  repoId: string,
  existingRepoFolderId?: string | null,
): Promise<MegaFileLike> {
  if (existingRepoFolderId && existingRepoFolderId.trim()) {
    const existing = await findMegaNodeById(existingRepoFolderId);
    if (existing && existing.directory) return existing;
  }
  return ensureMegaFolderPath(['repos', repoId]);
}

export async function ensureMegaCommitFolder(
  repoId: string,
  commitHash: string,
  existingRepoFolderId?: string | null,
  existingCommitFolderId?: string | null,
): Promise<{ repoFolderId: string; commitFolderId: string; commitFolder: MegaFileLike }> {
  const repoFolder = await ensureMegaRepoFolder(repoId, existingRepoFolderId);
  const repoFolderId = repoFolder.nodeId ?? '';

  if (existingCommitFolderId && existingCommitFolderId.trim()) {
    const existingCommit = await findMegaNodeById(existingCommitFolderId);
    if (existingCommit && existingCommit.directory) {
      return {
        repoFolderId,
        commitFolderId: existingCommit.nodeId ?? existingCommitFolderId.trim(),
        commitFolder: existingCommit,
      };
    }
  }

  const commitsFolder = await ensureMegaChildFolder(repoFolder, 'commits');
  const commitFolder = await ensureMegaChildFolder(commitsFolder, commitHash);
  return {
    repoFolderId,
    commitFolderId: commitFolder.nodeId ?? '',
    commitFolder,
  };
}

export async function ensureMegaReleaseFolder(
  repoId: string,
  version: string,
  existingRepoFolderId?: string | null,
): Promise<{ repoFolderId: string; releaseFolderId: string; releaseFolder: MegaFileLike }> {
  const repoFolder = await ensureMegaRepoFolder(repoId, existingRepoFolderId);
  const commitsParent = await ensureMegaChildFolder(repoFolder, 'releases');
  const releaseFolder = await ensureMegaChildFolder(commitsParent, version);
  return {
    repoFolderId: repoFolder.nodeId ?? '',
    releaseFolderId: releaseFolder.nodeId ?? '',
    releaseFolder,
  };
}

export async function ensureMegaAliasFolder(repoId: string): Promise<MegaFileLike> {
  return ensureMegaFolderPath(['aliases', repoId]);
}

// ─── Upload Helpers (Bytes & Streaming) ───────────────────────────────────────

export async function uploadBytesToMega(options: {
  name: string;
  targetFolder: MegaFileLike;
  content: Uint8Array | string;
}): Promise<MegaNodeInfo> {
  const { name, targetFolder, content } = options;
  const cleanName = name.trim();
  if (!cleanName) throw new Error('uploadBytesToMega requires non-empty name');

  const bytes =
    typeof content === 'string' ? new TextEncoder().encode(content) : content;

  // Replace existing file with the same name if present
  const existing = (targetFolder.children ?? []).find(
    (c) => !c.directory && c.name === cleanName,
  );
  if (existing) {
    await existing.delete(true).catch(() => undefined);
  }

  const storage = await getMegaStorage();
  const up = storage.upload(
    { name: cleanName, size: bytes.byteLength, target: targetFolder, maxConnections: 1 },
    bytes,
  );
  const file = await up.complete;

  return {
    nodeId: file.nodeId ?? '',
    name: file.name ?? cleanName,
    size: typeof file.size === 'number' ? file.size : bytes.byteLength,
    directory: false,
  };
}

export async function uploadStreamToMega(options: {
  name: string;
  targetFolder: MegaFileLike;
  stream: ReadableStream<Uint8Array>;
  sizeBytes: number;
}): Promise<MegaNodeInfo> {
  const { name, targetFolder, stream, sizeBytes } = options;
  const cleanName = name.trim();
  if (!cleanName) throw new Error('uploadStreamToMega requires non-empty name');
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error('uploadStreamToMega requires positive sizeBytes');
  }

  const existing = (targetFolder.children ?? []).find(
    (c) => !c.directory && c.name === cleanName,
  );
  if (existing) {
    await existing.delete(true).catch(() => undefined);
  }

  const storage = await getMegaStorage();
  const nodeStream = Readable.fromWeb(stream as unknown as ReadableStream);
  const up = storage.upload(
    { name: cleanName, size: sizeBytes, target: targetFolder, maxConnections: 1 },
    nodeStream,
  );
  const file = await up.complete;

  return {
    nodeId: file.nodeId ?? '',
    name: file.name ?? cleanName,
    size: typeof file.size === 'number' ? file.size : sizeBytes,
    directory: false,
  };
}

function toMegaBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromStandardBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toUint8Array16(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array && raw.byteLength >= 16) {
    return new Uint8Array(raw.buffer, raw.byteOffset, 16);
  }
  if (ArrayBuffer.isView(raw) && raw.byteLength >= 16) {
    return new Uint8Array(raw.buffer, raw.byteOffset, 16);
  }
  if (raw instanceof ArrayBuffer && raw.byteLength >= 16) {
    return new Uint8Array(raw, 0, 16);
  }
  throw new Error('MEGA session master key is not a valid 16-byte buffer');
}

async function encryptAes128CbcZeroIv(key16: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key16 as BufferSource,
    { name: 'AES-CBC' },
    false,
    ['encrypt'],
  );
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: new Uint8Array(16) as BufferSource },
      cryptoKey,
      plain as BufferSource,
    ),
  );
  // Strip trailing 16-byte PKCS7 padding block
  return encrypted.slice(0, plain.byteLength);
}

async function encryptAes128Ecb32(key16: Uint8Array, plain32: Uint8Array): Promise<Uint8Array> {
  const block0 = await encryptAes128CbcZeroIv(key16, plain32.subarray(0, 16));
  const block1 = await encryptAes128CbcZeroIv(key16, plain32.subarray(16, 32));
  const out = new Uint8Array(32);
  out.set(block0, 0);
  out.set(block1, 16);
  return out;
}

export async function initMegaDirectUpload(sizeBytes: number): Promise<string> {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error('initMegaDirectUpload requires positive sizeBytes');
  }
  const storage = await getMegaStorage();
  if (!storage.api?.request) {
    throw new Error('MEGA storage.api.request is unavailable');
  }
  const res = await storage.api.request({ a: 'u', s: sizeBytes, ssl: 2 });
  const rawUploadUrl = typeof res?.p === 'string' ? res.p.trim() : '';
  if (!rawUploadUrl) {
    throw new Error('MEGA did not return an upload URL');
  }
  return rawUploadUrl.replace(/^http:\/\//i, 'https://');
}

export async function completeMegaDirectUpload(options: {
  name: string;
  targetFolder: MegaFileLike;
  completionHandle: string;
  aesKeyB64: string;
  obfuscatedKeyB64: string;
  sizeBytes: number;
}): Promise<MegaNodeInfo> {
  const { name, targetFolder, completionHandle, aesKeyB64, obfuscatedKeyB64, sizeBytes } = options;
  const cleanName = name.trim();
  if (!cleanName || !completionHandle) {
    throw new Error('completeMegaDirectUpload requires name and completionHandle');
  }

  const existing = (targetFolder.children ?? []).find(
    (c) => !c.directory && c.name === cleanName,
  );
  if (existing) {
    await existing.delete(true).catch(() => undefined);
  }

  const storage = await getMegaStorage();
  if (!storage.api?.request || !storage.key || !targetFolder.nodeId) {
    throw new Error('MEGA session key or target folder nodeId is unavailable');
  }

  const aesKey = fromStandardBase64(aesKeyB64);
  const obfKey = fromStandardBase64(obfuscatedKeyB64);
  if (aesKey.byteLength !== 16 || obfKey.byteLength !== 32) {
    throw new Error('Invalid MEGA key lengths');
  }

  // Encrypt attributes: "MEGA" + JSON({"n": filename}), zero-padded to 16-byte multiple
  const rawAttrs = new TextEncoder().encode(`MEGA${JSON.stringify({ n: cleanName })}`);
  const paddedLen = Math.max(16, Math.ceil(rawAttrs.byteLength / 16) * 16);
  const paddedAttrs = new Uint8Array(paddedLen);
  paddedAttrs.set(rawAttrs);

  const encAttrs = await encryptAes128CbcZeroIv(aesKey, paddedAttrs);

  // Encrypt 32-byte obfuscated file key with account master key (AES-128-ECB)
  const masterKey16 = toUint8Array16(storage.key);
  const encKey = await encryptAes128Ecb32(masterKey16, obfKey);

  const putRes = await storage.api.request({
    a: 'p',
    t: targetFolder.nodeId,
    n: [
      {
        h: completionHandle,
        t: 0,
        a: toMegaBase64(encAttrs),
        k: toMegaBase64(encKey),
      },
    ],
  });

  const createdNodes = Array.isArray(putRes?.f) ? (putRes.f as Array<{ h?: string; s?: number }>) : [];
  const nodeId = typeof createdNodes[0]?.h === 'string' ? createdNodes[0].h : '';
  if (!nodeId) {
    throw new Error('MEGA put-nodes (a: "p") did not return a nodeId');
  }

  return {
    nodeId,
    name: cleanName,
    size: sizeBytes,
    directory: false,
  };
}

// ─── Download / Stream / Range Helpers ────────────────────────────────────────

function parseRangeHeader(
  rangeHeader: string | null | undefined,
  totalSize: number,
): { start: number; end: number } | null {
  if (!rangeHeader || totalSize <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;

  const rawStart = match[1];
  const rawEnd = match[2];

  let start = 0;
  let end = totalSize - 1;

  if (rawStart === '' && rawEnd !== '') {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
  } else if (rawStart !== '') {
    start = Number(rawStart);
    if (rawEnd !== '') {
      end = Math.min(totalSize - 1, Number(rawEnd));
    }
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= totalSize) {
    return null;
  }

  return { start, end };
}

export async function getMegaFileMetadata(nodeId: string): Promise<MegaNodeInfo | null> {
  const node = await findMegaNodeById(nodeId);
  if (!node || !node.nodeId) return null;
  return {
    nodeId: node.nodeId,
    name: node.name ?? '',
    size: typeof node.size === 'number' ? node.size : 0,
    directory: Boolean(node.directory),
  };
}

export async function downloadMegaStream(
  nodeId: string,
  rangeHeader?: string | null,
): Promise<MegaStreamResult> {
  const node = await findMegaNodeById(nodeId);
  if (!node || node.directory) {
    throw new Error(`MEGA file node "${nodeId}" not found`);
  }

  const totalSize = typeof node.size === 'number' ? node.size : 0;
  const parsedRange = parseRangeHeader(rangeHeader, totalSize);

  const nodeStream = parsedRange
    ? node.download({ start: parsedRange.start, end: parsedRange.end })
    : node.download({});

  const webStream = Readable.toWeb(
    nodeStream as unknown as Readable,
  ) as unknown as ReadableStream<Uint8Array>;

  if (parsedRange) {
    const len = parsedRange.end - parsedRange.start + 1;
    return {
      stream: webStream,
      status: 206,
      contentLength: len,
      contentRange: `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
      totalSize,
      name: node.name ?? 'file',
    };
  }

  return {
    stream: webStream,
    status: 200,
    contentLength: totalSize > 0 ? totalSize : null,
    contentRange: null,
    totalSize,
    name: node.name ?? 'file',
  };
}

export async function downloadMegaBytes(nodeId: string): Promise<Uint8Array> {
  const { stream } = await downloadMegaStream(nodeId);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ─── Delete / Rollback / Cleanup ──────────────────────────────────────────────

async function deleteMegaNodeRecursive(node: MegaFileLike): Promise<void> {
  if (node.directory && Array.isArray(node.children) && node.children.length > 0) {
    for (const child of [...node.children]) {
      await deleteMegaNodeRecursive(child);
    }
  }
  await node.delete(true);
  if (node.nodeId) {
    for (const [key, cached] of folderCache.entries()) {
      if (cached.nodeId === node.nodeId || key.startsWith(`${node.nodeId}/`)) {
        folderCache.delete(key);
      }
    }
  }
}

export async function deleteMegaNode(nodeId: string): Promise<void> {
  const cleanId = nodeId.trim();
  if (!cleanId) return;

  const node = await findMegaNodeById(cleanId);
  if (!node) return; // Idempotent: already deleted

  await deleteMegaNodeRecursive(node);
}

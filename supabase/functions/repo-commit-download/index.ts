// Supabase Edge Function: repo-commit-download
// Deploy with: supabase functions deploy repo-commit-download
//
// Supports 2 modes on the SAME Base URL:
//   1. Direct Download (default, GET):
//      Streams the latest commit (or ?commit=<hash>) as a .zip while strictly
//      filtering out any private files/folders configured in `file_visibility`.
//   2. Restore Mode (GET or POST):
//      Triggered via ?action=restore, ?restore=true, ?mode=restore,
//      header `x-action: restore`, or POST JSON `{ "action": "restore" }`.
//      Returns JSON listing all commits for this repository (newest first)
//      along with ready-to-use `&commit=<hash>` download URLs.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { unzipSync, zipSync } from 'https://esm.sh/fflate@0.8.2';
import { isRepoOwner, requireAuth } from '../_shared/auth.ts';
import {
  downloadFileBytes,
  downloadFileStream,
  getFileMetadata,
} from '../_shared/gdrive.ts';
import {
  downloadMegaBytes,
  downloadMegaStream,
  getMegaFileMetadata,
} from '../_shared/mega.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, apikey, Content-Type, x-client-info, x-download-token, x-action, x-storage-provider',
  'Access-Control-Expose-Headers':
    'Content-Disposition, Content-Length, X-Commit-Hash, X-AP-Commit-Hash, X-AP-Storage-Mode, X-AP-Storage-Provider, X-AP-Chunk-Count, X-AP-Archive-Size, X-AP-File-Count, X-AP-Added-Count, X-AP-Modified-Count, X-AP-Unchanged-Count, X-AP-Private-Filtered, X-AP-Has-Index, X-AP-Action, X-AP-Commit-Count, X-AP-File-Path, X-AP-Origin-Commit',
};

function sanitizeRequestedPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  if (!normalized) return null;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return null;
  return parts.join('/');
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

function sanitizeHeaderValue(val: unknown): string {
  return String(val ?? '')
    .replace(/[\r\n]/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
}

type VisibilityMap = Record<string, boolean>;

/**
 * Computes effective visibility of a path considering ancestor folder cascade.
 * Mirrors src/hooks/useFileVisibility.ts:
 * - If any ancestor folder has is_public === false -> false (private)
 * - Else if the path itself is in visibilityMap -> visibilityMap[path]
 * - Else -> true (public by default)
 */
function getEffectiveVisibility(path: string, visibilityMap: VisibilityMap): boolean {
  const parts = path.split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/');
    if (ancestor in visibilityMap && visibilityMap[ancestor] === false) {
      return false;
    }
  }
  if (path in visibilityMap) return visibilityMap[path];
  return true;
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

function jsonError(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
    return jsonError('Method Not Allowed', 405);
  }

  try {
    const url = new URL(req.url);
    const contentType = (req.headers.get('content-type') ?? '').toLowerCase();

    let bodyJson: Record<string, unknown> | null = null;
    if (req.method === 'POST' && contentType.includes('application/json')) {
      try {
        bodyJson = (await req.json()) as Record<string, unknown>;
      } catch {
        return jsonError('Invalid JSON request body', 400);
      }
    }

    const repoId = (
      url.searchParams.get('repo_id') ??
      url.searchParams.get('repo') ??
      (typeof bodyJson?.repo_id === 'string' ? bodyJson.repo_id : '')
    ).trim();
    const commitParam = (url.searchParams.get('commit') ?? '').trim();

    // Detect restore mode from query params, header, or POST JSON body
    const actionParam = (url.searchParams.get('action') ?? '').trim().toLowerCase();
    const modeParam = (url.searchParams.get('mode') ?? '').trim().toLowerCase();
    const restoreParam = (url.searchParams.get('restore') ?? '').trim().toLowerCase();
    const headerAction = (req.headers.get('x-action') ?? '').trim().toLowerCase();
    const bodyAction = typeof bodyJson?.action === 'string' ? bodyJson.action.trim().toLowerCase() : '';
    const bodyRestore = bodyJson?.restore === true || bodyJson?.restore === 'true';

    const effectiveAction = actionParam || modeParam || headerAction || bodyAction;

    const isRestoreMode =
      effectiveAction === 'restore' ||
      restoreParam === 'true' ||
      restoreParam === '1' ||
      bodyRestore;

    const isIndexMode = effectiveAction === 'index';
    const isFileMode = effectiveAction === 'file';

    if (req.method === 'POST' && !isRestoreMode && !isIndexMode && !isFileMode) {
      return jsonError('POST is only supported for restore, index, or file mode', 405);
    }

    // Accept token from query param, custom header, Bearer header, or POST JSON body
    const authHeader = req.headers.get('authorization') ?? '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = (
      url.searchParams.get('token') ??
      req.headers.get('x-download-token') ??
      (bearerToken.startsWith('apdl_') ? bearerToken : '') ??
      (typeof bodyJson?.token === 'string' ? bodyJson.token : '')
    ).trim();

    if (!repoId) {
      return jsonError('Missing required query parameter: repo_id', 400);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonError('Server configuration error — missing Supabase env vars', 500);
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    let authorized = false;
    let linkRow: { id: string; is_active: boolean } | null = null;
    if (token) {
      // 1a. Validate download token against repo_commit_links
      const { data: fetchedLink, error: linkErr } = await supabase
        .from('repo_commit_links')
        .select('id, is_active')
        .eq('repository_id', repoId)
        .eq('link_type', 'download')
        .eq('token', token)
        .eq('is_active', true)
        .maybeSingle();

      if (linkErr || !fetchedLink) {
        return jsonError('Unauthorized — invalid or revoked download token', 401);
      }
      linkRow = fetchedLink;
      authorized = true;
    } else if (bearerToken) {
      // 1b. Validate Supabase Auth Bearer JWT for repository owner
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;
      if (!(await isRepoOwner(supabase, repoId, user.id))) {
        return jsonError('Forbidden — you do not own this repository', 403);
      }
      authorized = true;
    }

    if (!authorized) {
      return jsonError('Unauthorized — missing download token or session', 401);
    }

    // 2. Verify repository exists
    const { data: repo, error: repoErr } = await supabase
      .from('repositories')
      .select('id, name, visibility')
      .eq('id', repoId)
      .maybeSingle();

    if (repoErr || !repo) {
      return jsonError('Repository not found', 404);
    }

    // ── Mode 2: Restore (list all commits for this repository) ────────────────
    if (isRestoreMode) {
      let commitRows: {
        id: string;
        commit_hash: string;
        message: string | null;
        created_at: string;
        archive_size?: number | null;
        storage_mode?: string | null;
        chunk_count?: number | null;
      }[] | null = null;

      const { data: fullRows, error: fullErr } = await supabase
        .from('commits')
        .select('id, commit_hash, message, created_at, archive_size, storage_mode, chunk_count')
        .eq('repo_id', repoId)
        .order('created_at', { ascending: false });

      if (fullErr) {
        // Fallback for older schemas missing archive_size / storage_mode / chunk_count
        const { data: minRows, error: minErr } = await supabase
          .from('commits')
          .select('id, commit_hash, message, created_at')
          .eq('repo_id', repoId)
          .order('created_at', { ascending: false });
        if (minErr) {
          return jsonError(`Failed to load commits: ${minErr.message}`, 500);
        }
        commitRows = minRows ?? [];
      } else {
        commitRows = fullRows ?? [];
      }

      // Update last_used_at (non-blocking)
      if (linkRow?.id) {
        supabase
          .from('repo_commit_links')
          .update({ last_used_at: new Date().toISOString() })
          .eq('id', linkRow.id)
          .then(() => undefined, (e) => console.error('last_used_at update err:', e));
      }

      const baseDownloadUrl = `${supabaseUrl}/functions/v1/repo-commit-download?repo_id=${repoId}&token=${encodeURIComponent(token)}`;
      const list = (commitRows ?? []).map((c, idx) => {
        const sizeBytes =
          typeof c.archive_size === 'number' && Number.isFinite(c.archive_size) && c.archive_size >= 0
            ? c.archive_size
            : 0;
        const chunkCount =
          typeof c.chunk_count === 'number' && Number.isFinite(c.chunk_count) && c.chunk_count > 0
            ? c.chunk_count
            : 1;
        return {
          id: c.id,
          commit_hash: c.commit_hash,
          hash: c.commit_hash,
          short_hash: c.commit_hash.slice(0, 7),
          message: c.message ?? '',
          created_at: c.created_at,
          size_bytes: sizeBytes,
          archive_size: sizeBytes,
          storage_mode: c.storage_mode ?? 'direct',
          chunk_count: chunkCount,
          is_latest: idx === 0,
          download_query: `&commit=${c.commit_hash}`,
          download_url: `${baseDownloadUrl}&commit=${encodeURIComponent(c.commit_hash)}`,
        };
      });

      return jsonResponse(
        {
          mode: 'restore',
          repository_id: repo.id,
          repository_name: repo.name,
          visibility: repo.visibility,
          total_commits: list.length,
          commits: list,
        },
        200,
        {
          'X-AP-Action': 'restore',
          'X-AP-Commit-Count': String(list.length),
          'X-AP-Storage-Provider': sanitizeHeaderValue(list[0]?.storage_provider ?? 'supabase'),
        },
      );
    }

    // ── Mode 1: Direct Download (existing default behavior) ───────────────────
    // 3. Resolve target commit (specific hash or latest)
    let commitRow: {
      commit_hash: string;
      message: string;
      created_at: string;
      storage_provider?: string | null;
      drive_archive_file_id?: string | null;
      drive_index_file_id?: string | null;
      drive_manifest_file_id?: string | null;
      mega_archive_node_id?: string | null;
      mega_index_node_id?: string | null;
      mega_manifest_node_id?: string | null;
    } | null = null;

    const commitSelectCols =
      'commit_hash, message, created_at, storage_provider, drive_archive_file_id, drive_index_file_id, drive_manifest_file_id, mega_archive_node_id, mega_index_node_id, mega_manifest_node_id';

    if (commitParam && commitParam.toLowerCase() !== 'latest') {
      const { data: exactCommit } = await supabase
        .from('commits')
        .select(commitSelectCols)
        .eq('repo_id', repoId)
        .eq('commit_hash', commitParam)
        .maybeSingle();

      if (exactCommit) {
        commitRow = exactCommit;
      } else if (commitParam.length >= 4) {
        const { data: prefixCommit } = await supabase
          .from('commits')
          .select(commitSelectCols)
          .eq('repo_id', repoId)
          .ilike('commit_hash', `${commitParam}%`)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        commitRow = prefixCommit ?? null;
      }
    } else {
      const { data: latestCommit } = await supabase
        .from('commits')
        .select(commitSelectCols)
        .eq('repo_id', repoId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      commitRow = latestCommit ?? null;
    }

    if (!commitRow) {
      return jsonError('No matching commit found for this repository', 404);
    }

    // 4. Load file_visibility rules first so we know if filtering is required
    const { data: visRows } = await supabase
      .from('file_visibility')
      .select('path, is_public')
      .eq('repo_id', repoId);

    const visibilityMap: VisibilityMap = {};
    for (const row of visRows ?? []) {
      visibilityMap[row.path] = row.is_public;
    }
    const hasPrivate = Object.values(visibilityMap).some((v) => v === false);

    // Optional: read file-index.json once (supports index mode, single-file mode, delta inheritance, & headers)
    interface ParsedFileIndexEntry {
      path?: string;
      size_bytes?: number;
      status?: string;
      content_hash?: string;
      storage_source?: string;
      origin_commit_hash?: string;
    }
    interface ParsedFileIndex {
      storage_mode?: string;
      chunk_count?: number;
      parent_commit_hash?: string | null;
      summary?: {
        total_files?: number;
        total_size_bytes?: number;
        added_count?: number;
        modified_count?: number;
        unchanged_count?: number;
      };
      files?: ParsedFileIndexEntry[];
    }
    let parsedIdx: ParsedFileIndex | null = null;
    try {
      if (commitRow.storage_provider === 'mega' && commitRow.mega_index_node_id) {
        const idxBytes = await downloadMegaBytes(commitRow.mega_index_node_id);
        parsedIdx = JSON.parse(new TextDecoder().decode(idxBytes)) as ParsedFileIndex;
      } else if (commitRow.storage_provider === 'google_drive' && commitRow.drive_index_file_id) {
        const idxBytes = await downloadFileBytes(commitRow.drive_index_file_id);
        parsedIdx = JSON.parse(new TextDecoder().decode(idxBytes)) as ParsedFileIndex;
      } else {
        const { data: idxBlob } = await supabase.storage
          .from('repo-storage')
          .download(`${repoId}/${commitRow.commit_hash}/file-index.json`);
        if (idxBlob) {
          parsedIdx = JSON.parse(await idxBlob.text()) as ParsedFileIndex;
        }
      }
    } catch {
      // Legacy commit without file-index.json — proceed seamlessly
    }

    const downloadArchiveEntries = async (targetHash: string): Promise<Record<string, Uint8Array>> => {
      let targetProvider = commitRow?.storage_provider ?? 'supabase';
      let targetDriveArchiveId = commitRow?.drive_archive_file_id ?? null;
      let targetMegaArchiveId = commitRow?.mega_archive_node_id ?? null;

      if (targetHash !== commitRow?.commit_hash) {
        const { data: originCommit } = await supabase
          .from('commits')
          .select('storage_provider, drive_archive_file_id, mega_archive_node_id')
          .eq('repo_id', repoId)
          .eq('commit_hash', targetHash)
          .maybeSingle();
        targetProvider = originCommit?.storage_provider ?? 'supabase';
        targetDriveArchiveId = originCommit?.drive_archive_file_id ?? null;
        targetMegaArchiveId = originCommit?.mega_archive_node_id ?? null;
      }

      if (targetProvider === 'mega' && targetMegaArchiveId) {
        const megaBytes = await downloadMegaBytes(targetMegaArchiveId);
        return unzipSync(megaBytes);
      }

      if (targetProvider === 'google_drive' && targetDriveArchiveId) {
        const driveBytes = await downloadFileBytes(targetDriveArchiveId);
        return unzipSync(driveBytes);
      }

      const targetZipPath = `${repoId}/${targetHash}/source.zip`;
      const { data: targetBlob, error: targetErr } = await supabase.storage
        .from('repo-storage')
        .download(targetZipPath);
      if (!targetErr && targetBlob) {
        return unzipSync(new Uint8Array(await targetBlob.arrayBuffer()));
      }
      const mPath = `${repoId}/${targetHash}/manifest.json`;
      const { data: mBlob, error: mErr } = await supabase.storage
        .from('repo-storage')
        .download(mPath);
      if (mErr || !mBlob) {
        throw new Error(`Archive not found for commit ${targetHash}`);
      }
      const m = JSON.parse(await mBlob.text()) as { chunked?: boolean; totalChunks?: number };
      const tChunks = Number(m?.totalChunks ?? 0);
      if (!m?.chunked || !Number.isInteger(tChunks) || tChunks <= 0) {
        throw new Error(`Invalid chunked manifest for commit ${targetHash}`);
      }
      const parts: Uint8Array[] = [];
      let totalLen = 0;
      for (let i = 0; i < tChunks; i++) {
        const { data: pBlob, error: pErr } = await supabase.storage
          .from('repo-storage')
          .download(`${repoId}/${targetHash}/chunks/part-${i}`);
        if (pErr || !pBlob) throw new Error(`Missing chunk ${i} for commit ${targetHash}`);
        const arr = new Uint8Array(await pBlob.arrayBuffer());
        parts.push(arr);
        totalLen += arr.byteLength;
      }
      const merged = new Uint8Array(totalLen);
      let off = 0;
      for (const p of parts) {
        merged.set(p, off);
        off += p.byteLength;
      }
      return unzipSync(merged);
    };

    // ── Mode 3: Index (?action=index or &commit=<hash>&action=index) ────────
    if (isIndexMode) {
      if (linkRow?.id) {
        supabase
          .from('repo_commit_links')
          .update({ last_used_at: new Date().toISOString() })
          .eq('id', linkRow.id)
          .then(() => undefined, (e) => console.error('last_used_at update err:', e));
      }

      interface PublicIndexFileItem {
        path: string;
        size_bytes: number;
        sha256: string | null;
        content_hash: string | null;
        status: string;
        inherited: boolean;
        origin_commit_hash: string;
      }

      const allFiles: PublicIndexFileItem[] = [];
      if (parsedIdx && Array.isArray(parsedIdx.files)) {
        for (const entry of parsedIdx.files) {
          const entryPath = typeof entry.path === 'string' ? entry.path : '';
          if (!entryPath) continue;
          if (hasPrivate && !getEffectiveVisibility(entryPath, visibilityMap)) continue;

          const isInherited =
            entry.status === 'unchanged' || entry.storage_source === 'source_commit';
          const rawHash = typeof entry.content_hash === 'string' ? entry.content_hash.trim() : '';
          const sha256 = /^[a-f0-9]{64}$/i.test(rawHash) ? rawHash.toLowerCase() : null;

          allFiles.push({
            path: entryPath,
            size_bytes:
              typeof entry.size_bytes === 'number' && Number.isFinite(entry.size_bytes)
                ? entry.size_bytes
                : 0,
            sha256,
            content_hash: rawHash || null,
            status: entry.status ?? (isInherited ? 'unchanged' : 'added'),
            inherited: isInherited,
            origin_commit_hash:
              typeof entry.origin_commit_hash === 'string' && entry.origin_commit_hash
                ? entry.origin_commit_hash
                : commitRow.commit_hash,
          });
        }
      } else {
        // Legacy commit without file-index.json — synthesize from archive
        const entries = await downloadArchiveEntries(commitRow.commit_hash);
        for (const [name, bytes] of Object.entries(entries)) {
          if (!name || name.endsWith('/')) continue;
          if (hasPrivate && !getEffectiveVisibility(name, visibilityMap)) continue;
          const hash = await sha256Hex(bytes);
          allFiles.push({
            path: name,
            size_bytes: bytes.byteLength,
            sha256: hash,
            content_hash: hash,
            status: 'added',
            inherited: false,
            origin_commit_hash: commitRow.commit_hash,
          });
        }
      }

      const changedFiles = allFiles.filter((f) => !f.inherited);
      const inheritedFiles = allFiles.filter((f) => f.inherited);
      const totalSizeBytes = allFiles.reduce((sum, f) => sum + f.size_bytes, 0);

      return jsonResponse(
        {
          mode: 'index',
          repository_id: repo.id,
          repository_name: repo.name,
          commit_hash: commitRow.commit_hash,
          parent_commit_hash: parsedIdx?.parent_commit_hash ?? null,
          has_index: Boolean(parsedIdx),
          private_filtered: hasPrivate,
          total_files: allFiles.length,
          changed_count: changedFiles.length,
          inherited_count: inheritedFiles.length,
          total_size_bytes: totalSizeBytes,
          files: allFiles,
          changed: changedFiles,
          inherited: inheritedFiles,
        },
        200,
        {
          'X-AP-Action': 'index',
          'X-Commit-Hash': commitRow.commit_hash,
          'X-AP-Commit-Hash': commitRow.commit_hash,
          'X-AP-Storage-Provider': sanitizeHeaderValue(commitRow.storage_provider ?? 'supabase'),
          'X-AP-Has-Index': parsedIdx ? 'true' : 'false',
          'X-AP-File-Count': String(allFiles.length),
        },
      );
    }

    // ── Mode 4: Single File Raw Binary (?action=file&path=...) ──────────────
    if (isFileMode) {
      const rawFilePath =
        url.searchParams.get('path') ??
        (typeof bodyJson?.path === 'string' ? bodyJson.path : '');
      const cleanPath = sanitizeRequestedPath(rawFilePath);
      if (!cleanPath) {
        return jsonError('Missing or invalid file path parameter', 400);
      }

      if (hasPrivate && !getEffectiveVisibility(cleanPath, visibilityMap)) {
        return jsonError('Forbidden — requested file is private', 403);
      }

      let targetCommitHash = commitRow.commit_hash;
      if (parsedIdx && Array.isArray(parsedIdx.files)) {
        const entry = parsedIdx.files.find((e) => e.path === cleanPath);
        if (!entry) {
          return jsonError(`File not found in commit ${commitRow.commit_hash}: ${cleanPath}`, 404);
        }
        if (entry.storage_source === 'source_commit' && entry.origin_commit_hash) {
          targetCommitHash = entry.origin_commit_hash;
        }
      }

      const archiveEntries = await downloadArchiveEntries(targetCommitHash);
      const fileBytes = archiveEntries[cleanPath];
      if (!fileBytes) {
        return jsonError(`File bytes not found in archive for: ${cleanPath}`, 404);
      }

      if (linkRow?.id) {
        supabase
          .from('repo_commit_links')
          .update({ last_used_at: new Date().toISOString() })
          .eq('id', linkRow.id)
          .then(() => undefined, (e) => console.error('last_used_at update err:', e));
      }

      const baseName = cleanPath.split('/').pop() || 'file';
      const fileHeaders: Record<string, string> = {
        ...corsHeaders,
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': sanitizeHeaderValue(`inline; filename="${baseName}"`),
        'Content-Length': String(fileBytes.byteLength),
        'Cache-Control': 'no-store',
        'X-Commit-Hash': sanitizeHeaderValue(commitRow.commit_hash),
        'X-AP-Commit-Hash': sanitizeHeaderValue(commitRow.commit_hash),
        'X-AP-Action': 'file',
        'X-AP-Storage-Provider': sanitizeHeaderValue(commitRow.storage_provider ?? 'supabase'),
        'X-AP-File-Path': sanitizeHeaderValue(cleanPath),
        'X-AP-Origin-Commit': sanitizeHeaderValue(targetCommitHash),
      };

      return new Response(req.method === 'HEAD' ? null : fileBytes, {
        status: 200,
        headers: fileHeaders,
      });
    }

    const inheritedEntries =
      parsedIdx?.files?.filter(
        (e) =>
          e.storage_source === 'source_commit' &&
          typeof e.origin_commit_hash === 'string' &&
          e.origin_commit_hash.length > 0 &&
          e.origin_commit_hash !== commitRow.commit_hash,
      ) ?? [];

    let outputBytes: Uint8Array | null = null;
    let chunkedStream: { body: ReadableStream<Uint8Array>; totalSize: number } | null = null;

    if (inheritedEntries.length > 0 && parsedIdx?.files) {
      // Delta commit: reconstruct complete archive from own delta + inherited origin commits
      const uniqueOrigins = Array.from(
        new Set(inheritedEntries.map((e) => e.origin_commit_hash as string)),
      );
      const [ownEntries, originPairs] = await Promise.all([
        downloadArchiveEntries(commitRow.commit_hash),
        Promise.all(
          uniqueOrigins.map(async (originHash) => {
            const entries = await downloadArchiveEntries(originHash);
            return [originHash, entries] as const;
          }),
        ),
      ]);
      const originMap = new Map<string, Record<string, Uint8Array>>(originPairs);
      const assembled: Record<string, Uint8Array> = {};

      for (const entry of parsedIdx.files) {
        const entryPath = entry.path;
        if (!entryPath) continue;
        if (hasPrivate && !getEffectiveVisibility(entryPath, visibilityMap)) continue;
        if (entry.storage_source === 'source_commit' && entry.origin_commit_hash) {
          const inherited = originMap.get(entry.origin_commit_hash)?.[entryPath];
          if (inherited) {
            assembled[entryPath] = inherited;
            continue;
          }
        }
        if (ownEntries[entryPath]) {
          assembled[entryPath] = ownEntries[entryPath];
        }
      }
      outputBytes = zipSync(assembled, { level: 0 });
    } else if (commitRow.storage_provider === 'mega' && commitRow.mega_archive_node_id) {
      if (!hasPrivate) {
        const [streamRes, meta] = await Promise.all([
          downloadMegaStream(commitRow.mega_archive_node_id),
          getMegaFileMetadata(commitRow.mega_archive_node_id).catch(() => null),
        ]);
        const totalSize = streamRes.contentLength ?? meta?.size ?? 0;
        chunkedStream = { body: streamRes.stream, totalSize };
      } else {
        const rawBytes = await downloadMegaBytes(commitRow.mega_archive_node_id);
        const unzipped = unzipSync(rawBytes);
        const filtered: Record<string, Uint8Array> = {};
        for (const [name, content] of Object.entries(unzipped)) {
          const checkPath = name.endsWith('/') ? name.slice(0, -1) : name;
          if (!checkPath) continue;
          if (getEffectiveVisibility(checkPath, visibilityMap)) {
            filtered[name] = content;
          }
        }
        outputBytes = zipSync(filtered, { level: 0 });
      }
    } else if (commitRow.storage_provider === 'google_drive' && commitRow.drive_archive_file_id) {
      if (!hasPrivate) {
        const [streamRes, meta] = await Promise.all([
          downloadFileStream(commitRow.drive_archive_file_id),
          getFileMetadata(commitRow.drive_archive_file_id).catch(() => null),
        ]);
        const totalSize = streamRes.contentLength ?? Number(meta?.size ?? '0');
        chunkedStream = { body: streamRes.stream, totalSize };
      } else {
        const rawBytes = await downloadFileBytes(commitRow.drive_archive_file_id);
        const unzipped = unzipSync(rawBytes);
        const filtered: Record<string, Uint8Array> = {};
        for (const [name, content] of Object.entries(unzipped)) {
          const checkPath = name.endsWith('/') ? name.slice(0, -1) : name;
          if (!checkPath) continue;
          if (getEffectiveVisibility(checkPath, visibilityMap)) {
            filtered[name] = content;
          }
        }
        outputBytes = zipSync(filtered, { level: 0 });
      }
    } else {
      // 5. Classic path: Download source.zip from repo-storage (or fallback to chunked manifest.json for >50 MB commits)
      const storagePath = `${repoId}/${commitRow.commit_hash}/source.zip`;
      const { data: zipBlob, error: storageErr } = await supabase.storage
        .from('repo-storage')
        .download(storagePath);

      if (!storageErr && zipBlob) {
        const rawBytes = new Uint8Array(await zipBlob.arrayBuffer());
        outputBytes = rawBytes;

        if (hasPrivate) {
          const unzipped = unzipSync(rawBytes);
          const filtered: Record<string, Uint8Array> = {};
          for (const [name, content] of Object.entries(unzipped)) {
            const checkPath = name.endsWith('/') ? name.slice(0, -1) : name;
            if (!checkPath) continue;
            if (getEffectiveVisibility(checkPath, visibilityMap)) {
              filtered[name] = content;
            }
          }
          outputBytes = zipSync(filtered, { level: 0 });
        }
      } else {
        // Fallback for >50 MB chunked commits (manifest.json + chunks/part-*)
        const manifestPath = `${repoId}/${commitRow.commit_hash}/manifest.json`;
        const { data: manifestBlob, error: manifestErr } = await supabase.storage
          .from('repo-storage')
          .download(manifestPath);

        if (manifestErr || !manifestBlob) {
          return jsonError(`Commit archive not found: ${storageErr?.message ?? 'no data'}`, 404);
        }

        const manifest = JSON.parse(await manifestBlob.text()) as {
          chunked?: boolean;
          totalChunks?: number;
          totalSize?: number;
        };
        const totalChunks = Number(manifest?.totalChunks ?? 0);
        if (!manifest?.chunked || !Number.isInteger(totalChunks) || totalChunks <= 0) {
          return jsonError('Invalid chunked commit manifest', 500);
        }

        if (!hasPrivate && typeof manifest.totalSize === 'number' && manifest.totalSize > 0) {
          // Stream chunks sequentially with ~0 RAM overhead
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              try {
                for (let i = 0; i < totalChunks; i++) {
                  const partPath = `${repoId}/${commitRow.commit_hash}/chunks/part-${i}`;
                  const { data: partBlob, error: partErr } = await supabase.storage
                    .from('repo-storage')
                    .download(partPath);
                  if (partErr || !partBlob) {
                    throw new Error(`Missing chunk ${i}`);
                  }
                  const reader = partBlob.stream().getReader();
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) controller.enqueue(value);
                  }
                }
                controller.close();
              } catch (e) {
                controller.error(e);
              }
            },
          });
          chunkedStream = { body, totalSize: manifest.totalSize };
        } else {
          // Merge chunks in memory to filter out private files
          const parts: Uint8Array[] = [];
          let totalLen = 0;
          for (let i = 0; i < totalChunks; i++) {
            const partPath = `${repoId}/${commitRow.commit_hash}/chunks/part-${i}`;
            const { data: partBlob, error: partErr } = await supabase.storage
              .from('repo-storage')
              .download(partPath);
            if (partErr || !partBlob) {
              return jsonError(`Missing chunk ${i} in commit archive`, 500);
            }
            const arr = new Uint8Array(await partBlob.arrayBuffer());
            parts.push(arr);
            totalLen += arr.byteLength;
          }
          const merged = new Uint8Array(totalLen);
          let offset = 0;
          for (const p of parts) {
            merged.set(p, offset);
            offset += p.byteLength;
          }
          if (hasPrivate) {
            const unzipped = unzipSync(merged);
            const filtered: Record<string, Uint8Array> = {};
            for (const [name, content] of Object.entries(unzipped)) {
              const checkPath = name.endsWith('/') ? name.slice(0, -1) : name;
              if (!checkPath) continue;
              if (getEffectiveVisibility(checkPath, visibilityMap)) {
                filtered[name] = content;
              }
            }
            outputBytes = zipSync(filtered, { level: 0 });
          } else {
            outputBytes = merged;
          }
        }
      }
    }

    // 6. Update last_used_at & log download (non-blocking)
    const ip = req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || 'unknown';
    const ua = req.headers.get('user-agent') || 'API/Direct';

    if (linkRow?.id) {
      supabase
        .from('repo_commit_links')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', linkRow.id)
        .then(() => undefined, (e) => console.error('last_used_at update err:', e));
    }

    if (req.method !== 'HEAD') {
      supabase
        .from('download_logs')
        .insert({
          repository_id: repoId,
          download_type: 'source_code',
          version: commitRow.commit_hash,
          device_type: 'API/Direct',
          browser_os: ua.slice(0, 120),
          user_ip: ip,
        })
        .then(() => undefined, (e) => console.error('download_logs insert err:', e));
    }

    const safeRepoName = repo.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const shortHash = commitRow.commit_hash.slice(0, 7);

    // Populate rich response headers from file-index.json if present
    const indexStorageMode = parsedIdx?.storage_mode || (chunkedStream ? 'chunked' : 'direct');
    const indexChunkCount =
      typeof parsedIdx?.chunk_count === 'number'
        ? String(parsedIdx.chunk_count)
        : chunkedStream
          ? '2+'
          : '1';
    const indexFileCount =
      typeof parsedIdx?.summary?.total_files === 'number'
        ? String(parsedIdx.summary.total_files)
        : '';
    const indexAddedCount =
      typeof parsedIdx?.summary?.added_count === 'number'
        ? String(parsedIdx.summary.added_count)
        : '';
    const indexModifiedCount =
      typeof parsedIdx?.summary?.modified_count === 'number'
        ? String(parsedIdx.summary.modified_count)
        : '';
    const indexUnchangedCount =
      typeof parsedIdx?.summary?.unchanged_count === 'number'
        ? String(parsedIdx.summary.unchanged_count)
        : '';
    const hasIndex = Boolean(parsedIdx);

    const responseBody = chunkedStream ? chunkedStream.body : outputBytes!;
    const contentLength = chunkedStream ? chunkedStream.totalSize : outputBytes!.byteLength;

    const responseHeaders: Record<string, string> = {
      ...corsHeaders,
      'Content-Type': 'application/zip',
      'Content-Disposition': sanitizeHeaderValue(`attachment; filename="${safeRepoName}-${shortHash}.zip"`),
      'Content-Length': String(contentLength),
      'Cache-Control': 'no-store',
      'X-Commit-Hash': sanitizeHeaderValue(commitRow.commit_hash),
      'X-AP-Commit-Hash': sanitizeHeaderValue(commitRow.commit_hash),
      'X-AP-Storage-Mode': sanitizeHeaderValue(hasIndex ? indexStorageMode : chunkedStream ? 'chunked' : 'legacy'),
      'X-AP-Storage-Provider': sanitizeHeaderValue(commitRow.storage_provider ?? 'supabase'),
      'X-AP-Chunk-Count': sanitizeHeaderValue(indexChunkCount),
      'X-AP-Archive-Size': String(contentLength),
      'X-AP-Private-Filtered': hasPrivate ? 'true' : 'false',
      'X-AP-Has-Index': hasIndex ? 'true' : 'false',
    };
    if (indexFileCount) responseHeaders['X-AP-File-Count'] = sanitizeHeaderValue(indexFileCount);
    if (indexAddedCount) responseHeaders['X-AP-Added-Count'] = sanitizeHeaderValue(indexAddedCount);
    if (indexModifiedCount) responseHeaders['X-AP-Modified-Count'] = sanitizeHeaderValue(indexModifiedCount);
    if (indexUnchangedCount) responseHeaders['X-AP-Unchanged-Count'] = sanitizeHeaderValue(indexUnchangedCount);

    return new Response(req.method === 'HEAD' ? null : responseBody, {
      status: 200,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('repo-commit-download error:', err);
    return jsonError(msg, 500);
  }
});

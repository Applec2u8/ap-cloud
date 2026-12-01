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

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, apikey, Content-Type, x-download-token, x-action',
  'Access-Control-Expose-Headers':
    'Content-Disposition, Content-Length, X-Commit-Hash, X-AP-Commit-Hash, X-AP-Storage-Mode, X-AP-Chunk-Count, X-AP-Archive-Size, X-AP-File-Count, X-AP-Added-Count, X-AP-Modified-Count, X-AP-Unchanged-Count, X-AP-Private-Filtered, X-AP-Has-Index, X-AP-Action, X-AP-Commit-Count',
};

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

  if (req.method !== 'GET' && req.method !== 'POST') {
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

    const isRestoreMode =
      actionParam === 'restore' ||
      modeParam === 'restore' ||
      restoreParam === 'true' ||
      restoreParam === '1' ||
      headerAction === 'restore' ||
      bodyAction === 'restore' ||
      bodyRestore;

    if (req.method === 'POST' && !isRestoreMode) {
      return jsonError('POST is only supported for restore mode (send {"action": "restore"})', 405);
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
    if (!token) {
      return jsonError('Unauthorized — missing download token', 401);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonError('Server configuration error — missing Supabase env vars', 500);
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // 1. Validate download token against repo_commit_links
    const { data: linkRow, error: linkErr } = await supabase
      .from('repo_commit_links')
      .select('id, is_active')
      .eq('repository_id', repoId)
      .eq('link_type', 'download')
      .eq('token', token)
      .eq('is_active', true)
      .maybeSingle();

    if (linkErr || !linkRow) {
      return jsonError('Unauthorized — invalid or revoked download token', 401);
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
      const { data: commitRows, error: commitsErr } = await supabase
        .from('commits')
        .select('id, commit_hash, message, created_at')
        .eq('repo_id', repoId)
        .order('created_at', { ascending: false });

      if (commitsErr) {
        return jsonError(`Failed to load commits: ${commitsErr.message}`, 500);
      }

      // Update last_used_at (non-blocking)
      supabase
        .from('repo_commit_links')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', linkRow.id)
        .then(() => undefined, (e) => console.error('last_used_at update err:', e));

      const baseDownloadUrl = `${supabaseUrl}/functions/v1/repo-commit-download?repo_id=${repoId}&token=${encodeURIComponent(token)}`;
      const list = (commitRows ?? []).map((c, idx) => ({
        id: c.id,
        commit_hash: c.commit_hash,
        short_hash: c.commit_hash.slice(0, 7),
        message: c.message,
        created_at: c.created_at,
        is_latest: idx === 0,
        download_query: `&commit=${c.commit_hash}`,
        download_url: `${baseDownloadUrl}&commit=${encodeURIComponent(c.commit_hash)}`,
      }));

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
        },
      );
    }

    // ── Mode 1: Direct Download (existing default behavior) ───────────────────
    // 3. Resolve target commit (specific hash or latest)
    let commitRow: { commit_hash: string; message: string; created_at: string } | null = null;

    if (commitParam && commitParam.toLowerCase() !== 'latest') {
      const { data: exactCommit } = await supabase
        .from('commits')
        .select('commit_hash, message, created_at')
        .eq('repo_id', repoId)
        .eq('commit_hash', commitParam)
        .maybeSingle();

      if (exactCommit) {
        commitRow = exactCommit;
      } else if (commitParam.length >= 4) {
        const { data: prefixCommit } = await supabase
          .from('commits')
          .select('commit_hash, message, created_at')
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
        .select('commit_hash, message, created_at')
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

    // Optional: read file-index.json once (supports delta inheritance + rich response headers)
    interface ParsedFileIndexEntry {
      path?: string;
      storage_source?: string;
      origin_commit_hash?: string;
    }
    interface ParsedFileIndex {
      storage_mode?: string;
      chunk_count?: number;
      summary?: {
        total_files?: number;
        added_count?: number;
        modified_count?: number;
        unchanged_count?: number;
      };
      files?: ParsedFileIndexEntry[];
    }
    let parsedIdx: ParsedFileIndex | null = null;
    try {
      const { data: idxBlob } = await supabase.storage
        .from('repo-storage')
        .download(`${repoId}/${commitRow.commit_hash}/file-index.json`);
      if (idxBlob) {
        parsedIdx = JSON.parse(await idxBlob.text()) as ParsedFileIndex;
      }
    } catch {
      // Legacy commit without file-index.json — proceed seamlessly
    }

    const downloadArchiveEntries = async (targetHash: string): Promise<Record<string, Uint8Array>> => {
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

    supabase
      .from('repo_commit_links')
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', linkRow.id)
      .then(() => undefined, (e) => console.error('last_used_at update err:', e));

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
      'X-AP-Chunk-Count': sanitizeHeaderValue(indexChunkCount),
      'X-AP-Archive-Size': String(contentLength),
      'X-AP-Private-Filtered': hasPrivate ? 'true' : 'false',
      'X-AP-Has-Index': hasIndex ? 'true' : 'false',
    };
    if (indexFileCount) responseHeaders['X-AP-File-Count'] = sanitizeHeaderValue(indexFileCount);
    if (indexAddedCount) responseHeaders['X-AP-Added-Count'] = sanitizeHeaderValue(indexAddedCount);
    if (indexModifiedCount) responseHeaders['X-AP-Modified-Count'] = sanitizeHeaderValue(indexModifiedCount);
    if (indexUnchangedCount) responseHeaders['X-AP-Unchanged-Count'] = sanitizeHeaderValue(indexUnchangedCount);

    return new Response(responseBody, {
      status: 200,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('repo-commit-download error:', err);
    return jsonError(msg, 500);
  }
});

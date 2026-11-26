// Supabase Edge Function: repo-commit-download
// Deploy with: supabase functions deploy repo-commit-download
//
// Direct download endpoint for a repository's commit archive (source.zip).
// Validates the repository-scoped download token, resolves the latest commit
// (or a specific ?commit=<hash>), and strictly filters out any private
// files/folders configured in `file_visibility` before streaming the ZIP.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { unzipSync, zipSync } from 'https://esm.sh/fflate@0.8.2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, apikey, Content-Type, x-download-token',
};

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

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'GET') {
    return jsonError('Method Not Allowed', 405);
  }

  try {
    const url = new URL(req.url);
    const repoId = (url.searchParams.get('repo_id') ?? url.searchParams.get('repo') ?? '').trim();
    const commitParam = (url.searchParams.get('commit') ?? '').trim();

    // Accept token from query param, custom header, or Bearer header
    const authHeader = req.headers.get('authorization') ?? '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = (
      url.searchParams.get('token') ??
      req.headers.get('x-download-token') ??
      (bearerToken.startsWith('apdl_') ? bearerToken : '')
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
      .select('id, name')
      .eq('id', repoId)
      .maybeSingle();

    if (repoErr || !repo) {
      return jsonError('Repository not found', 404);
    }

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

    // 4. Download source.zip from repo-storage
    const storagePath = `${repoId}/${commitRow.commit_hash}/source.zip`;
    const { data: zipBlob, error: storageErr } = await supabase.storage
      .from('repo-storage')
      .download(storagePath);

    if (storageErr || !zipBlob) {
      return jsonError(`Commit archive not found: ${storageErr?.message ?? 'no data'}`, 404);
    }

    const rawBytes = new Uint8Array(await zipBlob.arrayBuffer());

    // 5. Strictly filter out private files/folders from file_visibility
    const { data: visRows } = await supabase
      .from('file_visibility')
      .select('path, is_public')
      .eq('repo_id', repoId);

    const visibilityMap: VisibilityMap = {};
    for (const row of visRows ?? []) {
      visibilityMap[row.path] = row.is_public;
    }

    const hasPrivate = Object.values(visibilityMap).some((v) => v === false);
    let outputBytes: Uint8Array = rawBytes;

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

    return new Response(outputBytes, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${safeRepoName}-${shortHash}.zip"`,
        'Content-Length': String(outputBytes.byteLength),
        'Cache-Control': 'no-store',
        'X-Commit-Hash': commitRow.commit_hash,
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('repo-commit-download error:', err);
    return jsonError(msg, 500);
  }
});

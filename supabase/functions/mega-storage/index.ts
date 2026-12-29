import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { unzipSync, zipSync } from 'https://esm.sh/fflate@0.8.2';
import { getOptionalAuthUser, isRepoOwner, requireAuth } from '../_shared/auth.ts';
import {
  completeMegaDirectUpload,
  deleteMegaNode,
  downloadMegaBytes,
  downloadMegaStream,
  ensureMegaAliasFolder,
  ensureMegaCommitFolder,
  ensureMegaReleaseFolder,
  findMegaNodeById,
  initMegaDirectUpload,
  isMegaConfigured,
  uploadBytesToMega,
  uploadStreamToMega,
} from '../_shared/mega.ts';

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, range, x-repo-id, x-commit-hash, x-version, x-filename, x-total-size',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Accept-Ranges, Content-Disposition',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function getEffectiveVisibility(
  path: string,
  visibilityMap: Record<string, boolean>,
): boolean {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/');
    if (ancestor in visibilityMap && visibilityMap[ancestor] === false) {
      return false;
    }
  }
  if (path in visibilityMap) return visibilityMap[path];
  return true;
}

// Ownership check helper is provided by ../_shared/auth.ts (getOptionalAuthUser + isRepoOwner)

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonResponse({ error: 'Missing Supabase server configuration' }, 500);
    }

    const url = new URL(req.url);
    const queryAction = (url.searchParams.get('action') ?? '').trim().toLowerCase();

    if (queryAction === 'status') {
      return jsonResponse({
        mega_configured: isMegaConfigured(),
      });
    }

    if (!isMegaConfigured()) {
      return jsonResponse({ error: 'MEGA storage is not configured on this server' }, 503);
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // ── Read / Stream Operations (GET) ───────────────────────────────────────
    if (req.method === 'GET') {
      const repoId = (url.searchParams.get('repo_id') ?? '').trim();
      const commitHash = (url.searchParams.get('commit_hash') ?? '').trim();
      const releaseId = (url.searchParams.get('release_id') ?? '').trim();
      const slug = (url.searchParams.get('slug') ?? '').trim();
      const authUser = await getOptionalAuthUser(req);
      const isAdmin = repoId
        ? await isRepoOwner(supabase, repoId, authUser?.id)
        : Boolean(authUser);

      if (queryAction === 'index') {
        if (!repoId || !commitHash) {
          return jsonResponse({ error: 'Missing repo_id or commit_hash' }, 400);
        }

        const [{ data: repoRow }, { data: commitRow }] = await Promise.all([
          supabase.from('repositories').select('visibility').eq('id', repoId).maybeSingle(),
          supabase
            .from('commits')
            .select('storage_provider, mega_index_node_id')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle(),
        ]);

        if (!repoRow) return jsonResponse({ error: 'Repository not found' }, 404);
        if (repoRow.visibility === 'private' && !isAdmin) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
        if (!commitRow?.mega_index_node_id) {
          return jsonResponse({ error: 'MEGA index file not found for this commit' }, 404);
        }

        const rawBytes = await downloadMegaBytes(commitRow.mega_index_node_id);
        const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as {
          files?: Array<{ path: string; visibility?: string }>;
          [key: string]: unknown;
        };

        if (!isAdmin && Array.isArray(parsed.files)) {
          const { data: visRows } = await supabase
            .from('file_visibility')
            .select('path, is_public')
            .eq('repo_id', repoId);
          const visMap: Record<string, boolean> = {};
          for (const row of visRows ?? []) visMap[row.path] = row.is_public;
          parsed.files = parsed.files.filter((f) => getEffectiveVisibility(f.path, visMap));
        }

        return new Response(JSON.stringify(parsed), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': isAdmin ? 'no-store' : 'public, max-age=60',
          },
        });
      }

      if (queryAction === 'stream') {
        const kind = (url.searchParams.get('kind') ?? 'commit').trim().toLowerCase();
        const rangeHeader = req.headers.get('range');

        if (kind === 'release') {
          if (!releaseId) return jsonResponse({ error: 'Missing release_id' }, 400);
          const { data: rel } = await supabase
            .from('releases')
            .select('id, filename, is_public, mega_node_id')
            .eq('id', releaseId)
            .maybeSingle();

          if (!rel?.mega_node_id) {
            return jsonResponse({ error: 'Release file not found on MEGA' }, 404);
          }
          if (!rel.is_public && !isAdmin) {
            return jsonResponse({ error: 'Forbidden' }, 403);
          }

          const streamRes = await downloadMegaStream(rel.mega_node_id, rangeHeader);
          const headers: Record<string, string> = {
            ...corsHeaders,
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${(rel.filename || streamRes.name).replace(/"/g, '')}"`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': rel.is_public ? 'public, max-age=60' : 'no-store',
          };
          if (streamRes.contentLength !== null) {
            headers['Content-Length'] = String(streamRes.contentLength);
          }
          if (streamRes.contentRange) {
            headers['Content-Range'] = streamRes.contentRange;
          }
          return new Response(streamRes.stream, { status: streamRes.status, headers });
        }

        if (kind === 'alias') {
          if (!repoId || !slug) return jsonResponse({ error: 'Missing repo_id or slug' }, 400);
          const { data: aliasRow } = await supabase
            .from('link_aliases')
            .select('mega_node_id')
            .eq('repository_id', repoId)
            .eq('slug', slug)
            .maybeSingle();

          if (!aliasRow?.mega_node_id) {
            return jsonResponse({ error: 'Alias JSON not found on MEGA' }, 404);
          }
          const streamRes = await downloadMegaStream(aliasRow.mega_node_id);
          return new Response(streamRes.stream, {
            status: 200,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=60',
            },
          });
        }

        if (!repoId || !commitHash) {
          return jsonResponse({ error: 'Missing repo_id or commit_hash' }, 400);
        }

        const [{ data: repoRow }, { data: commitRow }, { data: visRows }] = await Promise.all([
          supabase.from('repositories').select('visibility').eq('id', repoId).maybeSingle(),
          supabase
            .from('commits')
            .select('mega_archive_node_id')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle(),
          supabase.from('file_visibility').select('path, is_public').eq('repo_id', repoId),
        ]);

        if (!repoRow) return jsonResponse({ error: 'Repository not found' }, 404);
        if (!commitRow?.mega_archive_node_id) {
          return jsonResponse({ error: 'Commit archive not found on MEGA' }, 404);
        }

        const hasPrivate = (visRows ?? []).some((r) => r.is_public === false);
        if (!isAdmin && (repoRow.visibility === 'private' || hasPrivate)) {
          return jsonResponse(
            { error: 'Raw MEGA archive stream is blocked for private repositories/files' },
            403,
          );
        }

        const streamRes = await downloadMegaStream(commitRow.mega_archive_node_id, rangeHeader);
        const headers: Record<string, string> = {
          ...corsHeaders,
          'Content-Type': 'application/zip',
          'Accept-Ranges': 'bytes',
          'Cache-Control': isAdmin || hasPrivate ? 'no-store' : 'public, max-age=120',
        };
        if (streamRes.contentLength !== null) {
          headers['Content-Length'] = String(streamRes.contentLength);
        }
        if (streamRes.contentRange) {
          headers['Content-Range'] = streamRes.contentRange;
        }
        return new Response(streamRes.stream, { status: streamRes.status, headers });
      }

      if (queryAction === 'file') {
        const reqPath = (url.searchParams.get('path') ?? '').replace(/^\/+|\/+$/g, '').trim();
        if (!repoId || !commitHash || !reqPath) {
          return jsonResponse({ error: 'Missing repo_id, commit_hash, or path' }, 400);
        }
        const [{ data: repoRow }, { data: commitRow }, { data: visRows }] = await Promise.all([
          supabase.from('repositories').select('visibility').eq('id', repoId).maybeSingle(),
          supabase
            .from('commits')
            .select('mega_archive_node_id')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle(),
          supabase.from('file_visibility').select('path, is_public').eq('repo_id', repoId),
        ]);
        if (!repoRow) return jsonResponse({ error: 'Repository not found' }, 404);
        if (repoRow.visibility === 'private' && !isAdmin) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
        const visMap: Record<string, boolean> = {};
        for (const row of visRows ?? []) visMap[row.path] = row.is_public;
        if (!isAdmin && !getEffectiveVisibility(reqPath, visMap)) {
          return jsonResponse({ error: 'File is marked private' }, 403);
        }
        if (!commitRow?.mega_archive_node_id) {
          return jsonResponse({ error: 'Commit archive not found on MEGA' }, 404);
        }

        const rawBytes = await downloadMegaBytes(commitRow.mega_archive_node_id);
        const entries = unzipSync(rawBytes);
        const targetBytes = entries[reqPath];
        if (!targetBytes) {
          return jsonResponse({ error: 'File not found in archive' }, 404);
        }
        return new Response(targetBytes as unknown as BodyInit, {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/octet-stream',
            'Cache-Control': isAdmin ? 'no-store' : 'public, max-age=120',
          },
        });
      }

      if (queryAction === 'filtered-zip') {
        if (!repoId || !commitHash) {
          return jsonResponse({ error: 'Missing repo_id or commit_hash' }, 400);
        }
        const [{ data: repoRow }, { data: commitRow }, { data: visRows }] = await Promise.all([
          supabase.from('repositories').select('visibility').eq('id', repoId).maybeSingle(),
          supabase
            .from('commits')
            .select('mega_archive_node_id')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle(),
          supabase.from('file_visibility').select('path, is_public').eq('repo_id', repoId),
        ]);
        if (!repoRow) return jsonResponse({ error: 'Repository not found' }, 404);
        if (repoRow.visibility === 'private' && !isAdmin) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
        if (!commitRow?.mega_archive_node_id) {
          return jsonResponse({ error: 'Commit archive not found on MEGA' }, 404);
        }
        const visMap: Record<string, boolean> = {};
        for (const row of visRows ?? []) visMap[row.path] = row.is_public;
        const rawBytes = await downloadMegaBytes(commitRow.mega_archive_node_id);
        const unzipped = unzipSync(rawBytes);
        const filtered: Record<string, Uint8Array> = {};
        for (const [name, content] of Object.entries(unzipped)) {
          const checkPath = name.endsWith('/') ? name.slice(0, -1) : name;
          if (!checkPath) continue;
          if (isAdmin || getEffectiveVisibility(checkPath, visMap)) {
            filtered[name] = content;
          }
        }
        const repacked = zipSync(filtered, { level: 0 });
        return new Response(repacked as unknown as BodyInit, {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/zip',
            'Cache-Control': 'no-store',
          },
        });
      }

      return jsonResponse({ error: 'Unsupported GET action' }, 400);
    }

    // ── Authenticated Owner Write / Delete Actions ───────────────────────────
    const { user: authUser, errorResponse } = await requireAuth(req);
    if (errorResponse || !authUser) return errorResponse!;

    // Streaming binary upload for Commit ZIP
    if (req.method === 'POST' && queryAction === 'upload-commit') {
      const repoId = (url.searchParams.get('repo_id') ?? req.headers.get('x-repo-id') ?? '').trim();
      const commitHash = (url.searchParams.get('commit_hash') ?? req.headers.get('x-commit-hash') ?? '').trim();
      const filename = (url.searchParams.get('filename') ?? req.headers.get('x-filename') ?? 'source.zip').trim() || 'source.zip';
      const totalSize = Number(
        url.searchParams.get('total_size') ??
          req.headers.get('x-total-size') ??
          req.headers.get('content-length') ??
          '0',
      );

      if (!repoId || !commitHash || !req.body || !Number.isFinite(totalSize) || totalSize <= 0) {
        return jsonResponse({ error: 'Missing repo_id, commit_hash, body, or total_size' }, 400);
      }

      if (!(await isRepoOwner(supabase, repoId, authUser.id))) {
        return jsonResponse({ error: 'Forbidden — you do not own this repository' }, 403);
      }

      const { data: repoRow } = await supabase
        .from('repositories')
        .select('mega_folder_id')
        .eq('id', repoId)
        .maybeSingle();

      const { repoFolderId, commitFolderId, commitFolder } = await ensureMegaCommitFolder(
        repoId,
        commitHash,
        repoRow?.mega_folder_id,
      );

      if (repoRow && !repoRow.mega_folder_id && repoFolderId) {
        await supabase
          .from('repositories')
          .update({ mega_folder_id: repoFolderId })
          .eq('id', repoId);
      }

      try {
        const uploaded = await uploadStreamToMega({
          name: filename,
          targetFolder: commitFolder,
          stream: req.body,
          sizeBytes: totalSize,
        });
        return jsonResponse({
          success: true,
          repo_folder_id: repoFolderId,
          commit_folder_id: commitFolderId,
          file: uploaded,
        });
      } catch (err) {
        if (commitFolderId) {
          await deleteMegaNode(commitFolderId).catch(() => undefined);
        }
        throw err;
      }
    }

    // Streaming binary upload for Release binary
    if (req.method === 'POST' && queryAction === 'upload-release') {
      const repoId = (url.searchParams.get('repo_id') ?? req.headers.get('x-repo-id') ?? '').trim();
      const version = (url.searchParams.get('version') ?? req.headers.get('x-version') ?? '').trim();
      const filename = (url.searchParams.get('filename') ?? req.headers.get('x-filename') ?? '').trim();
      const totalSize = Number(
        url.searchParams.get('total_size') ??
          req.headers.get('x-total-size') ??
          req.headers.get('content-length') ??
          '0',
      );

      if (!repoId || !version || !filename || !req.body || !Number.isFinite(totalSize) || totalSize <= 0) {
        return jsonResponse({ error: 'Missing repo_id, version, filename, body, or total_size' }, 400);
      }

      const { data: repoRow } = await supabase
        .from('repositories')
        .select('mega_folder_id')
        .eq('id', repoId)
        .maybeSingle();

      const { repoFolderId, releaseFolderId, releaseFolder } = await ensureMegaReleaseFolder(
        repoId,
        version,
        repoRow?.mega_folder_id,
      );

      if (repoRow && !repoRow.mega_folder_id && repoFolderId) {
        await supabase
          .from('repositories')
          .update({ mega_folder_id: repoFolderId })
          .eq('id', repoId);
      }

      try {
        const uploaded = await uploadStreamToMega({
          name: filename,
          targetFolder: releaseFolder,
          stream: req.body,
          sizeBytes: totalSize,
        });
        return jsonResponse({
          success: true,
          repo_folder_id: repoFolderId,
          release_folder_id: releaseFolderId,
          file: uploaded,
        });
      } catch (err) {
        if (releaseFolderId) {
          await deleteMegaNode(releaseFolderId).catch(() => undefined);
        }
        throw err;
      }
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = queryAction || (typeof body.action === 'string' ? body.action.trim().toLowerCase() : '');

    if (action === 'init-upload') {
      const kind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : 'commit';
      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      const commitHash = typeof body.commit_hash === 'string' ? body.commit_hash.trim() : '';
      const version = typeof body.version === 'string' ? body.version.trim() : '';
      const totalSize = Number(body.total_size ?? 0);

      if (
        !repoId ||
        !Number.isFinite(totalSize) ||
        totalSize <= 0 ||
        (kind === 'commit' && !commitHash) ||
        (kind === 'release' && !version)
      ) {
        return jsonResponse({ error: 'Missing or invalid init-upload parameters' }, 400);
      }

      const { data: repoRow } = await supabase
        .from('repositories')
        .select('mega_folder_id')
        .eq('id', repoId)
        .maybeSingle();

      let repoFolderId = '';
      let targetFolderId = '';

      if (kind === 'release') {
        const ensured = await ensureMegaReleaseFolder(repoId, version, repoRow?.mega_folder_id);
        repoFolderId = ensured.repoFolderId;
        targetFolderId = ensured.releaseFolderId;
      } else {
        const ensured = await ensureMegaCommitFolder(repoId, commitHash, repoRow?.mega_folder_id);
        repoFolderId = ensured.repoFolderId;
        targetFolderId = ensured.commitFolderId;
      }

      if (repoRow && !repoRow.mega_folder_id && repoFolderId) {
        await supabase.from('repositories').update({ mega_folder_id: repoFolderId }).eq('id', repoId);
      }

      const uploadUrl = await initMegaDirectUpload(totalSize);
      return jsonResponse({
        success: true,
        upload_url: uploadUrl,
        repo_folder_id: repoFolderId,
        target_folder_id: targetFolderId,
      });
    }

    if (action === 'complete-upload') {
      const targetFolderId =
        typeof body.target_folder_id === 'string' ? body.target_folder_id.trim() : '';
      const filename = typeof body.filename === 'string' ? body.filename.trim() : 'source.zip';
      const completionHandle =
        typeof body.completion_handle === 'string' ? body.completion_handle.trim() : '';
      const aesKeyB64 = typeof body.aes_key_b64 === 'string' ? body.aes_key_b64.trim() : '';
      const obfuscatedKeyB64 =
        typeof body.obfuscated_key_b64 === 'string' ? body.obfuscated_key_b64.trim() : '';
      const totalSize = Number(body.total_size ?? 0);

      if (!targetFolderId || !completionHandle || !aesKeyB64 || !obfuscatedKeyB64 || totalSize <= 0) {
        return jsonResponse({ error: 'Missing complete-upload parameters' }, 400);
      }

      const targetFolder = await findMegaNodeById(targetFolderId);
      if (!targetFolder) {
        return jsonResponse({ error: `Target MEGA folder not found: ${targetFolderId}` }, 404);
      }

      const uploaded = await completeMegaDirectUpload({
        name: filename,
        targetFolder,
        completionHandle,
        aesKeyB64,
        obfuscatedKeyB64,
        sizeBytes: totalSize,
      });

      return jsonResponse({
        success: true,
        file: uploaded,
      });
    }

    if (action === 'assemble-commit' || action === 'assemble-release') {
      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      const commitHash = typeof body.commit_hash === 'string' ? body.commit_hash.trim() : '';
      const version = typeof body.version === 'string' ? body.version.trim() : '';
      const filename = typeof body.filename === 'string' ? body.filename.trim() : 'source.zip';
      const stagePrefix = typeof body.stage_prefix === 'string' ? body.stage_prefix.replace(/^\/+|\/+$/g, '').trim() : '';
      const totalChunks = Number(body.total_chunks ?? 0);
      const totalSize = Number(body.total_size ?? 0);

      if (
        !repoId ||
        !stagePrefix ||
        !Number.isInteger(totalChunks) ||
        totalChunks <= 0 ||
        !Number.isFinite(totalSize) ||
        totalSize <= 0 ||
        (action === 'assemble-commit' && !commitHash) ||
        (action === 'assemble-release' && !version)
      ) {
        return jsonResponse({ error: 'Missing or invalid staged MEGA upload parameters' }, 400);
      }

      const partPaths = Array.from({ length: totalChunks }, (_, i) => `${stagePrefix}/part-${i}`);

      const { data: repoRow } = await supabase
        .from('repositories')
        .select('mega_folder_id')
        .eq('id', repoId)
        .maybeSingle();

      let repoFolderId = '';
      let targetFolderId = '';
      let targetFolder;

      if (action === 'assemble-commit') {
        const ensured = await ensureMegaCommitFolder(repoId, commitHash, repoRow?.mega_folder_id);
        repoFolderId = ensured.repoFolderId;
        targetFolderId = ensured.commitFolderId;
        targetFolder = ensured.commitFolder;
      } else {
        const ensured = await ensureMegaReleaseFolder(repoId, version, repoRow?.mega_folder_id);
        repoFolderId = ensured.repoFolderId;
        targetFolderId = ensured.releaseFolderId;
        targetFolder = ensured.releaseFolder;
      }

      if (repoRow && !repoRow.mega_folder_id && repoFolderId) {
        await supabase.from('repositories').update({ mega_folder_id: repoFolderId }).eq('id', repoId);
      }

      const combinedStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for (const partPath of partPaths) {
              const { data: signedData, error: signErr } = await supabase.storage
                .from('repo-storage')
                .createSignedUrl(partPath, 600);
              if (signErr || !signedData?.signedUrl) {
                throw new Error(`Failed to sign staged part "${partPath}": ${signErr?.message ?? 'no URL'}`);
              }
              const partRes = await fetch(signedData.signedUrl);
              if (!partRes.ok || !partRes.body) {
                throw new Error(`Failed to fetch staged part "${partPath}" (${partRes.status})`);
              }
              const reader = partRes.body.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) controller.enqueue(value);
              }
            }
            controller.close();
          } catch (streamErr) {
            controller.error(streamErr);
          }
        },
      });

      try {
        const uploaded = await uploadStreamToMega({
          name: filename,
          targetFolder,
          stream: combinedStream,
          sizeBytes: totalSize,
        });
        return jsonResponse({
          success: true,
          repo_folder_id: repoFolderId,
          ...(action === 'assemble-commit'
            ? { commit_folder_id: targetFolderId }
            : { release_folder_id: targetFolderId }),
          file: uploaded,
        });
      } catch (err) {
        if (targetFolderId) {
          await deleteMegaNode(targetFolderId).catch(() => undefined);
        }
        throw err;
      } finally {
        await supabase.storage.from('repo-storage').remove(partPaths).catch(() => undefined);
      }
    }

    if (action === 'upload-file') {
      const parentId = typeof body.parent_id === 'string' ? body.parent_id.trim() : '';
      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      const kind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const content = typeof body.content === 'string' ? body.content : '';

      let targetFolder = parentId ? await findMegaNodeById(parentId) : null;
      if (!targetFolder && kind === 'alias' && repoId) {
        targetFolder = await ensureMegaAliasFolder(repoId);
      }
      if (!targetFolder || !name) {
        return jsonResponse({ error: 'Missing parent_id (folder) or name' }, 400);
      }

      const uploaded = await uploadBytesToMega({
        name,
        targetFolder,
        content,
      });

      return jsonResponse({ success: true, file: uploaded });
    }

    if (action === 'delete' || req.method === 'DELETE') {
      const ids: string[] = [];
      if (typeof body.node_id === 'string' && body.node_id.trim()) {
        ids.push(body.node_id.trim());
      }
      if (Array.isArray(body.node_ids)) {
        for (const id of body.node_ids) {
          if (typeof id === 'string' && id.trim()) ids.push(id.trim());
        }
      }

      if (ids.length === 0) {
        return jsonResponse({ error: 'Missing node_id or node_ids' }, 400);
      }

      for (const id of ids) {
        await deleteMegaNode(id);
      }

      return jsonResponse({ success: true, deleted: ids.length });
    }

    return jsonResponse({ error: `Unsupported action "${action}"` }, 400);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('mega-storage error:', err);
    return jsonResponse({ error: msg }, 500);
  }
});

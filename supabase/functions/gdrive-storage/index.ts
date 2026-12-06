import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { unzipSync, zipSync } from 'https://esm.sh/fflate@0.8.2';
import { requireAuth } from '../_shared/auth.ts';
import {
  createResumableUploadSession,
  deleteFileOrFolder,
  downloadFileBytes,
  downloadFileStream,
  ensureAliasFolder,
  ensureCommitFolder,
  ensureReleaseFolder,
  getDefaultStorageProvider,
  isGoogleDriveConfigured,
  uploadChunkToResumableSession,
  uploadFile,
} from '../_shared/gdrive.ts';

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, range, x-session-url, x-start-byte, x-end-byte, x-total-size',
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

async function isAdminRequest(req: Request): Promise<boolean> {
  const authHeader = req.headers.get('Authorization') ?? req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const { user, errorResponse } = await requireAuth(req);
  return Boolean(user && !errorResponse);
}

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

    // ── Config / Provider Status (public safe metadata only) ─────────────────
    if (queryAction === 'status') {
      return jsonResponse({
        default_provider: getDefaultStorageProvider(),
        google_drive_configured: isGoogleDriveConfigured(),
      });
    }

    if (!isGoogleDriveConfigured()) {
      return jsonResponse(
        { error: 'Google Drive storage is not configured on this server' },
        503,
      );
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // ── Chunk Forwarding (CORS fallback for browser PUT to Resumable URI) ────
    if (req.method === 'POST' && queryAction === 'upload-chunk') {
      const { errorResponse } = await requireAuth(req);
      if (errorResponse) return errorResponse;

      const sessionUrl =
        (url.searchParams.get('session_url') ?? req.headers.get('x-session-url') ?? '').trim();
      const startByte = Number(
        url.searchParams.get('start_byte') ?? req.headers.get('x-start-byte') ?? '-1',
      );
      const endByte = Number(
        url.searchParams.get('end_byte') ?? req.headers.get('x-end-byte') ?? '-1',
      );
      const totalSize = Number(
        url.searchParams.get('total_size') ?? req.headers.get('x-total-size') ?? '0',
      );
      const mimeType = req.headers.get('content-type') ?? 'application/octet-stream';

      if (
        !sessionUrl ||
        !sessionUrl.startsWith('https://www.googleapis.com/') ||
        !Number.isFinite(startByte) ||
        !Number.isFinite(endByte) ||
        !Number.isFinite(totalSize) ||
        totalSize <= 0
      ) {
        return jsonResponse({ error: 'Invalid resumable chunk parameters' }, 400);
      }

      const chunkBytes = new Uint8Array(await req.arrayBuffer());
      const result = await uploadChunkToResumableSession({
        sessionUrl,
        chunk: chunkBytes,
        startByte,
        endByteInclusive: endByte,
        totalSizeBytes: totalSize,
        mimeType,
      });

      return jsonResponse({
        success: true,
        completed: result.completed,
        file: result.file ?? null,
      });
    }

    // ── Read / Stream Operations (GET) ───────────────────────────────────────
    if (req.method === 'GET') {
      const repoId = (url.searchParams.get('repo_id') ?? '').trim();
      const commitHash = (url.searchParams.get('commit_hash') ?? '').trim();
      const releaseId = (url.searchParams.get('release_id') ?? '').trim();
      const slug = (url.searchParams.get('slug') ?? '').trim();
      const isAdmin = await isAdminRequest(req);

      if (queryAction === 'index') {
        if (!repoId || !commitHash) {
          return jsonResponse({ error: 'Missing repo_id or commit_hash' }, 400);
        }

        const [{ data: repoRow }, { data: commitRow }] = await Promise.all([
          supabase.from('repositories').select('visibility').eq('id', repoId).maybeSingle(),
          supabase
            .from('commits')
            .select('storage_provider, drive_index_file_id')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle(),
        ]);

        if (!repoRow) return jsonResponse({ error: 'Repository not found' }, 404);
        if (repoRow.visibility === 'private' && !isAdmin) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
        if (!commitRow?.drive_index_file_id) {
          return jsonResponse({ error: 'Drive index file not found for this commit' }, 404);
        }

        const rawBytes = await downloadFileBytes(commitRow.drive_index_file_id);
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
          parsed.files = parsed.files.filter((f) =>
            getEffectiveVisibility(f.path, visMap),
          );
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
            .select('id, filename, is_public, drive_file_id')
            .eq('id', releaseId)
            .maybeSingle();

          if (!rel || !rel.drive_file_id) {
            return jsonResponse({ error: 'Release file not found on Google Drive' }, 404);
          }
          if (!rel.is_public && !isAdmin) {
            return jsonResponse({ error: 'Forbidden' }, 403);
          }

          const streamRes = await downloadFileStream(rel.drive_file_id, rangeHeader);
          const headers: Record<string, string> = {
            ...corsHeaders,
            'Content-Type': streamRes.contentType,
            'Content-Disposition': `attachment; filename="${rel.filename.replace(/"/g, '')}"`,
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
            .select('drive_file_id')
            .eq('repository_id', repoId)
            .eq('slug', slug)
            .maybeSingle();

          if (!aliasRow?.drive_file_id) {
            return jsonResponse({ error: 'Alias JSON not found on Google Drive' }, 404);
          }
          const streamRes = await downloadFileStream(aliasRow.drive_file_id);
          return new Response(streamRes.stream, {
            status: 200,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=60',
            },
          });
        }

        // Default: commit archive stream (ONLY allowed when admin or no private files exist)
        if (!repoId || !commitHash) {
          return jsonResponse({ error: 'Missing repo_id or commit_hash' }, 400);
        }

        const [{ data: repoRow }, { data: commitRow }, { data: visRows }] = await Promise.all([
          supabase.from('repositories').select('visibility').eq('id', repoId).maybeSingle(),
          supabase
            .from('commits')
            .select('drive_archive_file_id')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle(),
          supabase.from('file_visibility').select('path, is_public').eq('repo_id', repoId),
        ]);

        if (!repoRow) return jsonResponse({ error: 'Repository not found' }, 404);
        if (!commitRow?.drive_archive_file_id) {
          return jsonResponse({ error: 'Commit archive not found on Google Drive' }, 404);
        }

        const hasPrivate = (visRows ?? []).some((r) => r.is_public === false);
        if (!isAdmin && (repoRow.visibility === 'private' || hasPrivate)) {
          return jsonResponse(
            { error: 'Raw Drive archive stream is blocked for private repositories/files' },
            403,
          );
        }

        const streamRes = await downloadFileStream(commitRow.drive_archive_file_id, rangeHeader);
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
            .select('drive_archive_file_id')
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
        if (!commitRow?.drive_archive_file_id) {
          return jsonResponse({ error: 'Commit archive not found on Google Drive' }, 404);
        }
        const rawBytes = await downloadFileBytes(commitRow.drive_archive_file_id);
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
            .select('drive_archive_file_id')
            .eq('repo_id', repoId)
            .eq('commit_hash', commitHash)
            .maybeSingle(),
          supabase.from('file_visibility').select('path, is_public').eq('repo_id', repoId),
        ]);
        if (!repoRow) return jsonResponse({ error: 'Repository not found' }, 404);
        if (repoRow.visibility === 'private' && !isAdmin) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
        if (!commitRow?.drive_archive_file_id) {
          return jsonResponse({ error: 'Commit archive not found on Google Drive' }, 404);
        }
        const visMap: Record<string, boolean> = {};
        for (const row of visRows ?? []) visMap[row.path] = row.is_public;
        const rawBytes = await downloadFileBytes(commitRow.drive_archive_file_id);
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

    // ── Authenticated Admin Write / Delete Actions (POST / DELETE) ───────────
    const { errorResponse } = await requireAuth(req);
    if (errorResponse) return errorResponse;

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = (
      queryAction || (typeof body.action === 'string' ? body.action.trim().toLowerCase() : '')
    );

    if (action === 'init-commit-upload') {
      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      const commitHash = typeof body.commit_hash === 'string' ? body.commit_hash.trim() : '';
      const filename = typeof body.filename === 'string' && body.filename.trim()
        ? body.filename.trim()
        : 'source.zip';
      const mimeType = typeof body.mime_type === 'string' && body.mime_type.trim()
        ? body.mime_type.trim()
        : 'application/zip';
      const totalSize = typeof body.total_size === 'number' && body.total_size > 0
        ? body.total_size
        : undefined;

      if (!repoId || !commitHash) {
        return jsonResponse({ error: 'Missing repo_id or commit_hash' }, 400);
      }

      const { data: repoRow } = await supabase
        .from('repositories')
        .select('drive_folder_id')
        .eq('id', repoId)
        .maybeSingle();

      const { repoFolderId, commitFolderId } = await ensureCommitFolder(
        repoId,
        commitHash,
        repoRow?.drive_folder_id,
      );

      if (repoRow && !repoRow.drive_folder_id) {
        await supabase
          .from('repositories')
          .update({ drive_folder_id: repoFolderId })
          .eq('id', repoId);
      }

      const sessionUrl = await createResumableUploadSession({
        name: filename,
        parentId: commitFolderId,
        mimeType,
        totalSizeBytes: totalSize,
        origin: req.headers.get('origin'),
      });

      return jsonResponse({
        success: true,
        repo_folder_id: repoFolderId,
        commit_folder_id: commitFolderId,
        session_url: sessionUrl,
      });
    }

    if (action === 'init-release-upload') {
      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      const version = typeof body.version === 'string' ? body.version.trim() : '';
      const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
      const mimeType = typeof body.mime_type === 'string' && body.mime_type.trim()
        ? body.mime_type.trim()
        : 'application/octet-stream';
      const totalSize = typeof body.total_size === 'number' && body.total_size > 0
        ? body.total_size
        : undefined;

      if (!repoId || !version || !filename) {
        return jsonResponse({ error: 'Missing repo_id, version, or filename' }, 400);
      }

      const { data: repoRow } = await supabase
        .from('repositories')
        .select('drive_folder_id')
        .eq('id', repoId)
        .maybeSingle();

      const { repoFolderId, releaseFolderId } = await ensureReleaseFolder(
        repoId,
        version,
        repoRow?.drive_folder_id,
      );

      if (repoRow && !repoRow.drive_folder_id) {
        await supabase
          .from('repositories')
          .update({ drive_folder_id: repoFolderId })
          .eq('id', repoId);
      }

      const sessionUrl = await createResumableUploadSession({
        name: filename,
        parentId: releaseFolderId,
        mimeType,
        totalSizeBytes: totalSize,
        origin: req.headers.get('origin'),
      });

      return jsonResponse({
        success: true,
        repo_folder_id: repoFolderId,
        release_folder_id: releaseFolderId,
        session_url: sessionUrl,
      });
    }

    if (action === 'upload-file') {
      let parentId = typeof body.parent_id === 'string' ? body.parent_id.trim() : '';
      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      const kind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const content = typeof body.content === 'string' ? body.content : '';
      const mimeType = typeof body.mime_type === 'string' && body.mime_type.trim()
        ? body.mime_type.trim()
        : 'application/json';
      const existingFileId = typeof body.existing_file_id === 'string'
        ? body.existing_file_id.trim()
        : null;

      if (!parentId && kind === 'alias' && repoId) {
        parentId = await ensureAliasFolder(repoId);
      }
      if (!parentId || !name) {
        return jsonResponse({ error: 'Missing parent_id or name' }, 400);
      }

      const uploaded = await uploadFile({
        name,
        parentId,
        content,
        mimeType,
        existingFileId,
      });

      return jsonResponse({ success: true, file: uploaded });
    }

    if (action === 'delete' || req.method === 'DELETE') {
      const ids: string[] = [];
      if (typeof body.file_id === 'string' && body.file_id.trim()) {
        ids.push(body.file_id.trim());
      }
      if (Array.isArray(body.file_ids)) {
        for (const id of body.file_ids) {
          if (typeof id === 'string' && id.trim()) ids.push(id.trim());
        }
      }

      if (ids.length === 0) {
        return jsonResponse({ error: 'Missing file_id or file_ids' }, 400);
      }

      for (const id of ids) {
        await deleteFileOrFolder(id);
      }

      return jsonResponse({ success: true, deleted: ids.length });
    }

    return jsonResponse({ error: `Unsupported action "${action}"` }, 400);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('gdrive-storage error:', err);
    return jsonResponse({ error: msg }, 500);
  }
});

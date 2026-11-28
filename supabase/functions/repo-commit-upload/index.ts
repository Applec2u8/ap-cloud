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
// Supported request bodies (POST or PUT):
//   1. multipart/form-data:
//      - Either a single .zip file (field "file" or "archive", or any .zip file)
//      - Or multiple files (zipped automatically on the server)
//      - Optional form field "message" (commit message)
//      - Optional form field "commit_hash" (custom 7-40 char hex/alnum hash)
//   2. application/zip or application/octet-stream:
//      - Raw ZIP bytes in body
//      - Optional query param ?message=... or header x-commit-message
//   3. application/json:
//      - { message?: string, commit_hash?: string, zip_base64: string }
//      - OR { message?: string, commit_hash?: string, files: [{ path: string, content: string, encoding?: "utf8" | "base64" }] }

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { zipSync } from 'https://esm.sh/fflate@0.8.2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, apikey, Content-Type, x-upload-token, x-commit-message',
};

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB safety cap

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST' && req.method !== 'PUT') {
    return jsonResponse({ error: 'Method Not Allowed. Use POST or PUT.' }, 405);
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
    if (!token) {
      return jsonResponse({ error: 'Unauthorized — missing upload token' }, 401);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonResponse({ error: 'Server configuration error — missing Supabase env vars' }, 500);
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // 1. Validate upload token against repo_commit_links
    const { data: linkRow, error: linkErr } = await supabase
      .from('repo_commit_links')
      .select('id, is_active')
      .eq('repository_id', repoId)
      .eq('link_type', 'upload')
      .eq('token', token)
      .eq('is_active', true)
      .maybeSingle();

    if (linkErr || !linkRow) {
      return jsonResponse({ error: 'Unauthorized — invalid or revoked upload token' }, 401);
    }

    // 2. Verify repository exists
    const { data: repo, error: repoErr } = await supabase
      .from('repositories')
      .select('id, name')
      .eq('id', repoId)
      .maybeSingle();

    if (repoErr || !repo) {
      return jsonResponse({ error: 'Repository not found' }, 404);
    }

    // 3. Parse payload into a validated ZIP buffer
    const contentType = (req.headers.get('content-type') ?? '').toLowerCase();
    let commitMessage = (
      url.searchParams.get('message') ??
      req.headers.get('x-commit-message') ??
      ''
    ).trim();
    let customHash = (url.searchParams.get('commit_hash') ?? '').trim();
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
        if (buf.byteLength > MAX_UPLOAD_BYTES) {
          return jsonResponse({ error: 'Archive exceeds 50 MB limit' }, 413);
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
          if (totalSize > MAX_UPLOAD_BYTES) {
            return jsonResponse({ error: 'Total upload exceeds 50 MB limit' }, 413);
          }
          zipInput[clean] = bytes;
        }
        if (Object.keys(zipInput).length === 0) {
          return jsonResponse({ error: 'No valid file paths found in upload' }, 400);
        }
        zipBytes = zipSync(zipInput, { level: 6 });
      }
    } else if (contentType.includes('application/json')) {
      const body = await req.json();
      if (typeof body?.message === 'string' && body.message.trim()) {
        commitMessage = body.message.trim();
      }
      if (typeof body?.commit_hash === 'string' && body.commit_hash.trim()) {
        customHash = body.commit_hash.trim();
      }

      if (typeof body?.zip_base64 === 'string' && body.zip_base64.trim()) {
        zipBytes = decodeBase64(body.zip_base64);
      } else if (Array.isArray(body?.files) && body.files.length > 0) {
        const encoder = new TextEncoder();
        const zipInput: Record<string, Uint8Array> = {};
        let totalSize = 0;

        for (const entry of body.files) {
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
          if (totalSize > MAX_UPLOAD_BYTES) {
            return jsonResponse({ error: 'Total upload exceeds 50 MB limit' }, 413);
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
      if (buf.byteLength > MAX_UPLOAD_BYTES) {
        return jsonResponse({ error: 'Archive exceeds 50 MB limit' }, 413);
      }
      zipBytes = buf;
    }

    // 4. Lightweight ZIP header validation (avoids full unzipSync RAM spike in Deno)
    if (
      zipBytes.length < 4 ||
      zipBytes[0] !== 0x50 ||
      zipBytes[1] !== 0x4b ||
      (zipBytes[2] !== 0x03 && zipBytes[2] !== 0x05) ||
      (zipBytes[3] !== 0x04 && zipBytes[3] !== 0x06)
    ) {
      return jsonResponse({ error: 'Invalid or corrupted ZIP archive' }, 400);
    }

    // 5. Finalize commit hash & message
    const commitHash =
      customHash && /^[a-fA-F0-9]{7,40}$/.test(customHash)
        ? customHash.toLowerCase()
        : generateCommitHash();
    const finalMessage = commitMessage || 'Automated direct upload';

    // 6. Upload source.zip to repo-storage
    const storagePath = `${repoId}/${commitHash}/source.zip`;
    const { error: uploadErr } = await supabase.storage
      .from('repo-storage')
      .upload(storagePath, zipBytes, {
        contentType: 'application/zip',
        upsert: true,
      });

    if (uploadErr) {
      return jsonResponse({ error: `Storage upload failed: ${uploadErr.message}` }, 500);
    }

    // 7. Insert commit record into commits table (with safe fallback if optional columns don't exist yet)
    let { data: commitRow, error: commitErr } = await supabase
      .from('commits')
      .insert({
        repo_id: repoId,
        commit_hash: commitHash,
        message: finalMessage,
        archive_size: zipBytes.byteLength,
        chunk_count: 1,
        storage_mode: 'direct',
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
          repo_id: repoId,
          commit_hash: commitHash,
          message: finalMessage,
        })
        .select('id, commit_hash, message, created_at')
        .single();
      commitRow = fallback.data;
      commitErr = fallback.error;
    }

    if (commitErr) {
      // Best-effort cleanup of uploaded zip if DB insert fails
      await supabase.storage.from('repo-storage').remove([storagePath]);
      return jsonResponse({ error: `Failed to record commit: ${commitErr.message}` }, 500);
    }

    // 8. Update last_used_at (non-blocking)
    supabase
      .from('repo_commit_links')
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', linkRow.id)
      .then(() => undefined, (e) => console.error('last_used_at update err:', e));

    return jsonResponse(
      {
        success: true,
        repository_id: repoId,
        repository_name: repo.name,
        commit: commitRow,
        archive_size: zipBytes.byteLength,
        storage_path: storagePath,
      },
      201,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('repo-commit-upload error:', err);
    return jsonResponse({ error: msg }, 500);
  }
});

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
import { zipSync } from 'https://esm.sh/fflate@0.8.2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, apikey, Content-Type, x-upload-token, x-commit-message, x-action, x-commit-hash, x-chunk-index, x-total-chunks, x-total-size',
};

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB Supabase Storage single-object quota
const BUCKET = 'repo-storage';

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
      `${prefix}/files.json`,
      `${prefix}/commit-meta.json`,
    ]);

    for (let i = 0; i < Math.max(0, totalChunksHint); i++) {
      paths.add(`${prefix}/chunks/part-${i}`);
    }

    const { data: listed } = await supabase.storage.from(BUCKET).list(`${prefix}/chunks`, {
      limit: 1000,
    });
    if (Array.isArray(listed)) {
      for (const item of listed) {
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

  if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'DELETE') {
    return jsonResponse({ error: 'Method Not Allowed. Use POST, PUT, or DELETE.' }, 405);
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

    // ── Mode B3: Abort / cleanup partial chunks ──────────────────────────────
    if (effectiveAction === 'abort' || effectiveAction === 'cleanup') {
      const targetHash = normalizeCommitHash(customHash);
      if (!targetHash) {
        return jsonResponse({ error: 'Missing or invalid commit_hash for abort/cleanup' }, 400);
      }
      const totalHint = Number(qTotalChunks ?? parsedJsonBody?.total_chunks ?? 0) || 0;
      await cleanupCommitArtifacts(supabase, repoId, targetHash, totalHint);
      return jsonResponse({
        success: true,
        mode: 'abort',
        commit_hash: targetHash,
        message: 'Partial upload artifacts cleaned up.',
      });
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
          continue;
        }
        const len = Number(headRes.headers.get('content-length') ?? '0');
        if (!Number.isFinite(len) || len <= 0) {
          missingChunks.push(i);
          continue;
        }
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
      let finalStorageMode: 'merged' | 'chunked' = 'chunked';
      let finalStoragePath = `${repoId}/${commitHash}/manifest.json`;

      if (computedTotalSize > MAX_UPLOAD_BYTES) {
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

      // 3. Insert commit row ONLY after storage is 100% verified
      const { commitRow, commitErr } = await insertCommitRecord(supabase, {
        repoId,
        commitHash,
        message: finalMessage,
        archiveSize: computedTotalSize,
        chunkCount: totalChunks,
        storageMode: finalStorageMode,
      });

      if (commitErr) {
        await cleanupCommitArtifacts(supabase, repoId, commitHash, totalChunks);
        return jsonResponse({ error: `Failed to record commit (rolled back): ${commitErr.message}` }, 500);
      }

      supabase
        .from('repo_commit_links')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', linkRow.id)
        .then(() => undefined, (e) => console.error('last_used_at update err:', e));

      return jsonResponse(
        {
          success: true,
          mode: finalStorageMode,
          repository_id: repoId,
          repository_name: repo.name,
          commit: commitRow,
          archive_size: computedTotalSize,
          chunk_count: totalChunks,
          storage_path: finalStoragePath,
        },
        201,
      );
    }

    // ── Mode A: Single-request upload (<= 50 MB, backward compatible) ────────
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
          if (totalSize > MAX_UPLOAD_BYTES) {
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
          if (totalSize > MAX_UPLOAD_BYTES) {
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
      if (buf.byteLength > MAX_UPLOAD_BYTES) {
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

    // 6. Upload source.zip to repo-storage
    const storagePath = `${repoId}/${commitHash}/source.zip`;
    const { error: uploadErr } = await supabase.storage
      .from(BUCKET)
      .upload(storagePath, zipBytes, {
        contentType: 'application/zip',
        upsert: true,
      });

    if (uploadErr) {
      return jsonResponse({ error: `Storage upload failed: ${uploadErr.message}` }, 500);
    }

    // 7. Insert commit record into commits table (with safe fallback if optional columns don't exist yet)
    const { commitRow, commitErr } = await insertCommitRecord(supabase, {
      repoId,
      commitHash,
      message: finalMessage,
      archiveSize: zipBytes.byteLength,
      chunkCount: 1,
      storageMode: 'direct',
    });

    if (commitErr) {
      // Best-effort cleanup of uploaded zip if DB insert fails
      await cleanupCommitArtifacts(supabase, repoId, commitHash, 0);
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

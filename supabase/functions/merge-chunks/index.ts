import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { isRepoOwner, requireAuth } from '../_shared/auth.ts';
import {
  createResumableUploadSession,
  deleteFileOrFolder,
  ensureCommitFolder,
  getDefaultStorageProvider,
  isGoogleDriveConfigured,
  uploadChunkToResumableSession,
} from '../_shared/gdrive.ts';
import {
  deleteMegaNode,
  ensureMegaCommitFolder,
  isMegaConfigured,
  uploadStreamToMega,
} from '../_shared/mega.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  // ── Auth Guard: only authenticated repo owners may merge chunks ──────────
  const { user: authUser, errorResponse } = await requireAuth(req);
  if (errorResponse || !authUser) return errorResponse!;

  try {
    const body = await req.json();
    const repoId = typeof body?.repoId === 'string' ? body.repoId.trim() : '';
    const commitHash = typeof body?.commitHash === 'string' ? body.commitHash.trim() : '';
    const totalChunks = Number(body?.totalChunks);
    const totalSize = typeof body?.totalSize === 'number' && body.totalSize > 0 ? body.totalSize : null;
    const requestedProvider =
      typeof body?.storageProvider === 'string'
        ? body.storageProvider.trim().toLowerCase()
        : typeof body?.storage_provider === 'string'
          ? body.storage_provider.trim().toLowerCase()
          : '';
    const targetProvider =
      requestedProvider === 'google_drive' || requestedProvider === 'supabase' || requestedProvider === 'mega'
        ? requestedProvider
        : (Deno.env.get('STORAGE_DEFAULT_PROVIDER') ?? '').trim().toLowerCase() === 'mega'
          ? 'mega'
          : getDefaultStorageProvider();

    if (!repoId || !commitHash || !Number.isInteger(totalChunks) || totalChunks <= 0) {
      return jsonResponse(
        { error: 'Missing or invalid parameters: repoId, commitHash, totalChunks' },
        400,
      );
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonResponse({ error: 'Supabase environment variables not configured' }, 500);
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
    if (!(await isRepoOwner(supabaseAdmin, repoId, authUser.id))) {
      return jsonResponse({ error: 'Forbidden — you do not own this repository' }, 403);
    }

    const BUCKET = 'repo-storage';
    const finalPath = `${repoId}/${commitHash}/source.zip`;

    // Stream each chunk sequentially into a single ReadableStream so peak RAM
    // stays ~5 MB regardless of total archive size (avoids OOM 500 on 100MB+ files).
    let contentLength = totalSize;

    // If totalSize wasn't provided by a legacy caller, sum chunk sizes via HEAD
    if (!contentLength) {
      let computed = 0;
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
          return jsonResponse(
            { error: `Missing chunk ${i} (${headRes.status})` },
            headRes.status === 404 ? 404 : 502,
          );
        }
        const len = Number(headRes.headers.get('content-length') ?? '0');
        if (!len) {
          computed = 0;
          break;
        }
        computed += len;
      }
      if (computed > 0) contentLength = computed;
    }

    // ── MEGA Hybrid Path: stream chunks directly into MEGA ──
    if (targetProvider === 'mega' && isMegaConfigured()) {
      if (!contentLength) {
        return jsonResponse(
          { error: 'Unable to determine totalSize for MEGA streaming merge' },
          400,
        );
      }

      const supabase = createClient(supabaseUrl, supabaseServiceKey);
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
        const megaStream = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for (let i = 0; i < totalChunks; i++) {
                const chunkUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
                const res = await fetch(chunkUrl, {
                  headers: {
                    Authorization: `Bearer ${supabaseServiceKey}`,
                    apikey: supabaseServiceKey,
                  },
                });
                if (!res.ok || !res.body) {
                  const errText = await res.text().catch(() => '');
                  throw new Error(`Failed to fetch chunk ${i} (${res.status}): ${errText}`);
                }
                const reader = res.body.getReader();
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (value && value.byteLength > 0) controller.enqueue(value);
                }
              }
              controller.close();
            } catch (err) {
              controller.error(err);
            }
          },
        });

        const uploaded = await uploadStreamToMega({
          name: 'source.zip',
          targetFolder: commitFolder,
          stream: megaStream,
          sizeBytes: contentLength,
        });

        const chunkPaths = Array.from(
          { length: totalChunks },
          (_, i) => `${repoId}/${commitHash}/chunks/part-${i}`,
        );
        for (let i = 0; i < chunkPaths.length; i += 50) {
          await supabase.storage.from(BUCKET).remove(chunkPaths.slice(i, i + 50));
        }

        return jsonResponse({
          success: true,
          storage_provider: 'mega',
          mega_folder_id: commitFolderId,
          mega_archive_node_id: uploaded.nodeId,
          commitHash,
          totalSize: contentLength,
        });
      } catch (megaErr) {
        if (commitFolderId) {
          await deleteMegaNode(commitFolderId).catch(() => undefined);
        }
        throw megaErr;
      }
    }

    // ── Google Drive Hybrid Path: stream chunks directly into Drive Resumable Session ──
    if (targetProvider === 'google_drive' && isGoogleDriveConfigured()) {
      if (!contentLength) {
        return jsonResponse(
          { error: 'Unable to determine totalSize for Google Drive resumable merge' },
          400,
        );
      }

      const supabase = createClient(supabaseUrl, supabaseServiceKey);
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

      try {
        const sessionUrl = await createResumableUploadSession({
          name: 'source.zip',
          parentId: commitFolderId,
          mimeType: 'application/zip',
          totalSizeBytes: contentLength,
        });

        let offset = 0;
        let uploadedFileId: string | null = null;
        for (let i = 0; i < totalChunks; i++) {
          const chunkUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
          const res = await fetch(chunkUrl, {
            headers: {
              Authorization: `Bearer ${supabaseServiceKey}`,
              apikey: supabaseServiceKey,
            },
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`Failed to fetch chunk ${i} (${res.status}): ${errText}`);
          }
          const chunkBytes = new Uint8Array(await res.arrayBuffer());
          const startByte = offset;
          const endByte = offset + chunkBytes.byteLength - 1;
          offset += chunkBytes.byteLength;

          const putRes = await uploadChunkToResumableSession({
            sessionUrl,
            chunk: chunkBytes,
            startByte,
            endByteInclusive: endByte,
            totalSizeBytes: contentLength,
            mimeType: 'application/zip',
          });
          if (putRes.completed && putRes.file?.id) {
            uploadedFileId = putRes.file.id;
          }
        }

        if (!uploadedFileId) {
          throw new Error('Google Drive resumable merge did not return a file ID');
        }

        const chunkPaths = Array.from(
          { length: totalChunks },
          (_, i) => `${repoId}/${commitHash}/chunks/part-${i}`,
        );
        for (let i = 0; i < chunkPaths.length; i += 50) {
          await supabase.storage.from(BUCKET).remove(chunkPaths.slice(i, i + 50));
        }

        return jsonResponse({
          success: true,
          storage_provider: 'google_drive',
          drive_folder_id: commitFolderId,
          drive_archive_file_id: uploadedFileId,
          commitHash,
          totalSize: contentLength,
        });
      } catch (driveErr) {
        await deleteFileOrFolder(commitFolderId).catch(() => undefined);
        throw driveErr;
      }
    }

    // Fast path: if total archive size exceeds Supabase Storage single-object limit (50 MB),
    // skip streaming into source.zip (which would fail with 413 or timeout) and save manifest.json directly.
    const STORAGE_SINGLE_OBJECT_LIMIT_BYTES = 50 * 1024 * 1024;
    if (contentLength && contentLength > STORAGE_SINGLE_OBJECT_LIMIT_BYTES) {
      const supabase = createClient(supabaseUrl, supabaseServiceKey);
      const manifestPath = `${repoId}/${commitHash}/manifest.json`;
      const manifest = JSON.stringify({
        version: 1,
        chunked: true,
        totalChunks,
        totalSize: contentLength,
        chunkPattern: 'chunks/part-{i}',
        createdAt: new Date().toISOString(),
      });

      const { error: manifestErr } = await supabase.storage
        .from(BUCKET)
        .upload(manifestPath, new Blob([manifest], { type: 'application/json' }), {
          contentType: 'application/json',
          upsert: true,
        });

      if (manifestErr) {
        return jsonResponse(
          { error: `Archive exceeds 50 MB and manifest save failed: ${manifestErr.message}` },
          500,
        );
      }

      return jsonResponse({
        success: true,
        chunked: true,
        path: manifestPath,
        commitHash,
        totalSize: contentLength,
      });
    }

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (let i = 0; i < totalChunks; i++) {
            const chunkUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${repoId}/${commitHash}/chunks/part-${i}`;
            const res = await fetch(chunkUrl, {
              headers: {
                Authorization: `Bearer ${supabaseServiceKey}`,
                apikey: supabaseServiceKey,
              },
            });

            if (!res.ok || !res.body) {
              const errText = await res.text().catch(() => '');
              throw new Error(`Failed to fetch chunk ${i} (${res.status}): ${errText}`);
            }

            const reader = res.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                controller.enqueue(value);
              }
            }
          }
          controller.close();
        } catch (streamErr) {
          controller.error(streamErr);
        }
      },
    });

    const uploadHeaders: Record<string, string> = {
      Authorization: `Bearer ${supabaseServiceKey}`,
      apikey: supabaseServiceKey,
      'Content-Type': 'application/zip',
      'x-upsert': 'true',
    };
    if (contentLength) {
      uploadHeaders['Content-Length'] = String(contentLength);
    }

    const uploadUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${finalPath}`;
    const uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: uploadHeaders,
      body: stream,
      // @ts-expect-error Deno fetch supports duplex: 'half' for streaming request bodies
      duplex: 'half',
    });

    if (!uploadRes.ok) {
      const errBody = await uploadRes.text().catch(() => '');
      let parsedMsg = errBody;
      try {
        const j = JSON.parse(errBody);
        parsedMsg = j.message || j.error || errBody;
      } catch {
        // keep raw text
      }

      const isSizeLimit =
        uploadRes.status === 413 ||
        /exceeded the maximum allowed size|payload too large|entity too large/i.test(parsedMsg);

      // If Storage rejects a single merged object (> 50 MB on Free plan / bucket limit),
      // keep the 5 MB chunks intact and save a lightweight manifest.json instead.
      if (isSizeLimit) {
        const supabase = createClient(supabaseUrl, supabaseServiceKey);
        const manifestPath = `${repoId}/${commitHash}/manifest.json`;
        const manifest = JSON.stringify({
          version: 1,
          chunked: true,
          totalChunks,
          totalSize: contentLength ?? null,
          chunkPattern: 'chunks/part-{i}',
          createdAt: new Date().toISOString(),
        });

        const { error: manifestErr } = await supabase.storage
          .from(BUCKET)
          .upload(manifestPath, new Blob([manifest], { type: 'application/json' }), {
            contentType: 'application/json',
            upsert: true,
          });

        if (manifestErr) {
          return jsonResponse(
            { error: `Size limit reached and manifest save failed: ${manifestErr.message}` },
            500,
          );
        }

        return jsonResponse({
          success: true,
          chunked: true,
          path: manifestPath,
          commitHash,
          totalSize: contentLength,
        });
      }

      return jsonResponse(
        {
          error: `Storage upload failed (${uploadRes.status}): ${parsedMsg}`,
          status: uploadRes.status,
        },
        uploadRes.status >= 400 && uploadRes.status < 600 ? uploadRes.status : 500,
      );
    }

    // Cleanup chunk files in batches
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const chunkPaths = Array.from(
      { length: totalChunks },
      (_, i) => `${repoId}/${commitHash}/chunks/part-${i}`,
    );
    for (let i = 0; i < chunkPaths.length; i += 50) {
      const batch = chunkPaths.slice(i, i + 50);
      await supabase.storage.from(BUCKET).remove(batch);
    }

    return jsonResponse({
      success: true,
      path: finalPath,
      commitHash,
      totalSize: contentLength,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('merge-chunks error:', error);
    return jsonResponse({ error: msg }, 500);
  }
});

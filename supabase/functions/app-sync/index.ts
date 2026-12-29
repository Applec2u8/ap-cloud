import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { requireAuth } from '../_shared/auth.ts';

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, apikey, Content-Type, x-client-info, x-storage-provider',
  'Access-Control-Expose-Headers': 'X-AP-Storage-Provider',
};

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function generatePairCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `AP-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}`;
}

function generateLinkToken(prefix: 'apul_' | 'apdl_'): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sanitizeLocalFolderPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1024) : null;
}

function sanitizeManifestSummary(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const folderPath = sanitizeLocalFolderPath(
    obj.local_folder_path ?? obj.localFolderPath ?? obj.folder_path ?? obj.folderPath,
  );
  return {
    ...obj,
    ...(folderPath ? { local_folder_path: folderPath } : {}),
  };
}

function extractFolderPathFromManifest(
  manifest: Record<string, unknown> | null,
): string | null {
  if (!manifest) return null;
  return sanitizeLocalFolderPath(
    manifest.local_folder_path ??
      manifest.localFolderPath ??
      manifest.folder_path ??
      manifest.folderPath ??
      manifest.save_path ??
      manifest.savePath,
  );
}

async function resolveOwnerStorageProvider(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabaseAdmin: any,
  userId: string,
  requested?: string,
): Promise<'mega' | 'supabase' | 'google_drive'> {
  const cleanReq = (requested ?? '').trim().toLowerCase();
  if (cleanReq === 'mega' || cleanReq === 'supabase' || cleanReq === 'google_drive') {
    return cleanReq;
  }

  const { data: userCfg } = await supabaseAdmin
    .from('user_storage_configs')
    .select('storage_routing')
    .eq('user_id', userId)
    .maybeSingle();

  let routing = userCfg?.storage_routing as
    | { chunkMainFresh?: string; sourceZip?: string; overrideMode?: string }
    | null
    | undefined;

  if (!routing) {
    const { data: defaultSettings } = await supabaseAdmin
      .from('app_access_settings')
      .select('storage_routing')
      .eq('id', 'default')
      .maybeSingle();
    routing = defaultSettings?.storage_routing as typeof routing;
  }

  if (routing && typeof routing === 'object') {
    if (routing.overrideMode === 'all_mega') return 'mega';
    if (routing.overrideMode === 'all_supabase') return 'supabase';
    if (routing.overrideMode === 'all_google_drive') return 'google_drive';
    const candidate = (routing.chunkMainFresh ?? routing.sourceZip ?? '').trim().toLowerCase();
    if (candidate === 'mega' || candidate === 'supabase' || candidate === 'google_drive') {
      return candidate;
    }
  }

  const megaConfigured = Boolean(
    (Deno.env.get('MEGA_EMAIL') ?? '').trim() && (Deno.env.get('MEGA_PASSWORD') ?? ''),
  );
  return megaConfigured ? 'mega' : 'supabase';
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  if (!supabaseUrl || !supabaseServiceKey || !supabaseAnonKey) {
    return jsonResponse({ error: 'Server configuration error' }, 500);
  }

  const url = new URL(req.url);
  const action = (url.searchParams.get('action') ?? '').trim().toLowerCase();
  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);

  try {
    let body: Record<string, unknown> = {};
    if (req.method === 'POST') {
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }

    // ── 1. Create Browser Handshake / One-Time Pair Code ─────────────────────
    if (req.method === 'POST' && action === 'handshake-create') {
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;

      const authHeader = req.headers.get('Authorization') ?? req.headers.get('authorization') ?? '';
      const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
      const refreshToken =
        typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
      const rawState = typeof body.state === 'string' ? body.state.trim() : '';
      const redirectUri =
        typeof body.redirect_uri === 'string' ? body.redirect_uri.trim() : null;

      if (!refreshToken) {
        return jsonResponse({ error: 'Missing refresh_token' }, 400);
      }

      const state = rawState || crypto.randomUUID();
      if (state.length < 8) {
        return jsonResponse({ error: 'Invalid state parameter (min 8 chars)' }, 400);
      }

      const code = generatePairCode();
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

      // Clean up expired rows opportunistically
      await supabaseAdmin
        .from('app_auth_handshakes')
        .delete()
        .lt('expires_at', new Date().toISOString());

      const { error: insertErr } = await supabaseAdmin
        .from('app_auth_handshakes')
        .insert({
          state,
          code,
          user_id: user.id,
          access_token: jwt,
          refresh_token: refreshToken,
          redirect_uri: redirectUri,
          expires_at: expiresAt,
        });

      if (insertErr) {
        return jsonResponse({ error: insertErr.message }, 500);
      }

      return jsonResponse({
        code,
        state,
        expires_at: expiresAt,
        user: { id: user.id, email: user.email ?? null },
      });
    }

    // ── 2. Exchange One-Time Code for App Session ────────────────────────────
    if (req.method === 'POST' && action === 'handshake-exchange') {
      const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
      const state = typeof body.state === 'string' ? body.state.trim() : '';

      if (!code) {
        return jsonResponse({ error: 'Missing handshake code' }, 400);
      }

      const nowIso = new Date().toISOString();
      let query = supabaseAdmin
        .from('app_auth_handshakes')
        .update({ used_at: nowIso })
        .eq('code', code)
        .is('used_at', null)
        .gt('expires_at', nowIso);

      if (state) {
        query = query.eq('state', state);
      }

      const { data: exchanged, error: exErr } = await query
        .select('user_id, access_token, refresh_token, state')
        .maybeSingle();

      if (exErr) {
        return jsonResponse({ error: exErr.message }, 500);
      }

      if (!exchanged) {
        return jsonResponse(
          { error: 'Invalid, expired, or already used handshake code' },
          401,
        );
      }

      const { data: profile } = await supabaseAdmin
        .from('profiles')
        .select('id, username, email, display_name, role')
        .eq('id', exchanged.user_id)
        .maybeSingle();

      return jsonResponse({
        access_token: exchanged.access_token,
        refresh_token: exchanged.refresh_token,
        token_type: 'bearer',
        state: exchanged.state,
        user: profile ?? { id: exchanged.user_id },
      });
    }

    // ── 3. Verify Current Session ────────────────────────────────────────────
    if (req.method === 'GET' && action === 'session') {
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;

      const [{ data: profile }, provider] = await Promise.all([
        supabaseAdmin
          .from('profiles')
          .select('id, username, email, display_name, role')
          .eq('id', user.id)
          .maybeSingle(),
        resolveOwnerStorageProvider(supabaseAdmin, user.id),
      ]);

      return jsonResponse(
        {
          authenticated: true,
          user: profile ?? { id: user.id, email: user.email ?? null },
          storage_provider: provider,
        },
        200,
        { 'X-AP-Storage-Provider': provider },
      );
    }

    // ── 4. Refresh Session ───────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'refresh') {
      const refreshToken =
        typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
      if (!refreshToken) {
        return jsonResponse({ error: 'Missing refresh_token' }, 400);
      }

      const anonClient = createClient(supabaseUrl, supabaseAnonKey);
      const { data, error } = await anonClient.auth.refreshSession({
        refresh_token: refreshToken,
      });

      if (error || !data.session) {
        return jsonResponse({ error: error?.message || 'Invalid or expired refresh token' }, 401);
      }

      return jsonResponse({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        token_type: 'bearer',
        expires_at: data.session.expires_at,
        user: {
          id: data.session.user.id,
          email: data.session.user.email ?? null,
        },
      });
    }

    // ── 5. Logout (Revoke App Handshakes Only — keep Web Session intact) ────
    if (req.method === 'POST' && action === 'logout') {
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;

      await supabaseAdmin
        .from('app_auth_handshakes')
        .delete()
        .eq('user_id', user.id);

      return jsonResponse({ success: true });
    }

    // ── 6. Create Sync Repository + Direct Upload/Download Pair ──────────────
    if (req.method === 'POST' && action === 'create-repo') {
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;

      const rawName = typeof body.name === 'string' ? body.name.trim() : '';
      const description =
        typeof body.description === 'string' && body.description.trim()
          ? body.description.trim()
          : null;
      const rawVisibility =
        typeof body.visibility === 'string' ? body.visibility.trim().toLowerCase() : 'private';
      const visibility = rawVisibility === 'public' ? 'public' : 'private';

      // Force/default 'sync' category for AP Save Sync app requests (supports both repo_type and category)
      const rawTypeSource =
        typeof body.repo_type === 'string'
          ? body.repo_type
          : typeof body.category === 'string'
            ? body.category
            : 'sync';
      const rawType = rawTypeSource.trim().toLowerCase();
      const repoType = rawType === 'project' ? 'project' : 'sync';

      const manifestObj = sanitizeManifestSummary(
        body.ap_savesync_manifest ?? body.app_sync_manifest ?? body.manifest,
      );
      const localFolderPath =
        sanitizeLocalFolderPath(body.local_folder_path ?? body.localFolderPath) ??
        extractFolderPathFromManifest(manifestObj);

      if (!rawName || /\s/.test(rawName)) {
        return jsonResponse(
          {
            error:
              'Repository name cannot be empty or contain spaces. Use hyphens (-) or underscores (_) instead.',
          },
          400,
        );
      }

      if (!/^[a-zA-Z0-9_.-]+$/.test(rawName)) {
        return jsonResponse(
          {
            error:
              'Invalid repository name. Only letters, numbers, hyphens (-), underscores (_), and dots (.) are allowed.',
          },
          400,
        );
      }

      // Check duplicate name within the same account
      const { data: existingRepo } = await supabaseAdmin
        .from('repositories')
        .select('id')
        .eq('owner_id', user.id)
        .ilike('name', rawName)
        .maybeSingle();

      if (existingRepo) {
        return jsonResponse(
          { error: `Repository "${rawName}" already exists in your account.` },
          409,
        );
      }

      const insertPayload: Record<string, unknown> = {
        name: rawName,
        description,
        visibility,
        repo_type: repoType,
        owner_id: user.id,
        app_sync_enabled: true,
        ...(localFolderPath ? { local_folder_path: localFolderPath } : {}),
        ...(manifestObj ? { app_sync_manifest: manifestObj } : {}),
      };

      const { data: createdRepo, error: createErr } = await supabaseAdmin
        .from('repositories')
        .insert(insertPayload)
        .select('id, owner_id, name, description, visibility, default_branch, repo_type, app_sync_enabled, local_folder_path, app_sync_manifest, created_at, updated_at')
        .single();

      if (createErr || !createdRepo) {
        return jsonResponse({ error: createErr?.message || 'Failed to create repository' }, 500);
      }

      const uploadToken = generateLinkToken('apul_');
      const downloadToken = generateLinkToken('apdl_');

      const { error: linkErr } = await supabaseAdmin
        .from('repo_commit_links')
        .insert([
          {
            repository_id: createdRepo.id,
            link_type: 'upload',
            token: uploadToken,
            is_active: true,
            description: 'AP Save Sync Direct Upload',
          },
          {
            repository_id: createdRepo.id,
            link_type: 'download',
            token: downloadToken,
            is_active: true,
            description: 'AP Save Sync Direct Download',
          },
        ]);

      if (linkErr) {
        await supabaseAdmin.from('repositories').delete().eq('id', createdRepo.id);
        return jsonResponse({ error: `Failed to provision direct links: ${linkErr.message}` }, 500);
      }

      const requestedProvider = req.headers.get('x-storage-provider') ?? '';
      const storageProvider = await resolveOwnerStorageProvider(
        supabaseAdmin,
        user.id,
        requestedProvider,
      );

      const directUploadUrl = `${supabaseUrl}/functions/v1/repo-commit-upload?repo_id=${encodeURIComponent(
        createdRepo.id,
      )}&token=${encodeURIComponent(uploadToken)}`;
      const directDownloadUrl = `${supabaseUrl}/functions/v1/repo-commit-download?repo_id=${encodeURIComponent(
        createdRepo.id,
      )}&token=${encodeURIComponent(downloadToken)}`;

      const appSyncEnabled = createdRepo.app_sync_enabled !== false;
      const resolvedManifest =
        sanitizeManifestSummary(createdRepo.app_sync_manifest) ?? manifestObj ?? null;
      const resolvedFolderPath =
        sanitizeLocalFolderPath(createdRepo.local_folder_path) ??
        extractFolderPathFromManifest(resolvedManifest) ??
        localFolderPath ??
        null;

      return jsonResponse(
        {
          repository: {
            ...createdRepo,
            category: createdRepo.repo_type,
            app_sync_enabled: appSyncEnabled,
            sync_status: appSyncEnabled ? 'enabled' : 'disabled',
            local_folder_path: resolvedFolderPath,
            ap_savesync_manifest: resolvedManifest,
          },
          local_folder_path: resolvedFolderPath,
          ap_savesync_manifest: resolvedManifest,
          direct_upload_url: directUploadUrl,
          direct_download_url: directDownloadUrl,
          upload_token: uploadToken,
          download_token: downloadToken,
          storage_provider: storageProvider,
        },
        201,
        { 'X-AP-Storage-Provider': storageProvider },
      );
    }

    // ── 7. List Sync Repositories for Authenticated Owner ────────────────────
    if (req.method === 'GET' && action === 'list-repos') {
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;

      const requestedProvider = req.headers.get('x-storage-provider') ?? '';
      const storageProvider = await resolveOwnerStorageProvider(
        supabaseAdmin,
        user.id,
        requestedProvider,
      );

      const { data: repoRows, error: listErr } = await supabaseAdmin
        .from('repositories')
        .select('id, owner_id, name, description, visibility, default_branch, repo_type, app_sync_enabled, local_folder_path, app_sync_manifest, created_at, updated_at')
        .eq('owner_id', user.id)
        .eq('repo_type', 'sync')
        .order('updated_at', { ascending: false });

      if (listErr) {
        return jsonResponse({ error: listErr.message }, 500);
      }

      const repos = (repoRows ?? []) as Array<{
        id: string;
        owner_id: string;
        name: string;
        description: string | null;
        visibility: string;
        default_branch: string;
        repo_type: string;
        app_sync_enabled?: boolean | null;
        local_folder_path?: string | null;
        app_sync_manifest?: Record<string, unknown> | null;
        created_at: string;
        updated_at: string;
      }>;

      const repoIds = repos.map((r) => r.id);
      const linksByRepo = new Map<string, { upload?: string; download?: string }>();
      const latestCommitByRepo = new Map<string, string>();

      if (repoIds.length > 0) {
        const [{ data: linkRows }, { data: commitRows }] = await Promise.all([
          supabaseAdmin
            .from('repo_commit_links')
            .select('repository_id, link_type, token, is_active')
            .in('repository_id', repoIds),
          supabaseAdmin
            .from('commits')
            .select('repo_id, commit_hash, created_at')
            .in('repo_id', repoIds)
            .order('created_at', { ascending: false }),
        ]);

        for (const row of (linkRows ?? []) as Array<{
          repository_id: string;
          link_type: 'upload' | 'download';
          token: string;
          is_active: boolean;
        }>) {
          if (!row.is_active) continue;
          const entry = linksByRepo.get(row.repository_id) ?? {};
          if (row.link_type === 'upload' && !entry.upload) entry.upload = row.token;
          if (row.link_type === 'download' && !entry.download) entry.download = row.token;
          linksByRepo.set(row.repository_id, entry);
        }

        for (const c of (commitRows ?? []) as Array<{ repo_id: string; commit_hash: string }>) {
          if (c?.repo_id && c?.commit_hash && !latestCommitByRepo.has(c.repo_id)) {
            latestCommitByRepo.set(c.repo_id, c.commit_hash);
          }
        }
      }

      const items = await Promise.all(
        repos.map(async (repo) => {
          const entry = linksByRepo.get(repo.id) ?? {};
          let uploadToken = entry.upload ?? '';
          let downloadToken = entry.download ?? '';

          const toInsert: Array<{
            repository_id: string;
            link_type: 'upload' | 'download';
            token: string;
            is_active: boolean;
            description: string;
          }> = [];

          if (!uploadToken) {
            uploadToken = generateLinkToken('apul_');
            toInsert.push({
              repository_id: repo.id,
              link_type: 'upload',
              token: uploadToken,
              is_active: true,
              description: 'AP Save Sync Direct Upload',
            });
          }
          if (!downloadToken) {
            downloadToken = generateLinkToken('apdl_');
            toInsert.push({
              repository_id: repo.id,
              link_type: 'download',
              token: downloadToken,
              is_active: true,
              description: 'AP Save Sync Direct Download',
            });
          }

          if (toInsert.length > 0) {
            await supabaseAdmin
              .from('repo_commit_links')
              .upsert(toInsert, { onConflict: 'repository_id,link_type' });
          }

          let manifestSummary = sanitizeManifestSummary(repo.app_sync_manifest);
          let localFolderPath =
            sanitizeLocalFolderPath(repo.local_folder_path) ??
            extractFolderPathFromManifest(manifestSummary);

          // Fallback: if DB lacks manifest/folder path and repo has a commit, inspect ap_savesync_manifest.json from latest commit
          if ((!localFolderPath || !manifestSummary) && latestCommitByRepo.has(repo.id)) {
            try {
              const latestHash = latestCommitByRepo.get(repo.id)!;
              const manifestUrl = `${supabaseUrl}/functions/v1/repo-commit-download?repo_id=${encodeURIComponent(
                repo.id,
              )}&token=${encodeURIComponent(downloadToken)}&commit=${encodeURIComponent(
                latestHash,
              )}&action=file&path=ap_savesync_manifest.json`;
              const mRes = await fetch(manifestUrl, {
                headers: { apikey: supabaseAnonKey },
                signal: AbortSignal.timeout(3500),
              });
              if (mRes.ok) {
                const parsed = sanitizeManifestSummary(await mRes.json().catch(() => null));
                if (parsed) {
                  manifestSummary = manifestSummary ?? parsed;
                  localFolderPath = localFolderPath ?? extractFolderPathFromManifest(parsed);
                  await supabaseAdmin
                    .from('repositories')
                    .update({
                      ...(localFolderPath ? { local_folder_path: localFolderPath } : {}),
                      app_sync_manifest: manifestSummary,
                    })
                    .eq('id', repo.id)
                    .eq('owner_id', user.id);
                }
              }
            } catch {
              // non-fatal: repo may simply not contain ap_savesync_manifest.json
            }
          }

          const enabled = repo.app_sync_enabled !== false;
          return {
            repository: {
              ...repo,
              category: repo.repo_type,
              app_sync_enabled: enabled,
              sync_status: enabled ? 'enabled' : 'disabled',
              local_folder_path: localFolderPath,
              ap_savesync_manifest: manifestSummary,
            },
            app_sync_enabled: enabled,
            sync_status: enabled ? 'enabled' : 'disabled',
            local_folder_path: localFolderPath,
            ap_savesync_manifest: manifestSummary,
            direct_upload_url: `${supabaseUrl}/functions/v1/repo-commit-upload?repo_id=${encodeURIComponent(
              repo.id,
            )}&token=${encodeURIComponent(uploadToken)}`,
            direct_download_url: `${supabaseUrl}/functions/v1/repo-commit-download?repo_id=${encodeURIComponent(
              repo.id,
            )}&token=${encodeURIComponent(downloadToken)}`,
            upload_token: uploadToken,
            download_token: downloadToken,
            storage_provider: storageProvider,
          };
        }),
      );

      return jsonResponse(
        {
          repositories: items,
          total: items.length,
          storage_provider: storageProvider,
        },
        200,
        { 'X-AP-Storage-Provider': storageProvider },
      );
    }

    // ── 7B. Update local_folder_path / ap_savesync_manifest for Owner Repo ───
    if (req.method === 'POST' && action === 'update-manifest') {
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;

      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      if (!repoId) {
        return jsonResponse({ error: 'Missing required field: repo_id' }, 400);
      }

      const manifestSummary = sanitizeManifestSummary(
        body.ap_savesync_manifest ?? body.app_sync_manifest ?? body.manifest,
      );
      const localFolderPath =
        sanitizeLocalFolderPath(body.local_folder_path ?? body.localFolderPath) ??
        extractFolderPathFromManifest(manifestSummary);

      const updates: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };
      if (localFolderPath !== null) updates.local_folder_path = localFolderPath;
      if (manifestSummary !== null) updates.app_sync_manifest = manifestSummary;

      const { data: updatedRepo, error: updErr } = await supabaseAdmin
        .from('repositories')
        .update(updates)
        .eq('id', repoId)
        .eq('owner_id', user.id)
        .select('id, owner_id, name, local_folder_path, app_sync_manifest, updated_at')
        .maybeSingle();

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 500);
      }
      if (!updatedRepo) {
        return jsonResponse({ error: 'Repository not found or forbidden' }, 404);
      }

      return jsonResponse({
        success: true,
        repository: updatedRepo,
        local_folder_path: updatedRepo.local_folder_path ?? null,
        ap_savesync_manifest: updatedRepo.app_sync_manifest ?? null,
      });
    }

    // ── 8. Enable / Disable App Sync (without deleting repo or storage) ───────
    if (
      req.method === 'POST' &&
      (action === 'set-sync-status' || action === 'disable-sync' || action === 'enable-sync')
    ) {
      const { user, errorResponse } = await requireAuth(req);
      if (errorResponse || !user) return errorResponse!;

      const repoId = typeof body.repo_id === 'string' ? body.repo_id.trim() : '';
      if (!repoId) {
        return jsonResponse({ error: 'Missing required field: repo_id' }, 400);
      }

      const nextEnabled =
        action === 'disable-sync'
          ? false
          : action === 'enable-sync'
            ? true
            : typeof body.enabled === 'boolean'
              ? body.enabled
              : null;

      if (nextEnabled === null) {
        return jsonResponse({ error: 'Missing boolean field: enabled' }, 400);
      }

      const { data: updatedRepo, error: updErr } = await supabaseAdmin
        .from('repositories')
        .update({
          app_sync_enabled: nextEnabled,
          updated_at: new Date().toISOString(),
        })
        .eq('id', repoId)
        .eq('owner_id', user.id)
        .select('id, owner_id, name, repo_type, visibility, app_sync_enabled, updated_at')
        .maybeSingle();

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 500);
      }
      if (!updatedRepo) {
        return jsonResponse({ error: 'Repository not found or forbidden' }, 404);
      }

      return jsonResponse({
        success: true,
        repository: {
          ...updatedRepo,
          category: updatedRepo.repo_type,
          sync_status: updatedRepo.app_sync_enabled ? 'enabled' : 'disabled',
        },
        app_sync_enabled: updatedRepo.app_sync_enabled,
        sync_status: updatedRepo.app_sync_enabled ? 'enabled' : 'disabled',
      });
    }

    return jsonResponse({ error: `Unsupported action "${action}"` }, 400);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse({ error: msg }, 500);
  }
});

// Supabase Edge Function: resolve-alias
// Deploy with: supabase functions deploy resolve-alias
//
// Resolves a named link alias to its configured target URL.
// By default it transparently proxies the target JSON response so the
// client-facing alias URL never changes even when the target rotates.
//
// Query parameters (required):
//   repo_id  — UUID of the repository
//   slug     — The alias slug, e.g. "ap-savesync"
//
// Optional query parameters:
//   mode=redirect     — Instead of proxying, return a 302 to target_url.
//   all=true          — Return all public releases for this repository (newest first).
//   version=<ver>     — Return a specific release version.
//   release_id=<uuid> — Return a specific release by its UUID.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { downloadFileBytes } from '../_shared/gdrive.ts';
import { downloadMegaBytes } from '../_shared/mega.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, apikey, Content-Type, x-client-info',
};

interface ReleaseRow {
  id: string;
  app_name: string | null;
  version: string;
  filename: string | null;
  size: number | null;
  public_url: string;
  release_notes: string | null;
  is_latest: boolean | null;
  created_at: string;
}

function formatReleasePayload(
  row: ReleaseRow,
  supabaseUrl: string,
  repoId: string,
) {
  const safeSize =
    typeof row.size === 'number' && Number.isFinite(row.size) && row.size >= 0
      ? row.size
      : 0;
  const proxyDownloadUrl = `${supabaseUrl}/functions/v1/latest-version?repo_id=${encodeURIComponent(
    repoId,
  )}&action=download&release_id=${encodeURIComponent(row.id)}`;

  return {
    id: row.id,
    version: row.version,
    app_name: row.app_name ?? '',
    filename: row.filename ?? '',
    size: safeSize,
    released_at: row.created_at,
    notes: row.release_notes ?? '',
    is_latest: Boolean(row.is_latest),
    url: proxyDownloadUrl,
    direct_url: row.public_url,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    // ── 1. Parse & validate query parameters ────────────────────────────────
    const url = new URL(req.url);
    const repoId = (url.searchParams.get('repo_id') ?? url.searchParams.get('repo') ?? '').trim();
    const slug = (url.searchParams.get('slug') ?? '').trim();
    const mode = (url.searchParams.get('mode') ?? '').trim().toLowerCase();
    const allParam = (url.searchParams.get('all') ?? '').trim().toLowerCase();
    const isAllMode = allParam === 'true' || allParam === '1';
    const versionParam = (url.searchParams.get('version') ?? '').trim();
    const releaseIdParam = (url.searchParams.get('release_id') ?? '').trim();

    if (!repoId) {
      return new Response(
        JSON.stringify({ error: 'Missing required query parameter: repo_id' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    if (!slug) {
      return new Response(
        JSON.stringify({ error: 'Missing required query parameter: slug' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    if (releaseIdParam && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(releaseIdParam)) {
      return new Response(
        JSON.stringify({ error: 'Invalid release_id format (expected UUID)' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    // ── 2. Look up the alias in the database ────────────────────────────────
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || url.origin;
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
    );

    const { data: alias, error: dbError } = await supabase
      .from('link_aliases')
      .select('target_url, description, drive_file_id, mega_node_id')
      .eq('repository_id', repoId)
      .eq('slug', slug)
      .single();

    if (dbError || !alias) {
      return new Response(
        JSON.stringify({ error: `Alias "${slug}" not found for this repository.` }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const { target_url, drive_file_id, mega_node_id } = alias as {
      target_url: string;
      description: string | null;
      drive_file_id?: string | null;
      mega_node_id?: string | null;
    };

    // ── 3a. Multi-version / specific-version queries (&all=true / &version / &release_id) ──
    if (isAllMode || versionParam || releaseIdParam) {
      if (isAllMode) {
        const { data: rows, error: relErr } = await supabase
          .from('releases')
          .select('id, app_name, version, filename, size, public_url, release_notes, is_latest, created_at')
          .eq('repository_id', repoId)
          .eq('is_public', true)
          .order('created_at', { ascending: false });

        if (relErr) {
          return new Response(
            JSON.stringify({ error: `Failed to fetch releases: ${relErr.message}` }),
            { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }

        const list = ((rows ?? []) as ReleaseRow[]).map((r) =>
          formatReleasePayload(r, supabaseUrl, repoId),
        );
        const latestItem = list.find((r) => r.is_latest) ?? list[0] ?? null;

        return new Response(
          JSON.stringify({
            repository_id: repoId,
            slug,
            total: list.length,
            latest_version: latestItem?.version ?? null,
            releases: list,
          }),
          {
            status: 200,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=30',
              'X-Alias-Slug': slug,
              'X-Alias-Repo': repoId,
            },
          },
        );
      }

      // Specific release by release_id or version
      let relQuery = supabase
        .from('releases')
        .select('id, app_name, version, filename, size, public_url, release_notes, is_latest, created_at')
        .eq('repository_id', repoId)
        .eq('is_public', true);

      if (releaseIdParam) {
        relQuery = relQuery.eq('id', releaseIdParam);
      } else {
        const normalizedVer = versionParam.startsWith('v') || versionParam.startsWith('V')
          ? versionParam.slice(1)
          : versionParam;
        relQuery = relQuery.or(`version.eq.${versionParam},version.eq.${normalizedVer}`);
      }

      const { data: relRow, error: relErr } = await relQuery
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (relErr || !relRow) {
        return new Response(
          JSON.stringify({
            error: releaseIdParam
              ? `No public release found for release_id "${releaseIdParam}".`
              : `No public release found for version "${versionParam}".`,
          }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const payload = formatReleasePayload(relRow as ReleaseRow, supabaseUrl, repoId);

      if (mode === 'redirect') {
        return new Response(null, {
          status: 302,
          headers: {
            ...corsHeaders,
            Location: payload.url,
            'Cache-Control': 'no-store',
          },
        });
      }

      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=60',
          'X-Alias-Slug': slug,
          'X-Alias-Repo': repoId,
        },
      });
    }

    // ── 3b. Redirect mode (default target_url or Drive alias stream) ─────────
    if (mode === 'redirect') {
      try {
        fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/track-analytics`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || 'unknown',
            'user-agent': req.headers.get('user-agent') || 'unknown',
          },
          body: JSON.stringify({
            action: 'download',
            repo_id: repoId,
            version: slug,
            download_type: 'release_binary',
          }),
        }).catch((err) => console.error('Tracking err:', err));
      } catch (e) {
        console.error(e);
      }

      const redirectTarget = mega_node_id
        ? `${supabaseUrl}/functions/v1/mega-storage?action=stream&kind=alias&repo_id=${encodeURIComponent(repoId)}&slug=${encodeURIComponent(slug)}`
        : drive_file_id
          ? `${supabaseUrl}/functions/v1/gdrive-storage?action=stream&kind=alias&repo_id=${encodeURIComponent(repoId)}&slug=${encodeURIComponent(slug)}`
          : target_url;

      return new Response(null, {
        status: 302,
        headers: {
          ...corsHeaders,
          Location: redirectTarget,
          'Cache-Control': 'no-store',
        },
      });
    }

    // ── 3c. Proxy mode (MEGA / Google Drive JSON if set, else target_url) ─────
    let rawBody = '';
    if (mega_node_id) {
      const megaBytes = await downloadMegaBytes(mega_node_id);
      rawBody = new TextDecoder().decode(megaBytes);
    } else if (drive_file_id) {
      const driveBytes = await downloadFileBytes(drive_file_id);
      rawBody = new TextDecoder().decode(driveBytes);
    } else {
      const upstream = await fetch(target_url, {
        headers: { 'User-Agent': 'AP-Cloud-ResolveAlias/1.0' },
      });

      if (!upstream.ok) {
        return new Response(
          JSON.stringify({
            error: `Target URL returned ${upstream.status}. Check the alias configuration.`,
          }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      rawBody = await upstream.text();
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return new Response(
        JSON.stringify({
          error: 'Target URL did not return valid JSON. Check the alias configuration.',
          upstream_status: upstream.status,
          upstream_content_type: upstream.headers.get('Content-Type') ?? 'unknown',
        }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const cleanBody = JSON.stringify(parsedJson);

    try {
      const versionToLog = (parsedJson as { version?: string })?.version || slug;
      fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/track-analytics`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || 'unknown',
          'user-agent': req.headers.get('user-agent') || 'unknown',
        },
        body: JSON.stringify({
          action: 'download',
          repo_id: repoId,
          version: versionToLog,
          download_type: 'release_binary',
        }),
      }).catch((err) => console.error('Tracking err:', err));
    } catch (e) {
      console.error(e);
    }

    return new Response(cleanBody, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60',
        'X-Alias-Slug': slug,
        'X-Alias-Repo': repoId,
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: String(err) }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }
});

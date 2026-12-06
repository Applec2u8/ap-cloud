// Supabase Edge Function: latest-version
// Deploy with: supabase functions deploy latest-version
//
// Returns JSON with the latest public release for a given repository,
// or all public releases (?all=true), or a specific release (?version=<ver> / ?release_id=<id>).
// The caller MUST supply ?repo_id=<uuid> to scope the query; without it the
// request is rejected with 400 Bad Request.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { downloadFileStream } from '../_shared/gdrive.ts';
import { downloadMegaStream } from '../_shared/mega.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, apikey, Content-Type, Range, x-client-info',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Disposition',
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
  storage_provider?: string | null;
  drive_file_id?: string | null;
  mega_node_id?: string | null;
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
    const url = new URL(req.url);
    const repoId = (url.searchParams.get('repo_id') ?? url.searchParams.get('repo') ?? '').trim();

    if (!repoId) {
      return new Response(
        JSON.stringify({ error: 'Missing required query parameter: repo_id' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const allParam = (url.searchParams.get('all') ?? '').trim().toLowerCase();
    const isAllMode = allParam === 'true' || allParam === '1';
    const versionParam = (url.searchParams.get('version') ?? '').trim();
    const releaseIdParam = (url.searchParams.get('release_id') ?? '').trim();

    if (releaseIdParam && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(releaseIdParam)) {
      return new Response(
        JSON.stringify({ error: 'Invalid release_id format (expected UUID)' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') || url.origin;
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
    );

    // ── Mode A: List ALL public releases for this repository (?all=true) ────
    if (isAllMode) {
      const { data: rows, error } = await supabase
        .from('releases')
        .select('id, app_name, version, filename, size, public_url, release_notes, is_latest, created_at')
        .eq('repository_id', repoId)
        .eq('is_public', true)
        .order('created_at', { ascending: false });

      if (error) {
        return new Response(
          JSON.stringify({ error: `Failed to fetch releases: ${error.message}` }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const list = ((rows ?? []) as ReleaseRow[]).map((r) =>
        formatReleasePayload(r, supabaseUrl, repoId),
      );
      const latestItem = list.find((r) => r.is_latest) ?? list[0] ?? null;

      return new Response(
        JSON.stringify(
          {
            repository_id: repoId,
            total: list.length,
            latest_version: latestItem?.version ?? null,
            releases: list,
          },
          null,
          2,
        ),
        {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=30',
          },
        },
      );
    }

    // ── Mode B: Fetch target release (by release_id, version, or is_latest) ──
    let query = supabase
      .from('releases')
      .select('id, app_name, version, filename, size, public_url, release_notes, is_latest, storage_provider, drive_file_id, mega_node_id, created_at')
      .eq('repository_id', repoId)
      .eq('is_public', true);

    if (releaseIdParam) {
      query = query.eq('id', releaseIdParam);
    } else if (versionParam) {
      const normalizedVer = versionParam.startsWith('v') || versionParam.startsWith('V')
        ? versionParam.slice(1)
        : versionParam;
      query = query.or(`version.eq.${versionParam},version.eq.${normalizedVer}`);
    } else {
      query = query.eq('is_latest', true);
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) {
      return new Response(
        JSON.stringify({
          error: releaseIdParam
            ? `No public release found for release_id "${releaseIdParam}".`
            : versionParam
              ? `No public release found for version "${versionParam}".`
              : 'No public latest release found.',
        }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const releaseRow = data as ReleaseRow;
    const action = url.searchParams.get('action');
    const ip = req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || 'unknown';

    // ── Mode C: Download (?action=download: stream Google Drive or 302 Supabase URL) ──
    if (action === 'download') {
      try {
        const { error: logError } = await supabase.from('download_logs').insert({
          repository_id: repoId,
          download_type: 'release_binary',
          version: releaseRow.version,
          device_type: 'Desktop/PC',
          browser_os: 'Windows',
          user_ip: ip,
        });
        if (logError) console.error('Error logging binary download:', logError);
      } catch (logErr) {
        console.error('Error in binary logging block:', logErr);
      }

      if (releaseRow.storage_provider === 'mega' && releaseRow.mega_node_id) {
        const streamRes = await downloadMegaStream(
          releaseRow.mega_node_id,
          req.headers.get('range'),
        );
        const safeFilename = (releaseRow.filename || `release-${releaseRow.version}`).replace(/"/g, '');
        const headers: Record<string, string> = {
          ...corsHeaders,
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${safeFilename}"`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        };
        if (streamRes.contentLength !== null) {
          headers['Content-Length'] = String(streamRes.contentLength);
        }
        if (streamRes.contentRange) {
          headers['Content-Range'] = streamRes.contentRange;
        }
        return new Response(streamRes.stream, { status: streamRes.status, headers });
      }

      if (releaseRow.storage_provider === 'google_drive' && releaseRow.drive_file_id) {
        const streamRes = await downloadFileStream(
          releaseRow.drive_file_id,
          req.headers.get('range'),
        );
        const safeFilename = (releaseRow.filename || `release-${releaseRow.version}`).replace(/"/g, '');
        const headers: Record<string, string> = {
          ...corsHeaders,
          'Content-Type': streamRes.contentType,
          'Content-Disposition': `attachment; filename="${safeFilename}"`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        };
        if (streamRes.contentLength !== null) {
          headers['Content-Length'] = String(streamRes.contentLength);
        }
        if (streamRes.contentRange) {
          headers['Content-Range'] = streamRes.contentRange;
        }
        return new Response(streamRes.stream, { status: streamRes.status, headers });
      }

      return new Response(null, {
        status: 302,
        headers: {
          ...corsHeaders,
          Location: releaseRow.public_url,
          'Cache-Control': 'no-store',
        },
      });
    }

    // ── Mode D: Version Check JSON (default) ─────────────────────────────────
    const payload = formatReleasePayload(releaseRow, supabaseUrl, repoId);

    try {
      const { error: logError } = await supabase.from('download_logs').insert({
        repository_id: repoId,
        download_type: 'version_check',
        version: releaseRow.version,
        device_type: 'Desktop/PC',
        browser_os: 'Windows',
        user_ip: ip,
      });
      if (logError) console.error('Error logging version check:', logError);
    } catch (logErr) {
      console.error('Error in version check logging block:', logErr);
    }

    return new Response(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60',
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: String(err) }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }
});

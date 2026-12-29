import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { isRepoOwner, requireAuth } from '../_shared/auth.ts';
import { deleteFileOrFolder, isGoogleDriveConfigured } from '../_shared/gdrive.ts';
import { deleteMegaNode, isMegaConfigured } from '../_shared/mega.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  // ── Auth Guard: only authenticated repo owners may clean up chunks ──────
  const { user: authUser, errorResponse } = await requireAuth(req);
  if (errorResponse || !authUser) return errorResponse!;

  try {
    const body = await req.json();
    const repoId = typeof body?.repoId === 'string' ? body.repoId.trim() : '';
    const commitHash = typeof body?.commitHash === 'string' ? body.commitHash.trim() : '';
    const explicitDriveFolderId =
      typeof body?.driveFolderId === 'string'
        ? body.driveFolderId.trim()
        : typeof body?.drive_folder_id === 'string'
          ? body.drive_folder_id.trim()
          : '';
    const explicitMegaFolderId =
      typeof body?.megaFolderId === 'string'
        ? body.megaFolderId.trim()
        : typeof body?.mega_folder_id === 'string'
          ? body.mega_folder_id.trim()
          : '';

    if (!repoId || !commitHash) {
      return new Response(JSON.stringify({ error: 'Missing repoId or commitHash' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error('Supabase environment variables not configured');
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    if (!(await isRepoOwner(supabase, repoId, authUser.id))) {
      return new Response(JSON.stringify({ error: 'Forbidden — you do not own this repository' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const BUCKET = 'repo-storage';

    // List all files in the commit folder
    const folderPath = `${repoId}/${commitHash}`;
    const { data: list, error: listError } = await supabase.storage.from(BUCKET).list(`${folderPath}/chunks`);
    
    if (listError) {
      console.error('List error:', listError);
    }

    const filesToRemove = [];
    if (list && list.length > 0) {
      for (const file of list) {
        filesToRemove.push(`${folderPath}/chunks/${file.name}`);
      }
    }
    
    // Also try to remove the source.zip if it exists
    filesToRemove.push(`${folderPath}/source.zip`);

    if (filesToRemove.length > 0) {
      const { error: removeError } = await supabase.storage.from(BUCKET).remove(filesToRemove);
      if (removeError) {
        console.error('Remove error:', removeError);
      }
    }

    let driveCleaned = false;
    if (isGoogleDriveConfigured()) {
      let targetDriveFolderId = explicitDriveFolderId;
      if (!targetDriveFolderId) {
        const { data: commitRow } = await supabase
          .from('commits')
          .select('drive_folder_id')
          .eq('repo_id', repoId)
          .eq('commit_hash', commitHash)
          .maybeSingle();
        targetDriveFolderId = commitRow?.drive_folder_id ?? '';
      }
      if (targetDriveFolderId) {
        await deleteFileOrFolder(targetDriveFolderId);
        driveCleaned = true;
      }
    }

    let megaCleaned = false;
    if (isMegaConfigured()) {
      let targetMegaFolderId = explicitMegaFolderId;
      if (!targetMegaFolderId) {
        const { data: commitRow } = await supabase
          .from('commits')
          .select('mega_folder_id')
          .eq('repo_id', repoId)
          .eq('commit_hash', commitHash)
          .maybeSingle();
        targetMegaFolderId = commitRow?.mega_folder_id ?? '';
      }
      if (targetMegaFolderId) {
        await deleteMegaNode(targetMegaFolderId);
        megaCleaned = true;
      }
    }

    return new Response(
      JSON.stringify({ success: true, removedCount: filesToRemove.length, driveCleaned, megaCleaned }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      },
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});

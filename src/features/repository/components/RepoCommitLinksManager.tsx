import React, { useState, useEffect, useCallback } from 'react';
import { supabase, supabaseUrl } from '@/supabaseClient';
import type { RepoCommitLink, RepoCommitLinkType } from '@/supabaseClient';
import { cn } from '@/lib/utils';
import {
  fetchStorageRoutingFromDb,
  resolveUploadProvider,
  type StorageProvider,
} from '@/lib/storageRouting';
import {
  GitCommit, Download, Upload, Copy, Check, RefreshCw, Trash2,
  Plus, Loader2, ShieldAlert, AlertTriangle, CheckCircle2,
  ExternalLink, Eye, EyeOff, Terminal, ChevronDown, Lock, Cloud,
} from 'lucide-react';

interface Props {
  repoId: string;
  repoName: string;
  isAdmin?: boolean;
}

function generateSecureToken(prefix: 'apdl' | 'apul'): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${prefix}_${hex}`;
}

function maskTokenUrl(url: string, token: string): string {
  if (token.length <= 10) return url.replace(token, '••••••••');
  const visible = `${token.slice(0, 7)}••••••••••••${token.slice(-4)}`;
  return url.replace(token, visible);
}

const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const InlineAlert: React.FC<{ type: 'success' | 'error'; msg: string }> = ({ type, msg }) => (
  <div
    className={cn(
      'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs',
      type === 'success'
        ? 'border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400'
        : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400',
    )}
  >
    {type === 'success' ? (
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
    ) : (
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
    )}
    <span>{msg}</span>
  </div>
);

interface LatestCommitInfo {
  commit_hash: string;
  message: string;
  created_at: string;
  storage_provider?: StorageProvider | null;
  drive_folder_id?: string | null;
  mega_folder_id?: string | null;
}

function formatProviderLabel(provider?: StorageProvider | null): string {
  if (provider === 'mega') return 'MEGA';
  if (provider === 'google_drive') return 'Google Drive';
  return 'Supabase Storage';
}

function providerBadgeClass(provider?: StorageProvider | null): string {
  if (provider === 'mega') {
    return 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400';
  }
  if (provider === 'google_drive') {
    return 'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400';
  }
  return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400';
}

const RepoCommitLinksManager: React.FC<Props> = ({ repoId, repoName, isAdmin }) => {
  const [links, setLinks] = useState<Record<RepoCommitLinkType, RepoCommitLink | null>>({
    download: null,
    upload: null,
  });
  const [latestCommit, setLatestCommit] = useState<LatestCommitInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingCommit, setRefreshingCommit] = useState(false);
  const [busyType, setBusyType] = useState<RepoCommitLinkType | null>(null);
  const [copiedType, setCopiedType] = useState<RepoCommitLinkType | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState<string | null>(null);
  const [revealUploadUrl, setRevealUploadUrl] = useState(false);
  const [showDownloadUsage, setShowDownloadUsage] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showHeadersRef, setShowHeadersRef] = useState(false);
  const [alert, setAlert] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
  const [uploadRouting, setUploadRouting] = useState<{
    sourceZip: StorageProvider;
    chunkMainFresh: StorageProvider;
  }>(() => ({
    sourceZip: resolveUploadProvider('source_zip'),
    chunkMainFresh: resolveUploadProvider('chunk_main_fresh'),
  }));

  useEffect(() => {
    const syncRouting = () => {
      setUploadRouting({
        sourceZip: resolveUploadProvider('source_zip'),
        chunkMainFresh: resolveUploadProvider('chunk_main_fresh'),
      });
    };
    void fetchStorageRoutingFromDb().then((dbCfg) => {
      if (dbCfg) syncRouting();
    });
    window.addEventListener('storage', syncRouting);
    window.addEventListener('focus', syncRouting);
    return () => {
      window.removeEventListener('storage', syncRouting);
      window.removeEventListener('focus', syncRouting);
    };
  }, []);

  const showAlert = (type: 'success' | 'error', msg: string) => {
    setAlert({ type, msg });
    setTimeout(() => setAlert(null), 5000);
  };

  const fetchLatestCommit = useCallback(async () => {
    const { data: commitData } = await supabase
      .from('commits')
      .select('commit_hash, message, created_at, storage_provider, drive_folder_id, mega_folder_id')
      .eq('repo_id', repoId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    setLatestCommit((commitData as LatestCommitInfo | null) ?? null);
  }, [repoId]);

  const handleRefreshCommit = async () => {
    setRefreshingCommit(true);
    await fetchLatestCommit();
    setRefreshingCommit(false);
  };

  const fetchLinks = useCallback(async () => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const [{ data, error }] = await Promise.all([
      supabase
        .from('repo_commit_links')
        .select('*')
        .eq('repository_id', repoId),
      fetchLatestCommit(),
    ]);

    if (error) {
      showAlert('error', `Failed to load commit links: ${error.message}`);
      setLoading(false);
      return;
    }

    const mapped: Record<RepoCommitLinkType, RepoCommitLink | null> = {
      download: null,
      upload: null,
    };
    for (const row of (data ?? []) as RepoCommitLink[]) {
      if (row.link_type === 'download' || row.link_type === 'upload') {
        mapped[row.link_type] = row;
      }
    }
    setLinks(mapped);
    setLoading(false);
  }, [repoId, isAdmin, fetchLatestCommit]);

  useEffect(() => {
    void fetchLinks();
  }, [fetchLinks]);

  const handleGenerate = async (linkType: RepoCommitLinkType) => {
    setBusyType(linkType);
    const token = generateSecureToken(linkType === 'download' ? 'apdl' : 'apul');
    const { data, error } = await supabase
      .from('repo_commit_links')
      .upsert(
        {
          repository_id: repoId,
          link_type: linkType,
          token,
          is_active: true,
        },
        { onConflict: 'repository_id,link_type' },
      )
      .select('*')
      .single();

    setBusyType(null);
    if (error) {
      showAlert('error', `Failed to generate ${linkType} link: ${error.message}`);
      return;
    }
    setLinks((prev) => ({ ...prev, [linkType]: data as RepoCommitLink }));
    showAlert(
      'success',
      linkType === 'download'
        ? 'Direct Download Commit Link generated.'
        : 'Direct Upload Commit Link generated.',
    );
  };

  const handleRegenerate = async (linkType: RepoCommitLinkType) => {
    const label = linkType === 'download' ? 'Direct Download' : 'Direct Upload';
    if (
      !window.confirm(
        `Regenerate ${label} Commit Link? The previous URL/token will stop working immediately.`,
      )
    ) {
      return;
    }
    await handleGenerate(linkType);
  };

  const handleDelete = async (linkType: RepoCommitLinkType) => {
    const existing = links[linkType];
    if (!existing) return;
    const label = linkType === 'download' ? 'Direct Download' : 'Direct Upload';
    if (
      !window.confirm(
        `Delete ${label} Commit Link? Any apps or scripts using this URL will lose access.`,
      )
    ) {
      return;
    }

    setBusyType(linkType);
    const { error } = await supabase.from('repo_commit_links').delete().eq('id', existing.id);
    setBusyType(null);

    if (error) {
      showAlert('error', `Failed to delete ${linkType} link: ${error.message}`);
      return;
    }
    setLinks((prev) => ({ ...prev, [linkType]: null }));
    showAlert('success', `${label} Commit Link deleted.`);
  };

  const handleCopy = async (url: string, linkType: RepoCommitLinkType) => {
    await navigator.clipboard.writeText(url);
    setCopiedType(linkType);
    setTimeout(() => setCopiedType(null), 2000);
  };

  const handleCopySnippet = async (text: string, key: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopiedSnippet(key);
    setTimeout(() => setCopiedSnippet(null), 2000);
  };

  const downloadLink = links.download;
  const uploadLink = links.upload;

  const downloadUrl = downloadLink
    ? `${supabaseUrl}/functions/v1/repo-commit-download?repo_id=${repoId}&token=${downloadLink.token}`
    : '';
  const commitDownloadUrl = downloadUrl ? `${downloadUrl}&commit=<hash>` : '';
  const restoreUrl = downloadUrl ? `${downloadUrl}&action=restore` : '';
  const indexUrl = downloadUrl ? `${downloadUrl}&action=index` : '';
  const uploadUrl = uploadLink
    ? `${supabaseUrl}/functions/v1/repo-commit-upload?repo_id=${repoId}&token=${uploadLink.token}`
    : '';

  const activeUploadProvider = uploadRouting.sourceZip;

  const curlExample = uploadUrl
    ? `curl -X POST "${uploadUrl}" \\\n  -H "x-storage-provider: ${activeUploadProvider}" \\\n  -F "file=@./project.zip" \\\n  -F "message=Background sync from app"`
    : '';

  const jsonExample = uploadUrl
    ? `curl -X POST "${uploadUrl}" \\\n  -H "Content-Type: application/json" \\\n  -H "x-storage-provider: ${activeUploadProvider}" \\\n  -d '{"message":"Auto commit","files":[{"path":"README.md","content":"# Updated"}]}'`
    : '';

  const chunkedExample = uploadUrl
    ? `# 1. Upload each chunk (<= 45 MB each; chunk 0 returns commit_hash)\ncurl -X POST "${uploadUrl}&action=chunk&commit_hash=abc1234&chunk_index=0&total_chunks=2" \\\n  -H "Content-Type: application/octet-stream" --data-binary @part-0\ncurl -X POST "${uploadUrl}&action=chunk&commit_hash=abc1234&chunk_index=1&total_chunks=2" \\\n  -H "Content-Type: application/octet-stream" --data-binary @part-1\n# 2. Finalize & create commit (verifies all chunks, rolls back on error)\ncurl -X POST "${uploadUrl}&action=finalize&commit_hash=abc1234&total_chunks=2&message=Large+upload"`
    : '';

  return (
    <div className="flex flex-col gap-4">
      {/* Section header */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-bold flex items-center gap-2">
            <GitCommit className="h-4 w-4 text-emerald-500" />
            Repo Commit Links
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Edge Function endpoints for <strong>{repoName}</strong> — download filtered commit
            archives or push new commits automatically in the background.
          </p>
        </div>
      </div>

      {alert && <InlineAlert type={alert.type} msg={alert.msg} />}

      {!isAdmin ? (
        <div className="rounded-lg border border-blue-500/20 bg-blue-500/5 px-4 py-3 text-sm flex items-start gap-2.5">
          <ShieldAlert className="h-4 w-4 text-blue-500 mt-0.5 shrink-0" />
          <div>
            <p className="font-semibold text-blue-600 dark:text-blue-400">Admin Access Required</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              Commit direct download and background upload tokens are restricted to repository
              administrators.
            </p>
          </div>
        </div>
      ) : loading ? (
        <div className="flex flex-col items-center gap-3 py-12 text-muted-foreground">
          <Loader2 className="h-7 w-7 animate-spin" />
          <span className="text-sm">Loading repo commit links…</span>
        </div>
      ) : (
        <div className="grid gap-4">
          {/* ── Card 1: Direct Download Commit Link ── */}
          <div className="rounded-xl border border-border/60 bg-card overflow-hidden transition-all hover:border-emerald-500/40">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-500/10">
                  <Download className="h-4 w-4 text-emerald-500" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-sm font-bold text-foreground">
                      Direct Download Commit Link
                    </h3>
                    <span className="text-[10px] font-bold uppercase tracking-wider rounded-full border border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-2 py-0.5">
                      GET · ZIP
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Streams the latest commit (or <code className="font-mono">&amp;commit=&lt;hash&gt;</code>)
                    as a <code className="font-mono">.zip</code> from its Hybrid Storage provider (MEGA, Google Drive, or Supabase) while strictly excluding Private files and folders.
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0 justify-end">
                {downloadLink ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopy(downloadUrl, 'download')}
                      className="flex h-8 items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 text-xs font-bold text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300 transition whitespace-nowrap"
                    >
                      {copiedType === 'download' ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                          Copied!
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          Copy URL
                        </>
                      )}
                    </button>
                    <a
                      href={downloadUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="Test direct download"
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-border/50 text-muted-foreground hover:bg-accent hover:text-foreground transition"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                    <button
                      type="button"
                      onClick={() => void handleRegenerate('download')}
                      disabled={busyType === 'download'}
                      title="Regenerate token"
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-border/50 text-muted-foreground hover:bg-accent hover:text-foreground transition disabled:opacity-50"
                    >
                      <RefreshCw
                        className={cn('h-3.5 w-3.5', busyType === 'download' && 'animate-spin')}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete('download')}
                      disabled={busyType === 'download'}
                      title="Delete link"
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-red-400/30 bg-red-500/10 text-red-500 hover:bg-red-500/20 transition disabled:opacity-50"
                    >
                      {busyType === 'download' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleGenerate('download')}
                    disabled={busyType === 'download'}
                    className="flex items-center gap-1.5 rounded-full bg-emerald-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 transition shadow-sm disabled:opacity-60"
                  >
                    {busyType === 'download' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    Generate Download Link
                  </button>
                )}
              </div>
            </div>

            {downloadLink && (
              <div className="border-t border-border/40 bg-muted/20 dark:bg-muted/10 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-emerald-600 dark:text-emerald-400 truncate select-all">
                  {downloadUrl}
                </span>
                <span className="text-[10px] text-muted-foreground shrink-0">
                  {downloadLink.last_used_at
                    ? `Last used ${formatDateTime(downloadLink.last_used_at)}`
                    : `Created ${formatDateTime(downloadLink.created_at)}`}
                </span>
              </div>
            )}

            {/* Resolved Latest Commit (HEAD) indicator */}
            <div className="border-t border-border/40 bg-muted/10 px-4 py-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <GitCommit className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground shrink-0">
                  Latest Commit:
                </span>
                {latestCommit ? (
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded shrink-0">
                      {latestCommit.commit_hash.slice(0, 7)}
                    </span>
                    {isAdmin && (
                      <span
                        title={
                          latestCommit.storage_provider === 'mega'
                            ? `MEGA: AP-Cloud/repos/${repoId}/commits/${latestCommit.commit_hash}`
                            : latestCommit.storage_provider === 'google_drive'
                              ? `Google Drive: AP-Cloud Storage/repos/${repoId}/commits/${latestCommit.commit_hash}`
                              : `Supabase Storage: repo-storage/${repoId}/${latestCommit.commit_hash}`
                        }
                        className={cn(
                          'text-[10px] font-semibold px-1.5 py-0.5 rounded border shrink-0',
                          providerBadgeClass(latestCommit.storage_provider),
                        )}
                      >
                        {formatProviderLabel(latestCommit.storage_provider)}
                      </span>
                    )}
                    <span
                      className="text-xs font-medium text-foreground truncate"
                      title={latestCommit.message}
                    >
                      {latestCommit.message}
                    </span>
                    <span className="hidden md:inline text-[10px] text-muted-foreground shrink-0">
                      ({formatDateTime(latestCommit.created_at)})
                    </span>
                  </div>
                ) : (
                  <span className="text-xs text-amber-600 dark:text-amber-400">
                    No commits found in this repository yet
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void handleRefreshCommit()}
                disabled={refreshingCommit}
                title="Refresh latest commit"
                className="flex items-center gap-1 rounded-md px-2 py-1 text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 transition shrink-0 disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3 w-3', refreshingCommit && 'animate-spin')} />
                <span className="hidden sm:inline">Refresh</span>
              </button>
            </div>

            {downloadLink && (
              <div className="border-t border-border/40">
                <button
                  type="button"
                  onClick={() => setShowDownloadUsage((v) => !v)}
                  aria-expanded={showDownloadUsage}
                  className="flex w-full items-center justify-between px-4 py-2 text-[11px] font-semibold text-muted-foreground hover:text-foreground hover:bg-muted/30 transition"
                >
                  <span className="flex items-center gap-1.5">
                    <Terminal className="h-3.5 w-3.5" />
                    Direct Download Modes, Query Examples &amp; HTTP Headers (same URL)
                  </span>
                  <ChevronDown
                    className={cn('h-3.5 w-3.5 transition-transform duration-200', showDownloadUsage && 'rotate-180')}
                  />
                </button>

                <div
                  className={cn(
                    'grid transition-all duration-200 ease-out',
                    showDownloadUsage ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
                  )}
                >
                  <div className="overflow-hidden">
                    <div className="px-4 pb-4 pt-2 space-y-3 border-t border-border/30 bg-muted/10">
                      {[
                        {
                          key: 'dl-latest',
                          label: '1. Download Latest Commit (.zip)',
                          url: downloadUrl,
                          color: 'text-emerald-400',
                          desc: 'Streams the latest commit archive as .zip while excluding all Private files and folders.',
                        },
                        {
                          key: 'dl-commit',
                          label: '2. Download Specific Commit (&commit=<hash>)',
                          url: commitDownloadUrl,
                          color: 'text-blue-300',
                          desc: 'Streams a specific commit archive by commit_hash (7–40 hex characters) with Private filtering.',
                        },
                        {
                          key: 'restore',
                          label: '3. Restore Mode — List Commits (?action=restore)',
                          url: restoreUrl,
                          color: 'text-purple-300',
                          desc: 'Returns JSON list of available commits. Also accepts &restore=true, &mode=restore, header x-action: restore, or POST {"action":"restore"}.',
                        },
                        {
                          key: 'dl-index',
                          label: '4. Commit File Index (?action=index)',
                          url: indexUrl,
                          color: 'text-amber-300',
                          desc: 'Returns the commit file index JSON (supports &commit=<hash>&action=index) with Private files stripped.',
                        },
                      ].map((item) => (
                        <div key={item.key}>
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                              {item.label}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCopySnippet(item.url, item.key)}
                              className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                            >
                              {copiedSnippet === item.key ? (
                                <>
                                  <Check className="h-2.5 w-2.5 text-emerald-500" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-2.5 w-2.5" />
                                  Copy URL
                                </>
                              )}
                            </button>
                          </div>
                          <pre className={cn('rounded-md bg-[#0d1117] border border-white/10 p-2.5 text-[10px] font-mono overflow-x-auto', item.color)}>
                            {item.url}
                          </pre>
                          <p className="mt-1 text-[10px] text-muted-foreground leading-relaxed">
                            {item.desc}
                          </p>
                        </div>
                      ))}

                      <div>
                        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                          Direct Download HTTP Headers (repo-commit-download)
                        </p>
                        <div className="rounded-md border border-border/70 bg-muted/60 dark:bg-[#0d1117] p-2.5 font-mono text-[10px] text-slate-700 dark:text-slate-300 space-y-1 overflow-x-auto">
                          <div>
                            <span className="text-blue-600 dark:text-blue-400 font-semibold">Request Headers:</span> Authorization: Bearer &lt;apdl_...&gt; | x-download-token: &lt;apdl_...&gt; | apikey | Content-Type | x-action: restore | index | file
                          </div>
                          <div className="text-emerald-700 dark:text-emerald-300">
                            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">Response Headers:</span> Content-Type (application/zip | application/json | application/octet-stream) · Content-Disposition · Content-Length · X-Commit-Hash · X-AP-Commit-Hash · X-AP-Storage-Mode · X-AP-Storage-Provider (mega | supabase | google_drive) · X-AP-Chunk-Count · X-AP-Archive-Size · X-AP-Private-Filtered · X-AP-Has-Index · X-AP-Action (restore | index | file) · X-AP-Commit-Count · X-AP-File-Count · X-AP-File-Path · X-AP-Origin-Commit
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* ── Card 2: Direct Upload Commit Link ── */}
          <div className="rounded-xl border border-border/60 bg-card overflow-hidden transition-all hover:border-purple-500/40">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-purple-500/25 bg-purple-500/10">
                  <Upload className="h-4 w-4 text-purple-500" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-sm font-bold text-foreground">
                      Direct Upload Commit Link
                    </h3>
                    <span className="text-[10px] font-bold uppercase tracking-wider rounded-full border border-purple-500/30 bg-purple-500/10 text-purple-600 dark:text-purple-400 px-2 py-0.5">
                      POST · API
                    </span>
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                      <Lock className="h-2.5 w-2.5" />
                      Secret Token
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Background upload endpoint for external apps or scripts to push a{' '}
                    <code className="font-mono">.zip</code>, multipart files, or JSON into Hybrid Storage (MEGA / Google Drive / Supabase) and create a new commit automatically.
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0 justify-end">
                {uploadLink ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopy(uploadUrl, 'upload')}
                      className="flex h-8 items-center gap-1.5 rounded-full border border-purple-500/30 bg-purple-500/10 px-3 text-xs font-bold text-purple-700 hover:bg-purple-500/20 dark:text-purple-300 transition whitespace-nowrap"
                    >
                      {copiedType === 'upload' ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                          Copied!
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          Copy URL
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRevealUploadUrl((v) => !v)}
                      title={revealUploadUrl ? 'Hide token' : 'Reveal token'}
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-border/50 text-muted-foreground hover:bg-accent hover:text-foreground transition"
                    >
                      {revealUploadUrl ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRegenerate('upload')}
                      disabled={busyType === 'upload'}
                      title="Regenerate token"
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-border/50 text-muted-foreground hover:bg-accent hover:text-foreground transition disabled:opacity-50"
                    >
                      <RefreshCw
                        className={cn('h-3.5 w-3.5', busyType === 'upload' && 'animate-spin')}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete('upload')}
                      disabled={busyType === 'upload'}
                      title="Delete link"
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-red-400/30 bg-red-500/10 text-red-500 hover:bg-red-500/20 transition disabled:opacity-50"
                    >
                      {busyType === 'upload' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleGenerate('upload')}
                    disabled={busyType === 'upload'}
                    className="flex items-center gap-1.5 rounded-full bg-purple-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-purple-700 transition shadow-sm disabled:opacity-60"
                  >
                    {busyType === 'upload' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    Generate Upload Link
                  </button>
                )}
              </div>
            </div>

            {/* Current Upload Destination indicator (synced with Database tab settings) */}
            <div className="border-t border-border/40 bg-muted/10 px-4 py-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Cloud className="h-3.5 w-3.5 text-purple-500 shrink-0" />
                <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  ปลายทางอัปโหลดปัจจุบัน:
                </span>
                <span
                  className={cn(
                    'text-[10px] font-semibold px-2 py-0.5 rounded-full border',
                    providerBadgeClass(uploadRouting.sourceZip),
                  )}
                >
                  {formatProviderLabel(uploadRouting.sourceZip)}
                </span>
                {uploadRouting.chunkMainFresh !== uploadRouting.sourceZip && (
                  <span className="text-[10px] text-muted-foreground">
                    (chunk/main/fresh:{' '}
                    <strong className="text-foreground">
                      {formatProviderLabel(uploadRouting.chunkMainFresh)}
                    </strong>
                    )
                  </span>
                )}
              </div>
              <span className="text-[10px] text-muted-foreground">
                override ด้วย header <code className="font-mono">x-storage-provider</code> หรือ{' '}
                <code className="font-mono">&amp;storage_provider=</code>
              </span>
            </div>

            {uploadLink && (
              <>
                <div className="border-t border-border/40 bg-muted/20 dark:bg-muted/10 px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-purple-600 dark:text-purple-400 truncate">
                    {revealUploadUrl ? uploadUrl : maskTokenUrl(uploadUrl, uploadLink.token)}
                  </span>
                  <span className="text-[10px] text-muted-foreground shrink-0">
                    {uploadLink.last_used_at
                      ? `Last used ${formatDateTime(uploadLink.last_used_at)}`
                      : `Created ${formatDateTime(uploadLink.created_at)}`}
                  </span>
                </div>

                {/* Collapsible API usage examples */}
                <div className="border-t border-border/40">
                  <button
                    type="button"
                    onClick={() => setShowUsage((u) => !u)}
                    className="flex w-full items-center justify-between px-4 py-2 text-[11px] font-semibold text-muted-foreground hover:text-foreground hover:bg-muted/30 transition"
                  >
                    <span className="flex items-center gap-1.5">
                      <Terminal className="h-3.5 w-3.5" />
                      Background Upload API Examples (multipart / JSON)
                    </span>
                    <ChevronDown
                      className={cn('h-3.5 w-3.5 transition-transform', showUsage && 'rotate-180')}
                    />
                  </button>

                  {showUsage && (
                    <div className="px-4 pb-4 pt-2 space-y-3 border-t border-border/30 bg-muted/10">
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                            Multipart ZIP Upload
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopySnippet(curlExample, 'curl')}
                            className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                          >
                            {copiedSnippet === 'curl' ? (
                              <>
                                <Check className="h-2.5 w-2.5 text-emerald-500" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-2.5 w-2.5" />
                                Copy
                              </>
                            )}
                          </button>
                        </div>
                        <pre className="rounded-md bg-[#0d1117] border border-white/10 p-2.5 text-[10px] font-mono text-[#7ee787] overflow-x-auto">
                          {revealUploadUrl
                            ? curlExample
                            : maskTokenUrl(curlExample, uploadLink.token)}
                        </pre>
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                            JSON Files Upload
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopySnippet(jsonExample, 'json')}
                            className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                          >
                            {copiedSnippet === 'json' ? (
                              <>
                                <Check className="h-2.5 w-2.5 text-emerald-500" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-2.5 w-2.5" />
                                Copy
                              </>
                            )}
                          </button>
                        </div>
                        <pre className="rounded-md bg-[#0d1117] border border-white/10 p-2.5 text-[10px] font-mono text-blue-300 overflow-x-auto">
                          {revealUploadUrl
                            ? jsonExample
                            : maskTokenUrl(jsonExample, uploadLink.token)}
                        </pre>
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                            Chunked Upload (&gt; 50 MB · Auto-Rollback on Error)
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopySnippet(chunkedExample, 'chunked')}
                            className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                          >
                            {copiedSnippet === 'chunked' ? (
                              <>
                                <Check className="h-2.5 w-2.5 text-emerald-500" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-2.5 w-2.5" />
                                Copy
                              </>
                            )}
                          </button>
                        </div>
                        <pre className="rounded-md bg-[#0d1117] border border-white/10 p-2.5 text-[10px] font-mono text-purple-300 overflow-x-auto">
                          {revealUploadUrl
                            ? chunkedExample
                            : maskTokenUrl(chunkedExample, uploadLink.token)}
                        </pre>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* ── Card 3: HTTP Headers Reference (Direct Upload & Direct Download) ── */}
          <div className="rounded-xl border border-border/60 bg-card overflow-hidden">
            <button
              type="button"
              onClick={() => setShowHeadersRef((v) => !v)}
              aria-expanded={showHeadersRef}
              className="flex w-full items-center justify-between px-4 py-3 text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-muted/30 transition"
            >
              <span className="flex items-center gap-2">
                <Terminal className="h-3.5 w-3.5 text-blue-400" />
                HTTP Headers Reference (Direct Upload &amp; Direct Download)
              </span>
              <ChevronDown
                className={cn('h-3.5 w-3.5 transition-transform duration-200', showHeadersRef && 'rotate-180')}
              />
            </button>

            <div
              className={cn(
                'grid transition-all duration-200 ease-out',
                showHeadersRef ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
              )}
            >
              <div className="overflow-hidden">
                <div className="border-t border-border/40 px-4 py-3 space-y-3 text-[11px] bg-muted/10">
                  <div>
                    <p className="font-semibold text-foreground mb-1">
                      Direct Upload Request Headers (<code className="font-mono text-purple-400">repo-commit-upload</code>)
                    </p>
                    <div className="rounded-md border border-border/70 bg-muted/60 dark:bg-[#0d1117] p-2.5 font-mono text-[10px] text-slate-700 dark:text-slate-300 space-y-0.5 overflow-x-auto">
                      <div>x-upload-token: &lt;apul_...&gt; | Authorization: Bearer &lt;apul_...&gt; | x-commit-message: &lt;ascii&gt; | x-commit-hash: &lt;7-40 hex&gt;</div>
                      <div>x-storage-provider: mega | google_drive | supabase (or ?storage_provider=...) · x-parent-commit: &lt;hash&gt; · x-upload-mode: incremental | full</div>
                      <div>x-action: chunk | finalize | abort · x-chunk-index: 0..N-1 · x-total-chunks: N · x-total-size: bytes</div>
                    </div>
                  </div>

                  <div>
                    <p className="font-semibold text-foreground mb-1">
                      Direct Download Request Headers (<code className="font-mono text-emerald-400">repo-commit-download</code>)
                    </p>
                    <div className="rounded-md border border-border/70 bg-muted/60 dark:bg-[#0d1117] p-2.5 font-mono text-[10px] text-slate-700 dark:text-slate-300 space-y-0.5 overflow-x-auto">
                      <div>Authorization: Bearer &lt;apdl_...&gt; | x-download-token: &lt;apdl_...&gt; | apikey | Content-Type</div>
                      <div>x-action: restore | index | file (alternative to ?action=... query parameter)</div>
                    </div>
                  </div>

                  <div>
                    <p className="font-semibold text-foreground mb-1">
                      Direct Upload &amp; Direct Download Response Headers
                    </p>
                    <div className="rounded-md border border-border/70 bg-muted/60 dark:bg-[#0d1117] p-2.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300 space-y-0.5 overflow-x-auto">
                      <div>X-AP-Upload-Status: chunk-received | committed | aborted · X-AP-Commit-Hash / X-Commit-Hash</div>
                      <div>X-AP-Storage-Mode: direct | merged | chunked | legacy · X-AP-Storage-Provider: mega | supabase | google_drive · X-AP-Chunk-Count · X-AP-Archive-Size</div>
                      <div>X-AP-File-Count · X-AP-Added-Count · X-AP-Modified-Count · X-AP-Unchanged-Count · X-AP-Index-Path</div>
                      <div>X-AP-Private-Filtered: true | false · X-AP-Has-Index: true | false · X-AP-Action: restore | index | file · X-AP-Commit-Count</div>
                      <div>Content-Disposition · Content-Length · X-AP-File-Path · X-AP-Origin-Commit</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default RepoCommitLinksManager;

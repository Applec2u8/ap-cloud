import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '@/supabaseClient';
import type { Release } from '@/supabaseClient';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import DeviceTokenBadge from '@/components/common/DeviceTokenBadge';
import { parseUA } from '@/lib/uaParser';
import { Search, Cloud, LayoutGrid, Info, ArrowUpRight, Package, Users2, Globe, MessageCircle, Share2, Download, Check, Star, FolderGit2, ChevronDown, X } from 'lucide-react';

type ReleaseWithRepo = Release & {
  repositories?: { id: string; name: string } | null;
};

interface RepoGroup {
  key: string;
  repoName: string;
  hasLinkedRepo: boolean;
  releases: ReleaseWithRepo[];
}

const formatSize = (bytes: number) => {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
};

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

const getFileIcon = (filename: string) => {
  const ext = filename.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'exe': return '⚙️';
    case 'msi': return '🔧';
    case 'zip': return '🗜️';
    case 'pkg': return '📦';
    case 'dmg': return '💿';
    default: return '📄';
  }
};

const PublicPage: React.FC = () => {
  const [releases, setReleases] = useState<ReleaseWithRepo[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [contactOpen, setContactOpen] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);

  const toggleGroup = (groupKey: string) => {
    setExpandedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  };

  const copyToClipboard = async (text: string, id: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  // Track release row click (release view event)
  const trackReleaseView = (release: Release) => {
    if (!release.repository_id) return;
    const ua = parseUA();
    void supabase.from('release_views').insert({
      repository_id: release.repository_id,
      version: release.version,
      event_type: 'row_click',
      device_type: ua.deviceType,
      device_name: ua.deviceName,
      browser: ua.browser,
      os: ua.os,
      user_agent: navigator.userAgent,
    }).then(undefined, console.error);
  };

  // Track download click
  const trackDownload = (release: Release) => {
    if (!release.repository_id) return;
    const ua = parseUA();
    void supabase.from('download_logs').insert({
      repository_id: release.repository_id,
      version: release.version,
      download_type: 'release_binary',
      device_type: ua.deviceType,
      device_name: ua.deviceName,
      browser: ua.browser,
      os: ua.os,
    }).then(undefined, console.error);
  };

  useEffect(() => {
    document.title = 'Public releases — AP-Cloud';
    supabase
      .from('releases')
      .select('*, repositories(id, name)')
      .eq('is_public', true)
      .order('created_at', { ascending: false })
      .then(({ data }) => {
        if (data) setReleases(data as ReleaseWithRepo[]);
        setLoading(false);
      });
  }, []);

  // Close bottom sheet or mobile search on Escape key
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContactOpen(false);
        setMobileSearchOpen(false);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, []);

  const filteredReleases = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return releases;
    return releases.filter((release) => {
      const repoName = release.repositories?.name ?? '';
      return `${release.app_name} ${release.version} ${release.filename} ${repoName}`
        .toLowerCase()
        .includes(normalizedQuery);
    });
  }, [query, releases]);

  const groupedReleases = useMemo<RepoGroup[]>(() => {
    const groupsMap = new Map<string, RepoGroup>();
    for (const release of filteredReleases) {
      const linkedName = release.repositories?.name;
      const key = release.repository_id
        ? `repo:${release.repository_id}`
        : `app:${release.app_name.toLowerCase()}`;

      if (!groupsMap.has(key)) {
        groupsMap.set(key, {
          key,
          repoName: linkedName || release.app_name,
          hasLinkedRepo: Boolean(linkedName),
          releases: [],
        });
      }
      groupsMap.get(key)!.releases.push(release);
    }
    return Array.from(groupsMap.values());
  }, [filteredReleases]);

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      {/* ── Header ── */}
      <header className="sticky top-0 z-40 flex h-[72px] items-center gap-2 border-b border-border/50 bg-background/95 px-3.5 backdrop-blur-lg dark:border-white/10 dark:bg-black/20 sm:gap-5 sm:px-7 shadow-sm">
        <Link
          to="/"
          className="flex shrink-0 items-center gap-2.5 text-[1.1rem] font-semibold text-foreground no-underline"
        >
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-blue-600 text-sm font-bold text-white">
            A
          </span>
          <span className="hidden sm:inline">AP-Cloud</span>
        </Link>

        {/* Desktop Search */}
        <label className="hidden sm:flex flex-1 min-w-0 items-center gap-3 rounded-xl bg-muted px-4 py-2.5 max-w-[640px] cursor-text">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            aria-label="Search releases"
            placeholder="Search..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="flex-1 min-w-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          <span className="text-xs text-muted-foreground">⌘ K</span>
        </label>

        <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-3">
          <DeviceTokenBadge />
          <ThemeSwitcher />
          {/* Mobile Search trigger at the end of the flex row */}
          <button
            type="button"
            onClick={() => setMobileSearchOpen(true)}
            aria-label="Open search"
            className="sm:hidden grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-border/70 bg-muted/60 text-foreground transition hover:bg-muted dark:border-white/15 dark:bg-white/[0.06]"
          >
            <Search className="h-4 w-4" />
          </button>
          <span className="hidden h-8 w-8 place-items-center rounded-full bg-blue-100 text-xs font-bold text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 sm:grid">
            AP
          </span>
        </div>

        {/* Mobile Expanded Search Overlay */}
        {mobileSearchOpen && (
          <div className="sm:hidden absolute inset-0 z-30 flex items-center gap-2 bg-background/98 px-3.5 backdrop-blur-lg dark:bg-[#0b1020]/98">
            <label className="flex flex-1 min-w-0 items-center gap-2 rounded-xl border border-border/70 bg-muted px-3 py-2 cursor-text dark:border-white/15">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
              <input
                autoFocus
                aria-label="Search releases"
                placeholder="Search releases..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="flex-1 min-w-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear search"
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </label>
            <button
              type="button"
              onClick={() => setMobileSearchOpen(false)}
              aria-label="Close search"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-border/70 bg-muted/60 text-foreground transition hover:bg-muted dark:border-white/15 dark:bg-white/[0.06]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
      </header>

      {/* ── Body ── */}
      <div className="grid flex-1 grid-cols-1 md:grid-cols-[220px_1fr] xl:grid-cols-[220px_1fr_240px]">

        {/* ── Sidebar ── */}
        <aside className="hidden border-r border-border/50 bg-background/95 backdrop-blur-md dark:border-white/10 dark:bg-black/20 md:flex md:flex-col md:px-4 md:py-6">
          <Link
            to="/"
            className="flex w-fit items-center gap-3 rounded-2xl border border-border bg-card px-5 py-3 text-sm font-medium text-foreground shadow-sm no-underline transition hover:bg-accent"
          >
            <span className="text-lg text-blue-600">＋</span>
            Newest releases
          </Link>

          <nav className="mt-6 flex flex-col gap-1">
            <Link
              to="/"
              className="flex items-center gap-3 rounded-r-2xl px-4 py-2.5 text-sm text-muted-foreground no-underline transition hover:bg-accent hover:text-foreground"
            >
              <FolderGit2 className="h-4 w-4" />
              Repositories
            </Link>
            <a
              href="#releases"
              className="flex items-center gap-3 rounded-r-2xl bg-blue-50 px-4 py-2.5 text-sm font-semibold text-blue-700 dark:bg-blue-950/40 dark:text-blue-300"
            >
              <LayoutGrid className="h-4 w-4" />
              All releases
            </a>
            <a
              href="#about"
              className="flex items-center gap-3 rounded-r-2xl px-4 py-2.5 text-sm text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <Info className="h-4 w-4" />
              About AP-Cloud
            </a>
          </nav>

          <div className="mt-auto flex items-center gap-3 border-t border-border pt-5 text-sm text-muted-foreground">
            <Cloud className="h-5 w-5 text-blue-600" />
            <div>
              <p className="font-semibold text-foreground">Public library</p>
              <p className="text-xs">
                {releases.length} available release{releases.length === 1 ? '' : 's'}
              </p>
            </div>
          </div>
        </aside>

        {/* ── Main Table ── */}
        <main className="min-w-0 p-6 sm:p-9" id="releases">
          {/* Toolbar */}
          <div className="mb-6 flex items-end justify-between">
            <div>
              <p className="mb-1 text-xs font-bold uppercase tracking-widest text-blue-600">
                Public library
              </p>
              <h1 className="text-2xl font-medium tracking-tight text-foreground">All releases</h1>
            </div>
            <span className="rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground">
              Last modified ▾
            </span>
          </div>

          {/* ── Desktop table header — hidden on mobile ── */}
          <div className="hidden sm:grid grid-cols-[2fr_1fr_1fr_1fr_auto] gap-x-4 border-b border-border pb-2.5 pl-4 pr-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <span>Application</span>
            <span>Version</span>
            <span>File size</span>
            <span>Date</span>
            <span className="text-right">Actions</span>
          </div>

          {/* Rows grouped by Repository */}
          {loading ? (
            <div className="flex flex-col items-center gap-3 py-24 text-muted-foreground">
              <span className="spinner" style={{ width: 32, height: 32 }} />
              <span className="text-sm">Loading releases…</span>
            </div>
          ) : groupedReleases.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-20 text-center">
              <Package className="h-10 w-10 text-muted-foreground/40" />
              <p className="font-semibold text-foreground">No public releases found</p>
              <p className="text-sm text-muted-foreground">Try a different search or check back later.</p>
            </div>
          ) : (
            <div className="mt-4 flex flex-col gap-6">
              {groupedReleases.map((group) => {
                // Pick the release marked is_latest first, or fall back to the newest release
                const primaryRelease =
                  group.releases.find((r) => r.is_latest) ?? group.releases[0];
                const olderReleases = group.releases.filter(
                  (r) => r.id !== primaryRelease?.id,
                );
                const hasOlder = olderReleases.length > 0;
                const isSearching = query.trim().length > 0;
                const isExpanded = hasOlder && (isSearching || Boolean(expandedGroups[group.key]));
                const visibleReleases = isExpanded
                  ? [primaryRelease, ...olderReleases]
                  : primaryRelease
                    ? [primaryRelease]
                    : [];

                const renderReleaseRow = (release: ReleaseWithRepo) => {
                  const shareUrl = `${window.location.origin}/download/${release.version}`;
                  const downloadUrl = release.public_url || `${window.location.origin}/download/${release.version}`;
                  const repoLabel = release.repositories?.name || group.repoName;

                  return (
                    <div key={release.id}>
                      {/* ────────────────────────────────────────
                          MOBILE card (< sm)
                      ──────────────────────────────────────── */}
                      <div className="sm:hidden p-4 transition hover:bg-accent/30">
                        {/* Card header: clickable area → navigate to detail page */}
                        <Link
                          to={`/download/${release.version}`}
                          className="flex items-center gap-3 mb-3 no-underline"
                          onClick={() => trackReleaseView(release)}
                        >
                          <span className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl bg-blue-50 text-2xl border border-blue-100/60 dark:bg-blue-950/40 dark:border-blue-900/30">
                            {getFileIcon(release.filename)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-bold text-foreground text-base leading-tight truncate">
                                {release.app_name}
                              </span>
                              {release.is_latest && (
                                <span className="inline-flex flex-shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:bg-amber-500/10 dark:text-amber-400">
                                  <Star className="h-3 w-3 fill-amber-500 text-amber-500" />
                                  Latest
                                </span>
                              )}
                            </div>
                            <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                              {release.filename}
                            </p>
                            <p className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground/80">
                              <FolderGit2 className="h-3 w-3 text-blue-500/80 shrink-0" />
                              <span className="truncate">Repo: <strong className="font-medium text-foreground/80">{repoLabel}</strong></span>
                            </p>
                          </div>
                          <ArrowUpRight className="h-4 w-4 flex-shrink-0 text-blue-500/60" />
                        </Link>

                        {/* Labeled info rows */}
                        <Link to={`/download/${release.version}`}>
                          <div className="mb-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-3 text-sm">
                            <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide self-center">Version</span>
                            <span className="font-bold text-blue-600 dark:text-blue-400">v{release.version}</span>

                            <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide self-center">Size</span>
                            <span className="text-foreground">{formatSize(release.size)}</span>

                            <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide self-center">Date</span>
                            <span className="text-foreground">{formatDate(release.created_at)}</span>
                          </div>
                        </Link>

                        {/* Action buttons */}
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              copyToClipboard(shareUrl, `share-${release.id}`);
                            }}
                            className="flex flex-1 items-center justify-center gap-2 rounded-lg border border-border bg-background py-2 text-sm text-muted-foreground transition hover:bg-muted hover:text-foreground"
                            title="Copy Share URL"
                          >
                            {copiedId === `share-${release.id}` ? (
                              <><Check className="h-4 w-4 text-emerald-500" /><span className="text-emerald-600 font-medium">Copied!</span></>
                            ) : (
                              <><Share2 className="h-4 w-4" /><span>Share</span></>
                            )}
                          </button>
                          <a
                            href={downloadUrl}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => {
                              e.stopPropagation();
                              trackDownload(release);
                            }}
                            className="flex flex-[2] items-center justify-center gap-2 rounded-lg bg-blue-600 py-2 text-sm font-semibold text-white transition hover:bg-blue-700"
                            title="Download File"
                          >
                            <Download className="h-4 w-4" />
                            Download
                          </a>
                        </div>
                      </div>

                      {/* ────────────────────────────────────────
                          DESKTOP table row (sm+)
                      ──────────────────────────────────────── */}
                      <Link
                        to={`/download/${release.version}`}
                        className="hidden sm:grid grid-cols-[2fr_1fr_1fr_1fr_auto] items-center gap-x-4 px-4 py-3.5 text-sm text-muted-foreground no-underline transition hover:bg-accent/50 cursor-pointer"
                        onClick={() => trackReleaseView(release)}
                      >
                        {/* App name + filename + repo label */}
                        <div className="flex min-w-0 items-center gap-3">
                          <span className="grid h-10 w-10 flex-shrink-0 place-items-center rounded-lg bg-blue-50 text-xl border border-blue-100/50 dark:bg-blue-950/40 dark:border-blue-900/30">
                            {getFileIcon(release.filename)}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate font-semibold text-foreground">{release.app_name}</span>
                              {release.is_latest && (
                                <span className="inline-flex flex-shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:bg-amber-500/10 dark:text-amber-400">
                                  <Star className="h-3 w-3 fill-amber-500 text-amber-500" />
                                  Latest
                                </span>
                              )}
                            </div>
                            <p className="truncate font-mono text-[11px] text-muted-foreground">{release.filename}</p>
                            <p className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground/80">
                              <FolderGit2 className="h-3 w-3 text-blue-500/80 shrink-0" />
                              <span className="truncate">
                                Repository: <span className="font-medium text-foreground/80">{repoLabel}</span>
                              </span>
                            </p>
                          </div>
                        </div>

                        <span className="font-semibold text-blue-600 dark:text-blue-400">v{release.version}</span>
                        <span>{formatSize(release.size)}</span>
                        <span className="text-xs">{formatDate(release.created_at)}</span>

                        <div className="flex items-center gap-2" onClick={(e) => e.preventDefault()}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              copyToClipboard(shareUrl, `share-${release.id}`);
                            }}
                            className="flex h-8 w-8 items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground"
                            title="Copy Share URL"
                          >
                            {copiedId === `share-${release.id}` ? (
                              <Check className="h-4 w-4 text-emerald-500" />
                            ) : (
                              <Share2 className="h-4 w-4" />
                            )}
                          </button>
                          <a
                            href={downloadUrl}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => {
                              e.stopPropagation();
                              trackDownload(release);
                            }}
                            className="flex h-8 w-8 items-center justify-center rounded-md bg-blue-600 text-white transition hover:bg-blue-700"
                            title="Download File"
                          >
                            <Download className="h-4 w-4" />
                          </a>
                        </div>
                      </Link>
                    </div>
                  );
                };

                return (
                  <section
                    key={group.key}
                    aria-label={`Repository ${group.repoName}`}
                    className="rounded-2xl border border-border/70 bg-card/60 shadow-sm overflow-hidden dark:border-white/10"
                  >
                    {/* ── Repository Group Header ── */}
                    <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-muted/40 px-4 py-3 dark:border-white/10 dark:bg-white/[0.03]">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-blue-500/10 text-blue-500 border border-blue-500/20">
                          <FolderGit2 className="h-4 w-4" />
                        </span>
                        {group.hasLinkedRepo ? (
                          <Link
                            to={`/repo/ap-cloud/${group.repoName}`}
                            className="truncate text-sm font-bold text-foreground hover:text-blue-500 transition-colors no-underline"
                          >
                            {group.repoName}
                          </Link>
                        ) : (
                          <span className="truncate text-sm font-bold text-foreground">
                            {group.repoName}
                          </span>
                        )}
                      </div>
                      {hasOlder ? (
                        <button
                          type="button"
                          onClick={() => toggleGroup(group.key)}
                          aria-expanded={isExpanded}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border/60 bg-background/70 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground transition hover:bg-background hover:text-foreground dark:border-white/10 dark:bg-black/20 dark:hover:bg-white/10"
                        >
                          <span>
                            {group.releases.length} {group.releases.length === 1 ? 'release' : 'releases'}
                          </span>
                          <ChevronDown
                            className={`h-3 w-3 transition-transform duration-200 ${isExpanded ? 'rotate-180' : ''}`}
                          />
                        </button>
                      ) : (
                        <span className="shrink-0 rounded-full border border-border/60 bg-background/70 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground dark:border-white/10 dark:bg-black/20">
                          {group.releases.length} {group.releases.length === 1 ? 'release' : 'releases'}
                        </span>
                      )}
                    </div>

                    {/* ── Releases inside this Repository (Latest first; older collapsed) ── */}
                    <div className="flex flex-col divide-y divide-border/50 dark:divide-white/10">
                      {visibleReleases.map((release) => renderReleaseRow(release))}
                    </div>

                    {/* ── Expand / Collapse Older Releases Toggle ── */}
                    {hasOlder && !isSearching && (
                      <button
                        type="button"
                        onClick={() => toggleGroup(group.key)}
                        aria-expanded={isExpanded}
                        className="flex w-full items-center justify-center gap-2 border-t border-border/50 bg-muted/25 px-4 py-2.5 text-xs font-medium text-muted-foreground transition hover:bg-muted/50 hover:text-foreground dark:border-white/10 dark:bg-white/[0.02] dark:hover:bg-white/[0.05]"
                      >
                        <ChevronDown
                          className={`h-3.5 w-3.5 transition-transform duration-200 ${isExpanded ? 'rotate-180' : ''}`}
                        />
                        <span>
                          {isExpanded
                            ? `Hide ${olderReleases.length} older ${olderReleases.length === 1 ? 'release' : 'releases'}`
                            : `Show ${olderReleases.length} older ${olderReleases.length === 1 ? 'release' : 'releases'}`}
                        </span>
                      </button>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {/* ── Footer ── */}
          <footer className="mt-10 flex flex-col items-center gap-4 border-t border-border pt-8 pb-4">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="grid h-5 w-5 place-items-center rounded bg-blue-600 text-[10px] font-bold text-white">A</span>
              <span className="font-semibold text-foreground">AP-Cloud</span>
              <span className="text-muted-foreground/40">·</span>
              <span>Official public library</span>
            </div>
            <button
              id="open-contact-sheet"
              onClick={() => setContactOpen(true)}
              className="group flex items-center gap-2.5 rounded-full border border-border bg-card px-5 py-2.5 text-sm font-medium text-foreground shadow-sm transition hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700 dark:hover:bg-blue-950/40 dark:hover:text-blue-300"
            >
              <MessageCircle className="h-4 w-4 text-blue-600 transition group-hover:scale-110" />
              ຊ່ອງທາງຕຶດຕໍ່
            </button>
            <p className="text-[11px] text-muted-foreground/60">
              © {new Date().getFullYear()} AP-Cloud · Only public releases appear here
            </p>
          </footer>
        </main>

        {/* ── Detail Panel ── */}
        <aside
          className="hidden border-l border-border/50 bg-background/95 backdrop-blur-md dark:border-white/10 dark:bg-black/20 xl:block"
          id="about"
        >
          <div className="p-6">
            <p className="text-sm font-semibold text-muted-foreground">About this library</p>
            <div className="my-8 grid h-16 w-16 mx-auto place-items-center rounded-2xl bg-blue-600 text-2xl font-bold text-white shadow-[0_8px_24px_rgba(37,99,235,0.35)]">
              A
            </div>
            <h2 className="text-center text-lg font-semibold text-foreground">AP-Cloud</h2>
            <p className="mt-2 text-center text-sm text-muted-foreground">
              Official application releases, available for direct download.
            </p>
            <hr className="my-6 border-border" />
            <p className="mb-4 text-xs text-muted-foreground leading-relaxed">
              Only releases marked public by an administrator appear here.
            </p>

            <div className="flex flex-col gap-3 mt-6">
              <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Connect</p>
              <a href="https://web.facebook.com/kkop.gonc/?checkpoint_src=any" target="_blank" rel="noopener noreferrer" className="flex items-center gap-3 text-sm text-muted-foreground transition hover:text-blue-600 dark:hover:text-blue-400">
                <Users2 className="h-4 w-4" />
                <span>Facebook</span>
              </a>
              <a href="https://wa.me/+8562095188702" target="_blank" rel="noopener noreferrer" className="flex items-center gap-3 text-sm text-muted-foreground transition hover:text-green-600 dark:hover:text-green-400">
                <MessageCircle className="h-4 w-4" />
                <span>WhatsApp</span>
              </a>
              <a href="https://lagame.pages.dev" target="_blank" rel="noopener noreferrer" className="flex items-center gap-3 text-sm text-muted-foreground transition hover:text-foreground">
                <Globe className="h-4 w-4" />
                <span>Official Website</span>
              </a>
            </div>
          </div>
        </aside>
      </div>

      {/* ══════════════════════════════════════
          Contact Bottom Sheet
      ══════════════════════════════════════ */}

      {/* Backdrop */}
      <div
        onClick={() => setContactOpen(false)}
        aria-hidden="true"
        style={{
          opacity: contactOpen ? 1 : 0,
          pointerEvents: contactOpen ? 'auto' : 'none',
          transition: 'opacity 0.3s ease',
        }}
        className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm"
      />

      {/* Sheet panel */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="ช่องทางติดต่อ"
        style={{
          transform: contactOpen ? 'translateY(0)' : 'translateY(100%)',
          transition: 'transform 0.35s cubic-bezier(0.32, 0.72, 0, 1)',
          maxHeight: '90dvh',
          overflowY: 'auto',
        }}
        className="fixed bottom-0 left-0 right-0 z-50 rounded-t-3xl border-t border-border bg-card shadow-2xl"
      >
        {/* Drag handle */}
        <div className="sticky top-0 flex justify-center bg-card pt-3 pb-2">
          <div className="h-1 w-10 rounded-full bg-muted-foreground/25" />
        </div>

        <div className="px-6 pb-12 pt-2 sm:px-10">
          {/* Sheet header */}
          <div className="mb-8 flex items-start justify-between">
            <div>
              <h2 className="text-xl font-bold text-foreground">ຊ່ອງທາງຕຶດຕໍ່</h2>
              <p className="mt-1 text-sm text-muted-foreground">ເລືອກຊ່ອງທາງທີ່ສະດວກສຳລັບທ່ານ</p>
            </div>
            <button
              onClick={() => setContactOpen(false)}
              className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full border border-border bg-muted text-muted-foreground transition hover:bg-accent hover:text-foreground"
              aria-label="Close contact sheet"
            >
              ✕
            </button>
          </div>

          {/* Contact cards */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {/* Facebook */}
            <a
              href="https://web.facebook.com/kkop.gonc/?checkpoint_src=any"
              target="_blank"
              rel="noreferrer"
              className="group flex items-center gap-4 rounded-2xl border border-border bg-background p-5 no-underline transition hover:border-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30"
            >
              <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white shadow-md shadow-blue-600/30 transition group-hover:scale-105">
                <Users2 className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-foreground">Facebook</p>
                <p className="text-xs text-muted-foreground">ແຊັດຫາທີມງານໂດຍຕົງ</p>
              </div>
              <ArrowUpRight className="h-4 w-4 flex-shrink-0 text-muted-foreground/40 transition group-hover:text-blue-600" />
            </a>

            {/* WhatsApp */}
            <a
              href="https://wa.me/+8562095188702"
              target="_blank"
              rel="noreferrer"
              className="group flex items-center gap-4 rounded-2xl border border-border bg-background p-5 no-underline transition hover:border-green-400 hover:bg-green-50 dark:hover:bg-green-950/30"
            >
              <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl bg-green-500 text-white shadow-md shadow-green-500/30 transition group-hover:scale-105">
                <MessageCircle className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-foreground">WhatsApp</p>
                <p className="text-xs text-muted-foreground">ແຊັດຫາທີມງານໂດຍຕົງ</p>
              </div>
              <ArrowUpRight className="h-4 w-4 flex-shrink-0 text-muted-foreground/40 transition group-hover:text-green-600" />
            </a>

            {/* Website */}
            <a
              href="https://lagame.pages.dev/"
              target="_blank"
              rel="noreferrer"
              className="group flex items-center gap-4 rounded-2xl border border-border bg-background p-5 no-underline transition hover:border-purple-400 hover:bg-purple-50 dark:hover:bg-purple-950/30"
            >
              <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-purple-500 to-blue-600 text-white shadow-md shadow-purple-500/30 transition group-hover:scale-105">
                <Globe className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-foreground">LA-GAME</p>
                <p className="text-xs text-muted-foreground">ເວັບແຈກເກມຟີ</p>
              </div>
              <ArrowUpRight className="h-4 w-4 flex-shrink-0 text-muted-foreground/40 transition group-hover:text-purple-600" />
            </a>
          </div>

          {/* Footer note */}
          <p className="mt-8 text-center text-xs text-muted-foreground">
            ກຳກັບຜູ້ດຽວໂດຍ Apple.2u8 by AP-Cloud
          </p>
        </div>
      </div>
    </div>
  );
};

export default PublicPage;
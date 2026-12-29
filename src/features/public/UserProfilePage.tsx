import React, { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { supabase, type PublicProfile, type Repository } from '@/supabaseClient';
import { useAdmin } from '@/hooks/useAdmin';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import DeviceTokenBadge from '@/components/common/DeviceTokenBadge';
import NotFoundPage from '@/features/public/NotFoundPage';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import {
  ArrowLeft,
  ArrowUpRight,
  Calendar,
  Cloud,
  Code2,
  FolderGit2,
  Globe,
  HardDrive,
  Package,
  Search,
  User,
  X,
} from 'lucide-react';

const UserProfilePage: React.FC = () => {
  const { username, handle } = useParams<{ username?: string; handle?: string }>();
  const { userId } = useAdmin();
  const rawHandle = (username ?? handle ?? '').trim();
  const cleanUsername = rawHandle.replace(/^@+/, '').trim();

  const [profile, setProfile] = useState<PublicProfile | null>(null);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [commitCounts, setCommitCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [query, setQuery] = useState('');

  useEffect(() => {
    let cancelled = false;

    if (!cleanUsername) {
      setNotFound(true);
      setLoading(false);
      return;
    }

    setLoading(true);
    setNotFound(false);

    (async () => {
      try {
        const { data: profileRows, error: profileErr } = await supabase.rpc(
          'get_public_profile',
          { p_username: cleanUsername },
        );

        if (cancelled) return;

        const resolved = Array.isArray(profileRows)
          ? (profileRows[0] as PublicProfile | undefined)
          : (profileRows as PublicProfile | null);

        if (profileErr || !resolved?.id) {
          setProfile(null);
          setRepositories([]);
          setNotFound(true);
          setLoading(false);
          return;
        }

        setProfile(resolved);
        document.title = `${resolved.display_name || resolved.username} (@${resolved.username}) — AP-Cloud`;

        // Strictly fetch ONLY public repositories belonging to this profile owner
        const { data: repoData } = await supabase
          .from('repositories')
          .select('*')
          .eq('owner_id', resolved.id)
          .eq('visibility', 'public')
          .order('updated_at', { ascending: false });

        if (cancelled) return;

        const publicRepos = (repoData as Repository[] | null)?.filter(
          (r) => r.visibility === 'public' && r.owner_id === resolved.id,
        ) ?? [];
        setRepositories(publicRepos);

        const publicIds = publicRepos.map((r) => r.id);
        if (publicIds.length > 0) {
          const { data: commitsData } = await supabase
            .from('commits')
            .select('repo_id')
            .in('repo_id', publicIds);

          if (!cancelled) {
            const counts: Record<string, number> = {};
            for (const c of (commitsData ?? []) as { repo_id: string }[]) {
              if (!c?.repo_id) continue;
              counts[c.repo_id] = (counts[c.repo_id] ?? 0) + 1;
            }
            setCommitCounts(counts);
          }
        } else {
          setCommitCounts({});
        }
      } catch {
        if (!cancelled) {
          setNotFound(true);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cleanUsername]);

  const filteredRepos = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return repositories;
    return repositories.filter((repo) =>
      `${repo.name} ${repo.description ?? ''}`.toLowerCase().includes(q),
    );
  }, [repositories, query]);

  if (!loading && notFound) {
    return <NotFoundPage />;
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      {/* ── Top Navbar ── */}
      <header className="sticky top-0 z-40 border-b border-border/50 bg-background/95 backdrop-blur-lg shadow-sm dark:border-white/10 dark:bg-black/25">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-2 px-3 sm:gap-4 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0 shrink-0">
            <Link
              to="/"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-sm no-underline"
              title="AP-Cloud"
            >
              <Cloud className="h-4 w-4" />
            </Link>
            <div className="flex flex-col min-w-0 leading-tight">
              <Link
                to="/"
                className="text-sm sm:text-base font-bold tracking-tight text-foreground no-underline whitespace-nowrap leading-tight"
              >
                AP-Cloud
              </Link>
              <DeviceTokenBadge compact className="mt-0.5" />
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0 min-w-0">
            <ThemeSwitcher />
            <Button variant="outline" size="sm" asChild className="h-8 gap-1.5 rounded-full px-3 text-xs shrink-0 whitespace-nowrap">
              <Link to="/">
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">Dashboard</span>
              </Link>
            </Button>
          </div>
        </div>
      </header>

      {/* ── Main Content ── */}
      <main className="flex-1 px-3.5 py-6 sm:px-6 sm:py-8">
        <div className="mx-auto max-w-6xl">
          {loading ? (
            <div className="flex flex-col items-center gap-3 py-24 text-muted-foreground">
              <span className="spinner" style={{ width: 32, height: 32 }} />
              <span className="text-sm">Loading profile...</span>
            </div>
          ) : profile ? (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[280px_1fr] items-start">
              {/* Left Sidebar: Public Profile Card */}
              <aside className="rounded-2xl border border-border/70 bg-card p-5 sm:p-6 shadow-sm space-y-4">
                <div className="flex items-center gap-3.5 lg:flex-col lg:items-start">
                  <div className="flex h-14 w-14 lg:h-20 lg:w-20 shrink-0 overflow-hidden items-center justify-center rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-md">
                    {profile.avatar_url ? (
                      <img
                        src={profile.avatar_url}
                        alt={profile.display_name || profile.username}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <User className="h-7 w-7 lg:h-9 lg:w-9" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <h1 className="text-lg sm:text-xl font-bold tracking-tight text-foreground truncate">
                      {profile.display_name || profile.username}
                    </h1>
                    <p className="text-xs sm:text-sm font-mono text-muted-foreground truncate">
                      @{profile.username}
                    </p>
                  </div>
                </div>

                <div className="space-y-2 border-t border-border/50 pt-4 text-xs text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <FolderGit2 className="h-3.5 w-3.5 text-blue-500 shrink-0" />
                    <span>
                      {repositories.length} public {repositories.length === 1 ? 'repository' : 'repositories'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Calendar className="h-3.5 w-3.5 shrink-0" />
                    <span>Joined {new Date(profile.created_at).toLocaleDateString()}</span>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  {userId && userId === profile.id && (
                    <Button variant="default" size="sm" asChild className="w-full gap-1.5 text-xs">
                      <Link to="/settings/account">
                        <User className="h-3.5 w-3.5" />
                        <span>Edit Profile &amp; Security</span>
                      </Link>
                    </Button>
                  )}
                  <Button variant="outline" size="sm" asChild className="w-full gap-1.5 text-xs">
                    <Link to="/releases">
                      <Package className="h-3.5 w-3.5" />
                      <span>All Public Releases</span>
                    </Link>
                  </Button>
                </div>
              </aside>

              {/* Right Column: Public Repositories List (Read-Only) */}
              <section className="space-y-4 min-w-0">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base sm:text-lg font-bold tracking-tight">
                      Public Repositories
                    </h2>
                    <Badge variant="outline" className="text-[11px] font-mono">
                      {filteredRepos.length}
                    </Badge>
                  </div>

                  <label className="flex w-full sm:w-64 items-center gap-2 rounded-xl border border-border/70 bg-card px-3 py-2 text-sm focus-within:border-blue-500/60 focus-within:ring-2 focus-within:ring-blue-500/20">
                    <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <input
                      type="text"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Find a public repository..."
                      className="w-full bg-transparent text-xs sm:text-sm outline-none placeholder:text-muted-foreground"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </label>
                </div>

                {filteredRepos.length === 0 ? (
                  <Card className="border-dashed">
                    <CardContent className="flex flex-col items-center justify-center gap-2 py-16 text-center">
                      <FolderGit2 className="h-9 w-9 text-muted-foreground/40" />
                      <p className="text-sm font-semibold text-foreground">
                        No public repositories
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {query
                          ? 'No public repositories match your search.'
                          : `@${profile.username} hasn't published any public repositories yet.`}
                      </p>
                    </CardContent>
                  </Card>
                ) : (
                  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                    {filteredRepos.map((repo) => {
                      const commitsTotal = commitCounts[repo.id] ?? 0;
                      const isSync = (repo.repo_type ?? 'project') === 'sync';

                      return (
                        <Card
                          key={repo.id}
                          className="group transition-all hover:border-blue-500/40 hover:shadow-md"
                        >
                          <CardContent className="flex h-full flex-col justify-between gap-4 p-4 sm:p-5">
                            <div className="space-y-2 min-w-0">
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                  <Link
                                    to={`/repo/${encodeURIComponent(profile.username)}/${repo.name}`}
                                    state={{
                                      from: 'profile',
                                      backTo: `/u/${encodeURIComponent(profile.username)}`,
                                    }}
                                    className="text-base font-bold text-blue-600 dark:text-blue-400 hover:underline truncate"
                                  >
                                    {repo.name}
                                  </Link>
                                  <Badge variant="outline" className="gap-1 text-[10px] uppercase shrink-0">
                                    <Globe className="h-2.5 w-2.5" />
                                    public
                                  </Badge>
                                </div>

                                <span
                                  className={cn(
                                    'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-semibold shrink-0',
                                    isSync
                                      ? 'border-purple-500/30 bg-purple-500/10 text-purple-600 dark:text-purple-400'
                                      : 'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400',
                                  )}
                                >
                                  {isSync ? <HardDrive className="h-3 w-3" /> : <Code2 className="h-3 w-3" />}
                                  {isSync ? 'Data Sync' : 'Project'}
                                </span>
                              </div>

                              {repo.description ? (
                                <p className="text-xs sm:text-sm text-muted-foreground line-clamp-2">
                                  {repo.description}
                                </p>
                              ) : (
                                <p className="text-xs italic text-muted-foreground/60">
                                  No description provided
                                </p>
                              )}
                            </div>

                            <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-3 text-xs text-muted-foreground">
                              <div className="flex items-center gap-3 min-w-0">
                                <span className="font-mono text-[11px]">
                                  {commitsTotal} {commitsTotal === 1 ? 'commit' : 'commits'}
                                </span>
                                <span className="truncate text-[11px]">
                                  Updated {new Date(repo.updated_at || repo.created_at).toLocaleDateString()}
                                </span>
                              </div>

                              <Button variant="outline" size="sm" asChild className="h-7 gap-1 px-2.5 text-xs shrink-0">
                                <Link
                                  to={`/repo/${encodeURIComponent(profile.username)}/${repo.name}`}
                                  state={{
                                    from: 'profile',
                                    backTo: `/u/${encodeURIComponent(profile.username)}`,
                                  }}
                                >
                                  <span>Open</span>
                                  <ArrowUpRight className="h-3 w-3" />
                                </Link>
                              </Button>
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
};

export default UserProfilePage;

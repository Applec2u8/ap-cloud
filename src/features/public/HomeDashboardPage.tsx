import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { supabase, type RepoType, type Repository } from '@/supabaseClient';
import { useAdmin } from '@/hooks/useAdmin';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import DeviceTokenBadge from '@/components/common/DeviceTokenBadge';
import { AuthModal } from '@/features/admin/components/AuthGate';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Alert } from '@/components/ui/alert';
import { cn, maskEmail } from '@/lib/utils';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  AtSign,
  CheckCircle2,
  Cloud,
  Code2,
  Database,
  FolderGit2,
  Globe,
  HardDrive,
  Link2,
  Loader2,
  Lock,
  LogIn,
  LogOut,
  Package,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';

type VisibilityFilter = 'all' | 'public' | 'private';
type CategoryFilter = 'all' | RepoType;

const HomeDashboardPage: React.FC = () => {
  const navigate = useNavigate();
  const { userId, userEmail, loadingAdmin, isSiteAdmin } = useAdmin();
  const isAuthenticated = Boolean(userId);

  const [myUsername, setMyUsername] = useState<string | null>(null);
  const [myAvatarUrl, setMyAvatarUrl] = useState<string | null>(null);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [commitCounts, setCommitCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);

  const [query, setQuery] = useState('');
  const [visFilter, setVisFilter] = useState<VisibilityFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');

  // Guest profile lookup input
  const [profileLookup, setProfileLookup] = useState('');

  // Action-based Auth Modal state
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authHint, setAuthHint] = useState<string | undefined>(undefined);
  const pendingActionRef = useRef<(() => void) | null>(null);

  // Create Repository Modal state (for authenticated users)
  const [createOpen, setCreateOpen] = useState(false);
  const [repoName, setRepoName] = useState('');
  const [repoDesc, setRepoDesc] = useState('');
  const [repoVisibility, setRepoVisibility] = useState<'public' | 'private'>('public');
  const [repoType, setRepoType] = useState<RepoType>('project');
  const [creating, setCreating] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [alert, setAlert] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const showAlert = (type: 'success' | 'error', msg: string) => {
    setAlert({ type, msg });
    window.setTimeout(() => setAlert(null), 5000);
  };

  const fetchOwnerDashboard = useCallback(async () => {
    if (!userId) {
      setRepositories([]);
      setCommitCounts({});
      setMyUsername(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const [reposRes, profileRes] = await Promise.all([
        supabase
          .from('repositories')
          .select('*')
          .eq('owner_id', userId)
          .order('updated_at', { ascending: false }),
        supabase
          .from('profiles')
          .select('username, avatar_url')
          .eq('id', userId)
          .maybeSingle(),
      ]);

      const ownRepos = !reposRes.error && reposRes.data
        ? (reposRes.data as Repository[]).filter((r) => r.owner_id === userId)
        : [];

      setRepositories(ownRepos);
      const profRow = profileRes.data as { username?: string | null; avatar_url?: string | null } | null;
      setMyUsername(profRow?.username ?? null);
      setMyAvatarUrl(profRow?.avatar_url ?? null);

      const ownIds = ownRepos.map((r) => r.id);
      if (ownIds.length > 0) {
        const { data: commitsData } = await supabase
          .from('commits')
          .select('repo_id')
          .in('repo_id', ownIds);

        const counts: Record<string, number> = {};
        for (const c of (commitsData ?? []) as { repo_id: string }[]) {
          if (!c?.repo_id) continue;
          counts[c.repo_id] = (counts[c.repo_id] ?? 0) + 1;
        }
        setCommitCounts(counts);
      } else {
        setCommitCounts({});
      }
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    document.title = 'Repository Dashboard — AP-Cloud';
    if (!loadingAdmin) {
      void fetchOwnerDashboard();
    }
  }, [loadingAdmin, fetchOwnerDashboard]);

  const requireAuthAction = (hint: string, action: () => void) => {
    if (isAuthenticated) {
      action();
      return;
    }
    pendingActionRef.current = action;
    setAuthHint(hint);
    setAuthModalOpen(true);
  };

  const handleAuthSuccess = () => {
    const queued = pendingActionRef.current;
    pendingActionRef.current = null;
    setAuthHint(undefined);
    void fetchOwnerDashboard();
    if (queued) queued();
  };

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await supabase.auth.signOut();
      setRepositories([]);
      setCommitCounts({});
      setMyUsername(null);
      setVisFilter('all');
    } finally {
      setSigningOut(false);
    }
  };

  const handleProfileLookupSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = profileLookup.trim().replace(/^@+/, '');
    if (!cleaned) return;
    navigate(`/u/${encodeURIComponent(cleaned)}`);
  };

  const trimmedName = repoName.trim();
  const isNameValid = /^[a-zA-Z0-9_.-]+$/.test(trimmedName);
  const nameHasSpace = repoName.includes(' ');

  const handleCreateRepository = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated || !userId) {
      requireAuthAction('Sign in to create a repository', () => setCreateOpen(true));
      return;
    }
    if (!trimmedName) {
      showAlert('error', 'Repository name is required.');
      return;
    }
    if (!isNameValid) {
      showAlert('error', 'Only letters, numbers, hyphens, underscores, and dots are allowed.');
      return;
    }

    setCreating(true);
    try {
      const { error } = await supabase.from('repositories').insert({
        name: trimmedName,
        description: repoDesc.trim() || null,
        visibility: repoVisibility,
        repo_type: repoType,
        owner_id: userId,
      });

      if (error) throw error;

      showAlert('success', `Repository "${trimmedName}" created.`);
      setRepoName('');
      setRepoDesc('');
      setRepoVisibility('public');
      setRepoType('project');
      setCreateOpen(false);
      await fetchOwnerDashboard();
    } catch (err: unknown) {
      showAlert('error', err instanceof Error ? err.message : 'Failed to create repository.');
    } finally {
      setCreating(false);
    }
  };

  const filteredRepos = useMemo(() => {
    const q = query.trim().toLowerCase();
    return repositories.filter((repo) => {
      if (visFilter === 'public' && repo.visibility !== 'public') return false;
      if (visFilter === 'private' && repo.visibility !== 'private') return false;
      if (categoryFilter !== 'all' && (repo.repo_type ?? 'project') !== categoryFilter) return false;
      if (!q) return true;
      return `${repo.name} ${repo.description ?? ''}`.toLowerCase().includes(q);
    });
  }, [repositories, visFilter, categoryFilter, query]);

  const publicCount = useMemo(
    () => repositories.filter((r) => r.visibility === 'public').length,
    [repositories],
  );
  const privateCount = useMemo(
    () => repositories.filter((r) => r.visibility === 'private').length,
    [repositories],
  );

  return (
    <div className="flex min-h-screen flex-col overflow-x-clip bg-background text-foreground">
      {/* ── Top Navbar ── */}
      <header className="sticky top-0 z-40 border-b border-border/50 bg-background/95 backdrop-blur-lg shadow-sm dark:border-white/10 dark:bg-black/25">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <div className="flex shrink-0 items-center gap-2.5 min-w-0">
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

            <nav className="hidden lg:flex items-center gap-1 ml-2 min-w-0">
              <Link
                to="/"
                className="flex items-center gap-1.5 rounded-lg bg-muted px-2.5 py-1.5 text-xs font-semibold text-foreground no-underline whitespace-nowrap shrink-0"
              >
                <FolderGit2 className="h-3.5 w-3.5 text-blue-500 shrink-0" />
                <span>Dashboard</span>
              </Link>
              <Link
                to="/releases"
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground no-underline transition-colors whitespace-nowrap shrink-0"
              >
                <Package className="h-3.5 w-3.5 shrink-0" />
                <span>All Releases</span>
              </Link>
              {isAuthenticated && myUsername && (
                <Link
                  to={`/u/${encodeURIComponent(myUsername)}`}
                  className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground no-underline transition-colors whitespace-nowrap shrink-0"
                >
                  <UserCheck className="h-3.5 w-3.5 shrink-0" />
                  <span>Public Profile</span>
                </Link>
              )}
              {isSiteAdmin && (
                <button
                  type="button"
                  onClick={() => navigate('/cloud-admin')}
                  className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors whitespace-nowrap shrink-0"
                >
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                  <span>Workspace</span>
                </button>
              )}
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0 min-w-0">
            <ThemeSwitcher />

            {isAuthenticated ? (
              <>
                <Link
                  to="/settings/account"
                  title="Account & Security Settings"
                  className="hidden xl:flex items-center gap-2 rounded-full border border-border/60 bg-muted/40 pl-1.5 pr-2.5 py-1 hover:bg-muted transition-colors no-underline max-w-[180px] min-w-0"
                >
                  {myAvatarUrl ? (
                    <img
                      src={myAvatarUrl}
                      alt={myUsername || 'Avatar'}
                      className="h-6 w-6 rounded-full object-cover shrink-0"
                    />
                  ) : (
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[10px] font-bold text-white">
                      {(myUsername?.[0] || 'U').toUpperCase()}
                    </span>
                  )}
                  <div className="flex flex-col items-start justify-center leading-tight min-w-0">
                    <span className="w-full truncate text-xs font-semibold text-foreground">
                      {myUsername ? `@${myUsername}` : 'Account'}
                    </span>
                    {userEmail && (
                      <span className="w-full truncate text-[10px] font-mono text-muted-foreground">
                        {maskEmail(userEmail)}
                      </span>
                    )}
                  </div>
                </Link>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  asChild
                  className="xl:hidden h-8 w-8 rounded-full p-0 shrink-0"
                  title="Account Settings"
                >
                  <Link to="/settings/account">
                    <Settings className="h-4 w-4" />
                  </Link>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={signingOut}
                  onClick={() => void handleSignOut()}
                  className="h-8 gap-1.5 rounded-full px-2.5 sm:px-3 text-xs shrink-0 whitespace-nowrap"
                >
                  {signingOut ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  ) : (
                    <LogOut className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="hidden sm:inline">
                    {signingOut ? 'Signing Out...' : 'Sign Out'}
                  </span>
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  pendingActionRef.current = null;
                  setAuthHint('Sign in or create an account to access your repositories');
                  setAuthModalOpen(true);
                }}
                className="h-8 gap-1.5 rounded-full px-3 sm:px-3.5 text-xs shrink-0 whitespace-nowrap"
              >
                <LogIn className="h-3.5 w-3.5 shrink-0" />
                <span>Sign In</span>
              </Button>
            )}
          </div>
        </div>

        {/* Mobile & Tablet/iPad sub-nav */}
        <div className="mx-auto flex w-full max-w-6xl lg:hidden items-center gap-1.5 border-t border-border/40 px-4 sm:px-6 py-1.5 overflow-x-auto no-scrollbar">
          <Link
            to="/"
            className="flex items-center gap-1.5 rounded-md bg-muted px-2.5 py-1 text-xs font-semibold text-foreground no-underline shrink-0 whitespace-nowrap"
          >
            <FolderGit2 className="h-3.5 w-3.5 text-blue-500 shrink-0" />
            <span>Dashboard</span>
          </Link>
          <Link
            to="/releases"
            className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground no-underline shrink-0 whitespace-nowrap"
          >
            <Package className="h-3.5 w-3.5 shrink-0" />
            <span>All Releases</span>
          </Link>
          {isAuthenticated && myUsername && (
            <Link
              to={`/u/${encodeURIComponent(myUsername)}`}
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground no-underline shrink-0 whitespace-nowrap"
            >
              <UserCheck className="h-3.5 w-3.5 shrink-0" />
              <span>Public Profile</span>
            </Link>
          )}
          {isSiteAdmin && (
            <button
              type="button"
              onClick={() => navigate('/cloud-admin')}
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground shrink-0 whitespace-nowrap"
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span>Workspace</span>
            </button>
          )}
        </div>
      </header>

      {/* ── Main Content ── */}
      <main className="flex-1 py-6 sm:py-8">
        <div className="mx-auto w-full max-w-6xl px-4 sm:px-6 space-y-6">
          {alert && (
            <Alert
              variant={alert.type === 'success' ? 'success' : 'error'}
              className="fixed bottom-6 right-6 z-[1000] w-[min(390px,calc(100vw-32px))] shadow-xl"
            >
              {alert.type === 'success'
                ? <CheckCircle2 className="h-4 w-4 shrink-0" />
                : <AlertTriangle className="h-4 w-4 shrink-0" />}
              <span>{alert.msg}</span>
            </Alert>
          )}

          {loadingAdmin ? (
            <div className="flex flex-col items-center gap-3 py-24 text-muted-foreground">
              <span className="spinner" style={{ width: 32, height: 32 }} />
              <span className="text-sm">Loading workspace...</span>
            </div>
          ) : !isAuthenticated ? (
            /* ── Guest Landing / Workspace Overview (Does NOT leak other users' repos) ── */
            <div className="space-y-8 py-4 sm:py-8">
              <section className="relative overflow-hidden rounded-3xl border border-border/70 bg-gradient-to-br from-blue-500/[0.07] via-card to-indigo-500/[0.07] p-6 sm:p-10 shadow-sm">
                <div className="max-w-2xl space-y-4">
                  <Badge variant="outline" className="gap-1.5 border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400">
                    <Cloud className="h-3 w-3" />
                    <span>AP-Cloud Multi-User Workspace</span>
                  </Badge>
                  <h1 className="text-2xl sm:text-4xl font-bold tracking-tight text-foreground">
                    Your personal cloud for code, releases &amp; hybrid storage.
                  </h1>
                  <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
                    Sign in to access your own private and public repositories, or open a creator&apos;s public profile link directly.
                  </p>

                  <div className="flex flex-wrap items-center gap-2.5 pt-2">
                    <Button
                      type="button"
                      onClick={() => {
                        pendingActionRef.current = null;
                        setAuthHint('Sign in or create an account to open your Repository Dashboard');
                        setAuthModalOpen(true);
                      }}
                      className="gap-2 rounded-full px-5"
                    >
                      <LogIn className="h-4 w-4" />
                      <span>Sign In / Register</span>
                    </Button>
                    <Button variant="outline" asChild className="gap-2 rounded-full px-5">
                      <Link to="/releases">
                        <Package className="h-4 w-4" />
                        <span>Browse All Releases</span>
                      </Link>
                    </Button>
                  </div>
                </div>
              </section>

              {/* Open a user's public profile by handle */}
              <Card className="border-border/70">
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <AtSign className="h-4 w-4 text-blue-500" />
                    <span>Open a Public User Profile</span>
                  </CardTitle>
                  <CardDescription className="text-xs">
                    Enter a username to view their public repositories (e.g. <code className="font-mono">/u/username</code> or <code className="font-mono">/@username</code>).
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <form onSubmit={handleProfileLookupSubmit} className="flex flex-col sm:flex-row gap-2.5">
                    <div className="relative flex-1">
                      <AtSign className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        type="text"
                        value={profileLookup}
                        onChange={(e) => setProfileLookup(e.target.value)}
                        placeholder="username"
                        className="pl-9 font-mono text-sm"
                      />
                    </div>
                    <Button type="submit" variant="secondary" disabled={!profileLookup.trim()} className="gap-1.5 shrink-0">
                      <span>View Profile</span>
                      <ArrowRight className="h-4 w-4" />
                    </Button>
                  </form>
                </CardContent>
              </Card>

              {/* Feature highlights */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <Card className="border-border/60 bg-card/60">
                  <CardContent className="p-5 space-y-2">
                    <Lock className="h-5 w-5 text-blue-500" />
                    <h2 className="text-sm font-semibold">Strict Account Isolation</h2>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Every user owns their own repositories, storage routing, and private commits protected by Row-Level Security.
                    </p>
                  </CardContent>
                </Card>
                <Card className="border-border/60 bg-card/60">
                  <CardContent className="p-5 space-y-2">
                    <HardDrive className="h-5 w-5 text-emerald-500" />
                    <h2 className="text-sm font-semibold">Hybrid Storage Engine</h2>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Seamlessly route commits and releases between Supabase Storage and MEGA with automatic direct-link support.
                    </p>
                  </CardContent>
                </Card>
                <Card className="border-border/60 bg-card/60">
                  <CardContent className="p-5 space-y-2">
                    <Link2 className="h-5 w-5 text-indigo-500" />
                    <h2 className="text-sm font-semibold">Direct Sync &amp; Releases</h2>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Token-scoped direct upload/download endpoints and versioned release links ready for external apps.
                    </p>
                  </CardContent>
                </Card>
              </div>
            </div>
          ) : (
            /* ── Authenticated Owner-Only Repository Dashboard ── */
            <>
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
                      My Repositories
                    </h1>
                    <Badge variant="outline" className="text-[11px] font-mono">
                      {repositories.length}
                    </Badge>
                    {myUsername && (
                      <Link
                        to={`/u/${encodeURIComponent(myUsername)}`}
                        className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/50 px-2.5 py-0.5 text-[11px] font-mono text-muted-foreground hover:text-foreground no-underline transition-colors"
                      >
                        <span>@{myUsername}</span>
                        <ArrowUpRight className="h-3 w-3" />
                      </Link>
                    )}
                  </div>
                  <p className="mt-1 text-xs sm:text-sm text-muted-foreground">
                    Showing only repositories owned by{' '}
                    <span className="font-medium text-foreground">
                      {myUsername ? `@${myUsername}` : 'your account'}
                    </span>
                    {userEmail ? ` (${maskEmail(userEmail)})` : ''}.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {isSiteAdmin && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => navigate('/cloud-admin')}
                      className="gap-1.5"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      <span>Upload / Manage</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setCreateOpen(true)}
                    className="gap-1.5"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>New Repository</span>
                  </Button>
                </div>
              </div>

              {/* Search & Filter Bar */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setVisFilter('all')}
                    className={cn(
                      'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                      visFilter === 'all'
                        ? 'border-blue-500/40 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                        : 'border-border/60 bg-card text-muted-foreground hover:text-foreground',
                    )}
                  >
                    All ({repositories.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisFilter('public')}
                    className={cn(
                      'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                      visFilter === 'public'
                        ? 'border-blue-500/40 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                        : 'border-border/60 bg-card text-muted-foreground hover:text-foreground',
                    )}
                  >
                    Public ({publicCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisFilter('private')}
                    className={cn(
                      'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                      visFilter === 'private'
                        ? 'border-blue-500/40 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                        : 'border-border/60 bg-card text-muted-foreground hover:text-foreground',
                    )}
                  >
                    Private ({privateCount})
                  </button>

                  <span className="mx-1 hidden sm:inline text-border">|</span>

                  {(['all', 'project', 'sync'] as CategoryFilter[]).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategoryFilter(cat)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors',
                        categoryFilter === cat
                          ? 'border-foreground/25 bg-muted text-foreground'
                          : 'border-border/60 bg-card text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {cat === 'project' && <Code2 className="h-3 w-3 text-blue-500" />}
                      {cat === 'sync' && <HardDrive className="h-3 w-3 text-purple-500" />}
                      {cat === 'all' ? 'All Types' : cat === 'project' ? 'Project' : 'Data Sync'}
                    </button>
                  ))}
                </div>

                <label className="flex w-full sm:w-72 items-center gap-2 rounded-xl border border-border/70 bg-card px-3 py-2 text-sm focus-within:border-blue-500/60 focus-within:ring-2 focus-within:ring-blue-500/20">
                  <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search your repositories..."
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

              {/* Repository Grid */}
              {loading ? (
                <div className="flex flex-col items-center gap-3 py-20 text-muted-foreground">
                  <span className="spinner" style={{ width: 32, height: 32 }} />
                  <span className="text-sm">Loading your repositories...</span>
                </div>
              ) : filteredRepos.length === 0 ? (
                <Card className="border-dashed">
                  <CardContent className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                    <Database className="h-10 w-10 text-muted-foreground/40" />
                    <div>
                      <p className="font-semibold text-foreground">No repositories found</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {query
                          ? 'Try adjusting your search or filters.'
                          : 'Create your first repository to start hosting files and releases.'}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => setCreateOpen(true)}
                      className="mt-1 gap-1.5"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      New Repository
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                  {filteredRepos.map((repo) => {
                    const commitsTotal = commitCounts[repo.id] ?? 0;
                    const isSync = (repo.repo_type ?? 'project') === 'sync';
                    const ownerSlug = myUsername || 'ap-cloud';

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
                                  to={`/repo/${encodeURIComponent(ownerSlug)}/${repo.name}`}
                                  state={{ from: 'dashboard', backTo: '/' }}
                                  className="text-base font-bold text-blue-600 dark:text-blue-400 hover:underline truncate"
                                >
                                  {repo.name}
                                </Link>
                                <Badge
                                  variant={repo.visibility === 'public' ? 'outline' : 'purple'}
                                  className="gap-1 text-[10px] uppercase shrink-0"
                                >
                                  {repo.visibility === 'public' ? (
                                    <Globe className="h-2.5 w-2.5" />
                                  ) : (
                                    <Lock className="h-2.5 w-2.5" />
                                  )}
                                  {repo.visibility}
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

                            <div className="flex items-center gap-1.5 shrink-0">
                              <Button variant="ghost" size="sm" asChild className="h-7 px-2 text-xs">
                                <Link
                                  to={`/repo/${encodeURIComponent(ownerSlug)}/${repo.name}/settings`}
                                  state={{ from: 'dashboard', backTo: '/' }}
                                  title="Settings"
                                >
                                  <Settings className="h-3.5 w-3.5" />
                                </Link>
                              </Button>

                              <Button variant="outline" size="sm" asChild className="h-7 gap-1 px-2.5 text-xs">
                                <Link
                                  to={`/repo/${encodeURIComponent(ownerSlug)}/${repo.name}`}
                                  state={{ from: 'dashboard', backTo: '/' }}
                                >
                                  <span>Open</span>
                                  <ArrowUpRight className="h-3 w-3" />
                                </Link>
                              </Button>
                            </div>
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </main>

      {/* ── Create Repository Modal (authenticated) ── */}
      {createOpen && (
        <div
          className="ap-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 dark:bg-black/70 backdrop-blur-sm p-4"
          onClick={() => !creating && setCreateOpen(false)}
        >
          <Card
            className="ap-modal-in ap-modal-surface w-full max-w-md border-border shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <CardHeader className="flex flex-row items-start justify-between gap-2 pb-3">
              <div>
                <CardTitle className="text-lg">Create New Repository</CardTitle>
                <CardDescription className="text-xs mt-1">
                  Owned by {myUsername ? `@${myUsername}` : 'your account'}
                  {userEmail ? ` (${maskEmail(userEmail)})` : ''}
                </CardDescription>
              </div>
              <button
                type="button"
                disabled={creating}
                onClick={() => setCreateOpen(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleCreateRepository} className="flex flex-col gap-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="dash-repo-name">
                    Repository Name <span className="text-red-500">*</span>
                  </Label>
                  <Input
                    id="dash-repo-name"
                    placeholder="e.g. my-app-cloud"
                    value={repoName}
                    onChange={(e) => setRepoName(e.target.value)}
                    disabled={creating}
                    autoFocus
                    className={cn(
                      'font-mono',
                      (nameHasSpace || (repoName && !isNameValid)) &&
                        'border-red-500/60 focus-visible:ring-red-500/40',
                    )}
                  />
                  {nameHasSpace && (
                    <p className="text-xs text-red-500">
                      Spaces are not allowed. Use hyphens (-) or underscores (_).
                    </p>
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="dash-repo-desc">Description</Label>
                  <Textarea
                    id="dash-repo-desc"
                    placeholder="Brief description of this repository"
                    value={repoDesc}
                    onChange={(e) => setRepoDesc(e.target.value)}
                    disabled={creating}
                    rows={2}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5">
                    <Label className="text-xs">Visibility</Label>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => setRepoVisibility('public')}
                        className={cn(
                          'inline-flex items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-all',
                          repoVisibility === 'public'
                            ? 'border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 shadow-sm'
                            : 'border-border bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground',
                        )}
                      >
                        <Globe className="h-3 w-3 shrink-0" />
                        <span>Public</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setRepoVisibility('private')}
                        className={cn(
                          'inline-flex items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-all',
                          repoVisibility === 'private'
                            ? 'border-amber-500 bg-amber-500/15 text-amber-700 dark:text-amber-300 shadow-sm'
                            : 'border-border bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground',
                        )}
                      >
                        <Lock className="h-3 w-3 shrink-0" />
                        <span>Private</span>
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <Label className="text-xs">Category</Label>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => setRepoType('project')}
                        className={cn(
                          'inline-flex items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-all',
                          repoType === 'project'
                            ? 'border-blue-500 bg-blue-500/15 text-blue-700 dark:text-blue-300 shadow-sm'
                            : 'border-border bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground',
                        )}
                      >
                        <Code2 className="h-3 w-3 shrink-0" />
                        <span>Project</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setRepoType('sync')}
                        className={cn(
                          'inline-flex items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-all',
                          repoType === 'sync'
                            ? 'border-purple-500 bg-purple-500/15 text-purple-700 dark:text-purple-300 shadow-sm'
                            : 'border-border bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground',
                        )}
                      >
                        <HardDrive className="h-3 w-3 shrink-0" />
                        <span>Sync</span>
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={creating}
                    onClick={() => setCreateOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={creating || !trimmedName || !isNameValid}
                    className="gap-1.5"
                  >
                    {creating ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Creating...</span>
                      </>
                    ) : (
                      <span>Create Repository</span>
                    )}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ── Action-based Auth Modal ── */}
      <AuthModal
        open={authModalOpen}
        onClose={() => {
          setAuthModalOpen(false);
          pendingActionRef.current = null;
        }}
        onSuccess={handleAuthSuccess}
        actionHint={authHint}
      />
    </div>
  );
};

export default HomeDashboardPage;

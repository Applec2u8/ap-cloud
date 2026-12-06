import React, { useState, useCallback, useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { supabase, supabaseUrl } from '@/supabaseClient';
import type { Release } from '@/supabaseClient';
import type { Session } from '@supabase/supabase-js';
import DropZone from '@/features/upload/components/DropZone';
import ProgressBar from '@/features/upload/components/ProgressBar';
import ReleaseCard from '@/features/releases/components/ReleaseCard';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import RepositoriesTab from '@/features/admin/components/RepositoriesTab';
import AnalyticsTab from '@/features/admin/components/AnalyticsTab';
import DatabaseTab from '@/features/admin/components/DatabaseTab';
import NotFoundPage from '@/features/public/NotFoundPage';
import { checkAdminAccess, ensureDeviceTokenRegistered } from '@/lib/deviceToken';
import { deleteReleaseStorageSafely } from '@/lib/storageCleanup';
import { resolveUploadProvider } from '@/lib/storageRouting';
import {
  deleteDriveFiles,
  initDriveReleaseUpload,
  uploadBytesToDriveSession,
} from '@/lib/gdriveClient';
import { deleteMegaNodes, uploadReleaseToMega } from '@/lib/megaClient';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { CloudUpload, Package, LogOut, ShieldCheck, AlertTriangle, CheckCircle2, Plus, ChevronDown, Search, Check, Mail, Lock } from 'lucide-react';
import { cn } from '@/lib/utils';

// ─── Theme detector helper ─────────────────────────────────────────────────────
const getActiveTheme = (): 'light' | 'dark' | 'liquid-glass' => {
  const root = document.documentElement;
  if (root.getAttribute('data-theme') === 'liquid-glass') return 'liquid-glass';
  if (root.classList.contains('dark')) return 'dark';
  return 'light';
};

// ─── Searchable Repo Select ────────────────────────────────────────────────────
interface SearchableRepoSelectProps {
  repos: { id: string; name: string }[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}

const SearchableRepoSelect: React.FC<SearchableRepoSelectProps> = ({ repos, value, onChange, disabled }) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [theme, setTheme] = useState(getActiveTheme);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Track theme changes
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(getActiveTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    return () => observer.disconnect();
  }, []);

  // Close on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setSearch('');
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Focus search when opened
  useEffect(() => {
    if (open) setTimeout(() => searchRef.current?.focus(), 50);
  }, [open]);

  const selected = repos.find((r) => r.id === value);
  const filtered = repos.filter((r) => r.name.toLowerCase().includes(search.toLowerCase()));

  const isLiquid = theme === 'liquid-glass';
  const isDark = theme === 'dark';

  const triggerCls = cn(
    'flex w-full items-center justify-between rounded-md border px-3 py-2 text-sm transition-all cursor-pointer focus:outline-none',
    disabled && 'opacity-50 pointer-events-none',
    isLiquid
      ? 'border-white/20 bg-white/10 text-white hover:bg-white/15 focus:ring-2 focus:ring-white/30'
      : isDark
        ? 'border-white/10 bg-black/20 text-white hover:bg-white/5 focus:ring-2 focus:ring-white/20'
        : 'border-input bg-background text-foreground hover:bg-accent focus:ring-2 focus:ring-ring'
  );

  const dropdownCls = cn(
    'absolute z-50 mt-1 w-full rounded-md border shadow-xl overflow-hidden',
    isLiquid
      ? 'border-white/20 bg-[#0f1a35]/95 backdrop-blur-xl'
      : isDark
        ? 'border-white/10 bg-[#0d1117] backdrop-blur-sm'
        : 'border-border bg-popover'
  );

  const searchCls = cn(
    'flex items-center gap-2 border-b px-3 py-2',
    isLiquid ? 'border-white/10' : isDark ? 'border-white/10' : 'border-border'
  );

  const searchInputCls = cn(
    'flex-1 bg-transparent text-sm outline-none placeholder:text-sm',
    isLiquid
      ? 'text-white placeholder:text-white/40'
      : isDark
        ? 'text-white placeholder:text-white/40'
        : 'text-foreground placeholder:text-muted-foreground'
  );

  const optionCls = (active: boolean) => cn(
    'flex items-center gap-2 px-3 py-2 text-sm cursor-pointer transition-colors select-none',
    active
      ? isLiquid
        ? 'bg-white/20 text-white'
        : isDark
          ? 'bg-white/10 text-white'
          : 'bg-accent text-accent-foreground'
      : isLiquid
        ? 'text-white/80 hover:bg-white/10'
        : isDark
          ? 'text-white/80 hover:bg-white/5'
          : 'text-foreground hover:bg-accent'
  );

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        id="repo-select"
        className={triggerCls}
        onClick={() => !disabled && setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className={cn('truncate', !selected && (isLiquid || isDark ? 'text-white/40' : 'text-muted-foreground'))}>
          {selected ? selected.name : '— Select a repository —'}
        </span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 transition-transform duration-200', open && 'rotate-180',
          isLiquid || isDark ? 'text-white/50' : 'text-muted-foreground')} />
      </button>

      {open && (
        <div className={dropdownCls}>
          {/* Search */}
          <div className={searchCls}>
            <Search className={cn('h-3.5 w-3.5 shrink-0', isLiquid || isDark ? 'text-white/40' : 'text-muted-foreground')} />
            <input
              ref={searchRef}
              type="text"
              className={searchInputCls}
              placeholder="Search repositories..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          {/* Options */}
          <div className="max-h-48 overflow-y-auto" role="listbox">
            {/* Empty placeholder option */}
            <div
              className={optionCls(!value)}
              role="option"
              aria-selected={!value}
              onClick={() => { onChange(''); setOpen(false); setSearch(''); }}
            >
              <span className={cn('flex-1 italic', isLiquid || isDark ? 'text-white/40' : 'text-muted-foreground')}>
                — Select a repository —
              </span>
              {!value && <Check className="h-3.5 w-3.5 shrink-0" />}
            </div>

            {filtered.length === 0 ? (
              <div className={cn('px-3 py-4 text-center text-sm', isLiquid || isDark ? 'text-white/40' : 'text-muted-foreground')}>
                No repositories match
              </div>
            ) : (
              filtered.map((r) => (
                <div
                  key={r.id}
                  className={optionCls(r.id === value)}
                  role="option"
                  aria-selected={r.id === value}
                  onClick={() => { onChange(r.id); setOpen(false); setSearch(''); }}
                >
                  <span className="flex-1 truncate">{r.name}</span>
                  {r.id === value && <Check className="h-3.5 w-3.5 shrink-0" />}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// ─── Auth Gate ────────────────────────────────────────────────────────────────
const AuthGate: React.FC = () => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const { error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (signInError) {
        setError(signInError.message || 'Invalid email or password. Please try again.');
        setPassword('');
      }
      // On success, onAuthStateChange in AdminPage will fire automatically
    } catch {
      setError('An unexpected error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center p-6">
      {/* Background glow */}
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_60%_60%_at_50%_50%,rgba(37,99,235,0.1)_0%,transparent_70%)]" />

      <Card className="relative w-full max-w-[420px] shadow-xl">
        <CardHeader className="items-center pb-2 pt-8 text-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-600 to-blue-700 text-2xl shadow-[0_8px_24px_rgba(37,99,235,0.35)]">
            🔐
          </div>
          <CardTitle className="text-xl">Admin Access</CardTitle>
          <p className="text-sm text-muted-foreground">AP-Cloud — Restricted Area</p>
        </CardHeader>

        <CardContent className="pb-8">
          {error && (
            <Alert variant="error" className="mb-5">
              <AlertTriangle className="h-4 w-4 flex-shrink-0" />
              <span>{error}</span>
            </Alert>
          )}

          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="admin-email">Email</Label>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="admin-email"
                  type="email"
                  placeholder="admin@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoFocus
                  autoComplete="username"
                  required
                  disabled={loading}
                  className="pl-9"
                />
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="admin-password">Password</Label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="admin-password"
                  type="password"
                  placeholder="Enter your password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  required
                  disabled={loading}
                  className="pl-9"
                />
              </div>
            </div>
            <Button type="submit" className="w-full" id="admin-login-btn" disabled={loading || !email || !password}>
              {loading ? (
                <>
                  <span className="spinner" style={{ width: 16, height: 16, borderWidth: 2 }} />
                  Signing in...
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4" />
                  Sign In
                </>
              )}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
};

// ─── Admin Panel ──────────────────────────────────────────────────────────────
const AdminPanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'analytics' | 'repositories' | 'releases' | 'database'>('analytics');
  const [visitedTabs, setVisitedTabs] = useState<Set<'analytics' | 'repositories' | 'releases' | 'database'>>(
    () => new Set(['analytics']),
  );

  const handleTabChange = (tab: 'analytics' | 'repositories' | 'releases' | 'database') => {
    setActiveTab(tab);
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  };
  const [file, setFile] = useState<File | null>(null);
  const [appName, setAppName] = useState('');
  const [version, setVersion] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');
  const [isPublic, setIsPublic] = useState(true);
  const [isLatest, setIsLatest] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [releases, setReleases] = useState<Release[]>([]);
  const [loadingReleases, setLoadingReleases] = useState(true);
  const [updatingVisibilityId, setUpdatingVisibilityId] = useState<string | null>(null);
  const [updatingLatestId, setUpdatingLatestId] = useState<string | null>(null);
  const [alert, setAlert] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
  const [showMobileUpload, setShowMobileUpload] = useState(false);
  // Repository binding — every release MUST be scoped to a repository.
  const [repositories, setRepositories] = useState<{ id: string; name: string }[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState<string>('');

  const baseUrl = window.location.origin;
  // Edge Function URL (true application/json — preferred for Python clients)
  const edgeFunctionUrl = `${supabaseUrl}/functions/v1/latest-version`;

  const showAlert = (type: 'success' | 'error', msg: string) => {
    setAlert({ type, msg });
    setTimeout(() => setAlert(null), 5000);
  };

  const fetchReleases = useCallback(async () => {
    setLoadingReleases(true);
    const { data, error } = await supabase
      .from('releases')
      .select('*')
      .order('created_at', { ascending: false });
    if (!error && data) setReleases(data as Release[]);
    setLoadingReleases(false);
  }, []);

  const fetchRepositories = useCallback(async () => {
    const { data } = await supabase
      .from('repositories')
      .select('id, name')
      .order('name', { ascending: true });
    if (data) {
      setRepositories(data as { id: string; name: string }[]);
      // Auto-select the first repo if none chosen yet (functional update avoids double-fetch on mount)
      if (data.length > 0) {
        setSelectedRepoId((prev) => prev || data[0].id);
      }
    }
  }, []);

  const uploadWithProgress = (path: string, uploadFile: File, onProgress: (value: number) => void) => {
    const attempt = async (retryCount: number): Promise<void> => {
      // Get the current session access token — this is the real JWT that proves
      // the user is authenticated. Using the anon/publishable key here would
      // bypass Storage RLS policies, so we MUST use the user's access_token.
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      if (!accessToken) throw new Error('Not authenticated — please sign in again.');

      return new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('POST', `${supabaseUrl}/storage/v1/object/updates/${path}`);
        request.setRequestHeader('apikey', import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string);
        request.setRequestHeader('Authorization', `Bearer ${accessToken}`);
        request.setRequestHeader('x-upsert', 'false');
        request.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 70));
        };
        request.onload = () => {
          if (request.status >= 200 && request.status < 300) resolve();
          else reject(new Error(request.responseText || `Storage upload failed (${request.status})`));
        };
        request.onerror = () => {
          if (retryCount < 3) window.setTimeout(() => { void attempt(retryCount + 1).then(resolve).catch(reject); }, 1000 * (retryCount + 1));
          else reject(new Error('Network connection lost. Upload could not be completed after 3 retries.'));
        };
        request.send(uploadFile);
      });
    };
    return attempt(0);
  };

  useEffect(() => {
    void fetchReleases();
    void fetchRepositories();
  }, [fetchReleases, fetchRepositories]);

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || !appName.trim() || !version.trim()) {
      showAlert('error', 'Please fill all fields and select a file.');
      return;
    }
    // Every release must be bound to a repository to prevent orphaned records
    // and cross-repo is_latest interference.
    if (!selectedRepoId) {
      showAlert('error', 'Please select a repository before uploading.');
      return;
    }

    // Validate version uniqueness within the selected repository
    const existing = releases.find(
      (r) => r.version === version.trim() && r.repository_id === selectedRepoId,
    );
    if (existing) {
      showAlert('error', `Version v${version.trim()} already exists in this repository. Use a different version number.`);
      return;
    }

    setUploading(true);
    setProgress(10);

    try {
      const safeName = file.name.replace(/\s+/g, '_');
      const releaseProvider = resolveUploadProvider('releases');
      let publicUrl = '';
      let driveFileId: string | null = null;
      let megaNodeId: string | null = null;

      if (releaseProvider === 'mega') {
        const megaRes = await uploadReleaseToMega({
          repoId: selectedRepoId,
          version: version.trim(),
          filename: safeName,
          file,
          onProgress: (pct) => setProgress(10 + Math.round(pct * 0.65)),
        });
        megaNodeId = megaRes.file.nodeId;
        publicUrl = `${supabaseUrl}/functions/v1/latest-version?repo_id=${encodeURIComponent(
          selectedRepoId,
        )}&action=download`;
        setProgress(80);
      } else if (releaseProvider === 'google_drive') {
        const initRes = await initDriveReleaseUpload({
          repoId: selectedRepoId,
          version: version.trim(),
          filename: safeName,
          totalSize: file.size,
          mimeType: file.type || 'application/octet-stream',
        });
        const uploadedDrive = await uploadBytesToDriveSession({
          sessionUrl: initRes.session_url,
          data: file,
          mimeType: file.type || 'application/octet-stream',
          onProgress: (pct) => setProgress(10 + Math.round(pct * 0.65)),
        });
        driveFileId = uploadedDrive.id;
        publicUrl = `${supabaseUrl}/functions/v1/latest-version?repo_id=${encodeURIComponent(
          selectedRepoId,
        )}&action=download`;
        setProgress(80);
      } else {
        const storagePath = `${version.trim()}/${safeName}`;

        // Upload to Supabase Storage
        await uploadWithProgress(storagePath, file, (uploadProgress) => setProgress(10 + uploadProgress));
        setProgress(65);

        // Get public URL
        const { data: urlData } = supabase.storage.from('updates').getPublicUrl(storagePath);
        publicUrl = urlData.publicUrl;
        setProgress(80);
      }

      // Insert into releases table — repository_id is REQUIRED to keep
      // is_latest scoping correct across multiple repositories.
      const { data: insertedRelease, error: dbError } = await supabase.from('releases').insert({
        app_name: appName.trim(),
        version: version.trim(),
        filename: safeName,
        size: file.size,
        public_url: publicUrl,
        release_notes: releaseNotes.trim() || null,
        is_public: isPublic,
        is_latest: false,
        repository_id: selectedRepoId,
        storage_provider: releaseProvider,
        ...(driveFileId ? { drive_file_id: driveFileId } : {}),
        ...(megaNodeId ? { mega_node_id: megaNodeId } : {}),
      }).select('id').single();

      if (dbError) {
        if (megaNodeId) await deleteMegaNodes([megaNodeId]).catch(() => undefined);
        if (driveFileId) await deleteDriveFiles([driveFileId]).catch(() => undefined);
        throw dbError;
      }

      if ((releaseProvider === 'google_drive' || releaseProvider === 'mega') && insertedRelease?.id) {
        const finalProxyUrl = `${supabaseUrl}/functions/v1/latest-version?repo_id=${encodeURIComponent(
          selectedRepoId,
        )}&action=download&release_id=${encodeURIComponent(insertedRelease.id)}`;
        await supabase
          .from('releases')
          .update({ public_url: finalProxyUrl })
          .eq('id', insertedRelease.id);
      }
      if (isLatest) {
        // Use the repo-scoped RPC so only this repo's latest flag is cleared.
        const { error: latestError } = await supabase.rpc('set_latest_release_for_repo', {
          target_release_id: insertedRelease.id,
          target_repo_id: selectedRepoId,
        });
        if (latestError) throw latestError;
      }

      setProgress(100);
      showAlert('success', `✅ v${version.trim()} uploaded successfully!`);

      // Reset form
      setFile(null);
      setAppName('');
      setVersion('');
      setReleaseNotes('');
      setIsPublic(true);
      setIsLatest(false);
      setShowMobileUpload(false);
      setTimeout(() => setProgress(0), 800);

      fetchReleases();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Upload failed. Please try again.';
      showAlert('error', message);
      setProgress(0);
    } finally {
      setUploading(false);
    }
  };

  const handleLatestChange = async (release: Release) => {
    if (release.is_latest) return;
    // repository_id must be present to call the scoped RPC safely.
    if (!release.repository_id) {
      showAlert('error', 'This release has no repository assigned. Edit it from the repository view to bind it first.');
      return;
    }
    setUpdatingLatestId(release.id);
    try {
      // Use the repo-scoped RPC — only clears is_latest within the same repo.
      const { error } = await supabase.rpc('set_latest_release_for_repo', {
        target_release_id: release.id,
        target_repo_id: release.repository_id,
      });
      if (error) throw new Error(`Could not set latest version: ${error.message}`);
      await fetchReleases();
      showAlert('success', `Release v${release.version} is now the Latest Version.`);
    } catch (err: unknown) {
      showAlert('error', err instanceof Error ? err.message : 'Could not set latest version.');
    } finally {
      setUpdatingLatestId(null);
    }
  };

  const handleVisibilityChange = async (release: Release) => {
    const nextVisibility = !release.is_public;
    setUpdatingVisibilityId(release.id);

    try {
      const { data, error } = await supabase
        .from('releases')
        .update({ is_public: nextVisibility })
        .eq('id', release.id)
        .select('id, is_public')
        .maybeSingle();

      if (error) throw new Error(`Could not save visibility: ${error.message}`);
      if (!data) {
        throw new Error('Could not save visibility: no row was updated. Check the Supabase UPDATE/RLS policy for releases.');
      }
      if (data.is_public !== nextVisibility) {
        throw new Error('Supabase returned an unexpected visibility value. The database schema may be out of date.');
      }

      await fetchReleases();
      showAlert('success', `Release v${release.version} is now ${nextVisibility ? 'Public' : 'Private'}.`);
    } catch (err: unknown) {
      showAlert('error', err instanceof Error ? err.message : 'Could not save release visibility.');
    } finally {
      setUpdatingVisibilityId(null);
    }
  };

  const handleDelete = async (id: string, filename: string) => {
    const release = releases.find((r) => r.id === id);
    if (!release) return;

    if (release.storage_provider === 'mega' && release.mega_node_id) {
      await deleteMegaNodes([release.mega_node_id]).catch(() => undefined);
    } else if (release.storage_provider === 'google_drive' && release.drive_file_id) {
      await deleteDriveFiles([release.drive_file_id]).catch(() => undefined);
    } else {
      // Safely delete from `updates` bucket (handles both releases/<repoId>/<ver>/<file> and <ver>/<file> + public_url)
      await deleteReleaseStorageSafely(
        { ...release, filename: release.filename || filename },
        releases,
      );
    }

    // Delete from DB
    await supabase.from('releases').delete().eq('id', id);

    setReleases((prev) => prev.filter((r) => r.id !== id));
    showAlert('success', 'Release deleted.');
  };

  const handleUpdate = async (id: string, updates: Partial<Release>) => {
    try {
      const { error } = await supabase
        .from('releases')
        .update(updates)
        .eq('id', id);
      if (error) throw error;
      setReleases((prev) => prev.map((r) => r.id === id ? { ...r, ...updates } : r));
      showAlert('success', 'Release updated.');
    } catch (err: unknown) {
      showAlert('error', err instanceof Error ? err.message : 'Could not update release.');
    }
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
    // onAuthStateChange in AdminPage will handle the redirect to AuthGate
  };

  return (
    <div className="flex min-h-screen flex-col">
      <nav className="sticky top-0 z-50 border-b border-border/50 bg-background/95 backdrop-blur-lg shadow-sm dark:border-white/10 dark:bg-black/20">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6">
          <a href="/" className="flex shrink-0 items-center gap-2.5 font-bold text-foreground no-underline">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-blue-700 text-sm">
              ☁️
            </div>
            <span className="hidden sm:inline">AP-Cloud</span>
          </a>
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <ThemeSwitcher />
            <Badge variant="purple" className="hidden sm:inline-flex">Admin</Badge>
            <Button
              variant="secondary"
              size="sm"
              onClick={handleSignOut}
              className="h-8 gap-2 rounded-full px-3 sm:px-4"
            >
              <LogOut className="h-4 w-4" />
              <span className="hidden sm:inline">Sign Out</span>
            </Button>
          </div>
        </div>
      </nav>

      {/* ── Main ── */}
      <main className="flex-1 px-4 py-10 sm:px-6">
        <div className="mx-auto max-w-6xl">
          {/* Page Title */}
          <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-foreground">Cloud Admin</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                Manage your releases and repositories.
              </p>
            </div>
            <div className="flex bg-muted/50 p-1 rounded-lg overflow-x-auto max-w-full">
              <button
                type="button"
                onClick={() => handleTabChange('analytics')}
                className={`px-3 sm:px-4 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-all whitespace-nowrap ${activeTab === 'analytics'
                  ? 'bg-background shadow-sm text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
                  }`}
              >
                Analytics
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('repositories')}
                className={`px-3 sm:px-4 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-all whitespace-nowrap ${activeTab === 'repositories'
                  ? 'bg-background shadow-sm text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
                  }`}
              >
                Repositories
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('releases')}
                className={`px-3 sm:px-4 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-all whitespace-nowrap ${activeTab === 'releases'
                  ? 'bg-background shadow-sm text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
                  }`}
              >
                Releases
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('database')}
                className={`px-3 sm:px-4 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-all whitespace-nowrap ${activeTab === 'database'
                  ? 'bg-background shadow-sm text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
                  }`}
              >
                Database
              </button>
            </div>
          </div>

          {/* Alert */}
          {alert && (
            <Alert
              variant={alert.type === 'success' ? 'success' : 'error'}
              className="fixed bottom-6 right-6 z-[1000] w-[min(390px,calc(100vw-32px))] shadow-xl"
            >
              {alert.type === 'success'
                ? <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
                : <AlertTriangle className="h-4 w-4 flex-shrink-0" />
              }
              <span>{alert.msg}</span>
            </Alert>
          )}

          {activeTab === 'releases' ? (
            <div>
              {/* Mobile toggle button for Upload New Release */}
              <div className="flex items-center justify-between gap-3 mb-4 lg:hidden">
                <div className="flex items-center gap-2">
                  <CloudUpload className="h-4 w-4 text-blue-500" />
                  <span className="font-semibold text-sm">Releases</span>
                  <Badge variant="purple" className="text-xs">{releases.length}</Badge>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={showMobileUpload ? "secondary" : "default"}
                  onClick={() => setShowMobileUpload(p => !p)}
                  className="gap-1.5 rounded-full text-xs font-semibold h-8.5 px-4 shadow-sm"
                >
                  {showMobileUpload ? (
                    <>
                      <ChevronDown className="h-3.5 w-3.5 rotate-180 transition-transform" /> Hide Form
                    </>
                  ) : (
                    <>
                      <Plus className="h-3.5 w-3.5" /> New Release
                    </>
                  )}
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1.4fr] items-start">
                {/* ── Upload Form ── */}
                <div className={cn(
                  "transition-all duration-300",
                  showMobileUpload ? "block mb-2 animate-fade-in" : "hidden lg:block"
                )}>
                  <div className="mb-3 flex items-center gap-2">
                    <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
                      Upload New Release
                    </span>
                    <Separator className="flex-1" />
                  </div>

                  <Card>
                    <CardContent className="pt-6">
                      <form onSubmit={handleUpload} className="flex flex-col gap-5">
                        {/* Repository selector — required; scopes is_latest correctly */}
                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="repo-select">
                            Repository <span className="text-red-400">*</span>
                          </Label>
                          {repositories.length === 0 ? (
                            <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
                              No repositories found. Create one in the Repositories tab first.
                            </p>
                          ) : (
                            <SearchableRepoSelect
                              repos={repositories}
                              value={selectedRepoId}
                              onChange={setSelectedRepoId}
                              disabled={uploading}
                            />
                          )}
                          <span className="text-xs text-muted-foreground">
                            Releases are strictly scoped per repository — this prevents is_latest cross-repo interference.
                          </span>
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="app-name">App Name</Label>
                          <Input
                            id="app-name"
                            type="text"
                            placeholder="e.g. MyApp Desktop"
                            value={appName}
                            onChange={(e) => setAppName(e.target.value)}
                            disabled={uploading}
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="version">Version</Label>
                          <Input
                            id="version"
                            type="text"
                            placeholder="e.g. 1.0.0"
                            value={version}
                            onChange={(e) => setVersion(e.target.value)}
                            disabled={uploading}
                          />
                          <span className="text-xs text-muted-foreground">
                            Used in download URLs: /download/1.0.0
                          </span>
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="release-notes">Release Notes (optional)</Label>
                          <Textarea
                            id="release-notes"
                            placeholder="What's new in this version..."
                            value={releaseNotes}
                            onChange={(e) => setReleaseNotes(e.target.value)}
                            disabled={uploading}
                            rows={8}
                            className="resize-y min-h-[160px]"
                          />
                        </div>

                        <div className="flex flex-col gap-3">
                          <label className="flex cursor-pointer items-start gap-3">
                            <Checkbox
                              id="is-public"
                              checked={isPublic}
                              onCheckedChange={(checked) => setIsPublic(!!checked)}
                              disabled={uploading}
                              className="mt-0.5"
                            />
                            <span className="text-sm leading-snug">
                              <strong className="font-semibold text-foreground">Make this release public</strong>
                              <small className="mt-0.5 block text-xs text-muted-foreground">
                                Public releases appear on the home page and can be downloaded without login.
                              </small>
                            </span>
                          </label>

                          <label className="flex cursor-pointer items-start gap-3">
                            <Checkbox
                              id="is-latest"
                              checked={isLatest}
                              onCheckedChange={(checked) => setIsLatest(!!checked)}
                              disabled={uploading}
                              className="mt-0.5"
                            />
                            <span className="text-sm leading-snug">
                              <strong className="font-semibold text-foreground">Set as Latest Version</strong>
                              <small className="mt-0.5 block text-xs text-muted-foreground">
                                This automatically removes Latest from the previous release.
                              </small>
                            </span>
                          </label>
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <Label>File</Label>
                          <DropZone onFileSelected={setFile} disabled={uploading} />
                        </div>

                        {uploading && <ProgressBar progress={progress} label="Uploading to Supabase..." />}

                        <Button
                          type="submit"
                          className="w-full"
                          disabled={uploading || !file || !appName || !version || !selectedRepoId}
                          id="upload-btn"
                        >
                          {uploading ? (
                            <>
                              <span className="spinner" style={{ width: 16, height: 16, borderWidth: 2 }} />
                              Uploading...
                            </>
                          ) : (
                            <>
                              <CloudUpload className="h-4 w-4" />
                              Upload Release
                            </>
                          )}
                        </Button>
                      </form>
                    </CardContent>
                  </Card>
                </div>

                {/* ── Release List ── */}
                <div>
                  <div className="mb-3 flex items-center gap-2">
                    <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
                      All Releases
                    </span>
                    <Badge variant="default" className="text-xs">{releases.length}</Badge>
                    <Separator className="flex-1" />
                  </div>

                  {loadingReleases ? (
                    <div className="flex flex-col items-center gap-3 py-12 text-muted-foreground">
                      <span className="spinner" style={{ width: 32, height: 32 }} />
                      <span className="text-sm">Loading releases...</span>
                    </div>
                  ) : releases.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 py-14 text-center text-muted-foreground">
                      <Package className="h-10 w-10 opacity-40" />
                      <p className="font-semibold text-foreground">No releases yet</p>
                      <p className="text-sm">Upload your first release using the form.</p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {releases.map((r) => (
                        <ReleaseCard
                          key={r.id}
                          release={r}
                          onDelete={handleDelete}
                          onVisibilityChange={handleVisibilityChange}
                          visibilityUpdating={updatingVisibilityId === r.id}
                          onLatestChange={handleLatestChange}
                          latestUpdating={updatingLatestId === r.id}
                          onUpdate={handleUpdate}
                          baseUrl={baseUrl}
                          edgeFunctionUrl={edgeFunctionUrl}
                        />
                      ))}
                    </div>
                  )}


                </div>
              </div>
            </div>
          ) : null}

          {visitedTabs.has('repositories') && (
            <div className={activeTab === 'repositories' ? '' : 'hidden'}>
              <RepositoriesTab />
            </div>
          )}

          {visitedTabs.has('database') && (
            <div className={activeTab === 'database' ? '' : 'hidden'}>
              <DatabaseTab />
            </div>
          )}

          {visitedTabs.has('analytics') && (
            <div className={activeTab === 'analytics' ? '' : 'hidden'}>
              <AnalyticsTab />
            </div>
          )}
        </div>
      </main>

      <footer className="border-t border-border py-6 text-center text-xs text-muted-foreground">
        AP-Cloud Admin · Powered by Supabase
      </footer>
    </div>
  );
};

// ─── Main Export ──────────────────────────────────────────────────────────────
const AdminPage: React.FC = () => {
  const location = useLocation();
  // null = still loading session, Session object = logged in, false = not logged in
  const [session, setSession] = useState<Session | null | false>(null);
  // null = checking DB access policy, true = allowed, false = denied (render 404)
  const [accessAllowed, setAccessAllowed] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const token = await ensureDeviceTokenRegistered();
      const result = await checkAdminAccess(token);
      if (!cancelled) {
        setAccessAllowed(result.allowed);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [location.pathname]);

  useEffect(() => {
    let cancelled = false;

    // Check for existing session on mount (persisted in localStorage by Supabase)
    supabase.auth.getSession().then(({ data }) => {
      if (!cancelled) {
        setSession(data.session ?? false);
      }
    });

    // Listen for auth state changes (login / logout / token refresh)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, newSession) => {
      if (!cancelled) {
        setSession(newSession ?? false);
      }
    });

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, []);

  // Still resolving DB access policy or session — show spinner to avoid flash
  if (accessAllowed === null || session === null) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <span className="spinner" style={{ width: 36, height: 36 }} />
      </div>
    );
  }

  if (!accessAllowed) return <NotFoundPage />;
  if (!session) return <AuthGate />;
  return <AdminPanel />;
};

export default AdminPage;

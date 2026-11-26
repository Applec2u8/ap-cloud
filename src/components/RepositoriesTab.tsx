import React, { useState, useEffect, useCallback } from 'react';
import { supabase } from '../supabaseClient';
import type { Repository, RepoType } from '../supabaseClient';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import {
  Globe, Lock, Plus, Database, AlertTriangle, CheckCircle2,
  ChevronDown, Code2, HardDrive, ChevronRight, RefreshCw,
} from 'lucide-react';
import { cn } from '@/lib/utils';

// ─── Category metadata ────────────────────────────────────────────────────────
const CATEGORY_META: Record<RepoType, {
  label: string;
  shortLabel: string;
  description: string;
  icon: React.ReactNode;
  color: string;
  badgeClass: string;
  borderActive: string;
  bgActive: string;
}> = {
  project: {
    label: 'Project Repository',
    shortLabel: 'Project',
    description: 'Store and version source code for a software project.',
    icon: <Code2 className="h-4 w-4" />,
    color: 'text-blue-500',
    badgeClass: 'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400',
    borderActive: 'border-blue-500',
    bgActive: 'bg-blue-500/5',
  },
  sync: {
    label: 'Data Sync / Storage',
    shortLabel: 'Data Sync',
    description: 'Sync data blobs or general-purpose files across systems.',
    icon: <HardDrive className="h-4 w-4" />,
    color: 'text-purple-500',
    badgeClass: 'border-purple-500/30 bg-purple-500/10 text-purple-600 dark:text-purple-400',
    borderActive: 'border-purple-500',
    bgActive: 'bg-purple-500/5',
  },
};

// ─── Category Selector ────────────────────────────────────────────────────────
interface CategorySelectorProps {
  value: RepoType;
  onChange: (v: RepoType) => void;
  disabled?: boolean;
}

const CategorySelector: React.FC<CategorySelectorProps> = ({ value, onChange, disabled }) => (
  <div className="flex flex-col gap-2">
    <Label>Category <span className="text-muted-foreground font-normal text-xs">(choose one)</span></Label>
    <div className="grid gap-2">
      {(['project', 'sync'] as RepoType[]).map((type) => {
        const meta = CATEGORY_META[type];
        const active = value === type;
        return (
          <label
            key={type}
            className={cn(
              'flex cursor-pointer items-start gap-3 rounded-lg border p-3.5 transition-colors',
              active ? `${meta.borderActive} ${meta.bgActive}` : 'border-border hover:bg-muted/50',
              disabled && 'pointer-events-none opacity-60',
            )}
          >
            <input
              type="radio"
              name="repo_type"
              className="mt-0.5"
              checked={active}
              onChange={() => onChange(type)}
              disabled={disabled}
            />
            <div className="flex flex-col gap-0.5">
              <span className={cn('flex items-center gap-2 font-semibold text-sm', active ? meta.color : '')}>
                {meta.icon}
                {meta.label}
              </span>
              <span className="text-xs text-muted-foreground">{meta.description}</span>
            </div>
          </label>
        );
      })}
    </div>
  </div>
);

// ─── Inline category toggle on a repo card ────────────────────────────────────
interface CategoryToggleProps {
  repoId: string;
  current: RepoType;
  onChanged: (newType: RepoType) => void;
}

const CategoryToggle: React.FC<CategoryToggleProps> = ({ repoId, current, onChanged }) => {
  const [busy, setBusy] = useState(false);
  const next: RepoType = current === 'project' ? 'sync' : 'project';
  const currentMeta = CATEGORY_META[current];
  const nextMeta = CATEGORY_META[next];

  const handleToggle = async () => {
    setBusy(true);
    const { error } = await supabase
      .from('repositories')
      .update({ repo_type: next })
      .eq('id', repoId);
    setBusy(false);
    if (!error) onChanged(next);
  };

  return (
    <button
      type="button"
      title={`Move to "${nextMeta.label}"`}
      onClick={() => void handleToggle()}
      disabled={busy}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider transition',
        currentMeta.badgeClass,
        'hover:opacity-70 disabled:opacity-50 cursor-pointer select-none',
      )}
    >
      {busy
        ? <RefreshCw className="h-3 w-3 animate-spin" />
        : currentMeta.icon}
      {currentMeta.shortLabel}
      <ChevronRight className="h-3 w-3 opacity-60" />
    </button>
  );
};

// ─── Nav Tabs ─────────────────────────────────────────────────────────────────
type NavTab = 'all' | RepoType;

interface TabButtonProps {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
  icon: React.ReactNode;
  accentClass: string;
}

const TabButton: React.FC<TabButtonProps> = ({ active, onClick, label, count, icon, accentClass }) => (
  <button
    type="button"
    onClick={onClick}
    className={cn(
      'flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-all whitespace-nowrap',
      active
        ? `${accentClass} shadow-sm`
        : 'border-border/60 text-muted-foreground hover:text-foreground hover:border-border',
    )}
  >
    {icon}
    {label}
    <span className={cn(
      'ml-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-bold',
      active ? 'bg-black/10 dark:bg-white/15' : 'bg-muted text-muted-foreground',
    )}>
      {count}
    </span>
  </button>
);

// ─── Main RepositoriesTab ─────────────────────────────────────────────────────
const RepositoriesTab: React.FC = () => {
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [loading, setLoading] = useState(true);
  const [alert, setAlert] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
  const [showMobileCreate, setShowMobileCreate] = useState(false);
  const [navTab, setNavTab] = useState<NavTab>('all');

  // Form state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('public');
  const [repoType, setRepoType] = useState<RepoType>('project');
  const [creating, setCreating] = useState(false);

  const showAlert = (type: 'success' | 'error', msg: string) => {
    setAlert({ type, msg });
    setTimeout(() => setAlert(null), 5000);
  };

  const fetchRepositories = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from('repositories')
      .select('*')
      .order('created_at', { ascending: false });

    if (!error && data) {
      setRepositories(data as Repository[]);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void fetchRepositories();
  }, [fetchRepositories]);

  const handleCategoryChanged = (repoId: string, newType: RepoType) => {
    setRepositories((prev) =>
      prev.map((r) => r.id === repoId ? { ...r, repo_type: newType } : r),
    );
  };

  const trimmedName = name.trim();
  const isNameValid = /^[a-zA-Z0-9_.-]+$/.test(trimmedName);
  const nameHasSpace = name.includes(' ');

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedName) { showAlert('error', 'Repository name is required.'); return; }
    if (!isNameValid) { showAlert('error', 'Repository name is invalid.'); return; }

    setCreating(true);
    try {
      const { error } = await supabase.from('repositories').insert({
        name: trimmedName,
        description: description.trim() || null,
        visibility,
        repo_type: repoType,
      });

      if (error) throw error;

      showAlert('success', `Repository "${trimmedName}" created successfully!`);
      setName('');
      setDescription('');
      setVisibility('public');
      setRepoType('project');
      setShowMobileCreate(false);
      void fetchRepositories();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create repository.';
      showAlert('error', msg);
    } finally {
      setCreating(false);
    }
  };

  // Filtered list for current nav tab
  const filteredRepos = navTab === 'all'
    ? repositories
    : repositories.filter((r) => (r.repo_type ?? 'project') === navTab);

  const countProject = repositories.filter((r) => (r.repo_type ?? 'project') === 'project').length;
  const countSync = repositories.filter((r) => (r.repo_type ?? 'project') === 'sync').length;

  return (
    <div className="space-y-6">
      {alert && (
        <Alert
          variant={alert.type === 'success' ? 'success' : 'error'}
          className="fixed bottom-6 right-6 z-[1000] w-[min(390px,calc(100vw-32px))] shadow-xl"
        >
          {alert.type === 'success'
            ? <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
            : <AlertTriangle className="h-4 w-4 flex-shrink-0" />}
          <span>{alert.msg}</span>
        </Alert>
      )}

      {/* Mobile action button */}
      <div className="flex items-center justify-between gap-3 lg:hidden">
        <div className="flex items-center gap-2">
          <Database className="h-4 w-4 text-blue-500" />
          <span className="font-semibold text-sm">Repositories</span>
          <Badge variant="default" className="text-xs">{repositories.length}</Badge>
        </div>
        <Button
          type="button"
          size="sm"
          variant={showMobileCreate ? 'secondary' : 'default'}
          onClick={() => setShowMobileCreate((p) => !p)}
          className="gap-1.5 rounded-full text-xs font-semibold h-8.5 px-4 shadow-sm"
        >
          {showMobileCreate ? (
            <><ChevronDown className="h-3.5 w-3.5 rotate-180 transition-transform" /> Hide Form</>
          ) : (
            <><Plus className="h-3.5 w-3.5" /> New Repository</>
          )}
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1.4fr] items-start">
        {/* ── Create Repo Form ─────────────────────────────────────────── */}
        <div className={cn(
          'transition-all duration-300',
          showMobileCreate ? 'block mb-2 animate-fade-in' : 'hidden lg:block',
        )}>
          <div className="mb-3 flex items-center gap-2">
            <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
              New Repository
            </span>
            <Separator className="flex-1" />
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Create a new repository</CardTitle>
              <CardDescription>
                A repository contains all project files, including the revision history.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleCreate} className="flex flex-col gap-5">
                {/* Name */}
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="repo-name">Repository Name <span className="text-red-500">*</span></Label>
                  <Input
                    id="repo-name"
                    placeholder="e.g. ap-cloud-core"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={creating}
                    className={cn(
                      'font-mono focus:outline-none focus:ring-2 transition-all',
                      nameHasSpace || (name && !isNameValid)
                        ? 'border-red-500/60 focus:ring-red-500/40 focus:border-red-500/60'
                        : 'border-border/60 focus:ring-blue-500/40 focus:border-blue-500/60',
                    )}
                  />
                  {nameHasSpace ? (
                    <p className="text-xs text-red-500 font-medium">
                      Spaces are not allowed. Use hyphens (-) or underscores (_) instead.
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      Only letters, numbers, hyphens, underscores and dots. (No spaces allowed)
                    </p>
                  )}
                </div>

                {/* Description */}
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="repo-desc">Description</Label>
                  <Textarea
                    id="repo-desc"
                    placeholder="Brief description of this repository"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    disabled={creating}
                    rows={2}
                  />
                </div>

                {/* Category */}
                <CategorySelector value={repoType} onChange={setRepoType} disabled={creating} />

                {/* Visibility */}
                <div className="flex flex-col gap-2">
                  <Label>Visibility</Label>
                  <div className="grid gap-2">
                    <label className={cn(
                      'flex cursor-pointer items-start gap-3 rounded-lg border p-3.5 transition-colors',
                      visibility === 'public' ? 'border-blue-500 bg-blue-500/5' : 'border-border hover:bg-muted/50',
                    )}>
                      <input
                        type="radio"
                        name="visibility"
                        className="mt-1"
                        checked={visibility === 'public'}
                        onChange={() => setVisibility('public')}
                        disabled={creating}
                      />
                      <div className="flex flex-col">
                        <span className="flex items-center gap-2 font-semibold text-sm">
                          <Globe className="h-4 w-4 text-muted-foreground" />
                          Public
                        </span>
                        <span className="text-xs text-muted-foreground">
                          Anyone on the internet can see this repository.
                        </span>
                      </div>
                    </label>

                    <label className={cn(
                      'flex cursor-pointer items-start gap-3 rounded-lg border p-3.5 transition-colors',
                      visibility === 'private' ? 'border-blue-500 bg-blue-500/5' : 'border-border hover:bg-muted/50',
                    )}>
                      <input
                        type="radio"
                        name="visibility"
                        className="mt-1"
                        checked={visibility === 'private'}
                        onChange={() => setVisibility('private')}
                        disabled={creating}
                      />
                      <div className="flex flex-col">
                        <span className="flex items-center gap-2 font-semibold text-sm">
                          <Lock className="h-4 w-4 text-muted-foreground" />
                          Private
                        </span>
                        <span className="text-xs text-muted-foreground">
                          Only you and authorized users can see this repository.
                        </span>
                      </div>
                    </label>
                  </div>
                </div>

                <Button
                  type="submit"
                  disabled={creating || !trimmedName || !isNameValid || nameHasSpace}
                  className="mt-2 w-full disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {creating ? (
                    <>
                      <span className="spinner" style={{ width: 16, height: 16, borderWidth: 2 }} />
                      Creating...
                    </>
                  ) : (
                    <>
                      <Plus className="h-4 w-4 mr-2" />
                      Create Repository
                    </>
                  )}
                </Button>
              </form>
            </CardContent>
          </Card>
        </div>

        {/* ── Repository List ──────────────────────────────────────────── */}
        <div>
          {/* Header row */}
          <div className="mb-3 flex items-center gap-2">
            <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
              Your Repositories
            </span>
            <Badge variant="default" className="text-xs">{repositories.length}</Badge>
            <Separator className="flex-1" />
          </div>

          {/* Navigation Tabs */}
          <div className="mb-4 flex flex-wrap gap-2">
            <TabButton
              active={navTab === 'all'}
              onClick={() => setNavTab('all')}
              label="All"
              count={repositories.length}
              icon={<Database className="h-3.5 w-3.5" />}
              accentClass="border-border bg-muted text-foreground"
            />
            <TabButton
              active={navTab === 'project'}
              onClick={() => setNavTab('project')}
              label="Project"
              count={countProject}
              icon={<Code2 className="h-3.5 w-3.5" />}
              accentClass="border-blue-500/50 bg-blue-500/10 text-blue-700 dark:text-blue-300"
            />
            <TabButton
              active={navTab === 'sync'}
              onClick={() => setNavTab('sync')}
              label="Data Sync"
              count={countSync}
              icon={<HardDrive className="h-3.5 w-3.5" />}
              accentClass="border-purple-500/50 bg-purple-500/10 text-purple-700 dark:text-purple-300"
            />
          </div>

          {/* List */}
          {loading ? (
            <div className="flex flex-col items-center gap-3 py-12 text-muted-foreground">
              <span className="spinner" style={{ width: 32, height: 32 }} />
              <span className="text-sm">Loading repositories...</span>
            </div>
          ) : filteredRepos.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-14 text-center text-muted-foreground">
              <Database className="h-10 w-10 opacity-40" />
              <p className="font-semibold text-foreground">
                {navTab === 'all' ? 'No repositories yet' : `No ${CATEGORY_META[navTab as RepoType].label} repositories`}
              </p>
              <p className="text-sm">
                {navTab === 'all'
                  ? 'Create your first repository using the form.'
                  : 'Create one or move an existing repo to this category.'}
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {filteredRepos.map((repo) => {
                const typeMeta = CATEGORY_META[repo.repo_type ?? 'project'];
                return (
                  <Card key={repo.id} className="transition-all hover:border-muted-foreground/30">
                    <CardContent className="flex items-start justify-between p-4 sm:p-5 gap-3">
                      <div className="flex flex-col gap-1.5 min-w-0">
                        {/* Name + badges */}
                        <div className="flex items-center gap-2 flex-wrap">
                          <a
                            href={`/repo/ap-cloud/${repo.name}`}
                            className="text-base font-bold text-blue-500 hover:underline truncate"
                          >
                            {repo.name}
                          </a>
                          <Badge
                            variant={repo.visibility === 'public' ? 'outline' : 'purple'}
                            className="text-[10px] uppercase shrink-0"
                          >
                            {repo.visibility}
                          </Badge>

                          {/* Category toggle — click to move to the other category */}
                          <CategoryToggle
                            repoId={repo.id}
                            current={repo.repo_type ?? 'project'}
                            onChanged={(newType) => handleCategoryChanged(repo.id, newType)}
                          />
                        </div>

                        {/* Description */}
                        {repo.description && (
                          <p className="text-sm text-muted-foreground line-clamp-2">
                            {repo.description}
                          </p>
                        )}

                        {/* Meta footer */}
                        <div className="mt-1 flex items-center gap-3 text-xs text-muted-foreground flex-wrap">
                          <span className={cn('flex items-center gap-1 font-medium', typeMeta.color)}>
                            {typeMeta.icon}
                            {typeMeta.label}
                          </span>
                          <span>Updated {new Date(repo.created_at).toLocaleDateString()}</span>
                        </div>
                      </div>

                      <Button variant="outline" size="sm" asChild className="shrink-0">
                        <a href={`/repo/ap-cloud/${repo.name}`}>View</a>
                      </Button>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default RepositoriesTab;

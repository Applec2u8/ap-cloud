import React, { useEffect } from 'react';
import { useParams } from 'react-router-dom';
import { useRepo } from '@/context/RepoContext';
import { supabaseUrl } from '@/supabaseClient';
import { RepoNavbar } from '@/features/repository/components/RepoNavbar';
import LinkAliasesManager from '@/features/links/components/LinkAliasesManager';
import RepoCommitLinksManager from '@/features/repository/components/RepoCommitLinksManager';
import {
  Link as LinkIcon, Loader2, GitCommit, Tag,
} from 'lucide-react';
import { useAdmin } from '@/hooks/useAdmin';

const LinksPage: React.FC = () => {
  const { owner, repoName } = useParams();
  const resolvedOwner = owner ?? 'ap-cloud';
  const resolvedRepo = repoName ?? 'repo';

  const { repoInfo, loadRepo } = useRepo();
  const { isAdmin } = useAdmin(repoInfo ? (repoInfo.owner_id ?? null) : undefined);

  // Load repo into context if not already present
  useEffect(() => {
    (async () => {
      if (!repoInfo || repoInfo.name !== resolvedRepo) {
        await loadRepo(resolvedRepo);
      }
    })();
  }, [resolvedRepo]);

  const edgeFunctionUrl = repoInfo
    ? `${supabaseUrl}/functions/v1/latest-version?repo_id=${repoInfo.id}`
    : `${supabaseUrl}/functions/v1/latest-version`;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <RepoNavbar
        owner={resolvedOwner}
        repoName={resolvedRepo}
        ownerId={repoInfo?.owner_id}
        visibility={repoInfo?.visibility}
        activeTab="links"
      />

      {/* ── Main ── */}
      <main className="flex-1 px-4 py-8 sm:px-6">
        <div className="mx-auto max-w-3xl">

          {/* Page header */}
          <div className="mb-6">
            <h1 className="text-lg font-bold flex items-center gap-2">
              <LinkIcon className="h-4 w-4 text-blue-500" />
              Repository Links
            </h1>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Manage permanent proxy aliases for <strong>Releases</strong> and direct Edge Function
              endpoints for <strong>Repo Commits</strong> in <strong>{resolvedRepo}</strong>.
            </p>
          </div>

          {/* Content */}
          {!repoInfo ? (
            <div className="flex flex-col items-center gap-3 py-20 text-muted-foreground">
              <Loader2 className="h-8 w-8 animate-spin" />
              <span className="text-sm">Loading repository…</span>
            </div>
          ) : (
            <div className="flex flex-col gap-10">
              {/* ── Category 1: Releases (Existing Link Aliases) ── */}
              <section aria-labelledby="links-releases-heading" className="flex flex-col gap-3">
                <div className="flex items-center gap-2 border-b border-border/50 pb-2">
                  <Tag className="h-4 w-4 text-blue-500" />
                  <h2 id="links-releases-heading" className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Releases
                  </h2>
                </div>
                <LinkAliasesManager
                  repoId={repoInfo.id}
                  edgeFunctionUrl={edgeFunctionUrl}
                  isAdmin={isAdmin}
                />
              </section>

              {/* ── Category 2: Repo Commit (Direct Download & Direct Upload) ── */}
              <section aria-labelledby="links-repo-commit-heading" className="flex flex-col gap-3">
                <div className="flex items-center gap-2 border-b border-border/50 pb-2">
                  <GitCommit className="h-4 w-4 text-emerald-500" />
                  <h2 id="links-repo-commit-heading" className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Repo Commit
                  </h2>
                </div>
                <RepoCommitLinksManager
                  repoId={repoInfo.id}
                  repoName={repoInfo.name}
                  isAdmin={isAdmin}
                />
              </section>
            </div>
          )}

        </div>
      </main>

      {/* ── Footer ── */}
      <footer className="border-t border-border py-8 mt-12">
        <div className="mx-auto max-w-6xl px-4 text-center text-sm text-muted-foreground flex flex-col sm:flex-row items-center justify-between">
          <div className="flex items-center gap-2 mb-4 sm:mb-0">
            <span className="text-lg">☁️</span>
            <span className="font-semibold text-foreground">AP-Cloud</span>
          </div>
          <div className="flex gap-4">
            <a href="#" className="hover:text-foreground hover:underline transition-colors">Terms</a>
            <a href="#" className="hover:text-foreground hover:underline transition-colors">Privacy</a>
            <a href="#" className="hover:text-foreground hover:underline transition-colors">Security</a>
          </div>
        </div>
      </footer>
    </div>
  );
};

export default LinksPage;

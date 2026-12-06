import React, { useState } from 'react';
import { Terminal, Copy, Check, Link, GitCommit, Download } from 'lucide-react';
import { useRepo } from '@/context/RepoContext';

interface QuickSetupProps {
  owner: string;
  repoName: string;
}

const QuickSetup: React.FC<QuickSetupProps> = ({ owner, repoName }) => {
  const { activeCommit } = useRepo();
  const repoUrl = `${window.location.origin}/repo/${owner}/${repoName}`;
  const downloadUrl = `${window.location.origin}/repo/${owner}/${repoName}/download`;
  const [urlCopied, setUrlCopied] = useState(false);
  const [downloadUrlCopied, setDownloadUrlCopied] = useState(false);

  const handleCopyUrl = () => {
    navigator.clipboard.writeText(repoUrl);
    setUrlCopied(true);
    setTimeout(() => setUrlCopied(false), 2000);
  };

  const handleCopyDownloadUrl = () => {
    navigator.clipboard.writeText(downloadUrl);
    setDownloadUrlCopied(true);
    setTimeout(() => setDownloadUrlCopied(false), 2000);
  };

  return (
    <div className="rounded-xl border border-border/60 bg-card overflow-hidden shadow-sm">
      {/* Header */}
      <div className="bg-muted/40 px-3.5 sm:px-5 py-2.5 sm:py-3.5 border-b border-border/60 flex items-center gap-2 sm:gap-2.5">
        <Terminal className="h-4 w-4 text-muted-foreground shrink-0" />
        <span className="font-semibold text-xs sm:text-sm whitespace-nowrap">Quick setup</span>
        <span className="hidden sm:inline text-muted-foreground text-xs truncate">
          — repository endpoints &amp; quick download
        </span>
      </div>

      <div className="p-4 sm:p-5 flex flex-col gap-4">
        {/* Repository Endpoint URL */}
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
            <Link className="h-3.5 w-3.5" />
            Repository Endpoint URL
          </p>
          <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/60 dark:bg-muted/40 px-3.5 sm:px-4 py-2.5 sm:py-3 mb-4">
            <span className="flex-1 font-mono text-xs sm:text-sm text-blue-600 dark:text-blue-400 select-all truncate">
              {repoUrl}
            </span>
            <button
              id="copy-repo-url-btn"
              type="button"
              onClick={handleCopyUrl}
              className={`flex items-center gap-1.5 rounded-md px-2.5 sm:px-3 py-1.5 text-xs font-medium transition-all shrink-0 ${
                urlCopied
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'
                  : 'bg-background text-muted-foreground hover:text-foreground hover:bg-muted border border-border/70'
              }`}
            >
              {urlCopied ? (
                <>
                  <Check className="h-3.5 w-3.5" /> Copied!
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" /> Copy
                </>
              )}
            </button>
          </div>

          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
            <Link className="h-3.5 w-3.5" />
            Direct Download URL
          </p>
          <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/60 dark:bg-muted/40 px-3.5 sm:px-4 py-2.5 sm:py-3">
            <span className="flex-1 font-mono text-xs sm:text-sm text-emerald-600 dark:text-emerald-400 select-all truncate">
              {downloadUrl}
            </span>
            <button
              id="copy-download-url-btn"
              type="button"
              onClick={handleCopyDownloadUrl}
              className={`flex items-center gap-1.5 rounded-md px-2.5 sm:px-3 py-1.5 text-xs font-medium transition-all shrink-0 ${
                downloadUrlCopied
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'
                  : 'bg-background text-muted-foreground hover:text-foreground hover:bg-muted border border-border/70'
              }`}
            >
              {downloadUrlCopied ? (
                <>
                  <Check className="h-3.5 w-3.5" /> Copied!
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" /> Copy
                </>
              )}
            </button>
          </div>

          {/* Latest Commit Info */}
          {activeCommit && (
            <div className="mt-4 pt-4 border-t border-border/50">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
                <GitCommit className="h-3.5 w-3.5" />
                Latest Commit
              </p>
              <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-muted/60 dark:bg-muted/40 px-3.5 sm:px-4 py-2.5 sm:py-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-xs font-mono text-blue-600 dark:text-blue-400 bg-blue-500/10 px-1.5 py-0.5 rounded">
                      {activeCommit.commit_hash.substring(0, 7)}
                    </span>
                  </div>
                  <p className="text-xs sm:text-sm text-foreground truncate" title={activeCommit.message}>
                    {activeCommit.message}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => window.open(downloadUrl, '_blank')}
                  className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20 border border-emerald-500/25 transition-all shrink-0"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default QuickSetup;

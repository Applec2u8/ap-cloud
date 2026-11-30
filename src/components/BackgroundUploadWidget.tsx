import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useUpload } from '../context/UploadContext';
import { Progress } from '@/components/ui/progress';
import {
  Loader2, CheckCircle2, AlertTriangle, X, Ban, Minimize2, Maximize2, Upload,
} from 'lucide-react';
import { cn } from '@/lib/utils';

const AUTO_DISMISS_SECONDS = 30;

const BackgroundUploadWidget: React.FC = () => {
  const { task, isActive, cancelUpload, dismissTask } = useUpload();
  const [minimized, setMinimized] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  const shouldAutoDismiss =
    !!task && !isActive && (task.status === 'completed' || task.status === 'cancelled');

  useEffect(() => {
    if (!shouldAutoDismiss || !task) {
      return;
    }

    const computeRemaining = () => {
      const elapsedSec = Math.floor((Date.now() - task.updatedAt) / 1000);
      return Math.max(0, AUTO_DISMISS_SECONDS - elapsedSec);
    };

    const initial = computeRemaining();
    if (initial <= 0) {
      dismissTask();
      return;
    }

    const initTimer = setTimeout(() => setSecondsLeft(initial), 0);
    const interval = setInterval(() => {
      const remaining = computeRemaining();
      setSecondsLeft(remaining);
      if (remaining <= 0) {
        clearInterval(interval);
        dismissTask();
      }
    }, 1000);

    return () => {
      clearTimeout(initTimer);
      clearInterval(interval);
    };
  }, [shouldAutoDismiss, task, dismissTask]);

  if (!task) return null;

  const isCompleted = task.status === 'completed';
  const isError = task.status === 'error';
  const isCancelled = task.status === 'cancelled';

  return (
    <div className="fixed bottom-5 right-5 z-[1000] w-[min(360px,calc(100vw-24px))] rounded-xl border border-border/70 bg-card/95 backdrop-blur-lg shadow-2xl overflow-hidden animate-fade-in">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 bg-muted/40 border-b border-border/50">
        <div className="flex items-center gap-2 min-w-0">
          {isActive ? (
            <Loader2 className="h-4 w-4 animate-spin text-blue-500 shrink-0" />
          ) : isCompleted ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
          ) : isCancelled ? (
            <Ban className="h-4 w-4 text-amber-500 shrink-0" />
          ) : (
            <AlertTriangle className="h-4 w-4 text-red-500 shrink-0" />
          )}
          <div className="min-w-0">
            <p className="text-xs font-bold text-foreground truncate">
              {isActive
                ? `Uploading to ${task.repoName}`
                : isCompleted
                  ? `Uploaded to ${task.repoName}`
                  : isCancelled
                    ? `Cancelled (${task.repoName})`
                    : `Failed (${task.repoName})`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {shouldAutoDismiss && secondsLeft !== null && (
            <span
              className="text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/50"
              title="Auto-closing"
            >
              {secondsLeft}s
            </span>
          )}
          <button
            type="button"
            onClick={() => setMinimized((m) => !m)}
            title={minimized ? 'Expand' : 'Minimize'}
            className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition"
          >
            {minimized ? <Maximize2 className="h-3.5 w-3.5" /> : <Minimize2 className="h-3.5 w-3.5" />}
          </button>
          {!isActive && (
            <button
              type="button"
              onClick={dismissTask}
              title="Dismiss"
              className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      {!minimized && (
        <div className="p-3.5 flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground truncate" title={task.commitMessage}>
              <Upload className="inline h-3 w-3 mr-1 -mt-0.5 text-blue-500" />
              {task.commitMessage}
            </span>
            <div className="flex items-center gap-1.5 shrink-0 font-mono text-[11px]">
              {task.totalBytes > 0 && (
                <span className="text-muted-foreground">
                  {(task.totalBytes / (1024 * 1024)).toFixed(2)} MB
                </span>
              )}
              {task.totalChunks > 0 && (
                <span className="font-semibold text-foreground">
                  {task.progress}%
                </span>
              )}
            </div>
          </div>

          {isActive && (
            <>
              <Progress value={task.progress} className="h-1.5" />
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground truncate">
                  {task.statusText}
                  {task.totalChunks > 1 && task.status === 'uploading'
                    ? ` (${task.uploadedChunks}/${task.totalChunks})`
                    : ''}
                </span>
                <button
                  type="button"
                  onClick={cancelUpload}
                  className="shrink-0 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-[11px] font-semibold text-red-500 hover:bg-red-500/20 transition"
                >
                  Cancel
                </button>
              </div>
            </>
          )}

          {isCompleted && (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                Commit <code className="font-mono">{task.commitHash}</code> ({task.fileCount} files)
              </span>
              <Link
                to={`/repo/${task.owner}/${task.repoName}`}
                className="text-blue-500 hover:underline font-medium shrink-0"
              >
                Open repo →
              </Link>
            </div>
          )}

          {(isError || isCancelled) && task.error && (
            <p
              className={cn(
                'text-[11px] leading-snug break-words',
                isCancelled ? 'text-amber-600 dark:text-amber-400' : 'text-red-500',
              )}
            >
              {task.error}
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export default BackgroundUploadWidget;

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useUpload } from '@/context/UploadContext';
import { Progress } from '@/components/ui/progress';
import {
  Loader2, CheckCircle2, AlertTriangle, X, Ban, Minimize2, Maximize2, Upload, GripHorizontal, RotateCcw,
} from 'lucide-react';
import { cn } from '@/lib/utils';

const AUTO_DISMISS_SECONDS = 30;
const POS_LS_KEY = 'ap_cloud_upload_widget_pos_v1';

interface WidgetPos {
  x: number;
  y: number;
}

function clampPosition(pos: WidgetPos, width: number, height: number): WidgetPos {
  if (typeof window === 'undefined') return pos;
  const maxX = Math.max(8, window.innerWidth - width - 8);
  const maxY = Math.max(8, window.innerHeight - height - 8);
  return {
    x: Math.min(Math.max(8, pos.x), maxX),
    y: Math.min(Math.max(8, pos.y), maxY),
  };
}

function loadSavedPosition(): WidgetPos | null {
  try {
    const raw = localStorage.getItem(POS_LS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WidgetPos>;
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

const BackgroundUploadWidget: React.FC = () => {
  const { task, isActive, canRetry, retryUpload, cancelUpload, dismissTask } = useUpload();
  const [minimized, setMinimized] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [position, setPosition] = useState<WidgetPos | null>(() => loadSavedPosition());
  const [isDragging, setIsDragging] = useState(false);

  const widgetRef = useRef<HTMLDivElement>(null);
  const dragOffsetRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });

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

  // Keep widget inside viewport if window resizes or size changes (minimize/expand)
  useEffect(() => {
    const handleResize = () => {
      if (!position || !widgetRef.current) return;
      const rect = widgetRef.current.getBoundingClientRect();
      setPosition((prev) => (prev ? clampPosition(prev, rect.width, rect.height) : prev));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [position]);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a')) return;
    const el = widgetRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    dragOffsetRef.current = {
      dx: e.clientX - rect.left,
      dy: e.clientY - rect.top,
    };
    setPosition({ x: rect.left, y: rect.top });
    setIsDragging(true);
    e.preventDefault();
  }, []);

  useEffect(() => {
    if (!isDragging) return;

    const handleMove = (e: PointerEvent) => {
      const el = widgetRef.current;
      const width = el?.offsetWidth ?? 320;
      const height = el?.offsetHeight ?? 120;
      const next = clampPosition(
        {
          x: e.clientX - dragOffsetRef.current.dx,
          y: e.clientY - dragOffsetRef.current.dy,
        },
        width,
        height,
      );
      setPosition(next);
    };

    const handleUp = () => {
      setIsDragging(false);
      setPosition((prev) => {
        if (prev) {
          try {
            localStorage.setItem(POS_LS_KEY, JSON.stringify(prev));
          } catch {
            // ignore
          }
        }
        return prev;
      });
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };
  }, [isDragging]);

  if (!task) return null;

  const isCompleted = task.status === 'completed';
  const isError = task.status === 'error';
  const isCancelled = task.status === 'cancelled';
  const isRelease = task.kind === 'release';

  const posStyle: React.CSSProperties | undefined = position
    ? { left: `${position.x}px`, top: `${position.y}px`, right: 'auto', bottom: 'auto' }
    : undefined;

  return (
    <div
      ref={widgetRef}
      style={posStyle}
      className={cn(
        'ap-pop-in fixed z-[1000] rounded-xl border border-border/80 bg-card/95 backdrop-blur-lg shadow-2xl overflow-hidden select-none',
        !position && 'bottom-4 right-4 sm:bottom-5 sm:right-5',
        minimized ? 'w-[min(280px,calc(100vw-20px))]' : 'w-[min(360px,calc(100vw-20px))]',
        isDragging ? 'ring-2 ring-blue-500/40 shadow-blue-500/10' : 'transition-[width] duration-200',
      )}
    >
      {/* Draggable Header */}
      <div
        onPointerDown={handlePointerDown}
        title="ลากเพื่อย้ายตำแหน่ง"
        className={cn(
          'flex items-center justify-between gap-2 px-3 py-2.5 bg-muted/50 border-b border-border/50 touch-none',
          isDragging ? 'cursor-grabbing' : 'cursor-grab',
        )}
      >
        <div className="flex items-center gap-2 min-w-0">
          <GripHorizontal className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0" />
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
                ? `${isRelease ? 'Release' : 'Uploading'} · ${task.repoName}`
                : isCompleted
                  ? `Uploaded · ${task.repoName}`
                  : isCancelled
                    ? `Cancelled (${task.repoName})`
                    : `Failed (${task.repoName})`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {minimized && isActive && (
            <span className="text-[11px] font-mono font-semibold text-blue-500 px-1">
              {task.progress}%
            </span>
          )}
          {shouldAutoDismiss && secondsLeft !== null && (
            <span
              className="text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/60"
              title="Auto-closing"
            >
              {secondsLeft}s
            </span>
          )}
          {minimized && (isError || isCancelled) && canRetry && (
            <button
              type="button"
              onClick={() => void retryUpload()}
              title="Try Again"
              className="rounded-md p-1 text-blue-500 hover:bg-blue-500/10 transition"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setMinimized((m) => !m)}
            title={minimized ? 'Expand' : 'Minimize'}
            className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted/70 transition"
          >
            {minimized ? <Maximize2 className="h-3.5 w-3.5" /> : <Minimize2 className="h-3.5 w-3.5" />}
          </button>
          {!isActive && (
            <button
              type="button"
              onClick={dismissTask}
              title="Dismiss"
              className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted/70 transition"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Slim progress strip when minimized */}
      {minimized && isActive && (
        <Progress value={task.progress} className="h-1 rounded-none" />
      )}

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
              {(task.totalChunks > 0 || isActive) && (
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
              <span className="text-emerald-600 dark:text-emerald-400 font-medium truncate">
                {isRelease
                  ? `Release v${task.commitHash} published`
                  : `Commit ${task.commitHash} (${task.fileCount} files)`}
              </span>
              <Link
                to={
                  isRelease
                    ? task.owner === 'admin'
                      ? '/cloud-admin'
                      : `/repo/${task.owner}/${task.repoName}/releases`
                    : `/repo/${task.owner}/${task.repoName}`
                }
                className="text-blue-500 hover:underline font-medium shrink-0"
              >
                {isRelease ? 'View →' : 'Open repo →'}
              </Link>
            </div>
          )}

          {(isError || isCancelled) && (
            <div className="flex flex-col gap-2">
              {task.error && (
                <p
                  className={cn(
                    'text-[11px] leading-snug break-words',
                    isCancelled ? 'text-amber-600 dark:text-amber-400' : 'text-red-500',
                  )}
                >
                  {task.error}
                </p>
              )}
              {canRetry && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void retryUpload()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/30 bg-blue-500/10 px-2.5 py-1 text-[11px] font-semibold text-blue-500 hover:bg-blue-500/20 transition"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Try Again
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default BackgroundUploadWidget;

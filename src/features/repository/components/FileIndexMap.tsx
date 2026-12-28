import React, { useMemo, useState, useRef, useEffect, useCallback } from 'react';
import {
  ZoomIn, ZoomOut, RotateCcw, Folder, GitCommit, Lock,
  HardDrive, Layers, Hash, Search, Eye, Plus, Pencil, CheckCircle2, X,
} from 'lucide-react';
import { FileTypeIcon } from '@/components/common/FileTypeIcon';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import type { CommitFileIndex, CommitFileIndexEntry } from '@/lib/fileIndex';

interface FileIndexMapProps {
  index: CommitFileIndex;
  isAdmin: boolean;
  initialMode?: 'all' | 'changes';
  allowModeSwitch?: boolean;
  heightClass?: string;
}

const MIN_SCALE = 0.4;
const MAX_SCALE = 2.2;
const DRAG_THRESHOLD_PX = 5;

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(value.toFixed(3))));
}

interface SafariGestureEvent extends Event {
  scale: number;
  clientX?: number;
  clientY?: number;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

const STATUS_STYLE: Record<
  CommitFileIndexEntry['status'],
  { label: string; badge: string; dot: string; border: string }
> = {
  added: {
    label: 'Added',
    badge: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
    dot: 'bg-emerald-400',
    border: 'border-emerald-500/30 hover:border-emerald-400/60',
  },
  modified: {
    label: 'Modified',
    badge: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
    dot: 'bg-amber-400',
    border: 'border-amber-500/30 hover:border-amber-400/60',
  },
  unchanged: {
    label: 'Inherited',
    badge: 'bg-blue-500/10 text-blue-400 border-blue-500/25',
    dot: 'bg-blue-400/70',
    border: 'border-border/50 hover:border-blue-400/40',
  },
};

const InspectorDetails: React.FC<{ file: CommitFileIndexEntry }> = ({ file }) => (
  <div className="flex flex-col gap-2.5 text-xs">
    <div className="rounded-lg border border-border/60 bg-background/60 p-3">
      <div className="flex items-center gap-2 min-w-0">
        <FileTypeIcon filename={file.file_name} className="h-4 w-4" />
        <p className="font-semibold text-sm break-all">{file.file_name}</p>
      </div>
      <p className="font-mono text-[11px] text-muted-foreground break-all mt-0.5">
        {file.path}
      </p>
    </div>

    <div className="grid grid-cols-2 gap-2">
      <div className="rounded-lg border border-border/50 bg-background/40 p-2.5">
        <span className="text-[10px] text-muted-foreground block">Status</span>
        <span
          className={`inline-block mt-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
            STATUS_STYLE[file.status].badge
          }`}
        >
          {STATUS_STYLE[file.status].label}
        </span>
      </div>
      <div className="rounded-lg border border-border/50 bg-background/40 p-2.5">
        <span className="text-[10px] text-muted-foreground block">Size</span>
        <span className="font-mono font-semibold mt-1 block">
          {formatBytes(file.size_bytes)}
        </span>
      </div>
    </div>

    <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 space-y-1.5">
      <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
        <GitCommit className="h-3 w-3" /> Origin Commit
      </div>
      <code className="block font-mono text-[11px] text-blue-400">
        {file.origin_commit_hash}
      </code>
    </div>

    <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 space-y-1">
      <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
        <Hash className="h-3 w-3" /> Content Hash (SHA-256)
      </div>
      <code className="block font-mono text-[10px] text-muted-foreground break-all">
        {file.content_hash}
      </code>
    </div>

    <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 space-y-1">
      <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
        <HardDrive className="h-3 w-3" /> Storage Source ({file.storage_source})
      </div>
      <code className="block font-mono text-[10px] text-muted-foreground break-all">
        {file.storage_path}
      </code>
    </div>

    <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 flex items-center justify-between">
      <span className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
        <Eye className="h-3 w-3" /> Visibility
      </span>
      <Badge
        variant="outline"
        className={
          file.visibility === 'private'
            ? 'text-orange-400 border-orange-500/30 bg-orange-500/10 text-[10px]'
            : 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10 text-[10px]'
        }
      >
        {file.visibility}
      </Badge>
    </div>
  </div>
);

const FileIndexMap: React.FC<FileIndexMapProps> = ({
  index,
  isAdmin,
  initialMode = 'all',
  allowModeSwitch = true,
  heightClass = 'h-[540px]',
}) => {
  const [mode, setMode] = useState<'all' | 'changes'>(initialMode);
  const [search, setSearch] = useState('');
  const [selectedFile, setSelectedFile] = useState<CommitFileIndexEntry | null>(null);

  // Pan & Zoom state
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const scaleRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    captured: boolean;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
    captured: false,
  });
  const pinchStateRef = useRef<{
    active: boolean;
    initialDist: number;
    initialScale: number;
    worldMidX: number;
    worldMidY: number;
  }>({
    active: false,
    initialDist: 0,
    initialScale: 1,
    worldMidX: 0,
    worldMidY: 0,
  });
  const gestureStartScaleRef = useRef(1);
  const didDragRef = useRef(false);
  const folderScrollRef = useRef<{
    active: boolean;
    el: HTMLElement | null;
    startX: number;
    startY: number;
    startScrollTop: number;
    captured: boolean;
  }>({
    active: false,
    el: null,
    startX: 0,
    startY: 0,
    startScrollTop: 0,
    captured: false,
  });

  // Filter out private entries for non-admins
  const visibleEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    return index.files.filter((entry) => {
      if (!isAdmin && entry.visibility === 'private') return false;
      if (mode === 'changes' && entry.status === 'unchanged') return false;
      if (q && !entry.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [index.files, isAdmin, mode, search]);

  const changesSummary = useMemo(() => {
    let changeBytes = 0;
    let added = 0;
    let modified = 0;
    for (const f of index.files) {
      if (!isAdmin && f.visibility === 'private') continue;
      if (f.status === 'added') {
        added++;
        changeBytes += f.size_bytes;
      } else if (f.status === 'modified') {
        modified++;
        changeBytes += f.size_bytes;
      }
    }
    return { changeBytes, added, modified, total: added + modified };
  }, [index.files, isAdmin]);

  // Group into folder clusters
  const folderGroups = useMemo(() => {
    const map = new Map<string, CommitFileIndexEntry[]>();
    for (const entry of visibleEntries) {
      const folder = entry.folder_path || '(root)';
      const arr = map.get(folder);
      if (arr) arr.push(entry);
      else map.set(folder, [entry]);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [visibleEntries]);

  const applyZoomAtPoint = useCallback((nextScaleRaw: number, clientX: number, clientY: number) => {
    const el = canvasRef.current;
    const prevScale = scaleRef.current;
    const nextScale = clampScale(nextScaleRaw);
    if (nextScale === prevScale) return;

    const prevPan = panRef.current;
    let nextPan = prevPan;
    if (el) {
      const rect = el.getBoundingClientRect();
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      const ratio = nextScale / prevScale;
      nextPan = {
        x: localX - (localX - prevPan.x) * ratio,
        y: localY - (localY - prevPan.y) * ratio,
      };
    }

    scaleRef.current = nextScale;
    panRef.current = nextPan;
    setScale(nextScale);
    setPan(nextPan);
  }, []);

  const zoomByStep = useCallback(
    (delta: number) => {
      const el = canvasRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        applyZoomAtPoint(
          scaleRef.current + delta,
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
      } else {
        const nextScale = clampScale(scaleRef.current + delta);
        scaleRef.current = nextScale;
        setScale(nextScale);
      }
    },
    [applyZoomAtPoint],
  );

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;

    const onNativeWheel = (e: WheelEvent) => {
      // Trackpad two-finger pinch (Chrome/Edge/Firefox) sets ctrlKey=true; Cmd+Wheel sets metaKey=true.
      // Must be non-passive so e.preventDefault() stops the browser from zooming the whole page.
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();

        const rawDelta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        const clampedDelta = Math.max(-120, Math.min(120, rawDelta));
        const sensitivity = Math.abs(clampedDelta) < 30 ? 0.008 : 0.0015;
        const factor = Math.exp(-clampedDelta * sensitivity);

        applyZoomAtPoint(scaleRef.current * factor, e.clientX, e.clientY);
      }
    };

    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gestureStartScaleRef.current = scaleRef.current;
    };

    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const ge = e as SafariGestureEvent;
      if (typeof ge.scale === 'number' && Number.isFinite(ge.scale) && ge.scale > 0) {
        const rect = el.getBoundingClientRect();
        const cx = typeof ge.clientX === 'number' ? ge.clientX : rect.left + rect.width / 2;
        const cy = typeof ge.clientY === 'number' ? ge.clientY : rect.top + rect.height / 2;
        applyZoomAtPoint(gestureStartScaleRef.current * ge.scale, cx, cy);
      }
    };

    const onGestureEnd = (e: Event) => {
      e.preventDefault();
    };

    el.addEventListener('wheel', onNativeWheel, { passive: false });
    el.addEventListener('gesturestart', onGestureStart, { passive: false });
    el.addEventListener('gesturechange', onGestureChange, { passive: false });
    el.addEventListener('gestureend', onGestureEnd, { passive: false });

    return () => {
      el.removeEventListener('wheel', onNativeWheel);
      el.removeEventListener('gesturestart', onGestureStart);
      el.removeEventListener('gesturechange', onGestureChange);
      el.removeEventListener('gestureend', onGestureEnd);
    };
  }, [applyZoomAtPoint]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if ((e.target as HTMLElement).closest('input, textarea, select')) return;

    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 1) {
      didDragRef.current = false;
      pinchStateRef.current.active = false;
      folderScrollRef.current.active = false;

      const scrollArea = (e.target as HTMLElement).closest('[data-folder-scroll]') as HTMLElement | null;
      if (scrollArea && scrollArea.scrollHeight > scrollArea.clientHeight && e.pointerType !== 'mouse') {
        dragStateRef.current.active = false;
        folderScrollRef.current = {
          active: true,
          el: scrollArea,
          startX: e.clientX,
          startY: e.clientY,
          startScrollTop: scrollArea.scrollTop,
          captured: false,
        };
        return;
      }

      const isInteractiveButton = Boolean((e.target as HTMLElement).closest('button'));
      let captured = false;
      if (!isInteractiveButton) {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
          captured = true;
        } catch {
          captured = false;
        }
      }
      dragStateRef.current = {
        active: true,
        startX: e.clientX,
        startY: e.clientY,
        origX: panRef.current.x,
        origY: panRef.current.y,
        captured,
      };
    } else if (activePointersRef.current.size >= 2) {
      didDragRef.current = true;
      dragStateRef.current.active = false;
      folderScrollRef.current.active = false;
      const pts = Array.from(activePointersRef.current.values());
      const p1 = pts[0];
      const p2 = pts[1];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const rect = e.currentTarget.getBoundingClientRect();
      const midX = (p1.x + p2.x) / 2 - rect.left;
      const midY = (p1.y + p2.y) / 2 - rect.top;
      const curScale = scaleRef.current;
      const curPan = panRef.current;
      pinchStateRef.current = {
        active: true,
        initialDist: Math.max(dist, 1),
        initialScale: curScale,
        worldMidX: (midX - curPan.x) / curScale,
        worldMidY: (midY - curPan.y) / curScale,
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pinchStateRef.current.active && activePointersRef.current.size >= 2) {
      const pts = Array.from(activePointersRef.current.values());
      const p1 = pts[0];
      const p2 = pts[1];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const nextScale = clampScale(
        pinchStateRef.current.initialScale * (dist / pinchStateRef.current.initialDist),
      );
      const rect = e.currentTarget.getBoundingClientRect();
      const currMidX = (p1.x + p2.x) / 2 - rect.left;
      const currMidY = (p1.y + p2.y) / 2 - rect.top;
      const nextPan = {
        x: currMidX - pinchStateRef.current.worldMidX * nextScale,
        y: currMidY - pinchStateRef.current.worldMidY * nextScale,
      };

      scaleRef.current = nextScale;
      panRef.current = nextPan;
      setScale(nextScale);
      setPan(nextPan);
      return;
    }

    if (folderScrollRef.current.active && activePointersRef.current.size === 1) {
      const fs = folderScrollRef.current;
      const dx = e.clientX - fs.startX;
      const dy = e.clientY - fs.startY;
      if (!didDragRef.current && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        didDragRef.current = true;
        if (!fs.captured) {
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
            fs.captured = true;
          } catch {
            // ignore if pointer already ended
          }
        }
      }
      if (didDragRef.current && fs.el) {
        fs.el.scrollTop = fs.startScrollTop - dy / scaleRef.current;
      }
      return;
    }

    if (dragStateRef.current.active && activePointersRef.current.size === 1) {
      const dx = e.clientX - dragStateRef.current.startX;
      const dy = e.clientY - dragStateRef.current.startY;
      if (!didDragRef.current && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        didDragRef.current = true;
        if (!dragStateRef.current.captured) {
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStateRef.current.captured = true;
          } catch {
            // ignore if pointer already ended
          }
        }
      }
      if (didDragRef.current || dragStateRef.current.captured) {
        const nextPan = {
          x: dragStateRef.current.origX + dx,
          y: dragStateRef.current.origY + dy,
        };
        panRef.current = nextPan;
        setPan(nextPan);
      }
    }
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (activePointersRef.current.size === 1) {
      pinchStateRef.current.active = false;
      folderScrollRef.current.active = false;
      const remaining = Array.from(activePointersRef.current.values())[0];
      dragStateRef.current = {
        active: true,
        startX: remaining.x,
        startY: remaining.y,
        origX: panRef.current.x,
        origY: panRef.current.y,
        captured: false,
      };
    } else if (activePointersRef.current.size === 0) {
      pinchStateRef.current.active = false;
      folderScrollRef.current.active = false;
      folderScrollRef.current.captured = false;
      folderScrollRef.current.el = null;
      dragStateRef.current.active = false;
      dragStateRef.current.captured = false;
      if (didDragRef.current) {
        window.setTimeout(() => {
          didDragRef.current = false;
        }, 0);
      }
    }
  };

  const resetView = () => {
    scaleRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  return (
    <div className="rounded-xl border border-border/60 bg-card overflow-hidden shadow-sm">
      {/* Summary Header */}
      <div className="bg-muted/40 px-3 sm:px-4 py-2.5 sm:py-3 border-b border-border/60 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 sm:gap-3">
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs">
          <Badge variant="outline" className="font-mono text-blue-400 border-blue-500/30 bg-blue-500/10 text-[10px] sm:text-xs px-1.5 sm:px-2">
            <GitCommit className="h-3 w-3 mr-1" />
            {index.commit_hash.slice(0, 7)}
          </Badge>
          <span className="text-muted-foreground font-medium">
            {index.summary.total_files} files · {index.summary.total_folders} folders ·{' '}
            <strong className="text-foreground font-mono">{formatBytes(index.summary.total_size_bytes)}</strong>
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 px-1.5 sm:px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
            <Plus className="h-2.5 w-2.5" /> {index.summary.added_count} added
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 border border-amber-500/25 px-1.5 sm:px-2 py-0.5 text-[10px] font-semibold text-amber-400">
            <Pencil className="h-2.5 w-2.5" /> {index.summary.modified_count} modified
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 border border-blue-500/25 px-1.5 sm:px-2 py-0.5 text-[10px] font-semibold text-blue-400">
            <CheckCircle2 className="h-2.5 w-2.5" /> {index.summary.unchanged_count} inherited
          </span>
        </div>

        {/* Controls: Mode switch + Search + Zoom */}
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          {allowModeSwitch && (
            <div className="inline-flex rounded-lg border border-border/60 bg-background/60 p-0.5 text-[10px] sm:text-[11px] w-full sm:w-auto">
              <button
                type="button"
                onClick={() => setMode('all')}
                className={`flex-1 sm:flex-none px-2 sm:px-2.5 py-1 rounded-md font-medium transition whitespace-nowrap ${
                  mode === 'all' ? 'bg-blue-600 text-white' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                All Project ({index.summary.total_files})
              </button>
              <button
                type="button"
                onClick={() => setMode('changes')}
                className={`flex-1 sm:flex-none px-2 sm:px-2.5 py-1 rounded-md font-medium transition whitespace-nowrap ${
                  mode === 'changes' ? 'bg-emerald-600 text-white' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Changes ({changesSummary.total} · {formatBytes(changesSummary.changeBytes)})
              </button>
            </div>
          )}

          <div className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2.5 py-1 text-xs flex-1 sm:flex-none min-w-[110px]">
            <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter path..."
              className="w-full sm:w-32 bg-transparent outline-none text-xs placeholder:text-muted-foreground"
            />
          </div>

          <div className="inline-flex items-center gap-1 rounded-lg border border-border/60 bg-background/60 px-1.5 py-0.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0"
              title="Zoom out"
              onClick={() => zoomByStep(-0.15)}
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </Button>
            <span className="font-mono text-[11px] w-10 text-center">{Math.round(scale * 100)}%</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0"
              title="Zoom in"
              onClick={() => zoomByStep(0.15)}
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0"
              title="Reset pan & zoom"
              onClick={resetView}
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>

      {/* Main split: Pan/Zoom Map Canvas + File Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_310px]">
        <div
          ref={canvasRef}
          className={`relative ${heightClass} overflow-hidden bg-[#0b0f17] cursor-grab active:cursor-grabbing select-none touch-none overscroll-contain`}
          style={{
            backgroundImage: 'radial-gradient(rgba(148,163,184,0.14) 1px, transparent 1px)',
            backgroundSize: '20px 20px',
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUpOrCancel}
          onPointerCancel={handlePointerUpOrCancel}
        >
          <div className="absolute top-3 left-3 z-10 rounded-md bg-black/50 backdrop-blur border border-white/10 px-2.5 py-1 text-[10px] text-muted-foreground pointer-events-none">
            Drag to pan · Pinch or Ctrl+Wheel to zoom · Click a file to inspect
          </div>

          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
              transformOrigin: 'top left',
            }}
            className="p-8 pt-12 min-w-max"
          >
            {/* Commit Root Node */}
            <div className="inline-flex items-center gap-2.5 rounded-xl border border-blue-500/40 bg-blue-500/10 px-4 py-2.5 mb-6 shadow-md">
              <GitCommit className="h-4 w-4 text-blue-400" />
              <div>
                <div className="text-xs font-bold text-foreground font-mono">
                  Commit {index.commit_hash.slice(0, 7)}
                  {index.parent_commit_hash ? (
                    <span className="text-muted-foreground font-normal">
                      {' '}← parent {index.parent_commit_hash.slice(0, 7)}
                    </span>
                  ) : null}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {visibleEntries.length} shown · mode: {index.storage_mode} ({index.chunk_count}{' '}
                  {index.chunk_count === 1 ? 'chunk' : 'chunks'})
                </div>
              </div>
            </div>

            {folderGroups.length === 0 ? (
              <div className="rounded-xl border border-border/50 bg-card/60 p-8 text-center text-xs text-muted-foreground max-w-sm">
                {mode === 'changes'
                  ? 'No newly added or modified files match in this commit.'
                  : 'No files match the current filter.'}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 items-start">
                {folderGroups.map(([folder, entries]) => {
                  const folderBytes = entries.reduce((acc, e) => acc + e.size_bytes, 0);
                  return (
                    <div
                      key={folder}
                      className="rounded-xl border border-border/60 bg-card/90 backdrop-blur-sm p-3 shadow-sm min-w-[250px] max-w-[340px]"
                    >
                      <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-border/50">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Folder className="h-3.5 w-3.5 text-blue-400 shrink-0" />
                          <span className="text-xs font-semibold truncate" title={folder}>
                            {folder}
                          </span>
                        </div>
                        <span className="text-[10px] font-mono text-muted-foreground shrink-0">
                          {entries.length} · {formatBytes(folderBytes)}
                        </span>
                      </div>

                      <div
                        data-folder-scroll="true"
                        className="flex flex-col gap-1 max-h-56 overflow-y-auto overscroll-contain pr-1"
                      >
                        {entries.map((entry) => {
                          const st = STATUS_STYLE[entry.status];
                          const isSelected = selectedFile?.path === entry.path;
                          return (
                            <button
                              key={entry.path}
                              type="button"
                              onClick={() => {
                                if (didDragRef.current) return;
                                setSelectedFile(entry);
                              }}
                              className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-left transition ${
                                isSelected
                                  ? 'border-blue-500 bg-blue-500/15'
                                  : `bg-background/50 ${st.border}`
                              }`}
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${st.dot}`} />
                                <FileTypeIcon filename={entry.file_name} className="h-3.5 w-3.5" />
                                <span className="text-[11px] font-medium truncate" title={entry.path}>
                                  {entry.file_name}
                                </span>
                                {entry.visibility === 'private' && (
                                  <Lock className="h-2.5 w-2.5 text-orange-400 shrink-0" />
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <span className="text-[10px] font-mono text-muted-foreground">
                                  {formatBytes(entry.size_bytes)}
                                </span>
                                <span
                                  className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${st.badge}`}
                                >
                                  {st.label}
                                </span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* File Inspector Sidebar (Desktop) */}
        <div className="hidden lg:flex border-l border-border/60 bg-muted/15 p-4 flex-col gap-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              Node Inspector
            </span>
            {selectedFile && (
              <button
                type="button"
                onClick={() => setSelectedFile(null)}
                className="text-muted-foreground hover:text-foreground"
                title="Clear selection"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {!selectedFile ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-8 text-xs text-muted-foreground gap-2">
              <Layers className="h-8 w-8 opacity-40" />
              <p>Click any file node on the map to inspect its size, origin commit, SHA-256 hash, storage source, and visibility.</p>
            </div>
          ) : (
            <InspectorDetails file={selectedFile} />
          )}
        </div>
      </div>

      {/* File Inspector Slide-Up Bottom Sheet (Mobile) */}
      {selectedFile && (
        <div
          className="ap-backdrop-in lg:hidden fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-[2px]"
          onClick={() => setSelectedFile(null)}
        >
          <div
            className="ap-sheet-slide-up w-full max-w-lg rounded-t-2xl border-t border-x border-border/70 bg-card shadow-2xl p-4 pb-6 max-h-[82vh] overflow-y-auto overscroll-contain flex flex-col gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto w-10 h-1 rounded-full bg-muted-foreground/30 -mt-1 mb-0.5 shrink-0" />
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                Node Inspector
              </span>
              <button
                type="button"
                onClick={() => setSelectedFile(null)}
                className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
                title="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <InspectorDetails file={selectedFile} />
          </div>
        </div>
      )}
    </div>
  );
};

export default FileIndexMap;

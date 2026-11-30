import React, { useMemo, useState, useRef } from 'react';
import {
  ZoomIn, ZoomOut, RotateCcw, Folder, FileText, GitCommit, Lock,
  HardDrive, Layers, Hash, Search, Eye, Plus, Pencil, CheckCircle2, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import type { CommitFileIndex, CommitFileIndexEntry } from '../lib/fileIndex';

interface FileIndexMapProps {
  index: CommitFileIndex;
  isAdmin: boolean;
  initialMode?: 'all' | 'changes';
  allowModeSwitch?: boolean;
  heightClass?: string;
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
  const draggingRef = useRef<{ active: boolean; startX: number; startY: number; origX: number; origY: number }>({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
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

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Only pan when dragging background/canvas, not interactive buttons
    if ((e.target as HTMLElement).closest('button, input')) return;
    draggingRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current.active) return;
    setPan({
      x: draggingRef.current.origX + (e.clientX - draggingRef.current.startX),
      y: draggingRef.current.origY + (e.clientY - draggingRef.current.startY),
    });
  };

  const handlePointerUp = () => {
    draggingRef.current.active = false;
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.12 : -0.12;
      setScale((s) => Math.min(2.2, Math.max(0.4, Number((s + delta).toFixed(2)))));
    }
  };

  const resetView = () => {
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
              onClick={() => setScale((s) => Math.max(0.4, Number((s - 0.15).toFixed(2))))}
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
              onClick={() => setScale((s) => Math.min(2.2, Number((s + 0.15).toFixed(2))))}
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
          className={`relative ${heightClass} overflow-hidden bg-[#0b0f17] cursor-grab active:cursor-grabbing select-none`}
          style={{
            backgroundImage: 'radial-gradient(rgba(148,163,184,0.14) 1px, transparent 1px)',
            backgroundSize: '20px 20px',
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onWheel={handleWheel}
        >
          <div className="absolute top-3 left-3 z-10 rounded-md bg-black/50 backdrop-blur border border-white/10 px-2.5 py-1 text-[10px] text-muted-foreground pointer-events-none">
            Drag to pan · Ctrl+Wheel or buttons to zoom · Click a file to inspect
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

                      <div className="flex flex-col gap-1 max-h-56 overflow-y-auto pr-1">
                        {entries.map((entry) => {
                          const st = STATUS_STYLE[entry.status];
                          const isSelected = selectedFile?.path === entry.path;
                          return (
                            <button
                              key={entry.path}
                              type="button"
                              onClick={() => setSelectedFile(entry)}
                              className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-left transition ${
                                isSelected
                                  ? 'border-blue-500 bg-blue-500/15'
                                  : `bg-background/50 ${st.border}`
                              }`}
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${st.dot}`} />
                                <FileText className="h-3 w-3 text-muted-foreground shrink-0" />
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

        {/* File Inspector Sidebar */}
        <div className="border-t lg:border-t-0 lg:border-l border-border/60 bg-muted/15 p-4 flex flex-col gap-3">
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
            <div className="flex flex-col gap-2.5 text-xs">
              <div className="rounded-lg border border-border/60 bg-background/60 p-3">
                <p className="font-semibold text-sm break-all">{selectedFile.file_name}</p>
                <p className="font-mono text-[11px] text-muted-foreground break-all mt-0.5">
                  {selectedFile.path}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg border border-border/50 bg-background/40 p-2.5">
                  <span className="text-[10px] text-muted-foreground block">Status</span>
                  <span
                    className={`inline-block mt-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                      STATUS_STYLE[selectedFile.status].badge
                    }`}
                  >
                    {STATUS_STYLE[selectedFile.status].label}
                  </span>
                </div>
                <div className="rounded-lg border border-border/50 bg-background/40 p-2.5">
                  <span className="text-[10px] text-muted-foreground block">Size</span>
                  <span className="font-mono font-semibold mt-1 block">
                    {formatBytes(selectedFile.size_bytes)}
                  </span>
                </div>
              </div>

              <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 space-y-1.5">
                <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <GitCommit className="h-3 w-3" /> Origin Commit
                </div>
                <code className="block font-mono text-[11px] text-blue-400">
                  {selectedFile.origin_commit_hash}
                </code>
              </div>

              <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 space-y-1">
                <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <Hash className="h-3 w-3" /> Content Hash (SHA-256)
                </div>
                <code className="block font-mono text-[10px] text-muted-foreground break-all">
                  {selectedFile.content_hash}
                </code>
              </div>

              <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 space-y-1">
                <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <HardDrive className="h-3 w-3" /> Storage Source ({selectedFile.storage_source})
                </div>
                <code className="block font-mono text-[10px] text-muted-foreground break-all">
                  {selectedFile.storage_path}
                </code>
              </div>

              <div className="rounded-lg border border-border/50 bg-background/40 p-2.5 flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <Eye className="h-3 w-3" /> Visibility
                </span>
                <Badge
                  variant="outline"
                  className={
                    selectedFile.visibility === 'private'
                      ? 'text-orange-400 border-orange-500/30 bg-orange-500/10 text-[10px]'
                      : 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10 text-[10px]'
                  }
                >
                  {selectedFile.visibility}
                </Badge>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default FileIndexMap;

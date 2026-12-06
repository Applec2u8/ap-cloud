import React, { useMemo, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Folder, FolderOpen, ChevronRight, Eye, EyeOff, Loader2, Lock } from 'lucide-react';
import type { RepoFile } from '@/context/RepoContext';
import type { VisibilityMap } from '@/hooks/useFileVisibility';
import { getEffectiveVisibility } from '@/hooks/useFileVisibility';

// ── File icon map ─────────────────────────────────────────────────────
const FILE_ICON_MAP: Record<string, string> = {
  ts: '🔷', tsx: '🔷', js: '🟨', jsx: '🟨',
  json: '📋', md: '📝', html: '🌐', css: '🎨',
  scss: '🎨', svg: '🖼️', png: '🖼️', jpg: '🖼️',
  jpeg: '🖼️', gif: '🖼️', webp: '🖼️',
  env: '🔒', gitignore: '🚫', sql: '🗄️',
  sh: '⚙️', yml: '⚙️', yaml: '⚙️', toml: '⚙️',
  lock: '🔒', zip: '📦', txt: '📄', rs: '🦀',
  py: '🐍', go: '🐹', rb: '💎', php: '🐘',
  java: '☕', kt: '🎯', swift: '🍎', c: '🔵', cpp: '🔵',
  mp4: '🎬', mov: '🎬', webm: '🎬', mkv: '🎬', avi: '🎬',
  m4v: '🎬', wmv: '🎬', flv: '🎬', '3gp': '🎬', ogv: '🎬',
};

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'wmv', 'flv',
  '3gp', '3g2', 'mpeg', 'mpg', 'ts', 'mts', 'm2ts', 'ogv', 'vob', 'rmvb', 'asf',
]);

function isVideoFile(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return VIDEO_EXTENSIONS.has(ext);
}

function fileIcon(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return FILE_ICON_MAP[ext] ?? '📄';
}

// ── Tree building ──────────────────────────────────────────────────────
export interface TreeNode {
  name: string;
  fullPath: string;
  isDir: boolean;
  size?: number;
  children: TreeNode[];
}

function formatNodeSize(bytes?: number): string {
  if (bytes === undefined || bytes === null) return '';
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function buildTree(files: RepoFile[], basePath: string): TreeNode[] {
  const root: TreeNode = { name: '', fullPath: '', isDir: true, children: [] };
  const childMaps = new WeakMap<TreeNode, Map<string, TreeNode>>();

  const getChildMap = (n: TreeNode): Map<string, TreeNode> => {
    let m = childMaps.get(n);
    if (!m) {
      m = new Map();
      childMaps.set(n, m);
    }
    return m;
  };

  const prefix = basePath ? `${basePath}/` : '';
  const relevant = basePath
    ? files.filter(f => f.path.startsWith(prefix))
    : files;

  for (const file of relevant) {
    const relativePath = basePath ? file.path.slice(prefix.length) : file.path;
    if (!relativePath) continue;

    const parts = relativePath.split('/');
    let node = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const isLast = i === parts.length - 1;
      const map = getChildMap(node);
      let child = map.get(part);
      if (!child) {
        const fullPath = basePath
          ? `${basePath}/${parts.slice(0, i + 1).join('/')}`
          : parts.slice(0, i + 1).join('/');
        child = {
          name: part,
          fullPath,
          isDir: !isLast,
          size: isLast ? file.size : undefined,
          children: [],
        };
        map.set(part, child);
        node.children.push(child);
      }
      if (!isLast) node = child;
    }
  }

  const sortAndSum = (nodes: TreeNode[]): TreeNode[] =>
    [...nodes]
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map(n => {
        if (!n.isDir) return n;
        const sortedChildren = sortAndSum(n.children);
        const totalSize = sortedChildren.reduce((sum, c) => sum + (c.size ?? 0), 0);
        return { ...n, size: totalSize, children: sortedChildren };
      });

  return sortAndSum(root.children);
}

// ── Visibility Toggle Button ─────────────────────────────────────────────────
interface VisibilityToggleProps {
  path: string;
  visibilityMap: VisibilityMap;
  onToggle: (path: string, isPublic: boolean) => void;
  saving: boolean;
}

const VisibilityToggle: React.FC<VisibilityToggleProps> = ({ path, visibilityMap, onToggle, saving }) => {
  const effectivePublic = getEffectiveVisibility(path, visibilityMap);
  const selfPublic = path in visibilityMap ? visibilityMap[path] : true;

  const parts = path.split('/');
  let ancestorPrivate = false;
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/');
    if (ancestor in visibilityMap && visibilityMap[ancestor] === false) {
      ancestorPrivate = true;
      break;
    }
  }

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!saving) onToggle(path, !selfPublic);
  };

  return (
    <button
      onClick={handleClick}
      title={
        ancestorPrivate
          ? 'Parent folder is private — make it public first'
          : effectivePublic ? 'Make Private' : 'Make Public'
      }
      disabled={saving || ancestorPrivate}
      className={`
        flex-shrink-0 flex items-center gap-0.5 px-1 py-px rounded text-[9px] font-bold
        transition-all duration-150 select-none border leading-none
        ${saving ? 'opacity-50 cursor-wait' : ancestorPrivate ? 'opacity-25 cursor-not-allowed' : 'cursor-pointer'}
        ${effectivePublic
          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25 hover:bg-emerald-500/20'
          : 'bg-orange-500/10 text-orange-400 border-orange-500/25 hover:bg-orange-500/20'
        }
      `}
    >
      {saving
        ? <Loader2 className="h-2 w-2 animate-spin" />
        : effectivePublic
          ? <Eye className="h-2 w-2" />
          : <EyeOff className="h-2 w-2" />
      }
      <span>{effectivePublic ? 'Pub' : 'Priv'}</span>
    </button>
  );
};

// ── TreeRow (recursive) ──────────────────────────────────────────────────
interface TreeRowProps {
  node: TreeNode;
  depth: number;
  owner: string;
  repoName: string;
  branch: string;
  currentPath: string;
  isAdmin: boolean;
  visibilityMap: VisibilityMap;
  savingPaths: Set<string>;
  onToggleVisibility: (path: string, isPublic: boolean) => void;
}

const TreeRow: React.FC<TreeRowProps> = React.memo(({
  node, depth, owner, repoName, branch, currentPath,
  isAdmin, visibilityMap, savingPaths, onToggleVisibility,
}) => {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const navigate = useNavigate();

  const effectivePublic = useMemo(
    () => getEffectiveVisibility(node.fullPath, visibilityMap),
    [node.fullPath, visibilityMap],
  );

  const handleFolderClick = () => {
    setOpen(o => {
      if (!o && !hasOpened) setHasOpened(true);
      return !o;
    });
  };

  const isVideo = isVideoFile(node.name);

  // Non-admin clicking a private file or anyone clicking a video file: block navigation
  const handleFileClick = () => {
    if (isVideo) return;
    if (!isAdmin && !effectivePublic) return; // blocked
    navigate(`/repo/${owner}/${repoName}/blob/${branch}/${node.fullPath}`);
  };

  const isActive = currentPath === node.fullPath;
  const folderPadding = `calc(var(--tree-base, 8px) + ${depth} * var(--tree-step, 10px))`;
  const filePadding   = `calc(var(--tree-base, 8px) + ${depth} * var(--tree-step, 10px) + var(--tree-file-extra, 14px))`;
  const guideMargin   = `calc(var(--tree-base, 8px) + ${depth} * var(--tree-step, 10px) + 6px)`;
  const saving = savingPaths.has(node.fullPath);
  const isPrivateForUser = !isAdmin && !effectivePublic;

  const childProps = {
    depth: depth + 1, owner, repoName, branch, currentPath,
    isAdmin, visibilityMap, savingPaths, onToggleVisibility,
  };

  if (node.isDir) {
    // Always show total children to admin; for users show all (including dimmed private)
    const totalChildCount = node.children.length;

    return (
      <div>
        <div
          className={`w-full flex items-center justify-between gap-2 py-[5px] text-sm transition-colors group text-left select-none rounded-sm
            ${isPrivateForUser ? 'opacity-30' : (!effectivePublic && isAdmin ? 'opacity-60' : '')}
            ${isActive ? 'bg-blue-500/15 text-blue-400' : 'hover:bg-muted/50'}`}
          style={{ paddingLeft: folderPadding, paddingRight: '10px' }}
        >
          {/* Expand/collapse button — always allowed (even private folders are explorable) */}
          <button
            className="flex items-center gap-1.5 min-w-0 flex-1"
            onClick={handleFolderClick}
            aria-expanded={open}
          >
            <ChevronRight
              className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-200"
              style={{ transform: open ? 'rotate(90deg)' : 'rotate(0deg)' }}
            />
            {open
              ? <FolderOpen className="h-4 w-4 text-blue-400 flex-shrink-0" />
              : <Folder className="h-4 w-4 text-blue-400 fill-blue-400/20 flex-shrink-0" />}
            <span className={`font-medium whitespace-nowrap sm:truncate transition-colors ${isActive ? '' : 'group-hover:text-blue-300'}`}>
              {node.name}
            </span>
            {/* Private lock icon for non-admins */}
            {isPrivateForUser && <Lock className="h-3 w-3 text-orange-400/70 flex-shrink-0 ml-1" />}
          </button>

          {/* Right-side: recursive folder size + item count badge + admin toggle */}
          <div className="flex items-center gap-1.5 flex-shrink-0 ml-2">
            {node.size !== undefined && node.size > 0 && (
              <span className="text-[10px] text-muted-foreground/70 font-mono tabular-nums whitespace-nowrap">
                {formatNodeSize(node.size)}
              </span>
            )}
            {totalChildCount > 0 && (
              <span className="text-[9px] text-muted-foreground/60 font-mono bg-muted/50 border border-border/40 px-1 py-px rounded-full leading-none">
                {totalChildCount}
              </span>
            )}
            {isAdmin && (
              <VisibilityToggle
                path={node.fullPath}
                visibilityMap={visibilityMap}
                onToggle={onToggleVisibility}
                saving={saving}
              />
            )}
          </div>
        </div>

        {/* Smooth expand animation */}
        <div
          className="grid transition-all duration-200 ease-in-out"
          style={{ gridTemplateRows: open ? '1fr' : '0fr' }}
        >
          <div className="overflow-hidden">
            <div
              className="border-l border-border/30"
              style={{ marginLeft: guideMargin }}
            >
              {hasOpened && node.children.map(child => (
                <TreeRow key={child.fullPath} node={child} {...childProps} />
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ── File row ──
  return (
    <div
      className={`w-full flex items-center justify-between gap-2 py-[5px] text-sm transition-colors group text-left select-none rounded-sm
        ${isPrivateForUser ? 'opacity-30' : (!effectivePublic && isAdmin ? 'opacity-60' : '')}
        ${isActive ? 'bg-blue-500/15 text-blue-400' : 'hover:bg-muted/50 text-foreground/90'}`}
      style={{ paddingLeft: filePadding, paddingRight: '10px' }}
    >
      <button
        className={`flex items-center gap-2 min-w-0 flex-1 ${isPrivateForUser || isVideo ? 'cursor-not-allowed' : ''}`}
        onClick={handleFileClick}
        title={
          isVideo
            ? 'ปิดการเปิดดูไฟล์วิดีโอบนหน้าเว็บเพื่อป้องกันเบราว์เซอร์ค้าง'
            : isPrivateForUser
              ? 'This file is private'
              : undefined
        }
      >
        <span className="text-[13px] flex-shrink-0 leading-none">{fileIcon(node.name)}</span>
        <span className={`whitespace-nowrap sm:truncate transition-colors ${isActive ? '' : (!isPrivateForUser && !isVideo ? 'group-hover:text-blue-300' : '')}`}>
          {node.name}
        </span>
        {isVideo && (
          <span className="ml-1 flex-shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1 py-px text-[9px] font-medium text-amber-500 leading-none">
            Video disabled
          </span>
        )}
        {isPrivateForUser && <Lock className="h-3 w-3 text-orange-400/70 flex-shrink-0 ml-1" />}
      </button>

      <div className="flex items-center gap-1.5 flex-shrink-0 ml-2">
        {node.size !== undefined && (
          <span className="text-[11px] font-mono text-muted-foreground/70 flex-shrink-0 tabular-nums whitespace-nowrap">
            {formatNodeSize(node.size)}
          </span>
        )}

        {isAdmin && (
          <VisibilityToggle
            path={node.fullPath}
            visibilityMap={visibilityMap}
            onToggle={onToggleVisibility}
            saving={saving}
          />
        )}
      </div>
    </div>
  );
});

// ── FileExplorer (top-level) ────────────────────────────────────────────
interface FileExplorerProps {
  files: RepoFile[];
  owner: string;
  repoName: string;
  branch: string;
  basePath?: string;
  currentPath?: string;
  isAdmin?: boolean;
  visibilityMap?: VisibilityMap;
  onToggleVisibility?: (path: string, isPublic: boolean) => void;
}

const FileExplorer: React.FC<FileExplorerProps> = ({
  files, owner, repoName, branch,
  basePath = '', currentPath = '',
  isAdmin = false,
  visibilityMap = {},
  onToggleVisibility,
}) => {
  const tree = useMemo(() => buildTree(files, basePath), [files, basePath]);

  const [savingPaths, setSavingPaths] = useState<Set<string>>(new Set());

  const handleToggle = useCallback(async (path: string, isPublic: boolean) => {
    if (!onToggleVisibility) return;
    setSavingPaths(prev => new Set(prev).add(path));
    try {
      await onToggleVisibility(path, isPublic);
    } finally {
      setSavingPaths(prev => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
    }
  }, [onToggleVisibility]);

  if (tree.length === 0) {
    return (
      <div className="py-10 text-center text-sm text-muted-foreground">
        No files in this directory.
      </div>
    );
  }

  const rowProps = {
    owner, repoName, branch, currentPath,
    isAdmin, visibilityMap, savingPaths,
    onToggleVisibility: handleToggle,
  };

  return (
    <div className="py-1 overflow-x-auto [--tree-base:8px] [--tree-step:10px] [--tree-file-extra:14px] sm:[--tree-base:12px] sm:[--tree-step:18px] sm:[--tree-file-extra:20px]">
      <div className="min-w-full w-max sm:w-full">
        {tree.map(node => (
          <TreeRow
            key={node.fullPath}
            node={node}
            depth={0}
            {...rowProps}
          />
        ))}
      </div>
    </div>
  );
};

export default FileExplorer;
export type { RepoFile };

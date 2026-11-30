import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  Upload, X, CheckCircle, Loader2, FolderArchive, FileText, HelpCircle, GitCommit, MessageSquare, Copy, Check
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { useUpload } from '../context/UploadContext';
import {
  analyzeUploadFiles,
  formatBytesToMb,
  formatOversizedFilesError,
  prepareUploadArchive,
  type ArchivePrepareProgress,
  type PreparedUploadArchive,
  type UploadFilesAnalysis,
} from '../lib/uploadPrep';

interface ManualUploadProps {
  owner: string;
  repoName: string;
  onUploadSuccess?: () => void;
}

// ── ap-cloud.json Help Modal ──────────────────────────────────────────────────
const HelpModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [copiedName, setCopiedName] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const jsonCode = `{
  "ignore": [
    "*.log",
    "*.env",
    "coverage/",
    "build/",
    "dist/",
    ".cache/",
    "*.test.ts",
    "__tests__/",
    ".gitignore",
    ".git/",
    "src/__pycache__/",
    ".venv/",
    "node_modules/",
    ".next/",
    ".svelte-kit/",
    "target/",
    "installer_output"
  ]
}`;

  const copyName = () => {
    navigator.clipboard.writeText('ap-cloud.json');
    setCopiedName(true);
    setTimeout(() => setCopiedName(false), 2000);
  };

  const copyCode = () => {
    navigator.clipboard.writeText(jsonCode);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div
        className="relative w-full max-w-lg rounded-2xl border border-border/60 bg-card shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-border/60 bg-muted/40">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-blue-400" />
            <span className="font-semibold text-sm">ap-cloud.json — Configuration Guide</span>
          </div>
          <button onClick={onClose} className="rounded-md p-1.5 hover:bg-muted transition-colors">
            <X className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>

        <div className="p-5 flex flex-col gap-4 max-h-[70vh] overflow-y-auto">
          <p className="text-sm text-muted-foreground leading-relaxed flex items-center flex-wrap gap-1.5">
            Place an
            <span className="inline-flex items-center gap-1 bg-muted px-2 py-0.5 rounded font-mono text-xs text-foreground border border-border/40">
              ap-cloud.json
              <button
                onClick={copyName}
                className="ml-1 text-muted-foreground hover:text-foreground transition-colors"
                title="Copy filename"
              >
                {copiedName ? <Check className="h-3 w-3 text-green-400" /> : <Copy className="h-3 w-3" />}
              </button>
            </span>
            file in the <strong className="text-foreground">root</strong> of your project to customize upload behavior.
          </p>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Full Example</p>
              <button
                onClick={copyCode}
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors bg-muted/50 hover:bg-muted px-2 py-1 rounded-md border border-border/40"
              >
                {copiedCode ? <><Check className="h-3 w-3 text-green-400" /> Copied</> : <><Copy className="h-3 w-3" /> Copy JSON</>}
              </button>
            </div>
            <pre className="rounded-lg bg-[#0d1117] border border-white/8 p-4 text-xs text-[#7ee787] font-mono overflow-x-auto">
              {jsonCode}
            </pre>
          </div>

          <div className="rounded-lg border border-border/40 bg-muted/20 p-4 flex flex-col gap-2">
            <p className="text-xs font-semibold text-foreground">Supported Pattern Types</p>
            <ul className="text-xs text-muted-foreground space-y-1.5">
              <li><code className="bg-muted px-1 rounded text-foreground">*.log</code> — All files with a specific extension</li>
              <li><code className="bg-muted px-1 rounded text-foreground">build/</code> — An entire directory by name</li>
              <li><code className="bg-muted px-1 rounded text-foreground">.env</code> — A specific file in any directory</li>
              <li><code className="bg-muted px-1 rounded text-foreground">src/**/*.test.ts</code> — Glob patterns</li>
            </ul>
          </div>

          <div className="rounded-lg border border-yellow-500/20 bg-yellow-500/5 p-3 text-xs text-muted-foreground">
            <strong className="text-yellow-400">Always excluded by default:</strong>{' '}
            <code className="text-foreground">node_modules</code>, <code className="text-foreground">dist</code>,{' '}
            <code className="text-foreground">.git</code>, <code className="text-foreground">.next</code>
            — even without an <code className="text-foreground">ap-cloud.json</code>.
          </div>
        </div>
      </div>
    </div>
  );
};

// ── Commit Message Modal ──────────────────────────────────────────────────────
const CommitMessageModal: React.FC<{
  fileCount: number;
  analysis: UploadFilesAnalysis | null;
  prepProgress: ArchivePrepareProgress | null;
  preview: PreparedUploadArchive | null;
  isPreviewing: boolean;
  previewError: string | null;
  onConfirm: (message: string) => void;
  onCancel: () => void;
}> = ({
  fileCount,
  analysis,
  prepProgress,
  preview,
  isPreviewing,
  previewError,
  onConfirm,
  onCancel,
}) => {
  const [message, setMessage] = useState('Manual web upload');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const canConfirm = !isPreviewing && !previewError && !!preview && !isSubmitting;

  const triggerConfirm = () => {
    if (!canConfirm) return;
    setIsSubmitting(true);
    onConfirm(message.trim() || 'Manual web upload');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <div className="relative w-full max-w-md rounded-2xl border border-border/60 bg-card shadow-2xl overflow-hidden">
        <div className="flex items-center gap-2 px-5 py-4 border-b border-border/60 bg-muted/40">
          <GitCommit className="h-4 w-4 text-green-400" />
          <span className="font-semibold text-sm">Commit Details</span>
        </div>
        <div className="p-5 flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            Selected <strong className="text-foreground">{fileCount} files</strong>
            {analysis ? (
              <>
                {' '}(<strong className="text-foreground font-mono">{formatBytesToMb(analysis.rawBytes)}</strong> valid)
              </>
            ) : null}
            . Add a commit message to describe your changes.
          </p>

          {/* Pre-upload Size & Chunk Preview */}
          <div className="rounded-xl border border-border/60 bg-muted/30 p-3.5 text-xs flex flex-col gap-2">
            {isPreviewing ? (
              <div className="flex flex-col gap-2 py-0.5">
                <div className="flex items-center justify-between gap-2 text-muted-foreground">
                  <span className="flex items-center gap-2">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500 shrink-0" />
                    <span>Compressing &amp; planning chunks (50 MB/object limit)...</span>
                  </span>
                  <span className="font-mono font-semibold text-foreground shrink-0">
                    {prepProgress ? `${prepProgress.percent}%` : '0%'}
                  </span>
                </div>
                <Progress value={prepProgress?.percent ?? 0} className="h-1.5" />
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>
                    {prepProgress
                      ? `Files: ${prepProgress.processedFiles} / ${prepProgress.totalFiles}`
                      : 'Analyzing files...'}
                  </span>
                  <span className="font-mono">
                    {prepProgress
                      ? `~${formatBytesToMb(prepProgress.compressedBytes)} · ${prepProgress.estimatedChunks} ${prepProgress.estimatedChunks === 1 ? 'chunk' : 'chunks'}`
                      : analysis
                        ? `${formatBytesToMb(analysis.rawBytes)} raw`
                        : ''}
                  </span>
                </div>
              </div>
            ) : previewError ? (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-red-400 leading-relaxed">
                {previewError}
              </div>
            ) : preview ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Original size ({preview.validFilesCount} files)</span>
                  <span className="font-mono font-semibold text-foreground">{formatBytesToMb(preview.rawBytes)}</span>
                </div>
                {preview.largestFile && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Largest single file</span>
                    <span className="font-mono text-muted-foreground truncate max-w-[210px]" title={preview.largestFile.path}>
                      {formatBytesToMb(preview.largestFile.size)}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Compressed ZIP size</span>
                  <span className="font-mono font-semibold text-foreground">{formatBytesToMb(preview.zipBytes)}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Upload mode</span>
                  <span className="font-mono font-semibold text-blue-400">
                    {preview.isDirect
                      ? '1 chunk (direct upload)'
                      : `${preview.chunkCount} chunks × ~${formatBytesToMb(preview.chunkSizeBytes)}`}
                  </span>
                </div>
                {!preview.isDirect && preview.chunkSizes.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {preview.chunkSizes.slice(0, 6).map((sz, idx) => (
                      <span
                        key={idx}
                        className="rounded border border-border/50 bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                      >
                        Chunk {idx + 1}: ~{formatBytesToMb(sz)}
                      </span>
                    ))}
                    {preview.chunkSizes.length > 6 && (
                      <span className="px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                        +{preview.chunkSizes.length - 6} more (~{formatBytesToMb(preview.chunkSizes[preview.chunkSizes.length - 1])} last)
                      </span>
                    )}
                  </div>
                )}
                <div className="border-t border-border/50 pt-2 mt-0.5 flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">Total sent to Supabase</span>
                  <span className="font-mono font-bold text-emerald-400">{formatBytesToMb(preview.zipBytes)}</span>
                </div>
                <p className="text-[11px] text-muted-foreground/90 leading-relaxed">
                  {preview.planReason}
                </p>
                {preview.skippedFilesCount > 0 && (
                  <p className="text-[11px] text-muted-foreground/80">
                    Skipped {preview.skippedFilesCount} ignored files (e.g. node_modules, dist, .git).
                  </p>
                )}
              </>
            ) : null}
          </div>

          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5 block">
              Commit Message
            </label>
            <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-[#0d1117] px-3 py-2.5">
              <MessageSquare className="h-4 w-4 text-muted-foreground flex-shrink-0" />
              <input
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
                placeholder="Describe what changed..."
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && message.trim() && canConfirm) triggerConfirm();
                  if (e.key === 'Escape' && !isSubmitting) onCancel();
                }}
              />
            </div>
          </div>
          <div className="flex gap-3 justify-end">
            <Button variant="outline" size="sm" disabled={isSubmitting} onClick={onCancel}>Cancel</Button>
            <Button
              size="sm"
              disabled={!canConfirm}
              className="bg-green-600 hover:bg-green-700 text-white disabled:opacity-50"
              onClick={triggerConfirm}
            >
              <Upload className="h-3.5 w-3.5 mr-1.5" /> {isSubmitting ? 'Starting...' : 'Upload & Commit'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};

// ── Main ManualUpload Component ───────────────────────────────────────────────
const ManualUpload: React.FC<ManualUploadProps> = ({ owner, repoName, onUploadSuccess }) => {
  const { task, isActive, startFolderUpload, cancelUpload, dismissTask } = useUpload();
  const [isDragging, setIsDragging] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<{ path: string; file: File }[] | null>(null);
  const [pendingAnalysis, setPendingAnalysis] = useState<UploadFilesAnalysis | null>(null);
  const [prepProgress, setPrepProgress] = useState<ArchivePrepareProgress | null>(null);
  const [pendingPreview, setPendingPreview] = useState<PreparedUploadArchive | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [showCommitModal, setShowCommitModal] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  // Pre-seed with any task already completed on mount so opening the panel later
  // does not re-fire onUploadSuccess and immediately close itself.
  const notifiedTaskRef = useRef<string | null>(
    task?.repoName === repoName && task?.status === 'completed' ? task.id : null,
  );
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);

  const isThisRepoTask = task?.repoName === repoName;
  const uploading = isThisRepoTask && isActive;
  const progress = isThisRepoTask ? task.progress : 0;
  const status = isThisRepoTask ? task.statusText : '';
  const error = localError ?? (isThisRepoTask && (task.status === 'error' || task.status === 'cancelled') ? task.error : null);
  const success =
    isThisRepoTask && task.status === 'completed'
      ? { commitHash: task.commitHash, message: task.commitMessage, fileCount: task.fileCount }
      : null;

  useEffect(() => {
    if (isThisRepoTask && task?.status === 'completed' && notifiedTaskRef.current !== task.id) {
      notifiedTaskRef.current = task.id;
      onUploadSuccess?.();
    }
  }, [isThisRepoTask, task, onUploadSuccess]);

  const startUpload = async (
    files: { path: string; file: File }[],
    commitMessage: string,
    preparedArchive?: PreparedUploadArchive,
  ) => {
    setLocalError(null);
    try {
      await startFolderUpload({ owner, repoName, files, commitMessage, preparedArchive });
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : 'Failed to start upload.');
    }
  };

  const openPreviewModal = useCallback((files: { path: string; file: File }[]) => {
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;

    const seq = ++previewSeqRef.current;
    setPendingFiles(files);
    setPendingAnalysis(null);
    setPrepProgress(null);
    setPendingPreview(null);
    setPreviewError(null);
    setIsPreviewing(true);
    setShowCommitModal(true);

    void (async () => {
      try {
        // Yield a frame so the modal & spinner render immediately
        await new Promise<void>((r) => setTimeout(r, 0));
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;

        // Step 1: Instant metadata scan (detects >50 MB single files before reading any bytes)
        const analysis = await analyzeUploadFiles(files);
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;
        setPendingAnalysis(analysis);

        if (analysis.oversizedFiles.length > 0) {
          setPreviewError(formatOversizedFilesError(analysis.oversizedFiles));
          return;
        }

        // Step 2: Compress in dedicated Web Worker with live progress & cancel support
        const res = await prepareUploadArchive(files, {
          analysis,
          signal: controller.signal,
          onProgress: (p) => {
            if (!controller.signal.aborted && previewSeqRef.current === seq) {
              setPrepProgress(p);
            }
          },
        });
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;
        setPendingPreview(res);
      } catch (err: unknown) {
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;
        setPreviewError(err instanceof Error ? err.message : 'Failed to analyze selected files.');
      } finally {
        if (previewSeqRef.current === seq) {
          setIsPreviewing(false);
        }
      }
    })();
  }, []);

  const collectFiles = async (items: DataTransferItemList): Promise<{ path: string; file: File }[]> => {
    const files: { path: string; file: File }[] = [];
    const readEntry = async (entry: any, pathPrefix = '') => {
      if (entry.isFile) {
        const file = await new Promise<File>((res) => entry.file(res));
        files.push({ path: pathPrefix + file.name, file });
        if (files.length % 80 === 0) {
          await new Promise<void>((r) => setTimeout(r, 0));
        }
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch: any[] = [];
        // readEntries may return batches; call until empty
        do {
          batch = await new Promise<any[]>((res) => reader.readEntries(res));
          for (const child of batch) await readEntry(child, pathPrefix + entry.name + '/');
        } while (batch.length > 0);
      }
    };
    for (let i = 0; i < items.length; i++) {
      const entry = items[i].webkitGetAsEntry?.();
      if (entry) await readEntry(entry);
    }
    // Strip single root folder prefix
    if (files.length > 0) {
      const roots = new Set(files.map(f => f.path.split('/')[0]));
      if (roots.size === 1) {
        const prefix = Array.from(roots)[0] + '/';
        files.forEach(f => { f.path = f.path.startsWith(prefix) ? f.path.slice(prefix.length) : f.path; });
      }
    }
    return files;
  };

  const onDragOver = useCallback((e: React.DragEvent) => { e.preventDefault(); setIsDragging(true); }, []);
  const onDragLeave = useCallback((e: React.DragEvent) => { e.preventDefault(); setIsDragging(false); }, []);

  const onDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (uploading || isActive) return;
    setLocalError(null);
    try {
      const files = await collectFiles(e.dataTransfer.items);
      if (files.length === 0) throw new Error('No files found in the dropped folder.');
      openPreviewModal(files);
    } catch (err: any) {
      setLocalError(err.message || 'Failed to read dropped files.');
    }
  }, [uploading, isActive, openPreviewModal]);

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    setLocalError(null);
    const files = Array.from(e.target.files).map(f => {
      const parts = f.webkitRelativePath.split('/');
      return { path: parts.length > 1 ? parts.slice(1).join('/') : f.name, file: f };
    });
    e.target.value = '';
    openPreviewModal(files);
  };

  const handleCommitConfirm = async (message: string) => {
    previewAbortRef.current = null;
    setShowCommitModal(false);
    const filesToUpload = pendingFiles;
    const prepared = pendingPreview ?? undefined;
    setPendingFiles(null);
    setPendingAnalysis(null);
    setPrepProgress(null);
    setPendingPreview(null);
    setPreviewError(null);
    if (!filesToUpload && !prepared) return;

    // Yield two paint frames so the modal visually closes before starting upload work
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
      } else {
        setTimeout(resolve, 16);
      }
    });

    await startUpload(prepared ? [] : (filesToUpload ?? []), message, prepared);
  };

  const handleCommitCancel = () => {
    previewSeqRef.current++;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setShowCommitModal(false);
    setIsPreviewing(false);
    setPendingFiles(null);
    setPendingAnalysis(null);
    setPrepProgress(null);
    setPendingPreview(null);
    setPreviewError(null);
  };

  return (
    <>
      {showHelp && <HelpModal onClose={() => setShowHelp(false)} />}
      {showCommitModal && pendingFiles && (
        <CommitMessageModal
          fileCount={pendingFiles.length}
          analysis={pendingAnalysis}
          prepProgress={prepProgress}
          preview={pendingPreview}
          isPreviewing={isPreviewing}
          previewError={previewError}
          onConfirm={handleCommitConfirm}
          onCancel={handleCommitCancel}
        />
      )}

      <div className="mb-8 rounded-xl border border-border/60 bg-card overflow-hidden shadow-sm">
        <div className="bg-muted/40 px-5 py-3.5 border-b border-border/60 flex items-center gap-2.5">
          <Upload className="h-4 w-4 text-muted-foreground" />
          <span className="font-semibold text-sm">Manual Web Upload</span>
          <span className="text-muted-foreground text-xs">— upload project files directly</span>
          <button
            onClick={() => setShowHelp(true)}
            className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors rounded-md px-2 py-1 hover:bg-muted"
          >
            <HelpCircle className="h-3.5 w-3.5" /> ap-cloud.json help
          </button>
        </div>

        <div className="p-5 flex flex-col gap-5">
          {success ? (
            <div className="rounded-lg border border-green-500/20 bg-green-500/10 p-6 text-center">
              <CheckCircle className="mx-auto h-12 w-12 text-green-500 mb-3" />
              <h3 className="text-lg font-semibold text-green-500 mb-1">Upload Successful!</h3>
              <div className="flex items-center justify-center gap-2 mb-2">
                <GitCommit className="h-4 w-4 text-muted-foreground" />
                <code className="text-sm font-mono text-muted-foreground">{success.commitHash}</code>
              </div>
              <p className="text-sm text-muted-foreground mb-1">"{success.message}"</p>
              <p className="text-xs text-muted-foreground mb-4">{success.fileCount} files uploaded</p>
              <Button variant="outline" onClick={() => { dismissTask(); setLocalError(null); }}>
                Upload Another Version
              </Button>
            </div>
          ) : (
            <>
              <div
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onDrop={onDrop}
                className={`relative flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-10 text-center transition-all duration-200
                  ${isDragging ? 'border-blue-500 bg-blue-500/5 scale-[1.01]' : 'border-border/60 hover:border-muted-foreground/50 hover:bg-muted/20'}
                  ${uploading ? 'cursor-default' : 'cursor-pointer'}`}
                onClick={() => !uploading && !isActive && fileInputRef.current?.click()}
              >
                <input
                  type="file"
                  ref={fileInputRef}
                  className="hidden"
                  // @ts-ignore
                  webkitdirectory=""
                  directory=""
                  multiple
                  onChange={handleFileInput}
                />
                <div className={`mb-4 rounded-full p-4 transition-colors ${isDragging ? 'bg-blue-500/15' : 'bg-muted'}`}>
                  <FolderArchive className={`h-9 w-9 transition-colors ${isDragging ? 'text-blue-400' : 'text-muted-foreground'}`} />
                </div>
                <h3 className="mb-1.5 text-lg font-semibold">
                  {isDragging ? 'Drop to upload' : 'Click or drag folder to upload'}
                </h3>
                <p className="text-sm text-muted-foreground max-w-sm mx-auto">
                  Automatically skips <code className="bg-muted px-1 py-0.5 rounded text-xs">node_modules</code>,{' '}
                  <code className="bg-muted px-1 py-0.5 rounded text-xs">dist</code>, and files specified in your{' '}
                  <code className="bg-muted px-1 py-0.5 rounded text-xs">ap-cloud.json</code>
                </p>

                {uploading && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-background/85 backdrop-blur-sm rounded-xl p-6 z-10">
                    <Loader2 className="h-8 w-8 animate-spin text-blue-500 mb-3" />
                    <p className="text-sm font-medium mb-3">{status}</p>
                    <Progress value={progress} className="w-full max-w-xs h-2" />
                    <div className="flex w-full max-w-xs justify-between items-center mt-2">
                      <p className="text-xs text-muted-foreground">{progress}%</p>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs text-red-400 hover:text-red-500 hover:bg-red-500/10"
                        onClick={(e) => {
                          e.stopPropagation();
                          cancelUpload();
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {error && (
                <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-400 flex items-start gap-2">
                  <X className="h-4 w-4 mt-0.5 flex-shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div className="rounded-lg border border-blue-500/15 bg-blue-500/5 px-4 py-3 flex gap-3 items-start">
                <FileText className="h-4 w-4 text-blue-400 flex-shrink-0 mt-0.5" />
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Archives up to 40 MB are uploaded directly in one request; larger archives (&gt; 40 MB) are split proportionally into chunks under the 50 MB single-object quota. Single files over 50 MB are blocked before upload.
                  Click <button onClick={() => setShowHelp(true)} className="text-blue-400 underline underline-offset-2">ap-cloud.json help</button> to learn about custom ignore rules.
                </p>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
};

export default ManualUpload;

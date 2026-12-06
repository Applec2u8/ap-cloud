import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  Upload, X, CheckCircle, Loader2, FolderArchive, FileText, HelpCircle, GitCommit, MessageSquare, Plus, Pencil, ChevronDown, AlertTriangle, Images, Camera, Files, RotateCcw
} from 'lucide-react';
import { ApCloudHelpModal } from './ApCloudHelpModal';
import { UploadSourcePickerModal } from './UploadSourcePickerModal';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { useUpload } from '@/context/UploadContext';
import { useRepo } from '@/context/RepoContext';
import { supabase } from '@/supabaseClient';
import { useFileVisibility } from '@/hooks/useFileVisibility';
import {
  compareFilesWithIndex,
  fetchCommitFileIndex,
  synthesizeLegacyFileIndex,
  type FileIndexDiffResult,
} from '@/lib/fileIndex';
import {
  analyzeUploadFiles,
  formatBytesToMb,
  formatOversizedFilesError,
  prepareUploadArchive,
  type ArchivePrepareProgress,
  type PreparedUploadArchive,
  type UploadFilesAnalysis,
} from '@/lib/uploadPrep';
import { resolveUploadProvider } from '@/lib/storageRouting';

interface ManualUploadProps {
  owner: string;
  repoName: string;
  onUploadSuccess?: () => void;
}

function mergeBatchFiles(
  existing: { path: string; file: File }[],
  incoming: { path: string; file: File }[],
): { path: string; file: File }[] {
  const usedPaths = new Set(existing.map((f) => f.path));
  const merged = [...existing];

  for (const item of incoming) {
    let candidate = item.path;
    if (usedPaths.has(candidate)) {
      const dotIdx = candidate.lastIndexOf('.');
      const slashIdx = candidate.lastIndexOf('/');
      const hasExt = dotIdx > slashIdx && dotIdx > 0;
      const base = hasExt ? candidate.slice(0, dotIdx) : candidate;
      const ext = hasExt ? candidate.slice(dotIdx) : '';
      let counter = 2;
      while (usedPaths.has(`${base}_${counter}${ext}`)) {
        counter++;
      }
      candidate = `${base}_${counter}${ext}`;
    }
    usedPaths.add(candidate);
    merged.push({ path: candidate, file: item.file });
  }

  return merged;
}

// ── Commit Message Modal ──────────────────────────────────────────────────────
const CommitMessageModal: React.FC<{
  fileCount: number;
  analysis: UploadFilesAnalysis | null;
  indexDiff: FileIndexDiffResult | null;
  prepProgress: ArchivePrepareProgress | null;
  preview: PreparedUploadArchive | null;
  isPreviewing: boolean;
  previewError: string | null;
  initialMessage: string;
  onAddGallery?: () => void;
  onAddCamera?: () => void;
  onAddFiles?: () => void;
  onConfirm: (message: string, forceFullUpload: boolean) => void;
  onCancel: () => void;
}> = ({
  fileCount,
  analysis,
  indexDiff,
  prepProgress,
  preview,
  isPreviewing,
  previewError,
  initialMessage,
  onAddGallery,
  onAddCamera,
  onAddFiles,
  onConfirm,
  onCancel,
}) => {
  const [message, setMessage] = useState(initialMessage);
  const [forceFullUpload, setForceFullUpload] = useState(false);
  const [showDiffFiles, setShowDiffFiles] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const hasNoChanges = Boolean(
    indexDiff?.hasPreviousIndex &&
    indexDiff.addedFiles.length === 0 &&
    indexDiff.modifiedFiles.length === 0,
  );

  const canConfirm =
    !isPreviewing &&
    !previewError &&
    !isSubmitting &&
    (forceFullUpload ? Boolean(analysis && analysis.validFilesCount > 0) : Boolean(preview) && !hasNoChanges);

  const triggerConfirm = () => {
    if (!canConfirm) return;
    setIsSubmitting(true);
    onConfirm(message.trim() || initialMessage, forceFullUpload);
  };

  return (
    <div className="ap-backdrop-in fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <div className="ap-modal-in relative w-full max-w-lg rounded-2xl border border-border/60 bg-card shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="flex items-center gap-2 px-5 py-4 border-b border-border/60 bg-muted/40 shrink-0">
          <GitCommit className="h-4 w-4 text-green-400" />
          <span className="font-semibold text-sm">Commit Details</span>
        </div>
        <div className="p-5 flex flex-col gap-4 overflow-y-auto">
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
            ) : hasNoChanges && !forceFullUpload ? (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300 leading-relaxed flex items-start gap-2.5">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-500" />
                <div className="space-y-1">
                  <p className="font-semibold text-amber-800 dark:text-amber-200">
                    No changes detected — already up to date
                  </p>
                  <p className="text-[11px] opacity-95">
                    This folder has already been uploaded and all{' '}
                    <strong className="font-mono">{indexDiff?.unchangedFiles.length ?? fileCount}</strong>{' '}
                    files match the latest commit. A duplicate upload is not needed unless you enable{' '}
                    <strong>Force Full Upload</strong> below.
                  </p>
                </div>
              </div>
            ) : forceFullUpload && analysis ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Full upload payload ({analysis.validFilesCount} files)</span>
                  <span className="font-mono font-semibold text-foreground">{formatBytesToMb(analysis.rawBytes)}</span>
                </div>
                {analysis.largestFile && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Largest single file</span>
                    <span className="font-mono text-muted-foreground truncate max-w-[210px]" title={analysis.largestFile.path}>
                      {formatBytesToMb(analysis.largestFile.size)}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Upload mode</span>
                  <span className="font-mono font-semibold text-blue-400">
                    {analysis.estimatedChunkCount <= 1
                      ? '1 chunk (direct upload)'
                      : `~${analysis.estimatedChunkCount} chunks (re-indexed full upload)`}
                  </span>
                </div>
                <div className="border-t border-border/50 pt-2 mt-0.5 flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">Total to compress &amp; upload</span>
                  <span className="font-mono font-bold text-emerald-400">~{formatBytesToMb(analysis.rawBytes)}</span>
                </div>
                <p className="text-[11px] text-muted-foreground/90 leading-relaxed">
                  Force Full Upload is enabled — all {analysis.validFilesCount} valid files will be compressed and uploaded as a fresh commit.
                </p>
                {analysis.skippedFilesCount > 0 && (
                  <p className="text-[11px] text-muted-foreground/80">
                    Skipped {analysis.skippedFilesCount} ignored files (e.g. node_modules, dist, .git).
                  </p>
                )}
              </>
            ) : preview ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {indexDiff?.hasPreviousIndex && !forceFullUpload
                      ? `Delta payload (${preview.validFilesCount} changed ${preview.validFilesCount === 1 ? 'file' : 'files'})`
                      : `Original size (${preview.validFilesCount} files)`}
                  </span>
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
                  <span className="font-medium text-foreground">
                    Total sent to{' '}
                    {resolveUploadProvider('source_zip') === 'mega'
                      ? 'MEGA'
                      : resolveUploadProvider('source_zip') === 'google_drive'
                        ? 'Google Drive'
                        : 'Supabase'}
                  </span>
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

          {/* Index Comparison Summary (before commit creation) */}
          {indexDiff && (
            <div className="rounded-xl border border-border/60 bg-muted/20 p-3.5 text-xs flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  File Index Comparison
                  {indexDiff.parentCommitHash ? (
                    <span className="ml-1.5 font-mono text-[10px] text-blue-400">
                      vs {indexDiff.parentCommitHash.slice(0, 7)}
                    </span>
                  ) : (
                    <span className="ml-1.5 text-[10px] text-muted-foreground">(Initial commit)</span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setShowDiffFiles((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-blue-400 hover:underline"
                >
                  <span>{showDiffFiles ? 'Hide files' : 'Inspect files'}</span>
                  <ChevronDown className={`h-3 w-3 transition-transform ${showDiffFiles ? 'rotate-180' : ''}`} />
                </button>
              </div>

              <div className="grid grid-cols-3 gap-1.5 text-center">
                <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2 py-1.5">
                  <div className="text-[10px] text-emerald-400 font-semibold flex items-center justify-center gap-1">
                    <Plus className="h-2.5 w-2.5" /> Added
                  </div>
                  <div className="font-mono font-bold text-foreground mt-0.5">
                    {indexDiff.addedFiles.length}
                  </div>
                </div>
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2 py-1.5">
                  <div className="text-[10px] text-amber-400 font-semibold flex items-center justify-center gap-1">
                    <Pencil className="h-2.5 w-2.5" /> Modified
                  </div>
                  <div className="font-mono font-bold text-foreground mt-0.5">
                    {indexDiff.modifiedFiles.length}
                  </div>
                </div>
                <div className="rounded-lg border border-blue-500/25 bg-blue-500/10 px-2 py-1.5">
                  <div className="text-[10px] text-blue-400 font-semibold">Unchanged</div>
                  <div className="font-mono font-bold text-foreground mt-0.5">
                    {indexDiff.unchangedFiles.length}
                  </div>
                </div>
              </div>

              {indexDiff.hasPreviousIndex && (
                <div className="flex items-center justify-between text-[11px] text-muted-foreground pt-0.5">
                  <span>
                    Changed delta:{' '}
                    <strong className="font-mono text-foreground">
                      {forceFullUpload
                        ? formatBytesToMb(indexDiff.totalProjectBytes)
                        : formatBytesToMb(indexDiff.uploadBytes)}
                    </strong>{' '}
                    / {formatBytesToMb(indexDiff.totalProjectBytes)}
                  </span>
                  {!forceFullUpload && indexDiff.savedBytes > 0 && (
                    <span className="font-mono text-emerald-400 font-semibold">
                      Saved {formatBytesToMb(indexDiff.savedBytes)}
                    </span>
                  )}
                </div>
              )}

              {showDiffFiles && (
                <div className="max-h-36 overflow-y-auto rounded-lg border border-border/50 bg-background/60 p-2 space-y-1 font-mono text-[10px]">
                  {indexDiff.addedFiles.map((f) => (
                    <div key={`add-${f.path}`} className="flex items-center justify-between gap-2 text-emerald-400">
                      <span className="truncate">+ {f.path}</span>
                      <span className="shrink-0">{formatBytesToMb(f.sizeBytes)}</span>
                    </div>
                  ))}
                  {indexDiff.modifiedFiles.map((f) => (
                    <div key={`mod-${f.path}`} className="flex items-center justify-between gap-2 text-amber-400">
                      <span className="truncate">~ {f.path}</span>
                      <span className="shrink-0">{formatBytesToMb(f.sizeBytes)}</span>
                    </div>
                  ))}
                  {indexDiff.unchangedFiles.slice(0, 25).map((f) => (
                    <div key={`unc-${f.path}`} className="flex items-center justify-between gap-2 text-muted-foreground">
                      <span className="truncate">= {f.path} (from {f.originCommitHash?.slice(0, 7)})</span>
                      <span className="shrink-0">{formatBytesToMb(f.sizeBytes)}</span>
                    </div>
                  ))}
                  {indexDiff.unchangedFiles.length > 25 && (
                    <div className="text-muted-foreground/70 pt-0.5">
                      +{indexDiff.unchangedFiles.length - 25} more unchanged files inherited
                    </div>
                  )}
                </div>
              )}

              {indexDiff.hasPreviousIndex && indexDiff.unchangedFiles.length > 0 && (
                <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer select-none pt-0.5">
                  <input
                    type="checkbox"
                    checked={forceFullUpload}
                    onChange={(e) => setForceFullUpload(e.target.checked)}
                    className="rounded border-border"
                  />
                  <span>Force Full Upload (re-index all files as fresh in this commit)</span>
                </label>
              )}
            </div>
          )}

          {(onAddGallery || onAddCamera || onAddFiles) && (
            <div className="rounded-xl border border-border/60 bg-muted/20 p-2.5 flex flex-col gap-1.5">
              <span className="text-[11px] font-medium text-muted-foreground">
                เพิ่มรูปหรือไฟล์เข้า Commit เดียวกัน (ไม่สร้าง Commit แยก):
              </span>
              <div className="flex flex-wrap gap-1.5">
                {onAddGallery && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={onAddGallery}
                    className="inline-flex items-center gap-1 rounded-lg border border-border/70 bg-background hover:bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors disabled:opacity-50"
                  >
                    <Images className="h-3 w-3 text-blue-500" />
                    + คลังรูปภาพ
                  </button>
                )}
                {onAddCamera && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={onAddCamera}
                    className="inline-flex items-center gap-1 rounded-lg border border-border/70 bg-background hover:bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors disabled:opacity-50 sm:hidden"
                  >
                    <Camera className="h-3 w-3 text-emerald-500" />
                    + ถ่ายรูปเพิ่ม
                  </button>
                )}
                {onAddFiles && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={onAddFiles}
                    className="inline-flex items-center gap-1 rounded-lg border border-border/70 bg-background hover:bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors disabled:opacity-50"
                  >
                    <Files className="h-3 w-3 text-purple-500" />
                    + เลือกไฟล์เพิ่ม
                  </button>
                )}
              </div>
            </div>
          )}

          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5 block">
              Commit Message
            </label>
            <div className="flex items-center gap-2 rounded-xl border border-border bg-input px-3 py-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-colors focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/20">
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
  const { task, isActive, canRetry, startFolderUpload, retryUpload, cancelUpload, dismissTask } = useUpload();
  const { repoInfo, commits, activeCommit, files: repoFiles } = useRepo();
  const { visibilityMap } = useFileVisibility(repoInfo?.id);
  const [isDragging, setIsDragging] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<{ path: string; file: File }[] | null>(null);
  const [pendingAnalysis, setPendingAnalysis] = useState<UploadFilesAnalysis | null>(null);
  const [pendingDiff, setPendingDiff] = useState<FileIndexDiffResult | null>(null);
  const [prepProgress, setPrepProgress] = useState<ArchivePrepareProgress | null>(null);
  const [pendingPreview, setPendingPreview] = useState<PreparedUploadArchive | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [showCommitModal, setShowCommitModal] = useState(false);
  const [showSourcePicker, setShowSourcePicker] = useState(false);

  const pendingFilesRef = useRef<{ path: string; file: File }[] | null>(null);
  const showCommitModalRef = useRef(false);
  const uploadKindRef = useRef<'folder' | 'files'>('folder');

  const folderInputRef = useRef<HTMLInputElement>(null);
  const filesInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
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
    indexDiff?: FileIndexDiffResult | null,
    forceFullUpload = false,
  ) => {
    setLocalError(null);
    try {
      await startFolderUpload({
        owner,
        repoName,
        files,
        commitMessage,
        preparedArchive,
        indexDiff,
        forceFullUpload,
        visibilityMap,
      });
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : 'Failed to start upload.');
    }
  };

  const openPreviewModal = useCallback((files: { path: string; file: File }[]) => {
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;

    const seq = ++previewSeqRef.current;
    pendingFilesRef.current = files;
    showCommitModalRef.current = true;
    setPendingFiles(files);
    setPendingAnalysis(null);
    setPendingDiff(null);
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

        const targetProvider = resolveUploadProvider('source_zip');

        // Step 1: Instant metadata scan (detects >50 MB single files for Supabase; skipped for MEGA)
        const analysis = await analyzeUploadFiles(files, { provider: targetProvider });
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;
        setPendingAnalysis(analysis);

        if (targetProvider !== 'mega' && analysis.oversizedFiles.length > 0) {
          setPreviewError(formatOversizedFilesError(analysis.oversizedFiles));
          return;
        }

        // Step 2: Fetch the true latest HEAD commit & File Index (queries DB so recent mobile uploads are always seen)
        let prevIndex = null;
        let headCommit = commits[0] ?? null;
        if (repoInfo) {
          const { data: latestCommitRow } = await supabase
            .from('commits')
            .select('*')
            .eq('repo_id', repoInfo.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (latestCommitRow) {
            headCommit = latestCommitRow as typeof headCommit;
          }
        }
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;

        if (repoInfo && headCommit) {
          prevIndex = await fetchCommitFileIndex(
            repoInfo.id,
            headCommit.commit_hash,
            headCommit.storage_provider,
          );
          if (!prevIndex && activeCommit?.id === headCommit.id && repoFiles.length > 0) {
            prevIndex = await synthesizeLegacyFileIndex({
              repoId: repoInfo.id,
              commit: headCommit,
              files: repoFiles,
              visibilityMap,
              computeHashes: true,
            });
          }
        }
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;

        // Avoid overwriting iOS generic camera filename ("image.jpg") across commits
        let effectiveFiles = analysis.validFiles;
        if (uploadKindRef.current === 'files' && prevIndex) {
          const prevPaths = new Set(prevIndex.files.map((f) => f.path));
          let renamed = false;
          const nextFiles = effectiveFiles.map((item) => {
            if (item.path.toLowerCase() === 'image.jpg' && prevPaths.has(item.path)) {
              renamed = true;
              let c = 2;
              while (prevPaths.has(`image_${c}.jpg`)) c++;
              const nextPath = `image_${c}.jpg`;
              prevPaths.add(nextPath);
              return { path: nextPath, file: item.file };
            }
            return item;
          });
          if (renamed) {
            effectiveFiles = nextFiles;
            pendingFilesRef.current = nextFiles;
            setPendingFiles(nextFiles);
          }
        }

        const diff = await compareFilesWithIndex({
          localFiles: effectiveFiles,
          prevIndex,
          keepMissingFromPrev: uploadKindRef.current === 'files',
          signal: controller.signal,
        });
        if (controller.signal.aborted || previewSeqRef.current !== seq) return;
        setPendingDiff(diff);

        // Step 3: Compress ONLY Added + Modified files when a previous index exists
        // (Force Full Upload will re-zip all files on confirm if checked).
        // If 0 files changed, skip zipping to avoid an empty-archive error; the modal
        // shows an "already up to date" warning unless Force Full Upload is enabled.
        if (diff.hasPreviousIndex && diff.addedFiles.length === 0 && diff.modifiedFiles.length === 0) {
          setPendingPreview(null);
          return;
        }

        const filesForArchive = diff.hasPreviousIndex
          ? [...diff.addedFiles, ...diff.modifiedFiles].map((item) => ({
              path: item.path,
              file: item.file,
            }))
          : effectiveFiles;

        const res = await prepareUploadArchive(filesForArchive, {
          provider: targetProvider,
          ...(diff.hasPreviousIndex ? {} : { analysis }),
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
  }, [repoInfo, commits, activeCommit, repoFiles, visibilityMap]);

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

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>, kind: 'folder' | 'files') => {
    if (!e.target.files || e.target.files.length === 0) return;
    setLocalError(null);
    const incoming = Array.from(e.target.files).map(f => {
      const parts = f.webkitRelativePath.split('/');
      return { path: parts.length > 1 ? parts.slice(1).join('/') : f.name, file: f };
    });
    e.target.value = '';
    const isAppending = showCommitModalRef.current && Boolean(pendingFilesRef.current);
    if (!isAppending) {
      uploadKindRef.current = kind;
    }
    const merged = isAppending && pendingFilesRef.current
      ? mergeBatchFiles(pendingFilesRef.current, incoming)
      : mergeBatchFiles([], incoming);
    openPreviewModal(merged);
  };

  const handleCommitConfirm = async (message: string, forceFullUpload: boolean) => {
    previewAbortRef.current = null;
    showCommitModalRef.current = false;
    setShowCommitModal(false);
    const filesToUpload = pendingFiles;
    const prepared = pendingPreview ?? undefined;
    const diff = pendingDiff;
    pendingFilesRef.current = null;
    setPendingFiles(null);
    setPendingAnalysis(null);
    setPendingDiff(null);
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

    const useFullRezip = forceFullUpload && Boolean(diff?.hasPreviousIndex && diff.unchangedFiles.length > 0);
    await startUpload(
      useFullRezip || !prepared ? (filesToUpload ?? []) : [],
      message,
      useFullRezip ? undefined : prepared,
      diff,
      forceFullUpload,
    );
  };

  const handleCommitCancel = () => {
    previewSeqRef.current++;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    showCommitModalRef.current = false;
    setShowCommitModal(false);
    setIsPreviewing(false);
    pendingFilesRef.current = null;
    setPendingFiles(null);
    setPendingAnalysis(null);
    setPendingDiff(null);
    setPrepProgress(null);
    setPendingPreview(null);
    setPreviewError(null);
  };

  return (
    <>
      {showHelp && <ApCloudHelpModal onClose={() => setShowHelp(false)} />}
      {showSourcePicker && (
        <UploadSourcePickerModal
          onClose={() => setShowSourcePicker(false)}
          onSelectGallery={() => galleryInputRef.current?.click()}
          onSelectCamera={() => cameraInputRef.current?.click()}
          onSelectFiles={() => filesInputRef.current?.click()}
          onSelectFolder={() => folderInputRef.current?.click()}
        />
      )}
      {showCommitModal && pendingFiles && (
        <CommitMessageModal
          fileCount={pendingFiles.length}
          analysis={pendingAnalysis}
          indexDiff={pendingDiff}
          prepProgress={prepProgress}
          preview={pendingPreview}
          isPreviewing={isPreviewing}
          previewError={previewError}
          initialMessage={`New upload via web #${commits.length + 1}`}
          onAddGallery={() => galleryInputRef.current?.click()}
          onAddCamera={() => cameraInputRef.current?.click()}
          onAddFiles={() => filesInputRef.current?.click()}
          onConfirm={handleCommitConfirm}
          onCancel={handleCommitCancel}
        />
      )}

      <div className="rounded-xl border border-border/60 bg-card overflow-hidden shadow-sm">
        <div className="bg-muted/40 px-3.5 sm:px-5 py-2.5 sm:py-3.5 border-b border-border/60 flex items-center gap-2 sm:gap-2.5">
          <Upload className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
          <span className="font-semibold text-xs sm:text-sm whitespace-nowrap shrink-0">Manual Web Upload</span>
          <span className="hidden sm:inline text-muted-foreground text-xs truncate">— upload project files directly</span>
          <button
            type="button"
            onClick={() => setShowHelp(true)}
            className="ml-auto flex items-center gap-1 sm:gap-1.5 text-[11px] sm:text-xs text-muted-foreground hover:text-foreground transition-colors rounded-md px-2 py-1 hover:bg-muted whitespace-nowrap shrink-0"
          >
            <HelpCircle className="h-3 w-3 sm:h-3.5 sm:w-3.5 shrink-0" /> ap-cloud.json help
          </button>
        </div>

        <div className="p-3.5 sm:p-5 flex flex-col gap-3.5 sm:gap-4">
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
                className={`relative flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-5 sm:p-10 text-center transition-all duration-200
                  ${isDragging ? 'border-blue-500 bg-blue-500/5 scale-[1.01]' : 'border-border/60 hover:border-muted-foreground/50 hover:bg-muted/20'}
                  ${uploading ? 'cursor-default' : 'cursor-pointer'}`}
                onClick={() => {
                  if (uploading || isActive) return;
                  const isMobile =
                    typeof window !== 'undefined' &&
                    (window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 640);
                  if (isMobile) {
                    setShowSourcePicker(true);
                  } else {
                    folderInputRef.current?.click();
                  }
                }}
              >
                <input
                  type="file"
                  ref={folderInputRef}
                  className="hidden"
                  // @ts-ignore
                  webkitdirectory=""
                  directory=""
                  multiple
                  onChange={(e) => void handleFileInput(e, 'folder')}
                />
                <input
                  type="file"
                  ref={filesInputRef}
                  className="hidden"
                  multiple
                  onChange={(e) => void handleFileInput(e, 'files')}
                />
                <input
                  type="file"
                  ref={galleryInputRef}
                  className="hidden"
                  accept="image/*,video/*"
                  multiple
                  onChange={(e) => void handleFileInput(e, 'files')}
                />
                <input
                  type="file"
                  ref={cameraInputRef}
                  className="hidden"
                  accept="image/*"
                  capture="environment"
                  onChange={(e) => void handleFileInput(e, 'files')}
                />
                <div className={`mb-3 sm:mb-4 rounded-full p-3 sm:p-4 transition-colors ${isDragging ? 'bg-blue-500/15' : 'bg-muted'}`}>
                  <FolderArchive className={`h-7 w-7 sm:h-9 sm:w-9 transition-colors ${isDragging ? 'text-blue-400' : 'text-muted-foreground'}`} />
                </div>
                <h3 className="mb-1 sm:mb-1.5 text-sm sm:text-lg font-semibold">
                  {isDragging ? 'Drop to upload' : 'Click or drag folder to upload'}
                </h3>
                <p className="text-xs sm:text-sm text-muted-foreground max-w-sm mx-auto leading-relaxed">
                  Automatically skips <code className="bg-muted px-1 py-0.5 rounded text-[11px] sm:text-xs">node_modules</code>,{' '}
                  <code className="bg-muted px-1 py-0.5 rounded text-[11px] sm:text-xs">dist</code>, and{' '}
                  <code className="bg-muted px-1 py-0.5 rounded text-[11px] sm:text-xs">ap-cloud.json</code> rules
                </p>

                <div
                  className="mt-4 flex flex-wrap items-center justify-center gap-1.5 sm:gap-2"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    disabled={uploading || isActive}
                    onClick={() => folderInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/80 hover:bg-muted px-2.5 py-1.5 text-[11px] sm:text-xs font-medium text-foreground transition-colors disabled:opacity-50"
                  >
                    <FolderArchive className="h-3.5 w-3.5 text-amber-500" />
                    โฟลเดอร์
                  </button>
                  <button
                    type="button"
                    disabled={uploading || isActive}
                    onClick={() => filesInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/80 hover:bg-muted px-2.5 py-1.5 text-[11px] sm:text-xs font-medium text-foreground transition-colors disabled:opacity-50"
                  >
                    <Files className="h-3.5 w-3.5 text-purple-500" />
                    เลือกไฟล์ / Drive
                  </button>
                  <button
                    type="button"
                    disabled={uploading || isActive}
                    onClick={() => galleryInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/80 hover:bg-muted px-2.5 py-1.5 text-[11px] sm:text-xs font-medium text-foreground transition-colors disabled:opacity-50"
                  >
                    <Images className="h-3.5 w-3.5 text-blue-500" />
                    คลังรูปภาพ (หลายรูป)
                  </button>
                  <button
                    type="button"
                    disabled={uploading || isActive}
                    onClick={() => cameraInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/80 hover:bg-muted px-2.5 py-1.5 text-[11px] sm:text-xs font-medium text-foreground transition-colors disabled:opacity-50 sm:hidden"
                  >
                    <Camera className="h-3.5 w-3.5 text-emerald-500" />
                    ถ่ายรูป
                  </button>
                </div>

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
                <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-400 flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-start gap-2 min-w-0">
                    <X className="h-4 w-4 mt-0.5 flex-shrink-0" />
                    <span className="break-words">{error}</span>
                  </div>
                  {canRetry && !localError && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void retryUpload()}
                      className="h-7 px-2.5 text-xs border-red-500/30 text-red-400 hover:bg-red-500/15 shrink-0"
                    >
                      <RotateCcw className="h-3 w-3 mr-1.5" />
                      Try Again
                    </Button>
                  )}
                </div>
              )}

              <div className="rounded-lg border border-blue-500/15 bg-blue-500/5 px-3 py-2.5 sm:px-4 sm:py-3 flex gap-2.5 sm:gap-3 items-start">
                <FileText className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-blue-400 flex-shrink-0 mt-0.5" />
                <p className="text-[11px] sm:text-xs text-muted-foreground leading-relaxed">
                  {resolveUploadProvider('source_zip') === 'mega'
                    ? 'Uploading to MEGA: commits are saved as a single archive without the 50 MB Supabase chunk limit.'
                    : 'Archives up to 40 MB upload directly in one request; larger archives (> 40 MB) split proportionally into chunks under the 50 MB quota. Single files over 50 MB are blocked.'}{' '}
                  <button type="button" onClick={() => setShowHelp(true)} className="text-blue-400 underline underline-offset-2">ap-cloud.json help</button>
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

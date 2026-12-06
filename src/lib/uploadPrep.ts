import ignore from 'ignore';
import { zipFilesInWorker, type WorkerZipProgress } from './archiveWorkerClient';
import type { StorageProvider } from './storageRouting';

export const DEFAULT_IGNORES = [
  'node_modules',
  'dist',
  '.git',
  '.next',
  '*.lock',
  'package-lock.json',
];

export const CHUNK_SIZE_BYTES = 5 * 1024 * 1024; // Legacy fallback chunk size
export const DIRECT_UPLOAD_THRESHOLD_BYTES = 40 * 1024 * 1024; // <= 40 MB uploads directly in 1 request
export const STORAGE_SINGLE_OBJECT_LIMIT_BYTES = 50 * 1024 * 1024; // 50 MB Supabase Storage single-object quota
export const SAFE_CHUNK_CEILING_BYTES = 45 * 1024 * 1024; // 45 MB safe max per chunk (headroom under 50 MB quota)

export interface FileSizeInfo {
  path: string;
  size: number;
}

export interface UploadFilesAnalysis {
  validFiles: { path: string; file: File }[];
  validFilesCount: number;
  skippedFilesCount: number;
  rawBytes: number;
  largestFile: FileSizeInfo | null;
  oversizedFiles: FileSizeInfo[];
  estimatedChunkCount: number;
}

export interface ArchivePrepareProgress extends WorkerZipProgress {
  percent: number;
  estimatedChunks: number;
}

export interface PreparedUploadArchive {
  validFilesCount: number;
  skippedFilesCount: number;
  rawBytes: number;
  largestFile: FileSizeInfo | null;
  zipData: Uint8Array;
  zipBytes: number;
  isDirect: boolean;
  chunkCount: number;
  chunkSizeBytes: number;
  chunkSizes: number[];
  planReason: string;
}

export function formatBytesToMb(bytes?: number | null, decimals = 2): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0.00 MB';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(decimals)} MB`;
}

/**
 * Computes how many proportional chunks are needed for an archive so every chunk
 * stays safely under the 50 MB Storage single-object quota.
 */
export function computeChunkPlan(
  archiveBytes: number,
  rawBytes: number,
  largestFile: FileSizeInfo | null,
  provider: StorageProvider = 'supabase',
): {
  isDirect: boolean;
  chunkCount: number;
  chunkSizeBytes: number;
  chunkSizes: number[];
  planReason: string;
} {
  const safeBytes = Math.max(0, archiveBytes);
  if (provider === 'mega') {
    return {
      isDirect: true,
      chunkCount: 1,
      chunkSizeBytes: safeBytes,
      chunkSizes: [safeBytes],
      planReason: `Single direct upload to MEGA (${formatBytesToMb(safeBytes)}, no chunk splitting).`,
    };
  }
  if (safeBytes <= DIRECT_UPLOAD_THRESHOLD_BYTES) {
    return {
      isDirect: true,
      chunkCount: 1,
      chunkSizeBytes: safeBytes,
      chunkSizes: [safeBytes],
      planReason: `Single direct upload (${formatBytesToMb(safeBytes)} ≤ 40 MB threshold).`,
    };
  }

  // Split proportionally so each chunk <= 45 MB (safely under 50 MB Storage limit).
  // E.g. ~90 MB compressed (from ~100 MB raw) -> 2 chunks of ~45 MB each instead of 18 x 5 MB.
  const chunkCount = Math.max(2, Math.ceil(safeBytes / SAFE_CHUNK_CEILING_BYTES));
  const chunkSizeBytes = Math.ceil(safeBytes / chunkCount);
  const chunkSizes: number[] = [];
  let remaining = safeBytes;
  for (let i = 0; i < chunkCount; i++) {
    const size = i === chunkCount - 1 ? remaining : Math.min(chunkSizeBytes, remaining);
    chunkSizes.push(size);
    remaining -= size;
  }

  const largestNote = largestFile
    ? `; largest file: ${formatBytesToMb(largestFile.size)}`
    : '';
  const planReason =
    `Split into ${chunkCount} proportional chunks (~${formatBytesToMb(chunkSizeBytes)} each, under 50 MB quota; ` +
    `total folder ${formatBytesToMb(rawBytes)} → ${formatBytesToMb(safeBytes)} ZIP${largestNote}).`;

  return {
    isDirect: false,
    chunkCount,
    chunkSizeBytes,
    chunkSizes,
    planReason,
  };
}

/**
 * Instant metadata-only inspection (0 file bytes read into RAM):
 *  - Applies DEFAULT_IGNORES + optional ap-cloud.json rules
 *  - Detects any single file > 50 MB
 *  - Computes total raw MB and largest file
 */
export async function analyzeUploadFiles(
  files: { path: string; file: File }[],
  options?: { provider?: StorageProvider },
): Promise<UploadFilesAnalysis> {
  const provider = options?.provider ?? 'supabase';
  const skipSingleFileLimit = provider === 'mega';
  const configEntry = files.find((f) => f.path === 'ap-cloud.json');
  let customIgnores: string[] = [];
  if (configEntry) {
    try {
      const config = JSON.parse(await configEntry.file.text());
      if (Array.isArray(config.ignore)) customIgnores = config.ignore;
    } catch {
      console.warn('Failed to parse ap-cloud.json');
    }
  }

  const ig = ignore().add(DEFAULT_IGNORES).add(customIgnores);
  const validFiles: { path: string; file: File }[] = [];
  let rawBytes = 0;
  let largestFile: FileSizeInfo | null = null;
  const oversizedFiles: FileSizeInfo[] = [];

  for (let i = 0; i < files.length; i++) {
    if (i > 0 && i % 500 === 0) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    const f = files[i];
    let ignored = false;
    try {
      ignored = ig.ignores(f.path);
    } catch {
      ignored = false;
    }
    if (ignored) continue;

    validFiles.push(f);
    const size = typeof f.file.size === 'number' ? f.file.size : 0;
    rawBytes += size;
    if (!largestFile || size > largestFile.size) {
      largestFile = { path: f.path, size };
    }
    if (!skipSingleFileLimit && size > STORAGE_SINGLE_OBJECT_LIMIT_BYTES) {
      oversizedFiles.push({ path: f.path, size });
    }
  }

  if (validFiles.length === 0) {
    throw new Error('No valid files after applying ignore rules.');
  }

  const estimatedChunkCount =
    provider === 'mega'
      ? 1
      : rawBytes <= DIRECT_UPLOAD_THRESHOLD_BYTES
        ? 1
        : Math.max(2, Math.ceil(rawBytes / SAFE_CHUNK_CEILING_BYTES));

  return {
    validFiles,
    validFilesCount: validFiles.length,
    skippedFilesCount: Math.max(0, files.length - validFiles.length),
    rawBytes,
    largestFile,
    oversizedFiles,
    estimatedChunkCount,
  };
}

/**
 * Formats a clear error message when one or more single files exceed the 50 MB quota.
 */
export function formatOversizedFilesError(oversizedFiles: FileSizeInfo[]): string {
  const previewList = oversizedFiles
    .slice(0, 3)
    .map((f) => `"${f.path}" (${formatBytesToMb(f.size)})`)
    .join(', ');
  const more = oversizedFiles.length > 3 ? ` and ${oversizedFiles.length - 3} more` : '';
  return (
    `Single-file quota exceeded (50.00 MB max per file): ${previewList}${more}. ` +
    `This single file is larger than the 50 MB limit and cannot be compressed/uploaded as a single object.`
  );
}

/**
 * Filters ignored files, checks the 50 MB per-file quota, compresses in a Web Worker,
 * and computes a proportional chunk plan without blocking the Main Thread.
 */
export async function prepareUploadArchive(
  files: { path: string; file: File }[],
  options?: {
    provider?: StorageProvider;
    analysis?: UploadFilesAnalysis;
    onProgress?: (progress: ArchivePrepareProgress) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<PreparedUploadArchive> {
  const provider = options?.provider ?? 'supabase';
  const analysis = options?.analysis ?? (await analyzeUploadFiles(files, { provider }));

  if (provider !== 'mega' && analysis.oversizedFiles.length > 0) {
    throw new Error(formatOversizedFilesError(analysis.oversizedFiles));
  }

  const { zipData, rawBytes } = await zipFilesInWorker(analysis.validFiles, {
    signal: options?.signal,
    timeoutMs: options?.timeoutMs ?? 300_000,
    onProgress: (p) => {
      const percent =
        p.totalBytes > 0
          ? Math.min(100, Math.round((p.processedBytes / p.totalBytes) * 100))
          : p.totalFiles > 0
            ? Math.min(100, Math.round((p.processedFiles / p.totalFiles) * 100))
            : 0;
      const estimatedChunks =
        provider === 'mega'
          ? 1
          : p.compressedBytes <= DIRECT_UPLOAD_THRESHOLD_BYTES
            ? analysis.estimatedChunkCount
            : Math.max(2, Math.ceil(p.compressedBytes / SAFE_CHUNK_CEILING_BYTES));
      options?.onProgress?.({
        ...p,
        percent,
        estimatedChunks,
      });
    },
  });

  const zipBytes = zipData.byteLength;
  const plan = computeChunkPlan(zipBytes, rawBytes, analysis.largestFile, provider);

  return {
    validFilesCount: analysis.validFilesCount,
    skippedFilesCount: analysis.skippedFilesCount,
    rawBytes,
    largestFile: analysis.largestFile,
    zipData,
    zipBytes,
    isDirect: plan.isDirect,
    chunkCount: plan.chunkCount,
    chunkSizeBytes: plan.chunkSizeBytes,
    chunkSizes: plan.chunkSizes,
    planReason: plan.planReason,
  };
}

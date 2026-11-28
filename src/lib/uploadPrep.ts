import ignore from 'ignore';
import { zip } from 'fflate';

export const DEFAULT_IGNORES = [
  'node_modules',
  'dist',
  '.git',
  '.next',
  '*.lock',
  'package-lock.json',
];

export const CHUNK_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB per chunk
export const DIRECT_UPLOAD_THRESHOLD_BYTES = 40 * 1024 * 1024; // <= 40 MB uploads directly in 1 request

export interface PreparedUploadArchive {
  validFilesCount: number;
  skippedFilesCount: number;
  rawBytes: number;
  zipData: Uint8Array;
  zipBytes: number;
  isDirect: boolean;
  chunkCount: number;
  chunkSizeBytes: number;
  fileManifest: { path: string; size: number }[];
}

export function formatBytesToMb(bytes?: number | null, decimals = 2): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0.00 MB';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(decimals)} MB`;
}

/**
 * Filters ignored files (DEFAULT_IGNORES + ap-cloud.json), compresses into ZIP,
 * and computes exact size & chunk plan so UI can preview before uploading.
 */
export async function prepareUploadArchive(
  files: { path: string; file: File }[],
): Promise<PreparedUploadArchive> {
  // 1. Parse optional ap-cloud.json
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

  // 2. Filter ignored files
  const ig = ignore().add(DEFAULT_IGNORES).add(customIgnores);
  const validFiles = files.filter((f) => {
    try {
      return !ig.ignores(f.path);
    } catch {
      return true;
    }
  });

  if (validFiles.length === 0) {
    throw new Error('No valid files after applying ignore rules.');
  }

  // 3. Read bytes & build zip input
  let rawBytes = 0;
  const fileManifest: { path: string; size: number }[] = [];
  const zipInput: Record<string, Uint8Array> = {};

  await Promise.all(
    validFiles.map(async (f) => {
      const buf = await f.file.arrayBuffer();
      zipInput[f.path] = new Uint8Array(buf);
      rawBytes += f.file.size;
      fileManifest.push({ path: f.path, size: f.file.size });
    }),
  );

  // 4. Compress (level: 1 for fast zipping on large folders)
  const zipData = await new Promise<Uint8Array>((resolve, reject) => {
    zip(zipInput, { level: 1 }, (err, data) => (err ? reject(err) : resolve(data)));
  });

  const zipBytes = zipData.length;
  const isDirect = zipBytes <= DIRECT_UPLOAD_THRESHOLD_BYTES;
  const chunkCount = isDirect ? 1 : Math.ceil(zipBytes / CHUNK_SIZE_BYTES);

  return {
    validFilesCount: validFiles.length,
    skippedFilesCount: Math.max(0, files.length - validFiles.length),
    rawBytes,
    zipData,
    zipBytes,
    isDirect,
    chunkCount,
    chunkSizeBytes: CHUNK_SIZE_BYTES,
    fileManifest,
  };
}

import React from 'react';
import {
  Box,
  Database,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileCode2,
  FileImage,
  FileJson,
  FileKey,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileVideo,
  GitBranch,
  Globe,
  Lock,
  Palette,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';

export interface FileIconMeta {
  icon: LucideIcon;
  colorClass: string;
  label: string;
}

const META_ENV: FileIconMeta = { icon: Lock, colorClass: 'text-amber-400', label: 'Env' };
const META_LOCK: FileIconMeta = { icon: Lock, colorClass: 'text-slate-400', label: 'Lock' };
const META_GIT: FileIconMeta = { icon: GitBranch, colorClass: 'text-orange-400', label: 'Git' };
const META_DOCKER: FileIconMeta = { icon: Box, colorClass: 'text-sky-400', label: 'Docker' };
const META_CONFIG: FileIconMeta = { icon: Settings, colorClass: 'text-slate-400', label: 'Config' };
const META_HTML: FileIconMeta = { icon: Globe, colorClass: 'text-orange-400', label: 'HTML' };
const META_JSON: FileIconMeta = { icon: FileJson, colorClass: 'text-yellow-400', label: 'JSON' };
const META_TS: FileIconMeta = { icon: FileCode2, colorClass: 'text-blue-400', label: 'TypeScript' };
const META_TSX: FileIconMeta = { icon: FileCode2, colorClass: 'text-cyan-400', label: 'TSX' };
const META_JS: FileIconMeta = { icon: FileCode2, colorClass: 'text-amber-400', label: 'JavaScript' };
const META_JSX: FileIconMeta = { icon: FileCode2, colorClass: 'text-sky-400', label: 'JSX' };
const META_STYLE: FileIconMeta = { icon: Palette, colorClass: 'text-pink-400', label: 'Style' };
const META_MD: FileIconMeta = { icon: FileText, colorClass: 'text-indigo-400', label: 'Markdown' };
const META_TEXT: FileIconMeta = { icon: FileText, colorClass: 'text-slate-400', label: 'Text' };
const META_IMAGE: FileIconMeta = { icon: FileImage, colorClass: 'text-emerald-400', label: 'Image' };
const META_VIDEO: FileIconMeta = { icon: FileVideo, colorClass: 'text-purple-400', label: 'Video' };
const META_AUDIO: FileIconMeta = { icon: FileAudio, colorClass: 'text-fuchsia-400', label: 'Audio' };
const META_ARCHIVE: FileIconMeta = { icon: FileArchive, colorClass: 'text-amber-500', label: 'Archive' };
const META_DB: FileIconMeta = { icon: Database, colorClass: 'text-cyan-400', label: 'Database' };
const META_SHELL: FileIconMeta = { icon: FileTerminal, colorClass: 'text-green-400', label: 'Shell' };
const META_SHEET: FileIconMeta = { icon: FileSpreadsheet, colorClass: 'text-emerald-400', label: 'Spreadsheet' };
const META_KEY: FileIconMeta = { icon: FileKey, colorClass: 'text-rose-400', label: 'Key' };
const META_PY: FileIconMeta = { icon: FileCode, colorClass: 'text-yellow-300', label: 'Python' };
const META_RUST: FileIconMeta = { icon: FileCode, colorClass: 'text-orange-400', label: 'Rust' };
const META_GO: FileIconMeta = { icon: FileCode, colorClass: 'text-cyan-400', label: 'Go' };
const META_CODE: FileIconMeta = { icon: FileCode, colorClass: 'text-violet-400', label: 'Code' };
const META_FALLBACK: FileIconMeta = { icon: File, colorClass: 'text-muted-foreground', label: 'File' };

const EXTENSION_MAP: Record<string, FileIconMeta> = {
  html: META_HTML,
  htm: META_HTML,
  json: META_JSON,
  jsonc: META_JSON,
  json5: META_JSON,
  ts: META_TS,
  mts: META_TS,
  cts: META_TS,
  tsx: META_TSX,
  js: META_JS,
  mjs: META_JS,
  cjs: META_JS,
  jsx: META_JSX,
  css: META_STYLE,
  scss: META_STYLE,
  sass: META_STYLE,
  less: META_STYLE,
  md: META_MD,
  mdx: META_MD,
  txt: META_TEXT,
  log: META_TEXT,
  rtf: META_TEXT,
  png: META_IMAGE,
  jpg: META_IMAGE,
  jpeg: META_IMAGE,
  webp: META_IMAGE,
  gif: META_IMAGE,
  svg: META_IMAGE,
  ico: META_IMAGE,
  bmp: META_IMAGE,
  avif: META_IMAGE,
  tiff: META_IMAGE,
  mp4: META_VIDEO,
  webm: META_VIDEO,
  mov: META_VIDEO,
  mkv: META_VIDEO,
  avi: META_VIDEO,
  m4v: META_VIDEO,
  wmv: META_VIDEO,
  flv: META_VIDEO,
  '3gp': META_VIDEO,
  '3g2': META_VIDEO,
  mpeg: META_VIDEO,
  mpg: META_VIDEO,
  m2ts: META_VIDEO,
  ogv: META_VIDEO,
  vob: META_VIDEO,
  rmvb: META_VIDEO,
  asf: META_VIDEO,
  mp3: META_AUDIO,
  wav: META_AUDIO,
  ogg: META_AUDIO,
  flac: META_AUDIO,
  m4a: META_AUDIO,
  aac: META_AUDIO,
  zip: META_ARCHIVE,
  rar: META_ARCHIVE,
  '7z': META_ARCHIVE,
  tar: META_ARCHIVE,
  gz: META_ARCHIVE,
  bz2: META_ARCHIVE,
  xz: META_ARCHIVE,
  tgz: META_ARCHIVE,
  sql: META_DB,
  db: META_DB,
  sqlite: META_DB,
  sqlite3: META_DB,
  sh: META_SHELL,
  bash: META_SHELL,
  zsh: META_SHELL,
  ps1: META_SHELL,
  bat: META_SHELL,
  cmd: META_SHELL,
  yml: META_CONFIG,
  yaml: META_CONFIG,
  toml: META_CONFIG,
  ini: META_CONFIG,
  conf: META_CONFIG,
  xml: META_CONFIG,
  env: META_ENV,
  gitignore: META_GIT,
  gitattributes: META_GIT,
  gitmodules: META_GIT,
  lock: META_LOCK,
  csv: META_SHEET,
  xlsx: META_SHEET,
  xls: META_SHEET,
  pem: META_KEY,
  key: META_KEY,
  crt: META_KEY,
  cer: META_KEY,
  pub: META_KEY,
  py: META_PY,
  pyw: META_PY,
  rs: META_RUST,
  go: META_GO,
  java: META_CODE,
  kt: META_CODE,
  kts: META_CODE,
  swift: META_CODE,
  c: META_CODE,
  cpp: META_CODE,
  h: META_CODE,
  hpp: META_CODE,
  cs: META_CODE,
  php: META_CODE,
  rb: META_CODE,
  dart: META_CODE,
  vue: META_CODE,
  svelte: META_CODE,
  astro: META_CODE,
};

const SPECIAL_FILENAME_MAP: Record<string, FileIconMeta> = {
  dockerfile: META_DOCKER,
  '.dockerignore': META_DOCKER,
  'docker-compose.yml': META_DOCKER,
  'docker-compose.yaml': META_DOCKER,
  '.gitignore': META_GIT,
  '.gitattributes': META_GIT,
  '.gitmodules': META_GIT,
  'package-lock.json': META_LOCK,
  'pnpm-lock.yaml': META_LOCK,
  'yarn.lock': META_LOCK,
  'bun.lockb': META_LOCK,
  '.editorconfig': META_CONFIG,
  '.npmrc': META_CONFIG,
  '.nvmrc': META_CONFIG,
};

export function getFileIconMeta(filename: string): FileIconMeta {
  const baseName = (filename.split(/[\\/]/).pop() ?? filename).trim().toLowerCase();
  if (!baseName) return META_FALLBACK;

  if (SPECIAL_FILENAME_MAP[baseName]) {
    return SPECIAL_FILENAME_MAP[baseName];
  }

  if (baseName === '.env' || baseName.startsWith('.env.')) {
    return META_ENV;
  }

  if (baseName.startsWith('dockerfile.')) {
    return META_DOCKER;
  }

  if (
    baseName.includes('.config.') ||
    baseName.startsWith('.eslintrc') ||
    baseName.startsWith('.prettierrc') ||
    baseName.startsWith('.oxlintrc') ||
    baseName.startsWith('tsconfig.')
  ) {
    return META_CONFIG;
  }

  const lastDot = baseName.lastIndexOf('.');
  if (lastDot > 0 && lastDot < baseName.length - 1) {
    const ext = baseName.slice(lastDot + 1);
    if (EXTENSION_MAP[ext]) {
      return EXTENSION_MAP[ext];
    }
  }

  return META_FALLBACK;
}

interface FileTypeIconProps {
  filename: string;
  className?: string;
}

export const FileTypeIcon: React.FC<FileTypeIconProps> = ({ filename, className }) => {
  const { icon: Icon, colorClass } = getFileIconMeta(filename);
  return <Icon className={cn('h-4 w-4 shrink-0', colorClass, className)} aria-hidden="true" />;
};

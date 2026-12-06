import React, { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '../supabaseClient';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Alert } from '@/components/ui/alert';
import { Checkbox } from '@/components/ui/checkbox';
import { Separator } from '@/components/ui/separator';
import {
  Database, HardDrive, Trash2, RefreshCw, AlertTriangle,
  CheckCircle2, ShieldCheck, Info, FolderGit2, Layers, ChevronDown, Cloud,
} from 'lucide-react';
import {
  fetchStorageRoutingFromDb,
  getStorageRoutingConfig,
  saveStorageRoutingConfig,
  resolveUploadProvider,
  type StorageProvider,
  type StorageOverrideMode,
  type StorageRoutingConfig,
} from '../lib/storageRouting';
import { fetchDriveStatus, type DriveStatusResult } from '../lib/gdriveClient';
import { fetchMegaStatus, type MegaStatusResult } from '../lib/megaClient';
import {
  scanAllBucketOrphans,
  removeStoragePaths,
  type BucketOrphanItem,
  type OrphanCategory,
  type ReleaseStorageRef,
} from '../lib/storageCleanup';
import {
  inspectBrowserCache,
  clearBrowserCache,
  type BrowserCacheStats,
} from '../lib/cacheManager';

interface DbOverviewStats {
  repositoriesCount: number;
  commitsCount: number;
  commitsDriveCount: number;
  commitsMegaCount: number;
  commitsBytes: number;
  releasesCount: number;
  releasesDriveCount: number;
  releasesMegaCount: number;
  releasesBytes: number;
  linksCount: number;
  visibilityRulesCount: number;
  deviceTokensCount: number;
}

const INITIAL_DB_STATS: DbOverviewStats = {
  repositoriesCount: 0,
  commitsCount: 0,
  commitsDriveCount: 0,
  commitsMegaCount: 0,
  commitsBytes: 0,
  releasesCount: 0,
  releasesDriveCount: 0,
  releasesMegaCount: 0,
  releasesBytes: 0,
  linksCount: 0,
  visibilityRulesCount: 0,
  deviceTokensCount: 0,
};

const INITIAL_CACHE_STATS: BrowserCacheStats = {
  repoArchiveCount: 0,
  repoArchiveBytes: 0,
  uploadBufferCount: 0,
  uploadBufferBytes: 0,
  localStorageTempCount: 0,
  localStorageTempBytes: 0,
  totalBytes: 0,
  totalItems: 0,
};

function toSafeNum(val: unknown): number {
  const n = typeof val === 'number' ? val : typeof val === 'string' ? Number(val) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatMb(bytes: number): string {
  return `${(toSafeNum(bytes) / (1024 * 1024)).toFixed(2)} MB`;
}

function formatReadableSize(bytes: number): string {
  const safe = toSafeNum(bytes);
  if (safe === 0) return '0.00 MB';
  if (safe < 1024 * 100) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

const DatabaseTab: React.FC = () => {
  const [dbStats, setDbStats] = useState<DbOverviewStats>(INITIAL_DB_STATS);
  const [cacheStats, setCacheStats] = useState<BrowserCacheStats>(INITIAL_CACHE_STATS);
  const [orphans, setOrphans] = useState<BucketOrphanItem[]>([]);
  const [bucketTotalBytes, setBucketTotalBytes] = useState(0);
  const [bucketActiveBytes, setBucketActiveBytes] = useState(0);
  const [bucketOrphanBytes, setBucketOrphanBytes] = useState(0);
  const [repoStorageBytes, setRepoStorageBytes] = useState(0);
  const [updatesBucketBytes, setUpdatesBucketBytes] = useState(0);
  const [aliasBucketBytes, setAliasBucketBytes] = useState(0);

  const [loadingDb, setLoadingDb] = useState(true);
  const [scanningBucket, setScanningBucket] = useState(true);
  const [clearingCache, setClearingCache] = useState(false);
  const [deletingOrphans, setDeletingOrphans] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [alert, setAlert] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
  const [routingConfig, setRoutingConfig] = useState<StorageRoutingConfig>(() =>
    getStorageRoutingConfig(),
  );
  const [driveStatus, setDriveStatus] = useState<DriveStatusResult | null>(null);
  const [megaStatus, setMegaStatus] = useState<MegaStatusResult | null>(null);

  const updateRouting = (patch: Partial<StorageRoutingConfig>) => {
    const updated = saveStorageRoutingConfig(patch);
    setRoutingConfig(updated);
  };
  const scanSeqRef = useRef(0);

  const showAlert = (type: 'success' | 'error', msg: string) => {
    setAlert({ type, msg });
    setTimeout(() => setAlert(null), 5000);
  };

  const refreshCacheStats = useCallback(async () => {
    const stats = await inspectBrowserCache();
    setCacheStats(stats);
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    setLoadingDb(true);
    setScanningBucket(true);

    const [
      reposRes,
      commitsRes,
      releasesRes,
      aliasesRes,
      linksCountRes,
      visCountRes,
      tokensCountRes,
      cacheRes,
      driveStatusRes,
      megaStatusRes,
      dbRoutingRes,
    ] = await Promise.all([
      supabase.from('repositories').select('id, name'),
      supabase.from('commits').select('repo_id, commit_hash, archive_size, storage_provider'),
      supabase.from('releases').select('id, repository_id, version, filename, public_url, size, storage_provider'),
      supabase.from('link_aliases').select('repository_id, slug, target_url'),
      supabase.from('repo_commit_links').select('*', { count: 'exact', head: true }),
      supabase.from('file_visibility').select('*', { count: 'exact', head: true }),
      supabase.from('device_tokens').select('*', { count: 'exact', head: true }),
      inspectBrowserCache(),
      fetchDriveStatus(),
      fetchMegaStatus(),
      fetchStorageRoutingFromDb(),
    ]);

    if (scanSeqRef.current !== seq) return;
    setDriveStatus(driveStatusRes);
    setMegaStatus(megaStatusRes);
    if (dbRoutingRes) setRoutingConfig(dbRoutingRes);

    const repoRows = (reposRes.data ?? []) as { id: string; name: string }[];
    const commitRows = (commitsRes.data ?? []) as {
      repo_id: string;
      commit_hash: string;
      archive_size: number | null;
      storage_provider?: string | null;
    }[];
    const releaseRows = (releasesRes.data ?? []) as (ReleaseStorageRef & {
      size: number | null;
      storage_provider?: string | null;
    })[];
    const aliasRows = (aliasesRes.data ?? []) as {
      repository_id?: string | null;
      slug?: string | null;
      target_url?: string | null;
    }[];

    const commitsBytes = commitRows.reduce((s, c) => s + toSafeNum(c.archive_size), 0);
    const releasesBytes = releaseRows.reduce((s, r) => s + toSafeNum(r.size), 0);
    const commitsDriveCount = commitRows.filter((c) => c.storage_provider === 'google_drive').length;
    const commitsMegaCount = commitRows.filter((c) => c.storage_provider === 'mega').length;
    const releasesDriveCount = releaseRows.filter((r) => r.storage_provider === 'google_drive').length;
    const releasesMegaCount = releaseRows.filter((r) => r.storage_provider === 'mega').length;

    setDbStats({
      repositoriesCount: repoRows.length,
      commitsCount: commitRows.length,
      commitsDriveCount,
      commitsMegaCount,
      commitsBytes,
      releasesCount: releaseRows.length,
      releasesDriveCount,
      releasesMegaCount,
      releasesBytes,
      linksCount: linksCountRes.count ?? 0,
      visibilityRulesCount: visCountRes.count ?? 0,
      deviceTokensCount: tokensCountRes.count ?? 0,
    });
    setCacheStats(cacheRes);
    setLoadingDb(false);

    // Build maps of active repositories & active commits (strictly protected from deletion)
    const repoNameMap = new Map<string, string>();
    for (const r of repoRows) {
      repoNameMap.set(r.id, r.name);
    }

    const validCommitsByRepo = new Map<string, Set<string>>();
    for (const c of commitRows) {
      if (!c?.repo_id || !c?.commit_hash) continue;
      let set = validCommitsByRepo.get(c.repo_id);
      if (!set) {
        set = new Set<string>();
        validCommitsByRepo.set(c.repo_id, set);
      }
      set.add(c.commit_hash);
    }

    try {
      const scanRes = await scanAllBucketOrphans({
        repoNameMap,
        validCommitsByRepo,
        activeReleases: releaseRows,
        activeAliases: aliasRows,
      });
      if (scanSeqRef.current !== seq) return;
      setBucketTotalBytes(scanRes.totalBucketBytes);
      setBucketActiveBytes(scanRes.activeBucketBytes);
      setBucketOrphanBytes(scanRes.orphanBytes);
      setRepoStorageBytes(scanRes.repoStorageBytes);
      setUpdatesBucketBytes(scanRes.updatesBucketBytes);
      setAliasBucketBytes(scanRes.aliasBucketBytes);
      setOrphans(scanRes.orphans);
      setSelectedIds(new Set());
    } catch (err: unknown) {
      if (scanSeqRef.current === seq) {
        showAlert('error', err instanceof Error ? err.message : 'Failed to scan storage buckets.');
      }
    } finally {
      if (scanSeqRef.current === seq) {
        setScanningBucket(false);
      }
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadAll();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadAll]);

  const handleClearCache = async () => {
    if (cacheStats.totalItems === 0 && cacheStats.totalBytes === 0) {
      showAlert('success', 'Browser cache is already empty.');
      return;
    }
    if (
      !window.confirm(
        `Clear ${formatReadableSize(cacheStats.totalBytes)} (${cacheStats.totalItems} items) of local browser cache?\n\nThis only clears temporary browser cache (downloaded zip cache & temp upload buffers). Database records, Storage Bucket files, login session, and device token are NOT affected.`,
      )
    ) {
      return;
    }

    setClearingCache(true);
    try {
      await clearBrowserCache();
      await refreshCacheStats();
      showAlert('success', 'Browser cache cleared successfully.');
    } catch (err: unknown) {
      showAlert('error', err instanceof Error ? err.message : 'Failed to clear browser cache.');
    } finally {
      setClearingCache(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === orphans.length && orphans.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(orphans.map((o) => o.id)));
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedItems = orphans.filter((o) => selectedIds.has(o.id));
  const selectedBytes = selectedItems.reduce((sum, o) => sum + o.totalBytes, 0);
  const selectedFileCount = selectedItems.reduce((sum, o) => sum + o.fileCount, 0);

  const handleDeleteSelected = async () => {
    if (selectedItems.length === 0) return;
    if (
      !window.confirm(
        `Permanently delete ${selectedItems.length} selected orphaned item(s) (${selectedFileCount} files · ${formatMb(selectedBytes)}) from Supabase Storage?\n\nActive commits, releases, and aliases in the database are protected and will NOT be touched.`,
      )
    ) {
      return;
    }

    setDeletingOrphans(true);
    try {
      const pathsByBucket = new Map<string, string[]>();
      for (const item of selectedItems) {
        const list = pathsByBucket.get(item.bucket) ?? [];
        list.push(...item.paths);
        pathsByBucket.set(item.bucket, list);
      }

      let totalDeleted = 0;
      const errors: string[] = [];
      for (const [bucket, paths] of pathsByBucket.entries()) {
        const { deletedCount, error } = await removeStoragePaths(bucket, paths);
        totalDeleted += deletedCount;
        if (error) errors.push(`${bucket}: ${error}`);
      }

      if (errors.length > 0) {
        showAlert('error', `Deleted ${totalDeleted} files, some errors occurred: ${errors.join('; ')}`);
      } else {
        showAlert(
          'success',
          `Deleted ${totalDeleted} orphaned files (${formatMb(selectedBytes)}) from Storage.`,
        );
      }
      await loadAll();
    } catch (err: unknown) {
      showAlert('error', err instanceof Error ? err.message : 'Failed to delete selected orphan files.');
    } finally {
      setDeletingOrphans(false);
    }
  };

  const allSelected = orphans.length > 0 && selectedIds.size === orphans.length;

  return (
    <div className="space-y-6">
      {alert && (
        <Alert
          variant={alert.type === 'success' ? 'success' : 'error'}
          className="fixed bottom-6 right-6 z-[1000] w-[min(410px,calc(100vw-32px))] shadow-xl"
        >
          {alert.type === 'success' ? (
            <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
          ) : (
            <AlertTriangle className="h-4 w-4 flex-shrink-0" />
          )}
          <span>{alert.msg}</span>
        </Alert>
      )}

      {/* ── Top Dashboard Summary Cards ─────────────────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* Card 1: Active DB & Releases */}
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider">
              <Database className="h-3.5 w-3.5 text-blue-500" />
              Active Database Records
            </CardDescription>
            <CardTitle className="text-2xl font-bold font-mono">
              {loadingDb ? '—' : formatMb(dbStats.commitsBytes + dbStats.releasesBytes)}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground space-y-1">
            <div className="flex items-center justify-between">
              <span>
                Repositories ({dbStats.repositoriesCount}) · Commits ({dbStats.commitsCount})
                {dbStats.commitsDriveCount > 0 && (
                  <span className="ml-1 text-[10px] text-blue-500">
                    (Drive: {dbStats.commitsDriveCount})
                  </span>
                )}
                {dbStats.commitsMegaCount > 0 && (
                  <span className="ml-1 text-[10px] text-red-500">
                    (MEGA: {dbStats.commitsMegaCount})
                  </span>
                )}
              </span>
              <span className="font-mono text-foreground">{formatMb(dbStats.commitsBytes)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>
                Releases ({dbStats.releasesCount})
                {dbStats.releasesDriveCount > 0 && (
                  <span className="ml-1 text-[10px] text-blue-500">
                    (Drive: {dbStats.releasesDriveCount})
                  </span>
                )}
                {dbStats.releasesMegaCount > 0 && (
                  <span className="ml-1 text-[10px] text-red-500">
                    (MEGA: {dbStats.releasesMegaCount})
                  </span>
                )}
              </span>
              <span className="font-mono text-foreground">{formatMb(dbStats.releasesBytes)}</span>
            </div>
          </CardContent>
        </Card>

        {/* Card 2: All Bucket Storage Status */}
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider">
              <HardDrive className="h-3.5 w-3.5 text-emerald-500" />
              All Storage Buckets
            </CardDescription>
            <CardTitle className="text-2xl font-bold font-mono flex items-center gap-2">
              {scanningBucket ? (
                <span className="inline-flex items-center gap-2 text-base font-normal text-muted-foreground">
                  <RefreshCw className="h-4 w-4 animate-spin" /> Scanning...
                </span>
              ) : (
                formatMb(bucketTotalBytes)
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground space-y-1">
            <div className="flex items-center justify-between">
              <span>Active (protected)</span>
              <span className="font-mono text-emerald-500 font-semibold">
                {scanningBucket ? '—' : formatMb(bucketActiveBytes)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span>Orphaned ({orphans.length} items)</span>
              <span className={`font-mono font-semibold ${bucketOrphanBytes > 0 ? 'text-amber-500' : 'text-foreground'}`}>
                {scanningBucket ? '—' : formatMb(bucketOrphanBytes)}
              </span>
            </div>
            {!scanningBucket && (
              <div className="pt-0.5 text-[10px] text-muted-foreground/80 truncate">
                repo-storage: {formatMb(repoStorageBytes)} · updates: {formatMb(updatesBucketBytes)}
                {aliasBucketBytes > 0 ? ` · alias-jsons: ${formatMb(aliasBucketBytes)}` : ''}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Card 3: Browser Cache */}
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider">
              <Layers className="h-3.5 w-3.5 text-purple-500" />
              Local Browser Cache
            </CardDescription>
            <CardTitle className="text-2xl font-bold font-mono">
              {formatReadableSize(cacheStats.totalBytes)}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground space-y-1">
            <div className="flex items-center justify-between">
              <span>Cached Archives ({cacheStats.repoArchiveCount})</span>
              <span className="font-mono text-foreground">{formatReadableSize(cacheStats.repoArchiveBytes)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Upload Buffers ({cacheStats.uploadBufferCount}) · Temp ({cacheStats.localStorageTempCount})</span>
              <span className="font-mono text-foreground">
                {formatReadableSize(cacheStats.uploadBufferBytes + cacheStats.localStorageTempBytes)}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* ── Hybrid Storage Destination Controls (4 Options) ───────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 text-[13px] sm:text-base leading-snug">
                <Cloud className="h-4 w-4 shrink-0 text-blue-500" />
                <span>Upload Storage Destination (MEGA / Google Drive / Supabase)</span>
              </CardTitle>
              <CardDescription className="mt-0.5 text-[11px] sm:text-xs">
                กำหนดปลายทางสำหรับการอัปโหลดใหม่ตั้งแต่นี้ไป (สลับไปมาได้ตลอด โดยไม่กระทบ Commit หรือ Release เก่า)
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <Badge
                variant={megaStatus?.mega_configured ? 'green' : 'amber'}
                className="w-fit whitespace-nowrap text-[11px]"
              >
                {megaStatus === null
                  ? 'Checking MEGA...'
                  : megaStatus.mega_configured
                    ? 'MEGA Connected'
                    : 'MEGA Secrets Not Configured'}
              </Badge>
              <Badge
                variant="outline"
                title="Google Drive ยังไม่เปิดใช้งานอย่างเป็นทางการ"
                className="w-fit whitespace-nowrap border-border/50 bg-muted/40 text-[11px] text-muted-foreground opacity-60"
              >
                {driveStatus === null
                  ? 'Google Drive (เร็วๆ นี้)'
                  : driveStatus.google_drive_configured
                    ? 'Google Drive (ปิดใช้งานชั่วคราว)'
                    : 'Google Drive (ยังไม่เปิดใช้งาน)'}
              </Badge>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            {(
              [
                {
                  key: 'sourceZip' as const,
                  title: '1. source.zip (Commit ไฟล์เดี่ยว)',
                  subtitle: 'การอัปโหลด Commit แบบ ZIP ก้อนเดียว',
                  effective: resolveUploadProvider('source_zip'),
                  value: routingConfig.sourceZip,
                },
                {
                  key: 'chunkMainFresh' as const,
                  title: '2. chunk / main / fresh',
                  subtitle: 'ชุดไฟล์ Commit แบบแบ่งส่วน, main และ fresh',
                  effective: resolveUploadProvider('chunk_main_fresh'),
                  value: routingConfig.chunkMainFresh,
                },
                {
                  key: 'releases' as const,
                  title: '3. releases (ค่าเริ่มต้น: Supabase)',
                  subtitle: 'ไฟล์ Release binary สำหรับอัปเดต/ดาวน์โหลด',
                  effective: resolveUploadProvider('releases'),
                  value: routingConfig.releases,
                },
              ] as const
            ).map((opt) => {
              const overridden = routingConfig.overrideMode !== 'per_type';
              return (
                <div
                  key={opt.key}
                  className="rounded-lg border border-border/60 bg-muted/20 p-3 space-y-2.5"
                >
                  <div>
                    <div className="flex items-center justify-between gap-1.5">
                      <p className="min-w-0 truncate text-[11px] sm:text-xs font-semibold text-foreground">
                        {opt.title}
                      </p>
                      <Badge
                        variant="outline"
                        className={`shrink-0 whitespace-nowrap px-1.5 py-0.5 text-[10px] ${
                          opt.effective === 'mega'
                            ? 'border-red-500/40 text-red-500'
                            : opt.effective === 'google_drive'
                              ? 'border-blue-500/40 text-blue-500'
                              : 'border-emerald-500/40 text-emerald-500'
                        }`}
                      >
                        ใช้งานจริง:{' '}
                        {opt.effective === 'mega'
                          ? 'MEGA'
                          : opt.effective === 'google_drive'
                            ? 'Google Drive'
                            : 'Supabase'}
                      </Badge>
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-0.5">{opt.subtitle}</p>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5">
                    {(['mega', 'supabase', 'google_drive'] as StorageProvider[]).map((provider) => {
                      const isDriveDisabled = provider === 'google_drive';
                      const active = !isDriveDisabled && opt.value === provider;
                      const isDisabled = overridden || isDriveDisabled;
                      return (
                        <button
                          key={provider}
                          type="button"
                          disabled={isDisabled}
                          title={
                            isDriveDisabled
                              ? 'Google Drive ยังไม่เปิดใช้งานอย่างเป็นทางการ'
                              : undefined
                          }
                          onClick={() => {
                            if (!isDriveDisabled) {
                              updateRouting({ [opt.key]: provider });
                            }
                          }}
                          className={`rounded-md border px-2 py-1.5 text-[11px] font-medium whitespace-nowrap transition ${
                            isDriveDisabled
                              ? 'border-border/40 bg-muted/40 text-muted-foreground/60 opacity-45 cursor-not-allowed'
                              : active
                                ? provider === 'mega'
                                  ? 'border-red-500 bg-red-500/15 text-red-600 dark:text-red-400'
                                  : 'border-emerald-500 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                : 'border-border/60 bg-background text-muted-foreground hover:text-foreground'
                          } ${!isDriveDisabled && overridden ? 'opacity-50 cursor-not-allowed' : ''}`}
                        >
                          {provider === 'mega'
                            ? 'MEGA'
                            : provider === 'google_drive'
                              ? 'Drive'
                              : 'Supabase'}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Option 4: Override mode ("วันนี้ / ตั้งแต่นี้ไป") */}
          <div className="rounded-lg border border-blue-500/20 bg-blue-500/5 p-3.5 space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
              <p className="text-[11px] sm:text-xs font-semibold text-foreground leading-snug">
                4. โหมดสลับ &quot;วันนี้ / ตั้งแต่นี้ไป&quot; (กำหนดปลายทางสำหรับอัปโหลดใหม่ทั้งหมด)
              </p>
              {routingConfig.updatedAt && (
                <span className="shrink-0 text-[10px] text-muted-foreground">
                  อัปเดตล่าสุด: {new Date(routingConfig.updatedAt).toLocaleString()}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {(
                [
                  {
                    mode: 'per_type' as StorageOverrideMode,
                    label: 'ยึดตามรายข้อ 1–3',
                    desc: 'แยกปลายทางตามประเภท (source.zip / chunk / releases)',
                  },
                  {
                    mode: 'all_mega' as StorageOverrideMode,
                    label: 'ตั้งแต่นี้ไป: MEGA ทั้งหมด',
                    desc: 'บังคับอัปโหลดใหม่ทุกประเภทเข้าโฟลเดอร์ AP-Cloud บน MEGA',
                  },
                  {
                    mode: 'all_supabase' as StorageOverrideMode,
                    label: 'ตั้งแต่นี้ไป: Supabase ทั้งหมด',
                    desc: 'บังคับอัปโหลดใหม่ทุกประเภทเข้า Supabase Buckets',
                  },
                  {
                    mode: 'all_google_drive' as StorageOverrideMode,
                    label: 'ตั้งแต่นี้ไป: Google Drive ทั้งหมด',
                    desc: 'บังคับอัปโหลดใหม่ทุกประเภทเข้า AP-Cloud Storage บน Drive',
                  },
                ] as const
              ).map((item) => {
                const isDriveMode = item.mode === 'all_google_drive';
                const active = !isDriveMode && routingConfig.overrideMode === item.mode;
                return (
                  <button
                    key={item.mode}
                    type="button"
                    disabled={isDriveMode}
                    title={
                      isDriveMode ? 'Google Drive ยังไม่เปิดใช้งานอย่างเป็นทางการ' : undefined
                    }
                    onClick={() => {
                      if (!isDriveMode) {
                        updateRouting({ overrideMode: item.mode });
                      }
                    }}
                    className={`rounded-lg border p-2.5 text-left transition ${
                      isDriveMode
                        ? 'border-border/40 bg-muted/30 opacity-45 cursor-not-allowed'
                        : active
                          ? 'border-blue-500 bg-blue-500/10 ring-1 ring-blue-500/40'
                          : 'border-border/60 bg-background/70 hover:bg-muted/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-xs font-semibold ${
                          isDriveMode ? 'text-muted-foreground' : 'text-foreground'
                        }`}
                      >
                        {item.label}
                      </span>
                      {active && <CheckCircle2 className="h-3.5 w-3.5 text-blue-500 shrink-0" />}
                    </div>
                    <p className="mt-1 text-[11px] text-muted-foreground leading-snug">{item.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ── Live Table Counts Strip ─────────────────────────────────────────── */}
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3.5 px-4 sm:px-5 text-xs">
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <span className="font-semibold text-muted-foreground uppercase tracking-wider text-[11px]">
              Database Tables:
            </span>
            <Badge variant="outline">repositories: {dbStats.repositoriesCount}</Badge>
            <Badge variant="outline">commits: {dbStats.commitsCount}</Badge>
            <Badge variant="outline">releases: {dbStats.releasesCount}</Badge>
            <Badge variant="outline">links: {dbStats.linksCount}</Badge>
            <Badge variant="outline">visibility: {dbStats.visibilityRulesCount}</Badge>
            <Badge variant="outline">device_tokens: {dbStats.deviceTokensCount}</Badge>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadAll()}
            disabled={scanningBucket || loadingDb}
            className="h-8 gap-1.5 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanningBucket ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </CardContent>
      </Card>

      {/* ── Section 2: Clear Browser Cache ──────────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Layers className="h-4 w-4 text-purple-500" />
                Clear Browser Cache
                <Badge variant="default" className="font-mono text-[11px]">
                  {formatReadableSize(cacheStats.totalBytes)} · {cacheStats.totalItems} items
                </Badge>
              </CardTitle>
              <CardDescription className="mt-1 text-xs">
                ล้างแคชชั่วคราวที่ค้างอยู่ในเบราว์เซอร์นี้ เพื่อคืนพื้นที่เครื่องและบังคับโหลดข้อมูลล่าสุดจาก Supabase
              </CardDescription>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleClearCache()}
              disabled={clearingCache || (cacheStats.totalItems === 0 && cacheStats.totalBytes === 0)}
              className="gap-1.5 shrink-0"
            >
              {clearingCache ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              Clear Cache
            </Button>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="rounded-lg border border-border/60 bg-muted/30 p-3.5 text-xs space-y-2 dark:border-white/10">
            <div className="flex items-start gap-2">
              <Info className="h-4 w-4 text-blue-500 shrink-0 mt-0.5" />
              <div className="space-y-1 text-muted-foreground">
                <p>
                  <strong className="text-foreground">ปุ่มนี้มีไว้เพื่ออะไร:</strong>{' '}
                  ใช้ลบแคชชั่วคราวที่เก็บค้างไว้บนเบราว์เซอร์ของคุณ (เช่น ไฟล์ `.zip` ของ Commit ที่เคยเปิดดู และบัฟเฟอร์อัปโหลดที่ค้างอยู่)
                </p>
                <p>
                  <strong className="text-foreground">เมื่อกดลบแล้วจะลบอะไรบ้าง:</strong>{' '}
                  ลบข้อมูลใน IndexedDB (`ap_cloud_repo_cache` {formatReadableSize(cacheStats.repoArchiveBytes)},{' '}
                  `ap_cloud_upload_db` {formatReadableSize(cacheStats.uploadBufferBytes)}) และคีย์ชั่วคราว (`ap_cloud_view_*`, `ap_cloud_upload_task_v1`)
                </p>
                <p className="text-emerald-600 dark:text-emerald-400">
                  <strong>ปลอดภัย:</strong> ไม่ลบข้อมูลในตาราง Database, ไม่ลบไฟล์ใน Storage Bucket, ไม่หลุดออกจากระบบ (Session) และไม่ลบ `device_token` หรือธีม
                </p>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ── Section 3: Selective Orphan Bucket Storage Cleanup ──────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <HardDrive className="h-4 w-4 text-amber-500" />
                Storage Inspector (`repo-storage` · `updates` · `alias-jsons`)
              </CardTitle>
              <CardDescription className="mt-1 text-xs">
                แสดงเฉพาะไฟล์/โฟลเดอร์ Hash, `chunks`, Releases และไฟล์ขยะที่หลุดจากตารางฐานข้อมูลแล้วเท่านั้น
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadAll()}
                disabled={scanningBucket || deletingOrphans}
                className="h-8 gap-1.5 text-xs"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${scanningBucket ? 'animate-spin' : ''}`} />
                Rescan Bucket
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                onClick={() => void handleDeleteSelected()}
                disabled={selectedItems.length === 0 || deletingOrphans || scanningBucket}
                className="h-8 gap-1.5 text-xs"
              >
                {deletingOrphans ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                Delete Selected ({selectedItems.length} · {formatMb(selectedBytes)})
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-3">
          {/* Safety Notice */}
          <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
            <ShieldCheck className="h-4 w-4 shrink-0 mt-0.5" />
            <span>
              <strong>กฎความปลอดภัย:</strong> ข้อมูลที่ยังมีเรกคอร์ดอ้างอิงใน `repositories`, `commits`, `releases` และ `link_aliases` จะถูกปกป้องและ
              <strong> ไม่นำมาแสดงในรายการลบนี้โดยเด็ดขาด</strong>
            </span>
          </div>

          {scanningBucket ? (
            <div className="flex flex-col items-center gap-2.5 py-12 text-muted-foreground">
              <RefreshCw className="h-6 w-6 animate-spin text-blue-500" />
              <span className="text-sm">Scanning all storage buckets against database records...</span>
            </div>
          ) : orphans.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center text-muted-foreground">
              <CheckCircle2 className="h-9 w-9 text-emerald-500/70" />
              <p className="font-semibold text-foreground">No orphaned storage files found</p>
              <p className="text-xs max-w-md">
                ไฟล์และโฟลเดอร์ทั้งหมดใน `repo-storage`, `updates` และ `alias-jsons` ตรงกับข้อมูลในตารางฐานข้อมูลครบถ้วนแล้ว
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {/* Select All bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs dark:border-white/10">
                <label className="flex items-center gap-2.5 cursor-pointer select-none font-medium text-foreground">
                  <Checkbox
                    checked={allSelected}
                    onCheckedChange={toggleSelectAll}
                    aria-label="Select all orphaned items"
                  />
                  <span>Select all ({orphans.length} orphaned items)</span>
                </label>
                <span className="font-mono text-muted-foreground">
                  Selected: <strong className="text-foreground">{selectedItems.length}</strong> ({formatMb(selectedBytes)}) · Total Orphan:{' '}
                  <strong className="text-amber-500">{formatMb(bucketOrphanBytes)}</strong>
                </span>
              </div>

              <Separator />

              {/* Orphan items list */}
              <div className="flex flex-col divide-y divide-border/50 rounded-xl border border-border/60 overflow-hidden dark:border-white/10 dark:divide-white/10">
                {orphans.map((item) => {
                  const isChecked = selectedIds.has(item.id);
                  const isExpanded = expandedIds.has(item.id);
                  const categoryLabel: Record<OrphanCategory, string> = {
                    commit: 'Commit / Chunks',
                    release: 'Release',
                    alias: 'Alias JSON',
                    junk: 'Unlinked Junk',
                  };

                  return (
                    <div
                      key={item.id}
                      className={`p-3 sm:p-3.5 transition-colors ${
                        isChecked ? 'bg-amber-500/5' : 'hover:bg-muted/30'
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <Checkbox
                          checked={isChecked}
                          onCheckedChange={() => toggleSelect(item.id)}
                          aria-label={`Select ${item.displayPath}`}
                          className="mt-1 shrink-0"
                        />

                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-mono">
                                {item.bucket}
                              </Badge>
                              <Badge
                                variant={item.category === 'release' ? 'purple' : item.category === 'junk' ? 'amber' : 'default'}
                                className="text-[10px] px-1.5 py-0"
                              >
                                {categoryLabel[item.category]}
                              </Badge>
                              {item.repoName && (
                                <span className="inline-flex items-center gap-1 text-xs font-bold text-foreground">
                                  <FolderGit2 className="h-3.5 w-3.5 text-blue-500 shrink-0" />
                                  <span className="truncate">{item.repoName}</span>
                                </span>
                              )}
                              {item.repoDeleted && (
                                <Badge variant="red" className="text-[10px] px-1.5 py-0">
                                  Deleted Repo
                                </Badge>
                              )}
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground truncate max-w-[260px]" title={item.displayPath}>
                                {item.commitHash ?? item.displayPath}
                              </span>
                            </div>

                            <span className="font-mono text-xs font-bold text-amber-600 dark:text-amber-400 shrink-0">
                              {formatMb(item.totalBytes)}
                            </span>
                          </div>

                          <p className="text-[11px] text-muted-foreground">
                            {item.reason}
                          </p>

                          {/* Artifact summary tags */}
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span>{item.fileCount} {item.fileCount === 1 ? 'file' : 'files'}</span>
                            {item.hasChunks && (
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-amber-500/40 text-amber-600 dark:text-amber-400">
                                {item.chunkCount} chunks
                              </Badge>
                            )}
                            {item.hasSourceZip && (
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                                source.zip
                              </Badge>
                            )}
                            {item.hasManifest && (
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                                manifest.json
                              </Badge>
                            )}
                            {item.hasFileIndex && (
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                                file-index.json
                              </Badge>
                            )}

                            <button
                              type="button"
                              onClick={() => toggleExpand(item.id)}
                              className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-blue-500 hover:underline"
                            >
                              <span>{isExpanded ? 'Hide files' : 'Inspect paths'}</span>
                              <ChevronDown
                                className={`h-3 w-3 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                              />
                            </button>
                          </div>

                          {isExpanded && (
                            <div className="mt-2 max-h-40 overflow-y-auto rounded-lg border border-border/60 bg-muted/40 p-2 font-mono text-[10px] text-muted-foreground space-y-0.5 dark:border-white/10">
                              {item.paths.map((p) => (
                                <div key={p} className="truncate" title={p}>
                                  {p}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default DatabaseTab;

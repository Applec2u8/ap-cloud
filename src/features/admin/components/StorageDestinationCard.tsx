import React from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { CheckCircle2, Cloud } from 'lucide-react';
import {
  resolveUploadProvider,
  type StorageProvider,
  type StorageOverrideMode,
  type StorageRoutingConfig,
} from '@/lib/storageRouting';
import type { DriveStatusResult } from '@/lib/gdriveClient';
import type { MegaStatusResult } from '@/lib/megaClient';

interface StorageDestinationCardProps {
  megaStatus: MegaStatusResult | null;
  driveStatus: DriveStatusResult | null;
  routingConfig: StorageRoutingConfig;
  updateRouting: (patch: Partial<StorageRoutingConfig>) => void;
}

export const StorageDestinationCard: React.FC<StorageDestinationCardProps> = ({
  megaStatus,
  driveStatus,
  routingConfig,
  updateRouting,
}) => {
  return (
    <Card className="ap-fade-in-up">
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
  );
};

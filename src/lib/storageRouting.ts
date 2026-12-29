import { supabase } from '../supabaseClient';

// Client-side + DB-synced upload destination routing configuration for AP-Cloud Hybrid Storage.
// Persisted in localStorage AND synced to `public.app_access_settings.storage_routing`
// so Edge Functions (`repo-commit-upload`) honor admin settings for external API requests.

export type StorageProvider = 'supabase' | 'google_drive' | 'mega';
export type StorageOverrideMode = 'per_type' | 'all_mega' | 'all_google_drive' | 'all_supabase';
export type UploadTargetKind = 'source_zip' | 'chunk_main_fresh' | 'releases';

export interface StorageRoutingConfig {
  /** Option 1: Single-file commit archive (source.zip) */
  sourceZip: StorageProvider;
  /** Option 2: Chunked / main / fresh commit uploads (chunks/part-*, manifest.json, main/fresh) */
  chunkMainFresh: StorageProvider;
  /** Option 3: Release binaries (default: 'supabase') */
  releases: StorageProvider;
  /** Option 4: Override mode ("วันนี้ / ตั้งแต่นี้ไป") */
  overrideMode: StorageOverrideMode;
  updatedAt: string;
}

const STORAGE_ROUTING_KEY_PREFIX = 'ap_cloud_storage_routing_v1';

function getRoutingStorageKey(userId?: string | null): string {
  return userId ? `${STORAGE_ROUTING_KEY_PREFIX}_${userId}` : STORAGE_ROUTING_KEY_PREFIX;
}

export const DEFAULT_STORAGE_ROUTING: StorageRoutingConfig = {
  sourceZip: 'google_drive',
  chunkMainFresh: 'google_drive',
  releases: 'supabase',
  overrideMode: 'per_type',
  updatedAt: '',
};

function sanitizeProvider(val: unknown, fallback: StorageProvider): StorageProvider {
  return val === 'google_drive' || val === 'supabase' || val === 'mega' ? val : fallback;
}

function sanitizeOverride(val: unknown): StorageOverrideMode {
  return val === 'per_type' ||
    val === 'all_mega' ||
    val === 'all_google_drive' ||
    val === 'all_supabase'
    ? val
    : 'per_type';
}

export function getStorageRoutingConfig(userId?: string | null): StorageRoutingConfig {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_STORAGE_ROUTING };
    const raw =
      localStorage.getItem(getRoutingStorageKey(userId)) ??
      (!userId ? localStorage.getItem(STORAGE_ROUTING_KEY_PREFIX) : null);
    if (!raw) return { ...DEFAULT_STORAGE_ROUTING };
    const parsed = JSON.parse(raw) as Partial<StorageRoutingConfig>;
    return {
      sourceZip: sanitizeProvider(parsed.sourceZip, DEFAULT_STORAGE_ROUTING.sourceZip),
      chunkMainFresh: sanitizeProvider(parsed.chunkMainFresh, DEFAULT_STORAGE_ROUTING.chunkMainFresh),
      releases: sanitizeProvider(parsed.releases, DEFAULT_STORAGE_ROUTING.releases),
      overrideMode: sanitizeOverride(parsed.overrideMode),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return { ...DEFAULT_STORAGE_ROUTING };
  }
}

export function saveStorageRoutingConfig(
  next: Partial<StorageRoutingConfig>,
  userId?: string | null,
): StorageRoutingConfig {
  const current = getStorageRoutingConfig(userId);
  const merged: StorageRoutingConfig = {
    sourceZip: sanitizeProvider(next.sourceZip ?? current.sourceZip, DEFAULT_STORAGE_ROUTING.sourceZip),
    chunkMainFresh: sanitizeProvider(
      next.chunkMainFresh ?? current.chunkMainFresh,
      DEFAULT_STORAGE_ROUTING.chunkMainFresh,
    ),
    releases: sanitizeProvider(next.releases ?? current.releases, DEFAULT_STORAGE_ROUTING.releases),
    overrideMode: sanitizeOverride(next.overrideMode ?? current.overrideMode),
    updatedAt: new Date().toISOString(),
  };

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(getRoutingStorageKey(userId), JSON.stringify(merged));
    }
  } catch {
    // ignore localStorage write errors
  }

  void syncStorageRoutingToDb(merged);

  return merged;
}

export async function syncStorageRoutingToDb(config: StorageRoutingConfig): Promise<void> {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const userId = sessionData?.session?.user?.id;
    if (!sessionData?.session?.access_token || !userId) return;

    const { error: userCfgErr } = await supabase
      .from('user_storage_configs')
      .upsert(
        {
          user_id: userId,
          storage_routing: config,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' },
      );

    if (userCfgErr) {
      await supabase
        .from('app_access_settings')
        .upsert(
          {
            id: 'default',
            storage_routing: config,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'id' },
        );
    }
  } catch {
    // Ignore gracefully if column/migration is not yet applied
  }
}

export async function fetchStorageRoutingFromDb(): Promise<StorageRoutingConfig | null> {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const userId = sessionData?.session?.user?.id;

    let rawRouting: Partial<StorageRoutingConfig> | null = null;

    if (userId) {
      const { data: userCfg } = await supabase
        .from('user_storage_configs')
        .select('storage_routing')
        .eq('user_id', userId)
        .maybeSingle();

      if (userCfg?.storage_routing && typeof userCfg.storage_routing === 'object') {
        rawRouting = userCfg.storage_routing as Partial<StorageRoutingConfig>;
      }
    }

    if (!rawRouting) {
      const { data, error } = await supabase
        .from('app_access_settings')
        .select('storage_routing')
        .eq('id', 'default')
        .maybeSingle();

      if (error || !data?.storage_routing || typeof data.storage_routing !== 'object') {
        return null;
      }
      rawRouting = data.storage_routing as Partial<StorageRoutingConfig>;
    }

    const normalized: StorageRoutingConfig = {
      sourceZip: sanitizeProvider(rawRouting.sourceZip, DEFAULT_STORAGE_ROUTING.sourceZip),
      chunkMainFresh: sanitizeProvider(rawRouting.chunkMainFresh, DEFAULT_STORAGE_ROUTING.chunkMainFresh),
      releases: sanitizeProvider(rawRouting.releases, DEFAULT_STORAGE_ROUTING.releases),
      overrideMode: sanitizeOverride(rawRouting.overrideMode),
      updatedAt: typeof rawRouting.updatedAt === 'string' ? rawRouting.updatedAt : '',
    };

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(getRoutingStorageKey(userId), JSON.stringify(normalized));
      }
    } catch {
      // ignore
    }

    return normalized;
  } catch {
    return null;
  }
}

/**
 * Resolves which storage provider should handle a NEW upload right now,
 * respecting Option 4 ("วันนี้ / ตั้งแต่นี้ไป") override first, then Options 1–3.
 */
export function resolveUploadProvider(target: UploadTargetKind): StorageProvider {
  const cfg = getStorageRoutingConfig();
  if (cfg.overrideMode === 'all_mega') return 'mega';
  if (cfg.overrideMode === 'all_google_drive') return 'google_drive';
  if (cfg.overrideMode === 'all_supabase') return 'supabase';

  if (target === 'source_zip') return cfg.sourceZip;
  if (target === 'chunk_main_fresh') return cfg.chunkMainFresh;
  return cfg.releases;
}

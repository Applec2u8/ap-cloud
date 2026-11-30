import { supabase } from '../supabaseClient';
import { parseUA } from './uaParser';

const DEVICE_TOKEN_STORAGE_KEY = 'ap_cloud_device_token';
const DEVICE_TOKEN_NAME_STORAGE_KEY = 'ap_cloud_device_token_name';
const DEVICE_TOKEN_COOKIE_NAME = 'ap_cloud_device_token';

let inflightRegisterPromise: Promise<string> | null = null;
let cachedTokenName: string | null = null;
const tokenNameListeners = new Set<(name: string | null) => void>();

function notifyTokenName(name: string | null): void {
  cachedTokenName = name;
  for (const listener of tokenNameListeners) {
    try {
      listener(name);
    } catch {
      // ignore listener errors
    }
  }
}

export function getCachedDeviceTokenName(): string | null {
  if (cachedTokenName) return cachedTokenName;
  try {
    const stored = localStorage.getItem(DEVICE_TOKEN_NAME_STORAGE_KEY)?.trim();
    if (stored) {
      cachedTokenName = stored;
      return stored;
    }
  } catch {
    // ignore localStorage read errors
  }
  return null;
}

export function subscribeDeviceTokenName(listener: (name: string | null) => void): () => void {
  tokenNameListeners.add(listener);
  return () => {
    tokenNameListeners.delete(listener);
  };
}

function readCookie(name: string): string | null {
  try {
    const cookies = document.cookie ? document.cookie.split('; ') : [];
    const prefix = `${name}=`;
    for (const part of cookies) {
      if (part.startsWith(prefix)) {
        const val = decodeURIComponent(part.slice(prefix.length)).trim();
        if (val) return val;
      }
    }
  } catch {
    // ignore cookie read errors
  }
  return null;
}

function writeCookie(name: string, value: string): void {
  try {
    // 10 years persistence
    document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=315360000; SameSite=Lax`;
  } catch {
    // ignore cookie write errors
  }
}

export function getStoredDeviceToken(): string | null {
  try {
    const lsVal = localStorage.getItem(DEVICE_TOKEN_STORAGE_KEY)?.trim();
    if (lsVal) return lsVal;
  } catch {
    // ignore localStorage read errors
  }

  const cookieVal = readCookie(DEVICE_TOKEN_COOKIE_NAME);
  if (cookieVal) {
    try {
      localStorage.setItem(DEVICE_TOKEN_STORAGE_KEY, cookieVal);
    } catch {
      // ignore
    }
    return cookieVal;
  }

  return null;
}

function persistDeviceToken(token: string): void {
  try {
    localStorage.setItem(DEVICE_TOKEN_STORAGE_KEY, token);
  } catch {
    // ignore
  }
  writeCookie(DEVICE_TOKEN_COOKIE_NAME, token);
}

function generateDeviceToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function persistTokenName(name: string): void {
  try {
    localStorage.setItem(DEVICE_TOKEN_NAME_STORAGE_KEY, name);
  } catch {
    // ignore
  }
  notifyTokenName(name);
}

/**
 * Ensures the current browser has a persistent device_token and verifies its
 * row exists in Supabase on every load/refresh:
 *   - If the row already exists in DB → reuses it (syncs DB token_name, no duplicate row).
 *   - If the row is missing in DB (first visit OR deleted from DB while browser kept old data) →
 *     generates a brand-new device_token + unique token_name, inserts into DB with safe defaults
 *     (is_blocked = true, admin_access = false), and updates Browser storage to match.
 */
export async function ensureDeviceTokenRegistered(): Promise<string> {
  if (inflightRegisterPromise) return inflightRegisterPromise;

  inflightRegisterPromise = (async (): Promise<string> => {
    let token: string = getStoredDeviceToken() ?? '';
    if (!token) {
      token = generateDeviceToken();
      persistDeviceToken(token);
    }

    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const parsed = parseUA(ua);
    const baseTokenName = `${parsed.browser} · ${parsed.deviceName}`;

    try {
      const { data, error } = await supabase.rpc('register_device_token', {
        p_device_token: token,
        p_token_name: baseTokenName,
        p_device_type: parsed.deviceType,
        p_device_name: parsed.deviceName,
        p_browser: parsed.browser,
        p_os: parsed.os,
        p_user_agent: ua,
      });

      const row = !error && data ? (Array.isArray(data) ? data[0] : data) : null;

      if (row && typeof row.device_token === 'string' && row.device_token.trim()) {
        const finalToken = row.device_token.trim();
        const finalName =
          typeof row.token_name === 'string' && row.token_name.trim()
            ? row.token_name.trim()
            : baseTokenName;

        if (finalToken !== token) {
          token = finalToken;
          persistDeviceToken(token);
        }
        persistTokenName(finalName);
        return token;
      }

      // Fallback when DB still has old RETURNS void RPC or RPC returned an error:
      // verify via check_admin_access whether `token` actually exists in device_tokens.
      let tokenFoundInDb = false;
      try {
        const { data: checkData, error: checkError } = await supabase.rpc('check_admin_access', {
          p_device_token: token,
        });
        if (!checkError && checkData) {
          const checkRow = Array.isArray(checkData) ? checkData[0] : checkData;
          tokenFoundInDb = checkRow?.token_found === true;
        }
      } catch {
        // ignore check error
      }

      if (!tokenFoundInDb) {
        // Row does not exist in DB (e.g. deleted from Table Editor) → mint a fresh pair & insert
        const freshToken = generateDeviceToken();
        const randomTag = Math.floor(1000 + Math.random() * 9000);
        const freshName = `${baseTokenName} #${randomTag}`;

        const { error: insertError } = await supabase.from('device_tokens').insert({
          device_token: freshToken,
          token_name: freshName,
          device_type: parsed.deviceType,
          device_name: parsed.deviceName,
          browser: parsed.browser,
          os: parsed.os,
          user_agent: ua,
          admin_access: false,
          is_blocked: true,
        });

        if (!insertError) {
          token = freshToken;
          persistDeviceToken(token);
          persistTokenName(freshName);
          return token;
        }
      } else {
        const existingName = getCachedDeviceTokenName() || baseTokenName;
        persistTokenName(existingName);
      }
    } catch {
      // Non-fatal: do not block page load if offline or schema not yet migrated
    }

    return token;
  })().finally(() => {
    inflightRegisterPromise = null;
  });

  return inflightRegisterPromise;
}

export interface AdminAccessCheckResult {
  allowed: boolean;
  mode: string;
  adminAccess: boolean;
  isBlocked: boolean;
  migrated: boolean;
}

/**
 * Checks whether the current browser's device_token is permitted to access /cloud-admin.
 *
 * Column meanings in device_tokens table:
 *   admin_access  true  = this browser is explicitly granted admin access
 *   admin_access  false = this browser is NOT granted admin access (default)
 *   is_blocked    true  = this browser is permanently denied
 *   is_blocked    false = not blocked (default for new tokens is true until unblocked)
 *
 * Always fetches fresh from DB (no localStorage cache) so that updating
 * admin_access or is_blocked in Supabase Table Editor takes effect immediately on refresh.
 */
export async function checkAdminAccess(deviceToken: string | null): Promise<AdminAccessCheckResult> {
  const DENIED: AdminAccessCheckResult = {
    allowed: false,
    mode: 'device_token_required',
    adminAccess: false,
    isBlocked: false,
    migrated: true,
  };

  try {
    const { data, error } = await supabase.rpc('check_admin_access', {
      p_device_token: deviceToken ?? '',
    });

    if (!error && data) {
      const row = Array.isArray(data) ? data[0] : data;
      if (row && typeof row.allowed === 'boolean') {
        const adminAccess = row.admin_access === true;
        const isBlocked = row.is_blocked === true;
        return {
          allowed: row.allowed === true && adminAccess && !isBlocked,
          mode: typeof row.mode === 'string' ? row.mode : 'device_token_required',
          adminAccess,
          isBlocked,
          migrated: true,
        };
      }
    }

    // Fallback ONLY when the RPC function itself does not exist yet (schema not migrated).
    // Any other error (network, RLS, etc.) → deny access to be safe.
    const isMissingRpc =
      error?.code === 'PGRST202' ||
      /function .*check_admin_access.* does not exist/i.test(error?.message ?? '');

    if (isMissingRpc) {
      try {
        const { data: settingsRow } = await supabase
          .from('app_access_settings')
          .select('admin_access_mode')
          .eq('id', 'default')
          .maybeSingle();

        const mode = settingsRow?.admin_access_mode ?? 'allow_all';
        if (mode === 'locked' || mode === 'device_token_required') {
          return { ...DENIED, mode };
        }
        return { allowed: true, mode: 'allow_all', adminAccess: false, isBlocked: false, migrated: false };
      } catch {
        return { allowed: true, mode: 'allow_all', adminAccess: false, isBlocked: false, migrated: false };
      }
    }

    return DENIED;
  } catch {
    return DENIED;
  }
}

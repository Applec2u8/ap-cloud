import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MonitorSmartphone, Check, X } from 'lucide-react';
import {
  checkAdminAccess,
  ensureDeviceTokenRegistered,
  getCachedDeviceTokenName,
  subscribeDeviceTokenName,
} from '@/lib/deviceToken';
import { useAdmin } from '@/hooks/useAdmin';

interface DeviceTokenBadgeProps {
  className?: string;
  compact?: boolean;
}

/**
 * Displays the current browser's registered token_name in the header.
 * Clicking/tapping copies the token_name to clipboard, and on mobile (< sm)
 * expands an overlay across the header so the full token_name is readable.
 */
const DOUBLE_TAP_WINDOW_MS = 320;
const SINGLE_TAP_DELAY_MS = 280;

const DeviceTokenBadge: React.FC<DeviceTokenBadgeProps> = ({ className = '', compact = false }) => {
  const navigate = useNavigate();
  const { isSiteAdmin } = useAdmin();
  const [tokenName, setTokenName] = useState<string | null>(() => getCachedDeviceTokenName());
  const [copied, setCopied] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [hasAdminAccess, setHasAdminAccess] = useState(false);
  const canEnterAdmin = hasAdminAccess && isSiteAdmin;
  const lastTapTimeRef = useRef<number>(0);
  const singleClickTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribeDeviceTokenName((nextName) => {
      setTokenName(nextName);
    });
    void (async () => {
      const token = await ensureDeviceTokenRegistered();
      if (!token || cancelled) return;
      const access = await checkAdminAccess(token);
      if (!cancelled) {
        setHasAdminAccess(access.allowed === true);
      }
    })();
    return () => {
      cancelled = true;
      unsubscribe();
      if (singleClickTimerRef.current !== null) {
        window.clearTimeout(singleClickTimerRef.current);
        singleClickTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!mobileExpanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileExpanded]);

  if (!tokenName) return null;

  const copyTokenName = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(tokenName).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }).catch(() => undefined);
  };

  const runSingleClickAction = () => {
    copyTokenName();
    if (typeof window !== 'undefined' && window.innerWidth < 640) {
      setMobileExpanded(true);
    }
  };

  const handleBadgeClick = () => {
    if (!canEnterAdmin) {
      runSingleClickAction();
      return;
    }

    const now = Date.now();
    if (lastTapTimeRef.current > 0 && now - lastTapTimeRef.current <= DOUBLE_TAP_WINDOW_MS) {
      if (singleClickTimerRef.current !== null) {
        window.clearTimeout(singleClickTimerRef.current);
        singleClickTimerRef.current = null;
      }
      lastTapTimeRef.current = 0;

      if (typeof window !== 'undefined' && window.confirm('ต้องการเข้าไปยังหน้า Admin (/cloud-admin) หรือไม่?')) {
        setMobileExpanded(false);
        navigate('/cloud-admin');
      }
      return;
    }

    lastTapTimeRef.current = now;
    if (singleClickTimerRef.current !== null) {
      window.clearTimeout(singleClickTimerRef.current);
    }
    singleClickTimerRef.current = window.setTimeout(() => {
      singleClickTimerRef.current = null;
      lastTapTimeRef.current = 0;
      runSingleClickAction();
    }, SINGLE_TAP_DELAY_MS);
  };

  return (
    <>
      <button
        type="button"
        onClick={handleBadgeClick}
        title={
          canEnterAdmin
            ? `Browser Token Name: ${tokenName} (click to copy, double-click for Admin)`
            : `Browser Token Name: ${tokenName} (click to copy)`
        }
        className={
          compact
            ? `inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground hover:text-foreground transition max-w-[160px] sm:max-w-[210px] leading-none text-left ${className}`
            : `inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/60 px-2.5 py-1 text-[11px] sm:text-xs font-medium text-foreground/90 transition hover:bg-muted max-w-[130px] sm:max-w-[260px] shrink-0 dark:border-white/15 dark:bg-white/[0.06] dark:hover:bg-white/10 ${className}`
        }
      >
        {copied ? (
          <Check className={compact ? 'h-2.5 w-2.5 shrink-0 text-emerald-500' : 'h-3.5 w-3.5 shrink-0 text-emerald-500'} />
        ) : (
          <MonitorSmartphone className={compact ? 'h-2.5 w-2.5 shrink-0 text-blue-500' : 'h-3.5 w-3.5 shrink-0 text-blue-500'} />
        )}
        <span className="truncate">{copied ? 'Copied!' : tokenName}</span>
      </button>

      {mobileExpanded && (
        <div
          role="dialog"
          aria-label="Full device token name"
          className="sm:hidden fixed top-0 inset-x-0 z-50 flex min-h-[72px] items-center justify-between gap-2.5 border-b border-border/50 bg-background/98 px-3.5 py-2 backdrop-blur-lg shadow-md dark:border-white/10 dark:bg-[#0b1020]/98"
        >
          <button
            type="button"
            onClick={copyTokenName}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-border/70 bg-muted/60 px-3 py-2 text-left dark:border-white/15 dark:bg-white/[0.06]"
          >
            {copied ? (
              <Check className="h-4 w-4 shrink-0 text-emerald-500" />
            ) : (
              <MonitorSmartphone className="h-4 w-4 shrink-0 text-blue-500" />
            )}
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {copied ? 'Copied to clipboard' : 'Device Token Name (tap to copy)'}
              </p>
              <p className="break-words text-xs font-semibold text-foreground leading-snug">
                {tokenName}
              </p>
            </div>
          </button>
          <button
            type="button"
            onClick={() => setMobileExpanded(false)}
            aria-label="Close token name preview"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-border/70 bg-muted/60 text-foreground transition hover:bg-muted dark:border-white/15 dark:bg-white/[0.06]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
    </>
  );
};

export default DeviceTokenBadge;

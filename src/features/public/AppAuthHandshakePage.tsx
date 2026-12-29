import React, { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { Session } from '@supabase/supabase-js';
import { supabase, supabaseUrl } from '@/supabaseClient';
import { AuthGate } from '@/features/admin/components/AuthGate';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  ShieldCheck,
} from 'lucide-react';

const ANON_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;

function isSafeAppRedirectUri(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'apsavesync:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const AppAuthHandshakePage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const stateParam = (searchParams.get('state') ?? '').trim();
  const redirectUri = (searchParams.get('redirect_uri') ?? '').trim();

  const [session, setSession] = useState<Session | null | false>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const canAutoRedirect = useMemo(() => isSafeAppRedirectUri(redirectUri), [redirectUri]);

  useEffect(() => {
    document.title = 'Connect AP Save Sync — AP-Cloud';
    let cancelled = false;

    supabase.auth.getSession().then(({ data }) => {
      if (!cancelled) setSession(data.session ?? false);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!cancelled) {
        setSession(nextSession ?? false);
        if (!nextSession) {
          setPairCode(null);
          setExpiresAt(null);
        }
      }
    });

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, []);

  const handleAuthorize = async () => {
    if (!session || authorizing) return;
    setError(null);
    setAuthorizing(true);

    try {
      const effectiveState =
        stateParam.length >= 8 ? stateParam : crypto.randomUUID();

      const res = await fetch(`${supabaseUrl}/functions/v1/app-sync?action=handshake-create`, {
        method: 'POST',
        headers: {
          apikey: ANON_KEY,
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          state: effectiveState,
          refresh_token: session.refresh_token,
          redirect_uri: redirectUri || null,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        code?: string;
        state?: string;
        expires_at?: string;
        error?: string;
      };

      if (!res.ok || !data.code) {
        throw new Error(data.error || `Handshake failed (${res.status})`);
      }

      setPairCode(data.code);
      setExpiresAt(data.expires_at ?? null);

      if (canAutoRedirect) {
        const target = new URL(redirectUri);
        target.searchParams.set('code', data.code);
        target.searchParams.set('state', data.state ?? effectiveState);
        window.location.assign(target.toString());
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to authorize AP Save Sync.');
    } finally {
      setAuthorizing(false);
    }
  };

  const handleCopyCode = async () => {
    if (!pairCode || typeof navigator === 'undefined' || !navigator.clipboard) return;
    await navigator.clipboard.writeText(pairCode);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await supabase.auth.signOut();
    } finally {
      setSigningOut(false);
    }
  };

  if (session === null) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <span className="spinner" style={{ width: 36, height: 36 }} />
      </div>
    );
  }

  if (!session) {
    return (
      <AuthGate
        actionHint="Sign in or create an account to connect AP Save Sync"
      />
    );
  }

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background px-4 py-10 text-foreground">
      <div className="fixed right-4 top-4 z-20 flex items-center gap-2">
        <ThemeSwitcher />
      </div>

      <div className="w-full max-w-[460px] space-y-5">
        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-md">
            <Cloud className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-bold tracking-tight">Connect AP Save Sync</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            Authorize your desktop app using a one-time encrypted handshake code
          </p>
        </div>

        <div className="ap-modal-surface rounded-2xl border border-border p-6 shadow-xl space-y-5">
          <div className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/40 p-3.5">
            <div className="min-w-0">
              <p className="text-[11px] text-muted-foreground">Signed in as</p>
              <p className="text-sm font-semibold truncate">{session.user.email}</p>
            </div>
            <Badge variant="green" className="shrink-0 text-[10px]">
              Verified
            </Badge>
          </div>

          {error && (
            <Alert variant="error">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span className="text-xs">{error}</span>
            </Alert>
          )}

          {pairCode ? (
            <div className="space-y-4">
              <Alert variant="success">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span className="text-xs">
                  {canAutoRedirect
                    ? 'Redirecting to AP Save Sync... If it does not open, copy the one-time code below.'
                    : 'One-time pair code generated. Paste this code into AP Save Sync.'}
                </span>
              </Alert>

              <div className="rounded-xl border border-blue-500/30 bg-blue-500/10 p-4 text-center space-y-2">
                <p className="text-[11px] font-medium text-muted-foreground flex items-center justify-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-blue-500" />
                  <span>One-Time Pair Code (expires in 5 minutes)</span>
                </p>
                <p className="font-mono text-2xl font-bold tracking-widest text-foreground select-all">
                  {pairCode}
                </p>
                {expiresAt && (
                  <p className="text-[10px] text-muted-foreground">
                    Valid until {new Date(expiresAt).toLocaleTimeString()}
                  </p>
                )}
              </div>

              <Button
                type="button"
                variant="outline"
                onClick={() => void handleCopyCode()}
                className="w-full gap-2"
              >
                {copied ? <Check className="h-4 w-4 text-emerald-500" /> : <Copy className="h-4 w-4" />}
                <span>{copied ? 'Copied Pair Code!' : 'Copy Pair Code'}</span>
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground leading-relaxed">
                This grants <strong>AP Save Sync</strong> access to create Sync repositories and upload/download your saves under your account. No raw password or storage keys are exposed.
              </p>

              <Button
                type="button"
                disabled={authorizing}
                onClick={() => void handleAuthorize()}
                className="w-full gap-2"
              >
                {authorizing ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Authorizing...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="h-4 w-4" />
                    <span>Authorize AP Save Sync</span>
                  </>
                )}
              </Button>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-4">
            <Button variant="ghost" size="sm" asChild className="gap-1.5 text-xs">
              <Link to="/">
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Dashboard</span>
              </Link>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={signingOut}
              onClick={() => void handleSignOut()}
              className="gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {signingOut ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LogOut className="h-3.5 w-3.5" />
              )}
              <span>{signingOut ? 'Signing Out...' : 'Switch Account'}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AppAuthHandshakePage;

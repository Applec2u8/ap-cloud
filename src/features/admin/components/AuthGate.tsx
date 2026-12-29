import React, { useState, useEffect } from 'react';
import { supabase } from '@/supabaseClient';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert } from '@/components/ui/alert';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  Eye,
  EyeOff,
  GitBranch,
  GitCommit,
  Loader2,
  Lock,
  Mail,
  MailCheck,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  User,
  UserPlus,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';

export interface AuthGateProps {
  embedded?: boolean;
  onSuccess?: () => void;
  onClose?: () => void;
  actionHint?: string;
}

type AuthMode = 'login' | 'register';
type AuthView = 'form' | 'pending-verification';

const RESEND_COOLDOWN_SECONDS = 60;

type PasswordStrengthLevel = 'low' | 'medium' | 'strong';

interface PasswordEvaluation {
  level: PasswordStrengthLevel;
  label: string;
  hint: string;
  checks: {
    minLength: boolean;
    hasLower: boolean;
    hasUpper: boolean;
    hasNumber: boolean;
    hasSymbol: boolean;
  };
}

function evaluatePassword(pwd: string): PasswordEvaluation {
  const checks = {
    minLength: pwd.length >= 8,
    hasLower: /[a-z]/.test(pwd),
    hasUpper: /[A-Z]/.test(pwd),
    hasNumber: /[0-9]/.test(pwd),
    hasSymbol: /[^A-Za-z0-9]/.test(pwd),
  };

  const variety =
    Number(checks.hasLower) +
    Number(checks.hasUpper) +
    Number(checks.hasNumber) +
    Number(checks.hasSymbol);

  if (!checks.minLength || variety < 2) {
    return {
      level: 'low',
      label: 'ระดับต่ำ (ไม่อนุญาตให้ใช้)',
      hint: 'ต้องมีความยาวอย่างน้อย 8 ตัวอักษร และผสมอย่างน้อย 2 ประเภทขึ้นไป (ใช้ได้ตั้งแต่ระดับกลาง)',
      checks,
    };
  }

  if ((pwd.length >= 10 && variety === 4) || (pwd.length >= 12 && variety >= 3)) {
    return {
      level: 'strong',
      label: 'ระดับดี (แนะนำ)',
      hint: 'รหัสผ่านแข็งแรงปลอดภัยสูง สามารถยืนยันและบันทึกได้ทันที',
      checks,
    };
  }

  return {
    level: 'medium',
    label: 'ระดับกลาง (ใช้งานได้)',
    hint: 'ผ่านเกณฑ์ขั้นต่ำแล้ว แนะนำเพิ่มอักขระให้ครบตามรายการด้านล่างเพื่อระดับดี',
    checks,
  };
}

function generateStrongPassword(length = 16): string {
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const symbols = '!@#$%^&*()-_=+[]{}?';
  const all = lower + upper + digits + symbols;

  const randomIndex = (max: number): number => {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0] % max;
  };

  const chars = [
    lower[randomIndex(lower.length)],
    upper[randomIndex(upper.length)],
    digits[randomIndex(digits.length)],
    symbols[randomIndex(symbols.length)],
  ];

  while (chars.length < length) {
    chars.push(all[randomIndex(all.length)]);
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join('');
}

function isUnconfirmedEmailError(message?: string, code?: string): boolean {
  const text = `${code ?? ''} ${message ?? ''}`.toLowerCase();
  return (
    text.includes('email not confirmed') ||
    text.includes('email_not_confirmed') ||
    text.includes('confirm your email')
  );
}

/**
 * Subtle blurred ghost preview of AP-Cloud repo / commit / node map in the background.
 * Gives Light Mode depth and visual identity without distracting from the auth card.
 */
const AuthBackgroundCanvas: React.FC = () => (
  <div className="pointer-events-none fixed inset-0 overflow-hidden select-none" aria-hidden="true">
    {/* Base ambient gradient mesh */}
    <div
      className="absolute inset-0"
      style={{
        background:
          'radial-gradient(ellipse 75% 55% at 15% 15%, rgba(59, 130, 246, 0.12), transparent 60%), ' +
          'radial-gradient(ellipse 65% 50% at 85% 20%, rgba(99, 102, 241, 0.10), transparent 58%), ' +
          'radial-gradient(ellipse 70% 55% at 50% 90%, rgba(14, 165, 233, 0.09), transparent 60%)',
      }}
    />

    {/* Fine dot grid */}
    <div
      className="absolute inset-0 opacity-[0.45] dark:opacity-[0.22]"
      style={{
        backgroundImage: 'radial-gradient(circle, rgba(100, 116, 139, 0.24) 1px, transparent 1px)',
        backgroundSize: '22px 22px',
      }}
    />

    {/* Ghost preview: left repo & commit node map */}
    <div className="hidden md:block absolute -left-12 top-16 w-[360px] rounded-2xl border border-border/70 bg-card/65 p-4 shadow-sm backdrop-blur-[2px] opacity-40 blur-[1px] -rotate-3">
      <div className="flex items-center justify-between border-b border-border/60 pb-2.5 mb-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground/80">
          <GitBranch className="h-3.5 w-3.5 text-blue-500" />
          <span>ap-cloud / main</span>
        </div>
        <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-mono text-blue-500">
          df4ded3
        </span>
      </div>
      <div className="space-y-2 text-[11px] font-mono text-muted-foreground">
        <div className="flex items-center justify-between rounded-lg border border-border/60 bg-background/50 px-2.5 py-1.5">
          <span>src/features/repository</span>
          <span className="text-emerald-500">Inherited</span>
        </div>
        <div className="flex items-center justify-between rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5">
          <span>FileIndexMap.tsx</span>
          <span className="text-amber-500">Modified</span>
        </div>
        <div className="flex items-center justify-between rounded-lg border border-border/60 bg-background/50 px-2.5 py-1.5">
          <span>README.md</span>
          <span className="text-blue-500">UTF-8</span>
        </div>
      </div>
    </div>

    {/* Ghost preview: right commit graph */}
    <div className="hidden md:block absolute -right-10 bottom-14 w-[340px] rounded-2xl border border-border/70 bg-card/65 p-4 shadow-sm backdrop-blur-[2px] opacity-40 blur-[1px] rotate-2">
      <div className="flex items-center gap-2 text-xs font-semibold text-foreground/80 mb-3">
        <GitCommit className="h-3.5 w-3.5 text-indigo-500" />
        <span>Commit Timeline</span>
      </div>
      <div className="space-y-2.5 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-2.5">
          <span className="h-2 w-2 rounded-full bg-emerald-500" />
          <span className="font-mono text-muted-foreground/80">933ddbb</span>
          <span className="truncate">Sync hybrid storage routing</span>
        </div>
        <div className="flex items-center gap-2.5">
          <span className="h-2 w-2 rounded-full bg-blue-500" />
          <span className="font-mono text-muted-foreground/80">a81c40e</span>
          <span className="truncate">Release v2.4.0 direct bundle</span>
        </div>
        <div className="flex items-center gap-2.5">
          <span className="h-2 w-2 rounded-full bg-indigo-500" />
          <span className="font-mono text-muted-foreground/80">4f29e10</span>
          <span className="truncate">Initial repository index</span>
        </div>
      </div>
    </div>
  </div>
);

export const AuthGate: React.FC<AuthGateProps> = ({
  embedded = false,
  onSuccess,
  onClose,
  actionHint,
}) => {
  const [mode, setMode] = useState<AuthMode>('login');
  const [view, setView] = useState<AuthView>('form');

  // Shared email preserved across Login <-> Register mode switches
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [copiedPwd, setCopiedPwd] = useState(false);
  const [displayName, setDisplayName] = useState('');

  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [duplicateEmailPrompt, setDuplicateEmailPrompt] = useState(false);
  const [loading, setLoading] = useState(false);

  // Pending email verification state
  const [pendingEmail, setPendingEmail] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resending, setResending] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const switchMode = (nextMode: AuthMode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    setError('');
    setNotice('');
    setDuplicateEmailPrompt(false);
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setShowConfirmPassword(false);
    setCopiedPwd(false);
  };

  const passwordEval = evaluatePassword(password);
  const passwordsMatch = confirmPassword.length > 0 && password === confirmPassword;
  const canSubmitRegister =
    Boolean(email.trim()) &&
    passwordEval.level !== 'low' &&
    passwordsMatch;

  const handleGeneratePassword = () => {
    const generated = generateStrongPassword(16);
    setPassword(generated);
    setConfirmPassword(generated);
    setShowPassword(true);
    setCopiedPwd(false);
    setError('');
  };

  const handleCopyPassword = async () => {
    if (!password || typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(password);
      setCopiedPwd(true);
      window.setTimeout(() => setCopiedPwd(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const enterPendingVerification = (targetEmail: string, initialNotice?: string) => {
    setPendingEmail(targetEmail);
    setView('pending-verification');
    setError('');
    setNotice(initialNotice ?? '');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    setEmail(cleanEmail);
    if (!cleanEmail || !password) return;

    if (mode === 'register') {
      if (passwordEval.level === 'low') {
        setError('รหัสผ่านอยู่ในระดับต่ำ กรุณาตั้งรหัสผ่านระดับกลางขึ้นไปหรือกดปุ่ม Generate');
        return;
      }
      if (password !== confirmPassword) {
        setError('รหัสผ่านและยืนยันรหัสผ่านไม่ตรงกัน');
        return;
      }
    }

    setError('');
    setNotice('');
    setDuplicateEmailPrompt(false);
    setLoading(true);

    try {
      if (mode === 'login') {
        const { data, error: signInError } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password,
        });

        if (signInError) {
          if (isUnconfirmedEmailError(signInError.message, (signInError as { code?: string }).code)) {
            enterPendingVerification(
              cleanEmail,
              'บัญชีนี้สมัครไว้แล้ว แต่ยังไม่ได้ยืนยันอีเมล (อาจสร้างไว้ก่อนปิด Confirm Email) — ไม่ต้องสมัครใหม่ สามารถกดส่งอีเมลยืนยันซ้ำหรือแจ้งแอดมินยืนยันบัญชีได้ทันที',
            );
            return;
          }
          setError(signInError.message || 'Invalid email or password. Please try again.');
          setPassword('');
          return;
        }

        // Extra guard: never allow unconfirmed session through
        if (data.user && !data.user.email_confirmed_at && !data.session) {
          enterPendingVerification(
            cleanEmail,
            'บัญชีนี้สมัครไว้แล้ว แต่ยังไม่ได้ยืนยันอีเมล — กรุณายืนยันอีเมลก่อนเข้าสู่ระบบ',
          );
          return;
        }

        if (data.session) {
          onSuccess?.();
        }
      } else {
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            emailRedirectTo: `${window.location.origin}/cloud-admin`,
            data: displayName.trim() ? { display_name: displayName.trim() } : undefined,
          },
        });

        if (signUpError) {
          const msgLower = (signUpError.message ?? '').toLowerCase();
          if (
            msgLower.includes('already registered') ||
            msgLower.includes('already exists') ||
            msgLower.includes('user_already_exists')
          ) {
            setDuplicateEmailPrompt(true);
            setError(`อีเมล ${cleanEmail} มีบัญชีอยู่ในระบบแล้ว กรุณาเข้าสู่ระบบแทนการสมัครใหม่`);
            return;
          }
          setError(signUpError.message || 'Could not create account. Please try again.');
          return;
        }

        // Supabase returns empty identities when email already exists with Confirm Email enabled
        if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
          setDuplicateEmailPrompt(true);
          setError(`อีเมล ${cleanEmail} มีบัญชีอยู่ในระบบแล้ว กรุณาเข้าสู่ระบบแทนการสมัครใหม่`);
          return;
        }

        // Adaptive Confirm Email detection:
        // - If session exists -> Confirm Email is OFF -> onAuthStateChange enters Workspace immediately.
        // - If user exists without session -> Confirm Email is ON -> show Pending Verification.
        if (!data.session) {
          setResendCooldown(RESEND_COOLDOWN_SECONDS);
          enterPendingVerification(
            cleanEmail,
            'We sent a verification link to your inbox. Confirm your email to activate your workspace.',
          );
        } else {
          onSuccess?.();
        }
      }
    } catch {
      setError('An unexpected error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleResendVerification = async () => {
    const target = (pendingEmail || email).trim().toLowerCase();
    if (!target || resendCooldown > 0 || resending) return;

    setResending(true);
    setError('');
    setNotice('');
    try {
      const { error: resendErr } = await supabase.auth.resend({
        type: 'signup',
        email: target,
        options: {
          emailRedirectTo: `${window.location.origin}/cloud-admin`,
        },
      });
      if (resendErr) {
        setError(resendErr.message || 'Failed to resend verification email.');
      } else {
        setResendCooldown(RESEND_COOLDOWN_SECONDS);
        setNotice(`Verification email resent to ${target}.`);
      }
    } catch {
      setError('Failed to resend verification email. Please try again.');
    } finally {
      setResending(false);
    }
  };

  const handleCheckVerificationStatus = async () => {
    if (checkingStatus) return;
    setCheckingStatus(true);
    setError('');
    setNotice('');

    try {
      // 1. Check if session already became active (e.g. user clicked link in another tab)
      const { data: sessionData } = await supabase.auth.getSession();
      if (sessionData.session?.user?.email_confirmed_at) {
        onSuccess?.();
        return; // onAuthStateChange / session listener will transition automatically
      }

      // 2. If password is still in memory, test sign-in to verify confirmation status
      const target = (pendingEmail || email).trim().toLowerCase();
      if (target && password) {
        const { data, error: signInErr } = await supabase.auth.signInWithPassword({
          email: target,
          password,
        });
        if (!signInErr && data.session) {
          onSuccess?.();
          return;
        }
        if (signInErr && isUnconfirmedEmailError(signInErr.message, (signInErr as { code?: string }).code)) {
          setNotice('Still waiting for email confirmation. Please check your inbox or spam folder.');
          return;
        }
      }

      // 3. Fallback: try refreshing session
      const { data: refreshData } = await supabase.auth.refreshSession();
      if (refreshData.session?.user?.email_confirmed_at) {
        onSuccess?.();
        return;
      }

      setNotice('Email is not confirmed yet. After clicking the link in your email, try again or sign in.');
    } catch {
      setError('Could not check verification status right now.');
    } finally {
      setCheckingStatus(false);
    }
  };

  const cardNode = (
    <div className="relative z-10 w-full max-w-[440px]">
      {!embedded && (
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-[0_10px_28px_-6px_rgba(37,99,235,0.45)]">
            <Cloud className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-foreground">AP-Cloud Workspace</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            Multi-user hybrid repository &amp; release cloud
          </p>
        </div>
      )}

      {/* Main Card */}
      <div className="ap-modal-surface relative rounded-2xl border border-border backdrop-blur-xl shadow-[0_20px_50px_-15px_rgba(15,23,42,0.16)] dark:shadow-2xl overflow-hidden transition-all duration-300 motion-reduce:transition-none">
        {embedded && onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close authentication modal"
            className="absolute right-3.5 top-3.5 z-20 rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        )}

        {embedded && (
          <div className="border-b border-border/50 bg-muted/30 px-6 pt-5 pb-4 pr-12">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-sm">
                <Cloud className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-bold tracking-tight text-foreground">AP-Cloud Account</h2>
                <p className="text-[11px] text-muted-foreground truncate">
                  {actionHint || 'Sign in or create an account to continue'}
                </p>
              </div>
            </div>
          </div>
        )}
          {view === 'pending-verification' ? (
            <div className="p-6 sm:p-8 space-y-5 animate-in fade-in-0 duration-200 motion-reduce:animate-none">
              <div className="flex flex-col items-center text-center gap-3">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-500/10 border border-blue-500/20 text-blue-600 dark:text-blue-400">
                  <MailCheck className="h-7 w-7" />
                </div>
                <div>
                  <h2 className="text-lg font-bold tracking-tight">Verify your email</h2>
                  <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                    We sent a confirmation link to{' '}
                    <span className="font-semibold text-foreground break-all">{pendingEmail}</span>
                  </p>
                </div>
              </div>

              {error && (
                <Alert variant="error">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span className="text-xs">{error}</span>
                </Alert>
              )}

              {notice && (
                <Alert variant="success">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span className="text-xs">{notice}</span>
                </Alert>
              )}

              <div className="rounded-xl border border-border/60 bg-muted/40 p-3.5 text-xs text-muted-foreground space-y-1.5">
                <p className="font-medium text-foreground">Next steps:</p>
                <p>1. Open the verification email in your inbox (or spam folder).</p>
                <p>2. Click the confirmation link, then click Check Status below.</p>
              </div>

              <div className="flex flex-col gap-2.5">
                <Button
                  type="button"
                  onClick={() => void handleCheckVerificationStatus()}
                  disabled={checkingStatus}
                  className="w-full"
                >
                  {checkingStatus ? (
                    <>
                      <RefreshCw className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                      Checking status...
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-4 w-4" />
                      I&apos;ve Verified — Check Status
                    </>
                  )}
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handleResendVerification()}
                  disabled={resending || resendCooldown > 0}
                  className="w-full"
                >
                  <RefreshCw className={cn('h-4 w-4', resending && 'animate-spin motion-reduce:animate-none')} />
                  {resendCooldown > 0
                    ? `Resend email in ${resendCooldown}s`
                    : resending
                      ? 'Sending...'
                      : 'Resend Verification Email'}
                </Button>

                <button
                  type="button"
                  onClick={() => {
                    setView('form');
                    setMode('login');
                    setError('');
                    setNotice('');
                  }}
                  className="mt-1 text-center text-xs font-medium text-muted-foreground hover:text-foreground transition-colors motion-reduce:transition-none"
                >
                  Back to Sign In
                </button>
              </div>
            </div>
          ) : (
            <div className="p-6 sm:p-8">
              {/* Segmented Login / Register Switcher */}
              <div
                className="relative mb-6 grid grid-cols-2 rounded-xl border border-border bg-muted/60 p-1"
                role="tablist"
                aria-label="Authentication mode"
              >
                <div
                  className={cn(
                    'pointer-events-none absolute bottom-1 top-1 w-[calc(50%-4px)] rounded-lg border border-border/60 bg-background shadow-sm transition-transform duration-200 ease-out motion-reduce:transition-none',
                    mode === 'register' ? 'translate-x-[calc(100%+4px)]' : 'translate-x-0',
                  )}
                />
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'login'}
                  onClick={() => switchMode('login')}
                  className={cn(
                    'relative z-10 flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-colors motion-reduce:transition-none',
                    mode === 'login'
                      ? 'text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'register'}
                  onClick={() => switchMode('register')}
                  className={cn(
                    'relative z-10 flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-colors motion-reduce:transition-none',
                    mode === 'register'
                      ? 'text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  Create Account
                </button>
              </div>

              {error && (
                <Alert variant="error" className="mb-4 flex-col items-start gap-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span className="text-xs leading-relaxed">{error}</span>
                  </div>
                  {duplicateEmailPrompt && mode === 'register' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => switchMode('login')}
                      className="h-7 px-3 text-xs self-end"
                    >
                      ไปหน้า Sign In ด้วยอีเมลนี้ →
                    </Button>
                  )}
                </Alert>
              )}

              {notice && (
                <Alert variant="success" className="mb-4">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span className="text-xs">{notice}</span>
                </Alert>
              )}

              <form onSubmit={handleSubmit} className="flex flex-col gap-4">
                {mode === 'register' && (
                  <div className="flex flex-col gap-1.5 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none">
                    <Label htmlFor="auth-display-name" className="text-xs">
                      Display Name <span className="text-muted-foreground font-normal">(optional)</span>
                    </Label>
                    <div className="relative">
                      <User className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        id="auth-display-name"
                        type="text"
                        placeholder="Your name or handle"
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        autoComplete="name"
                        disabled={loading}
                        className="pl-9"
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="admin-email" className="text-xs">Email</Label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      id="admin-email"
                      type="email"
                      placeholder="you@example.com"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (duplicateEmailPrompt) setDuplicateEmailPrompt(false);
                      }}
                      onBlur={() => setEmail((v) => v.trim().toLowerCase())}
                      autoFocus
                      autoComplete="email"
                      required
                      disabled={loading}
                      className="pl-9"
                    />
                  </div>
                  {mode === 'register' && (
                    <p className="text-[11px] text-muted-foreground leading-snug">
                      โปรดตรวจสอบการสะกดอีเมลให้ถูกต้องก่อนสมัคร (เช่น ป้องกันพิมพ์ผิดตัวอักษรใกล้กันอย่าง y/u)
                    </p>
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="admin-password" className="text-xs">Password</Label>
                    {mode === 'register' && (
                      <div className="flex items-center gap-1.5">
                        {password && (
                          <button
                            type="button"
                            onClick={() => void handleCopyPassword()}
                            disabled={loading}
                            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                            title="คัดลอกรหัสผ่าน"
                          >
                            {copiedPwd ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-500" />
                                <span className="text-emerald-600 dark:text-emerald-400">Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleGeneratePassword}
                          disabled={loading}
                          className="inline-flex items-center gap-1 rounded-md border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-500/20 transition-colors"
                        >
                          <Sparkles className="h-3 w-3" />
                          <span>Generate</span>
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      id="admin-password"
                      type={showPassword ? 'text' : 'password'}
                      placeholder={mode === 'register' ? 'อย่างน้อย 8 ตัวอักษร (ระดับกลางขึ้นไป)' : 'Enter your password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                      minLength={mode === 'register' ? 8 : undefined}
                      required
                      disabled={loading}
                      className="pl-9 pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>

                  {/* Strength meter & recommended character checklist (Register mode) */}
                  {mode === 'register' && (
                    <div className="mt-1 rounded-xl border border-border/70 bg-muted/35 p-3 space-y-2.5 text-xs">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-muted-foreground">
                            ความปลอดภัยรหัสผ่าน:
                          </span>
                          <span
                            className={cn(
                              'text-[11px] font-semibold',
                              !password
                                ? 'text-muted-foreground'
                                : passwordEval.level === 'strong'
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : passwordEval.level === 'medium'
                                    ? 'text-amber-600 dark:text-amber-400'
                                    : 'text-red-500',
                            )}
                          >
                            {password ? passwordEval.label : 'ยังไม่ได้กรอก'}
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5">
                          <div
                            className={cn(
                              'h-1.5 rounded-full transition-colors',
                              !password
                                ? 'bg-border'
                                : passwordEval.level === 'low'
                                  ? 'bg-red-500'
                                  : passwordEval.level === 'medium'
                                    ? 'bg-amber-500'
                                    : 'bg-emerald-500',
                            )}
                          />
                          <div
                            className={cn(
                              'h-1.5 rounded-full transition-colors',
                              passwordEval.level === 'medium'
                                ? 'bg-amber-500'
                                : passwordEval.level === 'strong'
                                  ? 'bg-emerald-500'
                                  : 'bg-border',
                            )}
                          />
                          <div
                            className={cn(
                              'h-1.5 rounded-full transition-colors',
                              passwordEval.level === 'strong' ? 'bg-emerald-500' : 'bg-border',
                            )}
                          />
                        </div>
                        <p className="text-[11px] text-muted-foreground leading-relaxed">
                          {passwordEval.hint}
                        </p>
                      </div>

                      <div className="border-t border-border/50 pt-2 space-y-1">
                        <p className="text-[11px] font-semibold text-foreground/90">
                          องค์ประกอบแนะนำสำหรับรหัสผ่านระดับดี:
                        </p>
                        <ul className="grid grid-cols-1 gap-1 text-[11px]">
                          {[
                            {
                              ok: passwordEval.checks.minLength,
                              text: 'ความยาวอย่างน้อย 8 ตัวอักษร (10–12+ ตัวเพื่อระดับดี)',
                            },
                            { ok: passwordEval.checks.hasLower, text: 'ตัวอักษรพิมพ์เล็ก (a–z)' },
                            { ok: passwordEval.checks.hasUpper, text: 'ตัวอักษรพิมพ์ใหญ่ (A–Z)' },
                            { ok: passwordEval.checks.hasNumber, text: 'ตัวเลข (0–9)' },
                            {
                              ok: passwordEval.checks.hasSymbol,
                              text: 'อักขระพิเศษ (!@#$%^&*()-_=+)',
                            },
                          ].map((item) => (
                            <li
                              key={item.text}
                              className={cn(
                                'flex items-center gap-1.5 transition-colors',
                                item.ok
                                  ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                                  : 'text-muted-foreground',
                              )}
                            >
                              <span
                                className={cn(
                                  'flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border',
                                  item.ok
                                    ? 'border-emerald-500 bg-emerald-500/15 text-emerald-500'
                                    : 'border-border/80 bg-background/60 text-transparent',
                                )}
                              >
                                <Check className="h-2.5 w-2.5" />
                              </span>
                              <span>{item.text}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}
                </div>

                {mode === 'register' && (
                  <div className="flex flex-col gap-1.5 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor="admin-confirm-password" className="text-xs">
                        Confirm Password
                      </Label>
                      {confirmPassword && (
                        <span
                          className={cn(
                            'text-[11px] font-medium',
                            passwordsMatch
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-red-500',
                          )}
                        >
                          {passwordsMatch ? 'รหัสผ่านตรงกัน' : 'รหัสผ่านไม่ตรงกัน'}
                        </span>
                      )}
                    </div>
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        id="admin-confirm-password"
                        type={showConfirmPassword ? 'text' : 'password'}
                        placeholder="ยืนยันรหัสผ่านอีกครั้ง"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        autoComplete="new-password"
                        required
                        disabled={loading}
                        className={cn(
                          'pl-9 pr-10',
                          confirmPassword &&
                            !passwordsMatch &&
                            'border-red-500/60 focus-visible:ring-red-500/40',
                        )}
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((v) => !v)}
                        aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                      >
                        {showConfirmPassword ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </div>
                )}

                <Button
                  type="submit"
                  className="mt-1 w-full gap-2"
                  id="admin-login-btn"
                  disabled={
                    loading ||
                    (mode === 'login' ? !email.trim() || !password : !canSubmitRegister)
                  }
                >
                  {loading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                      {mode === 'login' ? 'Signing in...' : 'Creating account...'}
                    </>
                  ) : mode === 'login' ? (
                    <>
                      <span>Sign In</span>
                      <ArrowRight className="h-4 w-4" />
                    </>
                  ) : (
                    <>
                      <UserPlus className="h-4 w-4" />
                      <span>Create Account</span>
                    </>
                  )}
                </Button>
              </form>
            </div>
          )}
        </div>
      </div>
  );

  if (embedded) {
    return cardNode;
  }

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background px-4 py-10 text-foreground overflow-hidden">
      <AuthBackgroundCanvas />

      {/* Top-right theme switcher */}
      <div className="fixed right-4 top-4 z-20">
        <ThemeSwitcher />
      </div>

      {cardNode}
    </div>
  );
};

export interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  actionHint?: string;
}

export const AuthModal: React.FC<AuthModalProps> = ({ open, onClose, onSuccess, actionHint }) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="ap-backdrop-in fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/45 dark:bg-black/70 backdrop-blur-sm p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="ap-modal-in relative w-full max-w-[440px] max-h-[92vh] overflow-y-auto rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <AuthGate
          embedded
          onClose={onClose}
          actionHint={actionHint}
          onSuccess={() => {
            onClose();
            onSuccess?.();
          }}
        />
      </div>
    </div>
  );
};

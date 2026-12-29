import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '@/supabaseClient';
import { useAdmin } from '@/hooks/useAdmin';
import { AuthGate } from '@/features/admin/components/AuthGate';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import DeviceTokenBadge from '@/components/common/DeviceTokenBadge';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert } from '@/components/ui/alert';
import { cn, maskEmail } from '@/lib/utils';
import {
  AlertTriangle,
  ArrowLeft,
  AtSign,
  Camera,
  CheckCircle2,
  Cloud,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  MailCheck,
  Save,
  Shield,
  Trash2,
  User,
} from 'lucide-react';

type SettingsTab = 'profile' | 'security';

const USERNAME_PATTERN = /^[a-z0-9_-]{2,28}$/;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const ALLOWED_AVATAR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const AccountSettingsPage: React.FC = () => {
  const { userId, userEmail, loadingAdmin } = useAdmin();
  const [activeTab, setActiveTab] = useState<SettingsTab>('profile');

  // ── Profile State ───────────────────────────────────────────────────────────
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileAlert, setProfileAlert] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  // ── Security: Password & Email State (Locked under development) ───────────
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPwd, setShowNewPwd] = useState(false);
  const [showConfirmPwd, setShowConfirmPwd] = useState(false);
  const [newEmail, setNewEmail] = useState('');

  useEffect(() => {
    document.title = 'Account Settings — AP-Cloud';
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!userId) {
      setLoadingProfile(false);
      return;
    }

    setLoadingProfile(true);
    supabase
      .from('profiles')
      .select('username, display_name, avatar_url')
      .eq('id', userId)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled) return;
        const row = data as {
          username?: string | null;
          display_name?: string | null;
          avatar_url?: string | null;
        } | null;
        setUsername(row?.username ?? '');
        setDisplayName(row?.display_name ?? '');
        setAvatarUrl(row?.avatar_url ?? null);
        setLoadingProfile(false);
      });

    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (loadingAdmin) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <span className="spinner" style={{ width: 36, height: 36 }} />
      </div>
    );
  }

  if (!userId) {
    return <AuthGate actionHint="Sign in to manage your Profile and Security settings" />;
  }

  const normalizedUsername = username.trim().replace(/^@+/, '').toLowerCase();
  const isUsernameValid = USERNAME_PATTERN.test(normalizedUsername);

  const handleAvatarSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !userId) return;

    setProfileAlert(null);
    if (!ALLOWED_AVATAR_TYPES.has(file.type)) {
      setProfileAlert({ type: 'error', msg: 'รองรับเฉพาะไฟล์รูปภาพ PNG, JPG, WEBP หรือ GIF เท่านั้น' });
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setProfileAlert({ type: 'error', msg: 'ขนาดรูปโปรไฟล์ต้องไม่เกิน 5 MB' });
      return;
    }

    setUploadingAvatar(true);
    try {
      const ext = file.name.split('.').pop()?.toLowerCase() || 'png';
      const safeExt = ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext) ? ext : 'png';
      const objectPath = `${userId}/avatar-${Date.now()}.${safeExt}`;

      const { error: uploadErr } = await supabase.storage
        .from('avatars')
        .upload(objectPath, file, {
          contentType: file.type,
          upsert: true,
        });

      if (uploadErr) throw uploadErr;

      const { data: pubData } = supabase.storage.from('avatars').getPublicUrl(objectPath);
      const publicUrl = pubData.publicUrl;

      const { error: updErr } = await supabase
        .from('profiles')
        .update({
          avatar_url: publicUrl,
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);

      if (updErr) throw updErr;

      setAvatarUrl(publicUrl);
      setProfileAlert({ type: 'success', msg: 'อัปเดตรูปโปรไฟล์เรียบร้อยแล้ว' });
    } catch (err: unknown) {
      setProfileAlert({
        type: 'error',
        msg: err instanceof Error ? err.message : 'อัปโหลดรูปโปรไฟล์ไม่สำเร็จ',
      });
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleRemoveAvatar = async () => {
    if (!userId || uploadingAvatar) return;
    setUploadingAvatar(true);
    setProfileAlert(null);
    try {
      const { error: updErr } = await supabase
        .from('profiles')
        .update({ avatar_url: null, updated_at: new Date().toISOString() })
        .eq('id', userId);
      if (updErr) throw updErr;
      setAvatarUrl(null);
      setProfileAlert({ type: 'success', msg: 'ลบรูปโปรไฟล์ออกแล้ว' });
    } catch (err: unknown) {
      setProfileAlert({
        type: 'error',
        msg: err instanceof Error ? err.message : 'ไม่สามารถลบรูปโปรไฟล์ได้',
      });
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userId || savingProfile) return;

    setProfileAlert(null);
    if (!isUsernameValid) {
      setProfileAlert({
        type: 'error',
        msg: 'Username ต้องยาว 2–28 ตัวอักษร ใช้ได้เฉพาะ a–z, 0–9, - และ _ (ห้ามเว้นวรรค)',
      });
      return;
    }

    setSavingProfile(true);
    try {
      const { data: available, error: checkErr } = await supabase.rpc('is_username_available', {
        p_username: normalizedUsername,
      });
      if (checkErr) throw checkErr;
      if (available === false) {
        setProfileAlert({ type: 'error', msg: `Username "@${normalizedUsername}" ถูกใช้งานแล้ว` });
        return;
      }

      const cleanDisplay = displayName.trim().slice(0, 60) || null;
      const { error: updErr } = await supabase
        .from('profiles')
        .update({
          username: normalizedUsername,
          display_name: cleanDisplay,
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);

      if (updErr) throw updErr;

      setUsername(normalizedUsername);
      setDisplayName(cleanDisplay ?? '');
      setProfileAlert({ type: 'success', msg: 'บันทึกข้อมูลโปรไฟล์เรียบร้อยแล้ว' });
    } catch (err: unknown) {
      setProfileAlert({
        type: 'error',
        msg: err instanceof Error ? err.message : 'บันทึกโปรไฟล์ไม่สำเร็จ',
      });
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    return;
  };

  const handleChangeEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    return;
  };

  return (
    <div className="flex min-h-screen flex-col overflow-x-clip bg-background text-foreground">
      {/* ── Top Navbar (Single Container Contract) ── */}
      <header className="sticky top-0 z-40 border-b border-border/50 bg-background/95 backdrop-blur-lg shadow-sm dark:border-white/10 dark:bg-black/25">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <Link
              to="/"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-sm no-underline"
            >
              <Cloud className="h-4 w-4" />
            </Link>
            <div className="flex flex-col min-w-0 leading-tight">
              <Link
                to="/"
                className="text-sm sm:text-base font-bold tracking-tight text-foreground no-underline whitespace-nowrap leading-tight"
              >
                AP-Cloud
              </Link>
              <DeviceTokenBadge compact className="mt-0.5" />
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <ThemeSwitcher />
            <Button variant="outline" size="sm" asChild className="h-8 gap-1.5 rounded-full px-3 text-xs">
              <Link to="/">
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">Dashboard</span>
              </Link>
            </Button>
          </div>
        </div>
      </header>

      {/* ── Main Content ── */}
      <main className="flex-1 py-6 sm:py-8">
        <div className="mx-auto w-full max-w-4xl px-4 sm:px-6 space-y-6">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Account Settings</h1>
              <p className="mt-1 text-xs sm:text-sm text-muted-foreground">
                จัดการข้อมูลโปรไฟล์สาธารณะและความปลอดภัยของบัญชีแยกส่วนกัน
              </p>
            </div>
            {username && (
              <Button variant="outline" size="sm" asChild className="w-fit gap-1.5 text-xs">
                <Link to={`/u/${encodeURIComponent(username)}`}>
                  <User className="h-3.5 w-3.5" />
                  <span>View Public Profile (@{username})</span>
                </Link>
              </Button>
            )}
          </div>

          {/* ── Category Tabs: Profile vs Security ── */}
          <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-border bg-muted/50 p-1 max-w-sm">
            <button
              type="button"
              onClick={() => setActiveTab('profile')}
              className={cn(
                'flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-all',
                activeTab === 'profile'
                  ? 'bg-background text-foreground shadow-sm border border-border/60'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <User className="h-3.5 w-3.5 text-blue-500" />
              <span>Profile</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('security')}
              className={cn(
                'flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-all',
                activeTab === 'security'
                  ? 'bg-background text-foreground shadow-sm border border-border/60'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Shield className="h-3.5 w-3.5 text-emerald-500" />
              <span>Security</span>
            </button>
          </div>

          {activeTab === 'profile' ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base sm:text-lg flex items-center gap-2">
                  <User className="h-4 w-4 text-blue-500" />
                  <span>Public Profile</span>
                </CardTitle>
                <CardDescription className="text-xs">
                  รูปโปรไฟล์, Display Name และ Username จะแสดงบนหน้าโปรไฟล์สาธารณะและหัว Repository ของคุณ
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                {loadingProfile ? (
                  <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Loading profile...</span>
                  </div>
                ) : (
                  <>
                    {profileAlert && (
                      <Alert variant={profileAlert.type === 'success' ? 'success' : 'error'}>
                        {profileAlert.type === 'success' ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                        )}
                        <span className="text-xs">{profileAlert.msg}</span>
                      </Alert>
                    )}

                    {/* Avatar Upload */}
                    <div className="flex flex-col sm:flex-row sm:items-center gap-4 rounded-xl border border-border/70 bg-muted/25 p-4">
                      <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-2xl border border-border bg-gradient-to-br from-blue-600 to-indigo-600 flex items-center justify-center text-white shadow-sm">
                        {avatarUrl ? (
                          <img
                            src={avatarUrl}
                            alt="Profile avatar"
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <User className="h-7 w-7" />
                        )}
                      </div>

                      <div className="flex-1 min-w-0 space-y-2">
                        <div>
                          <p className="text-sm font-semibold">Profile Picture</p>
                          <p className="text-xs text-muted-foreground">
                            PNG, JPG, WEBP หรือ GIF ขนาดไม่เกิน 5 MB
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            ref={avatarInputRef}
                            type="file"
                            accept="image/png,image/jpeg,image/webp,image/gif"
                            onChange={(e) => void handleAvatarSelected(e)}
                            className="hidden"
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={uploadingAvatar}
                            onClick={() => avatarInputRef.current?.click()}
                            className="h-8 gap-1.5 text-xs"
                          >
                            {uploadingAvatar ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Camera className="h-3.5 w-3.5" />
                            )}
                            <span>{uploadingAvatar ? 'Uploading...' : 'Upload Photo'}</span>
                          </Button>
                          {avatarUrl && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={uploadingAvatar}
                              onClick={() => void handleRemoveAvatar()}
                              className="h-8 gap-1.5 text-xs text-red-500 hover:text-red-500"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              <span>Remove</span>
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>

                    <form onSubmit={handleSaveProfile} className="space-y-4">
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="acc-display-name" className="text-xs">
                          Display Name
                        </Label>
                        <Input
                          id="acc-display-name"
                          type="text"
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          placeholder="Your display name"
                          maxLength={60}
                          disabled={savingProfile}
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="acc-username" className="text-xs">
                          Username <span className="text-red-500">*</span>
                        </Label>
                        <div className="relative">
                          <AtSign className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                          <Input
                            id="acc-username"
                            type="text"
                            value={username}
                            onChange={(e) => setUsername(e.target.value.toLowerCase())}
                            placeholder="username"
                            maxLength={28}
                            required
                            disabled={savingProfile}
                            className={cn(
                              'pl-9 font-mono',
                              username &&
                                !isUsernameValid &&
                                'border-red-500/60 focus-visible:ring-red-500/40',
                            )}
                          />
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          ความยาว 2–28 ตัวอักษร ใช้ได้เฉพาะ a–z, 0–9, - และ _ (ห้ามเว้นวรรค) · ลิงก์โปรไฟล์:{' '}
                          <code className="font-mono">/u/{normalizedUsername || 'username'}</code>
                        </p>
                      </div>

                      <div className="flex justify-end pt-2">
                        <Button
                          type="submit"
                          size="sm"
                          disabled={savingProfile || !isUsernameValid}
                          className="gap-1.5"
                        >
                          {savingProfile ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Save className="h-3.5 w-3.5" />
                          )}
                          <span>{savingProfile ? 'Saving...' : 'Save Profile'}</span>
                        </Button>
                      </div>
                    </form>
                  </>
                )}
              </CardContent>
            </Card>
          ) : (
            <div className="relative rounded-2xl overflow-hidden">
              {/* Locked Security Sections */}
              <div
                aria-disabled="true"
                className="space-y-6 pointer-events-none select-none opacity-35 blur-[2px]"
              >
              {/* ── Change Password ── */}
              <Card>
                <CardHeader>
                  <CardTitle className="text-base sm:text-lg flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-blue-500" />
                    <span>Change Password</span>
                  </CardTitle>
                  <CardDescription className="text-xs">
                    ตั้งรหัสผ่านใหม่ความยาวอย่างน้อย 8 ตัวอักษร
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <form onSubmit={handleChangePassword} className="space-y-4">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="sec-new-pwd" className="text-xs">New Password</Label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          id="sec-new-pwd"
                          type={showNewPwd ? 'text' : 'password'}
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          placeholder="อย่างน้อย 8 ตัวอักษร"
                          minLength={8}
                          disabled
                          className="pl-9 pr-10"
                        />
                        <button
                          type="button"
                          disabled
                          onClick={() => setShowNewPwd((v) => !v)}
                          className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                        >
                          {showNewPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="sec-confirm-pwd" className="text-xs">Confirm New Password</Label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          id="sec-confirm-pwd"
                          type={showConfirmPwd ? 'text' : 'password'}
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="ยืนยันรหัสผ่านใหม่อีกครั้ง"
                          disabled
                          className="pl-9 pr-10"
                        />
                        <button
                          type="button"
                          disabled
                          onClick={() => setShowConfirmPwd((v) => !v)}
                          className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                        >
                          {showConfirmPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                    </div>

                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        size="sm"
                        disabled
                        className="gap-1.5"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        <span>Update Password</span>
                      </Button>
                    </div>
                  </form>
                </CardContent>
              </Card>

              {/* ── Change Email (Supabase Verification) ── */}
              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <CardTitle className="text-base sm:text-lg flex items-center gap-2">
                      <Mail className="h-4 w-4 text-emerald-500" />
                      <span>Change Email</span>
                    </CardTitle>
                  </div>
                  <CardDescription className="text-xs">
                    อีเมลปัจจุบัน: <span className="font-mono">{maskEmail(userEmail) || '—'}</span> · ต้องยืนยันผ่านลิงก์อีเมลก่อนเปลี่ยนจริง
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <form onSubmit={handleChangeEmail} className="space-y-4">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="sec-new-email" className="text-xs">New Email Address</Label>
                      <div className="relative">
                        <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          id="sec-new-email"
                          type="email"
                          value={newEmail}
                          onChange={(e) => setNewEmail(e.target.value)}
                          placeholder="new-email@example.com"
                          disabled
                          className="pl-9"
                        />
                      </div>
                    </div>

                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        size="sm"
                        disabled
                        className="gap-1.5"
                      >
                        <MailCheck className="h-3.5 w-3.5" />
                        <span>Send Verification Link</span>
                      </Button>
                    </div>
                  </form>
                </CardContent>
              </Card>
              </div>

              {/* Under Development Highlight Overlay */}
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-background/55 backdrop-blur-[2px] p-4">
                <div className="w-full max-w-md rounded-2xl border border-amber-500/45 bg-card/95 p-6 text-center shadow-2xl space-y-3">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-500">
                    <Shield className="h-6 w-6" />
                  </div>
                  <div className="flex justify-center">
                    <Badge variant="amber" className="text-[11px] font-semibold">
                      Under Development · Locked
                    </Badge>
                  </div>
                  <h2 className="text-base sm:text-lg font-bold text-foreground">
                    อยู่ในระหว่างการพัฒนาและยังไม่เปิดใช้งานในตอนนี้
                  </h2>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    ระบบจัดการการเปลี่ยน <strong>Password</strong> และ <strong>Email</strong> ถูกปิดล็อกไว้ชั่วคราว ไม่สามารถปรับเปลี่ยนข้อมูลในส่วนนี้ได้ในขณะนี้
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
};

export default AccountSettingsPage;

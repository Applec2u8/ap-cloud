import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { supabase, type PublicProfile } from '@/supabaseClient';
import ThemeSwitcher from '@/components/common/ThemeSwitcher';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  ArrowLeft,
  Code,
  Link as LinkIcon,
  Lock,
  Settings,
  Tag,
  User,
} from 'lucide-react';

export type RepoNavTab = 'code' | 'releases' | 'links' | 'settings';

export interface RepoNavOriginState {
  from?: 'admin' | 'profile' | 'dashboard' | string;
  backTo?: string;
}

interface RepoNavbarProps {
  owner: string;
  repoName: string;
  ownerId?: string | null;
  visibility?: 'public' | 'private' | null;
  activeTab: RepoNavTab;
}

const profileCache = new Map<string, PublicProfile | null>();

export const RepoNavbar: React.FC<RepoNavbarProps> = ({
  owner,
  repoName,
  ownerId,
  visibility,
  activeTab,
}) => {
  const navigate = useNavigate();
  const location = useLocation();
  const navState = (location.state as RepoNavOriginState | null) ?? null;

  const [ownerProfile, setOwnerProfile] = useState<PublicProfile | null>(() =>
    ownerId && profileCache.has(ownerId) ? (profileCache.get(ownerId) ?? null) : null,
  );

  useEffect(() => {
    let cancelled = false;
    if (!ownerId) return;
    if (profileCache.has(ownerId)) {
      setOwnerProfile(profileCache.get(ownerId) ?? null);
      return;
    }

    void (async () => {
      try {
        const { data } = await supabase.rpc('get_public_profile_by_id', {
          p_user_id: ownerId,
        });
        if (cancelled) return;
        const resolved = Array.isArray(data)
          ? (data[0] as PublicProfile | undefined)
          : (data as PublicProfile | null);
        const safeProfile = resolved?.username ? resolved : null;
        profileCache.set(ownerId, safeProfile);
        setOwnerProfile(safeProfile);
      } catch {
        if (!cancelled) setOwnerProfile(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ownerId]);

  const rawHandle = ownerProfile?.username?.trim() || owner.trim();
  const cleanHandle = rawHandle.replace(/^@+/, '');
  const hasRealProfile = Boolean(
    ownerProfile?.username || (cleanHandle && cleanHandle.toLowerCase() !== 'ap-cloud'),
  );
  const profilePath = hasRealProfile
    ? `/u/${encodeURIComponent(cleanHandle)}`
    : '/';

  const historyIdx =
    typeof window !== 'undefined' && typeof window.history.state?.idx === 'number'
      ? (window.history.state.idx as number)
      : 0;

  const backLabel =
    navState?.from === 'admin'
      ? 'Back to Admin'
      : navState?.from === 'profile'
        ? 'Back to Profile'
        : navState?.from === 'dashboard'
          ? 'Dashboard'
          : historyIdx > 0
            ? 'Back'
            : hasRealProfile
              ? `@${cleanHandle}`
              : 'Dashboard';

  const handleBack = () => {
    if (navState?.from === 'admin') {
      navigate('/cloud-admin');
      return;
    }
    if (navState?.backTo) {
      navigate(navState.backTo);
      return;
    }
    if (historyIdx > 0) {
      navigate(-1);
      return;
    }
    navigate(hasRealProfile ? profilePath : '/');
  };

  const baseRepoPath = `/repo/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;

  const tabs: Array<{
    key: RepoNavTab;
    label: string;
    to: string;
    icon: React.ReactNode;
  }> = [
    { key: 'code', label: 'Code', to: baseRepoPath, icon: <Code className="h-3.5 w-3.5" /> },
    { key: 'releases', label: 'Releases', to: `${baseRepoPath}/releases`, icon: <Tag className="h-3.5 w-3.5" /> },
    { key: 'links', label: 'Links', to: `${baseRepoPath}/links`, icon: <LinkIcon className="h-3.5 w-3.5" /> },
    { key: 'settings', label: 'Settings', to: `${baseRepoPath}/settings`, icon: <Settings className="h-3.5 w-3.5" /> },
  ];

  return (
    <nav className="sticky top-0 z-50 border-b border-border/50 bg-background/95 backdrop-blur-lg shadow-sm">
      <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4 sm:px-6 gap-2 sm:gap-4">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <Link
            to="/"
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-blue-700 text-sm shadow-sm flex-shrink-0"
            title="AP-Cloud Dashboard"
          >
            ☁️
          </Link>

          <div className="text-xs sm:text-sm font-semibold flex items-center gap-1 sm:gap-1.5 min-w-0 flex-1">
            {hasRealProfile ? (
              <Link
                to={profilePath}
                title={`View @${cleanHandle}'s public profile`}
                className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 pl-1.5 pr-2.5 py-0.5 text-blue-500 hover:bg-muted hover:underline shrink-0 max-w-[140px] sm:max-w-[190px] transition-colors"
              >
                {ownerProfile?.avatar_url ? (
                  <img
                    src={ownerProfile.avatar_url}
                    alt={ownerProfile.display_name || cleanHandle}
                    className="h-4 w-4 rounded-full object-cover shrink-0"
                  />
                ) : (
                  <User className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">
                  {ownerProfile?.display_name
                    ? `${ownerProfile.display_name}`
                    : `@${cleanHandle}`}
                </span>
              </Link>
            ) : (
              <Link
                to="/"
                className="text-blue-500 hover:underline shrink-0 max-w-[70px] sm:max-w-[120px] truncate"
              >
                {owner}
              </Link>
            )}

            <span className="text-muted-foreground shrink-0">/</span>

            <Link
              to={baseRepoPath}
              state={navState}
              className="font-bold hover:underline truncate max-w-[110px] sm:max-w-[220px] md:max-w-none"
            >
              {repoName}
            </Link>

            <Badge
              variant="outline"
              className="text-[9px] sm:text-[10px] uppercase font-bold tracking-wider shrink-0 px-1.5 py-0"
            >
              {visibility === 'private' ? (
                <>
                  <Lock className="h-2.5 w-2.5 mr-1 inline" />
                  Private
                </>
              ) : (
                'Public'
              )}
            </Badge>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-3 shrink-0">
          <ThemeSwitcher />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleBack}
            className="h-8 gap-1.5 sm:gap-2 rounded-full px-2.5 sm:px-4"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" />
            <span className="hidden md:inline">{backLabel}</span>
          </Button>
        </div>
      </div>

      {/* Tab bar */}
      <div className="mx-auto w-full max-w-6xl px-4 sm:px-6 flex gap-1 border-t border-border/40 overflow-x-auto no-scrollbar flex-nowrap">
        {tabs.map((tab) => {
          const isActive = tab.key === activeTab;
          return (
            <Link
              key={tab.key}
              to={tab.to}
              state={navState}
              className={`flex items-center gap-1.5 px-3 sm:px-4 py-2 text-xs font-medium border-b-2 transition-colors -mb-px shrink-0 whitespace-nowrap ${
                isActive
                  ? 'border-blue-500 text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              {tab.icon}
              {tab.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
};

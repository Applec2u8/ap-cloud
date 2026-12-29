import React, { useEffect, useRef } from 'react';
import { BrowserRouter, Routes, Route, useParams } from 'react-router-dom';
import { AdminPage } from '@/features/admin';
import {
  DownloadPage,
  DirectDownloadPage,
  LatestVersionPage,
  ReleasesPage,
} from '@/features/releases';
import {
  AppAuthHandshakePage,
  HomeDashboardPage,
  NotFoundPage,
  PublicPage,
  UserProfilePage,
} from '@/features/public';
import {
  RepositoryPage,
  TreePage,
  BlobPage,
  RepoDownloadPage,
} from '@/features/repository';
import { AccountSettingsPage, SettingsPage } from '@/features/settings';
import { LinksPage } from '@/features/links';
import { RepoProvider } from '@/context/RepoContext';
import { UploadProvider } from '@/context/UploadContext';
import { BackgroundUploadWidget } from '@/features/upload';
import { ensureDeviceTokenRegistered } from '@/lib/deviceToken';

/**
 * Centralizes device_token verification & synchronization once per app session
 * instead of re-firing RPCs on every route change.
 */
const DeviceTokenSync: React.FC = () => {
  const syncedRef = useRef(false);

  useEffect(() => {
    if (syncedRef.current) return;
    syncedRef.current = true;
    void ensureDeviceTokenRegistered();
  }, []);

  return null;
};

const AtHandleRoute: React.FC = () => {
  const { handle } = useParams<{ handle: string }>();
  if (handle && handle.startsWith('@') && handle.length > 1) {
    return <UserProfilePage />;
  }
  return <NotFoundPage />;
};

const App: React.FC = () => {
  return (
    <BrowserRouter>
      <DeviceTokenSync />
      <UploadProvider>
        <Routes>
        {/* Home: Repository Dashboard */}
        <Route path="/" element={<HomeDashboardPage />} />

        {/* Account Settings (Profile & Security) */}
        <Route path="/settings/account" element={<AccountSettingsPage />} />

        {/* Browser -> AP Save Sync Handshake */}
        <Route path="/app-auth" element={<AppAuthHandshakePage />} />

        {/* Public Library / All Releases (preserved) */}
        <Route path="/releases" element={<PublicPage />} />
        <Route path="/library" element={<PublicPage />} />

        {/* GitHub-style Public User Profiles (/u/username and /@username) */}
        <Route path="/u/:username" element={<UserProfilePage />} />

        {/* Admin upload & management — covers /cloud-admin and all sub-paths */}
        <Route path="/cloud-admin" element={<AdminPage />} />
        <Route path="/cloud-admin/*" element={<AdminPage />} />

        {/* Public download page: /download/:version */}
        <Route path="/download/:version" element={<DownloadPage />} />

        {/* Repository routes — all share the same RepoProvider context */}
        <Route
          path="/repo/:owner/:repoName/*"
          element={
            <RepoProvider>
              <Routes>
                {/* Root: /repo/:owner/:repoName */}
                <Route index element={<RepositoryPage />} />

                {/* Directory tree: /repo/:owner/:repoName/tree/:branch/* */}
                <Route path="tree/:branch/*" element={<TreePage />} />

                {/* File blob: /repo/:owner/:repoName/blob/:branch/* */}
                <Route path="blob/:branch/*" element={<BlobPage />} />

                {/* Settings: /repo/:owner/:repoName/settings */}
                <Route path="settings" element={<SettingsPage />} />

                {/* Releases: /repo/:owner/:repoName/releases */}
                <Route path="releases" element={<ReleasesPage />} />

                {/* Links (aliases): /repo/:owner/:repoName/links */}
                <Route path="links" element={<LinksPage />} />
                
                {/* Direct Download: /repo/:owner/:repoName/download */}
                <Route path="download" element={<RepoDownloadPage />} />
              </Routes>
            </RepoProvider>
          }
        />

        {/* Direct download redirect: /dl/:version */}
        <Route path="/dl/:version" element={<DirectDownloadPage />} />

        {/* Auto-Updater JSON endpoint: /api/latest */}
        <Route path="/api/latest" element={<LatestVersionPage />} />

        {/* /@username support & 404 */}
        <Route path="/:handle" element={<AtHandleRoute />} />
        <Route path="/404" element={<NotFoundPage />} />
        <Route path="*" element={<NotFoundPage />} />
        </Routes>
        <BackgroundUploadWidget />
      </UploadProvider>
    </BrowserRouter>
  );
};

export default App;

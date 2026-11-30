import React, { useEffect } from 'react';
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import AdminPage from './pages/AdminPage';
import DownloadPage from './pages/DownloadPage';
import DirectDownloadPage from './pages/DirectDownloadPage';
import LatestVersionPage from './pages/LatestVersionPage';
import NotFoundPage from './pages/NotFoundPage';
import PublicPage from './pages/PublicPage';
import RepositoryPage from './pages/RepositoryPage';
import TreePage from './pages/TreePage';
import BlobPage from './pages/BlobPage';
import SettingsPage from './pages/SettingsPage';
import ReleasesPage from './pages/ReleasesPage';
import LinksPage from './pages/LinksPage';
import RepoDownloadPage from './pages/RepoDownloadPage';
import { RepoProvider } from './context/RepoContext';
import { UploadProvider } from './context/UploadContext';
import BackgroundUploadWidget from './components/BackgroundUploadWidget';
import { ensureDeviceTokenRegistered } from './lib/deviceToken';

/**
 * Updates the <link rel="manifest"> dynamically for the current route so that
 * "Add to Home Screen" on mobile (iOS Safari / Android Chrome) saves the exact
 * subpath (e.g. /repo/ap-cloud/test or /cloud-admin) instead of snapping to "/".
 */
const DynamicManifestUpdater: React.FC = () => {
  const location = useLocation();

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const origin = window.location.origin;
    const currentUrl = `${origin}${location.pathname}${location.search}${location.hash}`;
    const manifestObj = {
      id: `${location.pathname}${location.search}` || '/',
      name: 'AP-Cloud · File Distribution',
      short_name: 'AP-Cloud',
      description: 'AP-Cloud — Mini cloud system for distributing installer files.',
      start_url: currentUrl,
      scope: `${origin}/`,
      display: 'standalone',
      background_color: '#ffffff',
      theme_color: '#2563eb',
      icons: [
        {
          src: `${origin}/apple-touch-icon.png`,
          sizes: '180x180',
          type: 'image/png',
        },
        {
          src: `${origin}/AP-Cloud.png`,
          sizes: '500x500',
          type: 'image/png',
          purpose: 'any',
        },
      ],
    };

    const href = `data:application/manifest+json;charset=utf-8,${encodeURIComponent(
      JSON.stringify(manifestObj),
    )}`;

    let link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'manifest';
      document.head.appendChild(link);
    }
    link.href = href;
  }, [location.pathname, location.search, location.hash]);

  return null;
};

/**
 * Centralizes device_token verification & synchronization at the top level of the app
 * across all routes (/, /cloud-admin/*, /repo/*, /404, etc.) on every page load,
 * refresh, and route navigation. Deduplicated by ensureDeviceTokenRegistered().
 */
const DeviceTokenSync: React.FC = () => {
  const location = useLocation();

  useEffect(() => {
    void ensureDeviceTokenRegistered();
  }, [location.pathname]);

  return null;
};

const App: React.FC = () => {
  return (
    <BrowserRouter>
      <DeviceTokenSync />
      <DynamicManifestUpdater />
      <UploadProvider>
        <Routes>
        {/* Public catalog */}
        <Route path="/" element={<PublicPage />} />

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

        {/* 404 */}
        <Route path="/404" element={<NotFoundPage />} />
        <Route path="*" element={<NotFoundPage />} />
        </Routes>
        <BackgroundUploadWidget />
      </UploadProvider>
    </BrowserRouter>
  );
};

export default App;

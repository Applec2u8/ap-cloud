-- ==============================================================================
-- AP-Cloud: Analytics INSERT RLS Fix for Authenticated Admins
-- Fixes 403 Forbidden on repository_views / download_logs / release_views
-- when an authenticated admin visits a repository or downloads a file.
-- Safe to run multiple times (idempotent).
-- ==============================================================================

DROP POLICY IF EXISTS "anon_insert_repository_views" ON public.repository_views;
CREATE POLICY "anon_insert_repository_views"
  ON public.repository_views FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "anon_insert_download_logs" ON public.download_logs;
CREATE POLICY "anon_insert_download_logs"
  ON public.download_logs FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "anon_insert_release_views" ON public.release_views;
CREATE POLICY "anon_insert_release_views"
  ON public.release_views FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

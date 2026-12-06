-- ==============================================================================
-- AP-Cloud Server-Side Storage Routing Migration
-- ==============================================================================
-- Adds `storage_routing JSONB` to `public.app_access_settings` so admin upload
-- destination settings (MEGA / Google Drive / Supabase) are readable by
-- Edge Functions (`repo-commit-upload`, etc.) even for external API callers.
-- ==============================================================================

BEGIN;

ALTER TABLE public.app_access_settings
    ADD COLUMN IF NOT EXISTS storage_routing JSONB NOT NULL DEFAULT '{
      "sourceZip": "google_drive",
      "chunkMainFresh": "google_drive",
      "releases": "supabase",
      "overrideMode": "per_type"
    }'::jsonb;

COMMIT;

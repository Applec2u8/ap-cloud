-- ==============================================================================
-- AP-Cloud Hybrid Storage Migration: Add MEGA Support
-- ==============================================================================
-- Purpose:
--   Extends storage_provider CHECK constraints to allow 'mega' alongside
--   'supabase' and 'google_drive', and adds mega_* node/folder ID columns
--   without touching existing rows or Google Drive columns.
--
-- Safety & Idempotency:
--   - Uses ADD COLUMN IF NOT EXISTS and DROP/ADD CONSTRAINT safely.
--   - Existing rows remain unchanged ('supabase' or 'google_drive').
-- ==============================================================================

BEGIN;

-- 1. public.repositories
ALTER TABLE public.repositories
    ADD COLUMN IF NOT EXISTS mega_folder_id TEXT;

-- 2. public.commits
ALTER TABLE public.commits
    ADD COLUMN IF NOT EXISTS storage_provider       TEXT NOT NULL DEFAULT 'supabase',
    ADD COLUMN IF NOT EXISTS mega_folder_id         TEXT,
    ADD COLUMN IF NOT EXISTS mega_archive_node_id   TEXT,
    ADD COLUMN IF NOT EXISTS mega_index_node_id     TEXT,
    ADD COLUMN IF NOT EXISTS mega_manifest_node_id  TEXT;

ALTER TABLE public.commits
    DROP CONSTRAINT IF EXISTS commits_storage_provider_check;

ALTER TABLE public.commits
    ADD CONSTRAINT commits_storage_provider_check
    CHECK (storage_provider IN ('supabase', 'google_drive', 'mega'));

CREATE INDEX IF NOT EXISTS idx_commits_storage_provider
    ON public.commits(storage_provider);

-- 3. public.releases
ALTER TABLE public.releases
    ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'supabase',
    ADD COLUMN IF NOT EXISTS mega_node_id     TEXT;

ALTER TABLE public.releases
    DROP CONSTRAINT IF EXISTS releases_storage_provider_check;

ALTER TABLE public.releases
    ADD CONSTRAINT releases_storage_provider_check
    CHECK (storage_provider IN ('supabase', 'google_drive', 'mega'));

CREATE INDEX IF NOT EXISTS idx_releases_storage_provider
    ON public.releases(storage_provider);

-- 4. public.link_aliases
ALTER TABLE public.link_aliases
    ADD COLUMN IF NOT EXISTS mega_node_id TEXT;

COMMIT;

-- ==============================================================================
-- AP-Cloud Hybrid Storage Migration (Supabase Storage + Google Drive)
-- ==============================================================================
-- Purpose:
--   Safely adds metadata columns and constraints for storing large files,
--   commits, releases, and link alias JSONs on Google Drive while keeping
--   100% backward compatibility with existing records on Supabase Storage.
--
-- Safety & Idempotency:
--   - Uses ADD COLUMN IF NOT EXISTS and pg_constraint checks.
--   - Safe to run multiple times in Supabase SQL Editor.
--   - Existing rows automatically receive storage_provider = 'supabase'.
--   - Does NOT drop, truncate, or modify existing data.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. public.repositories
-- ------------------------------------------------------------------------------
ALTER TABLE public.repositories
    ADD COLUMN IF NOT EXISTS drive_folder_id TEXT;

-- ------------------------------------------------------------------------------
-- 2. public.commits
-- ------------------------------------------------------------------------------
ALTER TABLE public.commits
    ADD COLUMN IF NOT EXISTS storage_provider       TEXT NOT NULL DEFAULT 'supabase',
    ADD COLUMN IF NOT EXISTS drive_folder_id        TEXT,
    ADD COLUMN IF NOT EXISTS drive_archive_file_id  TEXT,
    ADD COLUMN IF NOT EXISTS drive_index_file_id    TEXT,
    ADD COLUMN IF NOT EXISTS drive_manifest_file_id TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'commits_storage_provider_check'
          AND conrelid = 'public.commits'::regclass
    ) THEN
        ALTER TABLE public.commits
            ADD CONSTRAINT commits_storage_provider_check
            CHECK (storage_provider IN ('supabase', 'google_drive'));
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_commits_storage_provider
    ON public.commits(storage_provider);

-- ------------------------------------------------------------------------------
-- 3. public.releases
-- ------------------------------------------------------------------------------
ALTER TABLE public.releases
    ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'supabase',
    ADD COLUMN IF NOT EXISTS drive_file_id    TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'releases_storage_provider_check'
          AND conrelid = 'public.releases'::regclass
    ) THEN
        ALTER TABLE public.releases
            ADD CONSTRAINT releases_storage_provider_check
            CHECK (storage_provider IN ('supabase', 'google_drive'));
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_releases_storage_provider
    ON public.releases(storage_provider);

-- ------------------------------------------------------------------------------
-- 4. public.link_aliases
-- ------------------------------------------------------------------------------
ALTER TABLE public.link_aliases
    ADD COLUMN IF NOT EXISTS drive_file_id TEXT;

COMMIT;

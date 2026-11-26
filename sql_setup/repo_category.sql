-- ==============================================================================
-- AP-Cloud: Repository Category (repo_type)
-- Run this in your Supabase SQL Editor. Safe to run multiple times (idempotent).
-- ==============================================================================

-- 1. Add repo_type column to repositories table
--    Default 'project' so all existing repos are unaffected.
--    Allowed values: 'project' | 'sync'
ALTER TABLE public.repositories
  ADD COLUMN IF NOT EXISTS repo_type TEXT NOT NULL DEFAULT 'project'
  CHECK (repo_type IN ('project', 'sync'));

-- 2. Index for fast filtering by type
CREATE INDEX IF NOT EXISTS idx_repositories_repo_type
  ON public.repositories(repo_type);

-- ==============================================================================
-- Done! Existing rows will all have repo_type = 'project' by default.
-- ==============================================================================

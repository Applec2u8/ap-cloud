-- Optional File Index summary columns on public.commits.
-- Full per-file index is always stored in repo-storage at:
--   <repoId>/<commitHash>/file-index.json
-- Frontend & Edge Functions gracefully fall back if these columns are not yet present.

ALTER TABLE public.commits
  ADD COLUMN IF NOT EXISTS file_index_summary JSONB,
  ADD COLUMN IF NOT EXISTS parent_commit_hash TEXT;

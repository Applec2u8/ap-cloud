-- Optional metadata columns on public.commits to display archive size (MB),
-- chunk count, and storage mode ('direct' | 'merged' | 'chunked') in Commit History.
-- Note: Frontend & Edge Functions also fall back gracefully if these columns
-- have not been added yet, so existing/legacy commits always remain compatible.

ALTER TABLE public.commits
  ADD COLUMN IF NOT EXISTS archive_size BIGINT,
  ADD COLUMN IF NOT EXISTS chunk_count INTEGER,
  ADD COLUMN IF NOT EXISTS storage_mode TEXT;

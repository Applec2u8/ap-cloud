-- ==============================================================================
-- AP-Cloud: Repo Commit Links (Direct Download & Direct Upload Tokens)
-- Run this in your Supabase SQL Editor. Safe to run multiple times (idempotent).
-- ==============================================================================

-- 1. Create repo_commit_links table
CREATE TABLE IF NOT EXISTS public.repo_commit_links (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repository_id UUID NOT NULL REFERENCES public.repositories(id) ON DELETE CASCADE,
    link_type     TEXT NOT NULL CHECK (link_type IN ('download', 'upload')),
    token         TEXT NOT NULL UNIQUE,
    is_active     BOOLEAN NOT NULL DEFAULT true,
    description   TEXT,
    last_used_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (repository_id, link_type)
);

-- 2. Indexes for fast lookup
CREATE INDEX IF NOT EXISTS idx_repo_commit_links_repo_id
    ON public.repo_commit_links(repository_id);

CREATE INDEX IF NOT EXISTS idx_repo_commit_links_token
    ON public.repo_commit_links(token);

-- 3. Auto-update updated_at trigger
CREATE OR REPLACE FUNCTION public.update_repo_commit_links_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_repo_commit_links_updated_at ON public.repo_commit_links;
CREATE TRIGGER trg_repo_commit_links_updated_at
    BEFORE UPDATE ON public.repo_commit_links
    FOR EACH ROW EXECUTE FUNCTION public.update_repo_commit_links_updated_at();

-- 4. Enable RLS
--    IMPORTANT: Tokens (especially upload tokens) MUST NOT be readable by anon.
--    Edge Functions use SUPABASE_SERVICE_ROLE_KEY to validate tokens server-side.
--    Only authenticated Admins can view/create/regenerate/delete links in the UI.
ALTER TABLE public.repo_commit_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "repo_commit_links: authenticated select" ON public.repo_commit_links;
CREATE POLICY "repo_commit_links: authenticated select"
    ON public.repo_commit_links FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "repo_commit_links: authenticated insert" ON public.repo_commit_links;
CREATE POLICY "repo_commit_links: authenticated insert"
    ON public.repo_commit_links FOR INSERT
    TO authenticated
    WITH CHECK (true);

DROP POLICY IF EXISTS "repo_commit_links: authenticated update" ON public.repo_commit_links;
CREATE POLICY "repo_commit_links: authenticated update"
    ON public.repo_commit_links FOR UPDATE
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "repo_commit_links: authenticated delete" ON public.repo_commit_links;
CREATE POLICY "repo_commit_links: authenticated delete"
    ON public.repo_commit_links FOR DELETE
    TO authenticated
    USING (true);

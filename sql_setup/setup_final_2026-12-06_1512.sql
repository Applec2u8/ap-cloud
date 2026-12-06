-- ==============================================================================
-- AP-Cloud Final Unified Database Setup (Hybrid Storage: Supabase + Google Drive + MEGA)
-- ==============================================================================
-- Version : AP-Cloud Final Unified Database Setup (Hybrid Storage: Supabase + Google Drive + MEGA)
-- Created : 2026-12-06 15:12 (UTC+7)
-- Status  : LATEST / CURRENT PRODUCTION SCHEMA
--
-- Description:
--   ไฟล์นี้รวมโครงสร้างฐานข้อมูลของ AP-Cloud ทั้งหมดตั้งแต่วันแรกจนถึงอัปเดต
--   Hybrid Storage ล่าสุดครบจบในไฟล์เดียว:
--     - storage_provider รองรับ 'supabase', 'google_drive', 'mega'
--     - คอลัมน์อ้างอิง Google Drive (drive_folder_id, drive_*_id)
--     - คอลัมน์อ้างอิง MEGA (mega_folder_id, mega_*_node_id)
--     - ตาราง, Indexes, Constraints, Triggers, RPC Functions, Storage Buckets และ RLS Policies
--
-- Safety & Idempotency:
--   - ใช้ CREATE TABLE IF NOT EXISTS, ALTER TABLE ... ADD COLUMN IF NOT EXISTS,
--     DROP CONSTRAINT IF EXISTS, CREATE INDEX IF NOT EXISTS, CREATE OR REPLACE FUNCTION,
--     และ DROP POLICY IF EXISTS ทั้งหมด
--   - รันบนฐานข้อมูลใหม่ตั้งแต่ศูนย์ได้ และรันซ้ำบนฐานข้อมูลเดิมได้โดยไม่กระทบข้อมูลเก่า
-- ==============================================================================


-- ══════════════════════════════════════════════════════════════════════════════
-- 1. Repositories Table & Category
-- ══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.repositories (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    description     TEXT,
    visibility      TEXT DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
    default_branch  TEXT DEFAULT 'main',
    repo_type       TEXT NOT NULL DEFAULT 'project' CHECK (repo_type IN ('project', 'sync')),
    drive_folder_id TEXT,
    mega_folder_id  TEXT,
    created_at      TIMESTAMP WITH TIME ZONE DEFAULT now(),
    updated_at      TIMESTAMP WITH TIME ZONE DEFAULT now()
);

ALTER TABLE public.repositories
    ADD COLUMN IF NOT EXISTS repo_type       TEXT NOT NULL DEFAULT 'project'
    CHECK (repo_type IN ('project', 'sync'));

ALTER TABLE public.repositories
    ADD COLUMN IF NOT EXISTS drive_folder_id TEXT,
    ADD COLUMN IF NOT EXISTS mega_folder_id  TEXT;

CREATE INDEX IF NOT EXISTS idx_repositories_repo_type
    ON public.repositories(repo_type);


-- ══════════════════════════════════════════════════════════════════════════════
-- 2. Commits Table & Hybrid Storage Metadata Columns
-- ══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.commits (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repo_id                UUID NOT NULL REFERENCES public.repositories(id) ON DELETE CASCADE,
    commit_hash            TEXT NOT NULL,
    message                TEXT NOT NULL DEFAULT '',
    archive_size           BIGINT,
    chunk_count            INTEGER,
    storage_mode           TEXT,
    file_index_summary     JSONB,
    parent_commit_hash     TEXT,
    storage_provider       TEXT NOT NULL DEFAULT 'supabase',
    drive_folder_id        TEXT,
    drive_archive_file_id  TEXT,
    drive_index_file_id    TEXT,
    drive_manifest_file_id TEXT,
    mega_folder_id         TEXT,
    mega_archive_node_id   TEXT,
    mega_index_node_id     TEXT,
    mega_manifest_node_id  TEXT,
    created_at             TIMESTAMP WITH TIME ZONE DEFAULT now()
);

-- Archive size / chunking metadata
ALTER TABLE public.commits
    ADD COLUMN IF NOT EXISTS archive_size BIGINT,
    ADD COLUMN IF NOT EXISTS chunk_count  INTEGER,
    ADD COLUMN IF NOT EXISTS storage_mode TEXT;

-- File Index summary metadata
ALTER TABLE public.commits
    ADD COLUMN IF NOT EXISTS file_index_summary JSONB,
    ADD COLUMN IF NOT EXISTS parent_commit_hash TEXT;

-- Hybrid Storage (Supabase + Google Drive + MEGA)
ALTER TABLE public.commits
    ADD COLUMN IF NOT EXISTS storage_provider       TEXT NOT NULL DEFAULT 'supabase',
    ADD COLUMN IF NOT EXISTS drive_folder_id        TEXT,
    ADD COLUMN IF NOT EXISTS drive_archive_file_id  TEXT,
    ADD COLUMN IF NOT EXISTS drive_index_file_id    TEXT,
    ADD COLUMN IF NOT EXISTS drive_manifest_file_id TEXT,
    ADD COLUMN IF NOT EXISTS mega_folder_id         TEXT,
    ADD COLUMN IF NOT EXISTS mega_archive_node_id   TEXT,
    ADD COLUMN IF NOT EXISTS mega_index_node_id     TEXT,
    ADD COLUMN IF NOT EXISTS mega_manifest_node_id  TEXT;

ALTER TABLE public.commits
    DROP CONSTRAINT IF EXISTS commits_storage_provider_check;

ALTER TABLE public.commits
    ADD CONSTRAINT commits_storage_provider_check
    CHECK (storage_provider IN ('supabase', 'google_drive', 'mega'));

CREATE INDEX IF NOT EXISTS idx_commits_repo_created
    ON public.commits(repo_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_commits_storage_provider
    ON public.commits(storage_provider);


-- ══════════════════════════════════════════════════════════════════════════════
-- 3. Releases Table, Indexes, Functions & Triggers
-- ══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.releases (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    app_name         TEXT NOT NULL,
    version          TEXT NOT NULL,
    filename         TEXT NOT NULL,
    size             BIGINT NOT NULL,
    public_url       TEXT NOT NULL,
    release_notes    TEXT,
    storage_provider TEXT NOT NULL DEFAULT 'supabase',
    drive_file_id    TEXT,
    mega_node_id     TEXT,
    created_at       TIMESTAMP WITH TIME ZONE DEFAULT now()
);

ALTER TABLE public.releases ADD COLUMN IF NOT EXISTS is_public        BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.releases ADD COLUMN IF NOT EXISTS is_latest        BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.releases ADD COLUMN IF NOT EXISTS repository_id    UUID REFERENCES public.repositories(id) ON DELETE CASCADE;
ALTER TABLE public.releases ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'supabase';
ALTER TABLE public.releases ADD COLUMN IF NOT EXISTS drive_file_id    TEXT;
ALTER TABLE public.releases ADD COLUMN IF NOT EXISTS mega_node_id     TEXT;

ALTER TABLE public.releases
    DROP CONSTRAINT IF EXISTS releases_storage_provider_check;

ALTER TABLE public.releases
    ADD CONSTRAINT releases_storage_provider_check
    CHECK (storage_provider IN ('supabase', 'google_drive', 'mega'));

-- Drop legacy global unique index if present so multiple repos can each have a latest release
DROP INDEX IF EXISTS public.releases_single_latest_idx;

CREATE UNIQUE INDEX IF NOT EXISTS releases_single_latest_per_repo_idx
    ON public.releases (repository_id, is_latest)
    WHERE is_latest = true AND repository_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS releases_public_created_at_idx
    ON public.releases (is_public, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_releases_repository_id
    ON public.releases(repository_id);

CREATE INDEX IF NOT EXISTS idx_releases_storage_provider
    ON public.releases(storage_provider);

-- Per-repo "set latest" RPC
CREATE OR REPLACE FUNCTION public.set_latest_release_for_repo(
    target_release_id UUID,
    target_repo_id    UUID
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.releases
        WHERE id = target_release_id AND repository_id = target_repo_id
    ) THEN
        RAISE EXCEPTION 'Release % does not belong to repository %',
            target_release_id, target_repo_id;
    END IF;

    UPDATE public.releases
        SET is_latest = false
    WHERE repository_id = target_repo_id
      AND id <> target_release_id;

    UPDATE public.releases
        SET is_latest = true
    WHERE id = target_release_id;
END;
$$;

-- DB-level trigger: enforce per-repo is_latest uniqueness automatically
CREATE OR REPLACE FUNCTION public.enforce_single_latest_per_repo()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.is_latest = true AND (OLD IS NULL OR OLD.is_latest = false) THEN
        IF NEW.repository_id IS NULL THEN
            RAISE EXCEPTION
                'Cannot set is_latest = true on a release with no repository_id. '
                'Bind the release to a repository first.';
        END IF;

        UPDATE public.releases
            SET is_latest = false
        WHERE repository_id = NEW.repository_id
          AND id <> NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_single_latest_per_repo ON public.releases;
CREATE TRIGGER trg_enforce_single_latest_per_repo
    BEFORE INSERT OR UPDATE OF is_latest ON public.releases
    FOR EACH ROW EXECUTE FUNCTION public.enforce_single_latest_per_repo();

-- Legacy global set latest function (kept for backward compatibility)
CREATE OR REPLACE FUNCTION public.set_latest_release(target_release_id UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    UPDATE public.releases SET is_latest = false WHERE is_latest = true;
    UPDATE public.releases SET is_latest = true WHERE id = target_release_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Release not found';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.set_latest_release(UUID) FROM public;
GRANT EXECUTE ON FUNCTION public.set_latest_release(UUID) TO anon, authenticated;


-- ══════════════════════════════════════════════════════════════════════════════
-- 4. Link Aliases Table & Trigger
-- ══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.link_aliases (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repository_id UUID NOT NULL REFERENCES public.repositories(id) ON DELETE CASCADE,
    slug          TEXT NOT NULL,
    target_url    TEXT NOT NULL,
    description   TEXT,
    drive_file_id TEXT,
    mega_node_id  TEXT,
    created_at    TIMESTAMPTZ DEFAULT now(),
    updated_at    TIMESTAMPTZ DEFAULT now(),
    UNIQUE (repository_id, slug)
);

ALTER TABLE public.link_aliases
    ADD COLUMN IF NOT EXISTS drive_file_id TEXT,
    ADD COLUMN IF NOT EXISTS mega_node_id  TEXT;

CREATE INDEX IF NOT EXISTS idx_link_aliases_repo
    ON public.link_aliases(repository_id);

CREATE OR REPLACE FUNCTION public.update_link_aliases_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_link_aliases_updated_at ON public.link_aliases;
CREATE TRIGGER trg_link_aliases_updated_at
    BEFORE UPDATE ON public.link_aliases
    FOR EACH ROW EXECUTE FUNCTION public.update_link_aliases_updated_at();


-- ══════════════════════════════════════════════════════════════════════════════
-- 5. File Visibility Table
-- ══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.file_visibility (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repo_id    UUID NOT NULL REFERENCES public.repositories(id) ON DELETE CASCADE,
    path       TEXT NOT NULL,
    is_public  BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
    UNIQUE (repo_id, path)
);

CREATE INDEX IF NOT EXISTS idx_file_visibility_repo_id
    ON public.file_visibility(repo_id);


-- ══════════════════════════════════════════════════════════════════════════════
-- 6. Repo Commit Links Table (Direct Download & Direct Upload Tokens)
-- ══════════════════════════════════════════════════════════════════════════════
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

CREATE INDEX IF NOT EXISTS idx_repo_commit_links_repo_id
    ON public.repo_commit_links(repository_id);

CREATE INDEX IF NOT EXISTS idx_repo_commit_links_token
    ON public.repo_commit_links(token);

CREATE OR REPLACE FUNCTION public.update_repo_commit_links_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_repo_commit_links_updated_at ON public.repo_commit_links;
CREATE TRIGGER trg_repo_commit_links_updated_at
    BEFORE UPDATE ON public.repo_commit_links
    FOR EACH ROW EXECUTE FUNCTION public.update_repo_commit_links_updated_at();


-- ══════════════════════════════════════════════════════════════════════════════
-- 7. Analytics & Tracking Tables (v2)
-- ══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.repository_views (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repository_id UUID NOT NULL REFERENCES public.repositories(id) ON DELETE CASCADE,
    visitor_ip    TEXT,
    user_agent    TEXT,
    device_type   TEXT,
    device_name   TEXT,
    browser       TEXT,
    os            TEXT,
    created_at    TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE public.repository_views ADD COLUMN IF NOT EXISTS device_type TEXT;
ALTER TABLE public.repository_views ADD COLUMN IF NOT EXISTS device_name TEXT;
ALTER TABLE public.repository_views ADD COLUMN IF NOT EXISTS browser     TEXT;
ALTER TABLE public.repository_views ADD COLUMN IF NOT EXISTS os          TEXT;

CREATE INDEX IF NOT EXISTS idx_repository_views_repo
    ON public.repository_views(repository_id);
CREATE INDEX IF NOT EXISTS idx_repository_views_created
    ON public.repository_views(created_at DESC);

CREATE TABLE IF NOT EXISTS public.download_logs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repository_id UUID NOT NULL REFERENCES public.repositories(id) ON DELETE CASCADE,
    download_type TEXT NOT NULL CHECK (download_type IN ('source_code', 'release_binary')),
    version       TEXT,
    device_type   TEXT,
    device_name   TEXT,
    browser       TEXT,
    os            TEXT,
    browser_os    TEXT,
    user_ip       TEXT,
    created_at    TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE public.download_logs ADD COLUMN IF NOT EXISTS device_name TEXT;
ALTER TABLE public.download_logs ADD COLUMN IF NOT EXISTS browser     TEXT;
ALTER TABLE public.download_logs ADD COLUMN IF NOT EXISTS os          TEXT;

CREATE INDEX IF NOT EXISTS idx_download_logs_repo
    ON public.download_logs(repository_id);
CREATE INDEX IF NOT EXISTS idx_download_logs_type
    ON public.download_logs(download_type);
CREATE INDEX IF NOT EXISTS idx_download_logs_version
    ON public.download_logs(version);
CREATE INDEX IF NOT EXISTS idx_download_logs_created
    ON public.download_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS public.release_views (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repository_id UUID NOT NULL REFERENCES public.repositories(id) ON DELETE CASCADE,
    version       TEXT NOT NULL,
    event_type    TEXT NOT NULL DEFAULT 'page_view',
    device_type   TEXT,
    device_name   TEXT,
    browser       TEXT,
    os            TEXT,
    user_agent    TEXT,
    created_at    TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_release_views_repo
    ON public.release_views(repository_id);
CREATE INDEX IF NOT EXISTS idx_release_views_version
    ON public.release_views(version);
CREATE INDEX IF NOT EXISTS idx_release_views_created
    ON public.release_views(created_at DESC);


-- ══════════════════════════════════════════════════════════════════════════════
-- 7B. Device Tokens & Admin Access Control (DB-Managed)
-- ══════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.app_access_settings (
    id                TEXT PRIMARY KEY DEFAULT 'default',
    admin_access_mode TEXT NOT NULL DEFAULT 'allow_all'
                      CHECK (admin_access_mode IN ('allow_all', 'device_token_required', 'locked')),
    storage_routing   JSONB NOT NULL DEFAULT '{"sourceZip":"google_drive","chunkMainFresh":"google_drive","releases":"supabase","overrideMode":"per_type"}'::jsonb,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.app_access_settings
    ADD COLUMN IF NOT EXISTS storage_routing JSONB NOT NULL DEFAULT '{"sourceZip":"google_drive","chunkMainFresh":"google_drive","releases":"supabase","overrideMode":"per_type"}'::jsonb;

INSERT INTO public.app_access_settings (id, admin_access_mode)
VALUES ('default', 'allow_all')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.device_tokens (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_token TEXT NOT NULL UNIQUE,
    token_name   TEXT NOT NULL,
    device_type  TEXT,
    device_name  TEXT,
    browser      TEXT,
    os           TEXT,
    user_agent   TEXT,
    admin_access BOOLEAN NOT NULL DEFAULT false,
    is_blocked   BOOLEAN NOT NULL DEFAULT true,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.device_tokens
    ALTER COLUMN is_blocked SET DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_device_tokens_token
    ON public.device_tokens(device_token);

CREATE INDEX IF NOT EXISTS idx_device_tokens_created
    ON public.device_tokens(created_at DESC);

CREATE SEQUENCE IF NOT EXISTS public.device_token_seq START WITH 1 INCREMENT BY 1;

DO $$
DECLARE
    v_count BIGINT;
BEGIN
    SELECT COUNT(*) INTO v_count FROM public.device_tokens;
    IF v_count > 0 THEN
        PERFORM setval('public.device_token_seq', GREATEST(v_count, currval_safe), true)
        FROM (SELECT COALESCE((SELECT last_value FROM public.device_token_seq WHERE is_called), 0) AS currval_safe) s;
    END IF;
END $$;

DROP FUNCTION IF EXISTS public.register_device_token(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.register_device_token(
    p_device_token TEXT,
    p_token_name   TEXT,
    p_device_type  TEXT DEFAULT NULL,
    p_device_name  TEXT DEFAULT NULL,
    p_browser      TEXT DEFAULT NULL,
    p_os           TEXT DEFAULT NULL,
    p_user_agent   TEXT DEFAULT NULL
)
RETURNS TABLE (
    device_token TEXT,
    token_name   TEXT,
    admin_access BOOLEAN,
    is_blocked   BOOLEAN,
    created_new  BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_token      TEXT;
    v_base_name  TEXT;
    v_seq        BIGINT;
    v_final_name TEXT;
    v_existing   RECORD;
BEGIN
    v_token := NULLIF(trim(COALESCE(p_device_token, '')), '');
    IF v_token IS NULL THEN
        RETURN;
    END IF;

    SELECT dt.device_token, dt.token_name, dt.admin_access, dt.is_blocked
      INTO v_existing
      FROM public.device_tokens dt
     WHERE dt.device_token = v_token
     LIMIT 1;

    IF FOUND THEN
        RETURN QUERY SELECT
            v_existing.device_token,
            v_existing.token_name,
            v_existing.admin_access,
            v_existing.is_blocked,
            false;
        RETURN;
    END IF;

    v_token := COALESCE(NULLIF(v_token, ''), gen_random_uuid()::TEXT);
    IF p_device_token IS NOT NULL AND length(trim(p_device_token)) > 0 THEN
        v_token := gen_random_uuid()::TEXT;
    END IF;
    v_base_name := COALESCE(NULLIF(regexp_replace(trim(COALESCE(p_token_name, '')), '\s+#\d+$', ''), ''), 'Unknown Browser');
    v_seq := nextval('public.device_token_seq');
    v_final_name := v_base_name || ' #' || v_seq::TEXT;

    INSERT INTO public.device_tokens (
        device_token,
        token_name,
        device_type,
        device_name,
        browser,
        os,
        user_agent,
        admin_access,
        is_blocked
    )
    VALUES (
        v_token,
        v_final_name,
        p_device_type,
        p_device_name,
        p_browser,
        p_os,
        p_user_agent,
        false,
        true
    )
    ON CONFLICT (device_token) DO NOTHING;

    SELECT dt.device_token, dt.token_name, dt.admin_access, dt.is_blocked
      INTO v_existing
      FROM public.device_tokens dt
     WHERE dt.device_token = v_token
     LIMIT 1;

    IF FOUND THEN
        RETURN QUERY SELECT
            v_existing.device_token,
            v_existing.token_name,
            v_existing.admin_access,
            v_existing.is_blocked,
            true;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.register_device_token(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.register_device_token(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.check_admin_access(p_device_token TEXT DEFAULT NULL)
RETURNS TABLE (
    allowed      BOOLEAN,
    mode         TEXT,
    token_found  BOOLEAN,
    admin_access BOOLEAN,
    is_blocked   BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_mode        TEXT := 'allow_all';
    v_token_found BOOLEAN := false;
    v_admin       BOOLEAN := false;
    v_blocked     BOOLEAN := false;
BEGIN
    SELECT s.admin_access_mode
      INTO v_mode
      FROM public.app_access_settings s
     WHERE s.id = 'default'
     LIMIT 1;

    v_mode := COALESCE(v_mode, 'allow_all');

    IF p_device_token IS NOT NULL AND length(trim(p_device_token)) > 0 THEN
        SELECT true, dt.admin_access, dt.is_blocked
          INTO v_token_found, v_admin, v_blocked
          FROM public.device_tokens dt
         WHERE dt.device_token = trim(p_device_token)
         LIMIT 1;

        v_token_found := COALESCE(v_token_found, false);
        v_admin := COALESCE(v_admin, false);
        v_blocked := COALESCE(v_blocked, false);
    END IF;

    RETURN QUERY SELECT
        CASE
            WHEN v_blocked THEN false
            WHEN v_mode = 'locked' THEN false
            WHEN v_mode = 'device_token_required' THEN (v_token_found AND v_admin)
            ELSE true
        END AS allowed,
        v_mode,
        v_token_found,
        v_admin,
        v_blocked;
END;
$$;

REVOKE ALL ON FUNCTION public.check_admin_access(TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.check_admin_access(TEXT) TO anon, authenticated;


-- ══════════════════════════════════════════════════════════════════════════════
-- 8. Storage Buckets
-- ══════════════════════════════════════════════════════════════════════════════
INSERT INTO storage.buckets (id, name, public)
VALUES ('repo-storage', 'repo-storage', false)
ON CONFLICT (id) DO NOTHING;

UPDATE storage.buckets
SET file_size_limit = NULL
WHERE id = 'repo-storage';

INSERT INTO storage.buckets (id, name, public)
VALUES ('updates', 'updates', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'alias-jsons',
    'alias-jsons',
    true,
    524288,
    ARRAY['application/json', 'text/plain']
)
ON CONFLICT (id) DO NOTHING;


-- ══════════════════════════════════════════════════════════════════════════════
-- 9. Row Level Security (RLS) & Policies
-- ══════════════════════════════════════════════════════════════════════════════

-- ── 9.1 repositories ──────────────────────────────────────────────────────────
ALTER TABLE public.repositories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can manage repositories"                   ON public.repositories;
DROP POLICY IF EXISTS "Public repositories are viewable by everyone"      ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can view all repositories"   ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can insert repositories"     ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can update repositories"     ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can delete repositories"     ON public.repositories;

CREATE POLICY "Public repositories are viewable by everyone"
    ON public.repositories FOR SELECT
    USING (visibility = 'public');

CREATE POLICY "Authenticated users can view all repositories"
    ON public.repositories FOR SELECT
    TO authenticated
    USING (true);

CREATE POLICY "Authenticated users can insert repositories"
    ON public.repositories FOR INSERT
    TO authenticated
    WITH CHECK (true);

CREATE POLICY "Authenticated users can update repositories"
    ON public.repositories FOR UPDATE
    TO authenticated
    USING (true)
    WITH CHECK (true);

CREATE POLICY "Authenticated users can delete repositories"
    ON public.repositories FOR DELETE
    TO authenticated
    USING (true);

-- ── 9.2 commits ───────────────────────────────────────────────────────────────
ALTER TABLE public.commits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public commits are viewable by everyone"    ON public.commits;
DROP POLICY IF EXISTS "Authenticated users can manage commits"     ON public.commits;

CREATE POLICY "Public commits are viewable by everyone"
    ON public.commits FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.visibility = 'public'
        )
    );

CREATE POLICY "Authenticated users can manage commits"
    ON public.commits FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

-- ── 9.3 releases ──────────────────────────────────────────────────────────────
ALTER TABLE public.releases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Client admins can update release visibility"    ON public.releases;
DROP POLICY IF EXISTS "Public releases are viewable by everyone"       ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can view all releases"      ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can insert releases"        ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can update releases"        ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can delete releases"        ON public.releases;

CREATE POLICY "Public releases are viewable by everyone"
    ON public.releases FOR SELECT
    USING (is_public = true);

CREATE POLICY "Authenticated users can view all releases"
    ON public.releases FOR SELECT
    TO authenticated
    USING (true);

CREATE POLICY "Authenticated users can insert releases"
    ON public.releases FOR INSERT
    TO authenticated
    WITH CHECK (true);

CREATE POLICY "Authenticated users can update releases"
    ON public.releases FOR UPDATE
    TO authenticated
    USING (true)
    WITH CHECK (true);

CREATE POLICY "Authenticated users can delete releases"
    ON public.releases FOR DELETE
    TO authenticated
    USING (true);

-- ── 9.4 link_aliases ──────────────────────────────────────────────────────────
ALTER TABLE public.link_aliases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public link aliases are viewable by everyone"   ON public.link_aliases;
DROP POLICY IF EXISTS "Authenticated users can insert link aliases"    ON public.link_aliases;
DROP POLICY IF EXISTS "Authenticated users can update link aliases"    ON public.link_aliases;
DROP POLICY IF EXISTS "Authenticated users can delete link aliases"    ON public.link_aliases;

CREATE POLICY "Public link aliases are viewable by everyone"
    ON public.link_aliases FOR SELECT
    USING (true);

CREATE POLICY "Authenticated users can insert link aliases"
    ON public.link_aliases FOR INSERT
    TO authenticated
    WITH CHECK (true);

CREATE POLICY "Authenticated users can update link aliases"
    ON public.link_aliases FOR UPDATE
    TO authenticated
    USING (true)
    WITH CHECK (true);

CREATE POLICY "Authenticated users can delete link aliases"
    ON public.link_aliases FOR DELETE
    TO authenticated
    USING (true);

-- ── 9.5 file_visibility ───────────────────────────────────────────────────────
ALTER TABLE public.file_visibility ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "file_visibility: public read"          ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: authenticated insert" ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: authenticated update" ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: authenticated delete" ON public.file_visibility;

CREATE POLICY "file_visibility: public read"
    ON public.file_visibility FOR SELECT
    USING (true);

CREATE POLICY "file_visibility: authenticated insert"
    ON public.file_visibility FOR INSERT
    TO authenticated
    WITH CHECK (true);

CREATE POLICY "file_visibility: authenticated update"
    ON public.file_visibility FOR UPDATE
    TO authenticated
    USING (true)
    WITH CHECK (true);

CREATE POLICY "file_visibility: authenticated delete"
    ON public.file_visibility FOR DELETE
    TO authenticated
    USING (true);

-- ── 9.6 repo_commit_links ─────────────────────────────────────────────────────
ALTER TABLE public.repo_commit_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "repo_commit_links: authenticated select" ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: authenticated insert" ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: authenticated update" ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: authenticated delete" ON public.repo_commit_links;

CREATE POLICY "repo_commit_links: authenticated select"
    ON public.repo_commit_links FOR SELECT
    TO authenticated
    USING (true);

CREATE POLICY "repo_commit_links: authenticated insert"
    ON public.repo_commit_links FOR INSERT
    TO authenticated
    WITH CHECK (true);

CREATE POLICY "repo_commit_links: authenticated update"
    ON public.repo_commit_links FOR UPDATE
    TO authenticated
    USING (true)
    WITH CHECK (true);

CREATE POLICY "repo_commit_links: authenticated delete"
    ON public.repo_commit_links FOR DELETE
    TO authenticated
    USING (true);

-- ── 9.7 Analytics tables ──────────────────────────────────────────────────────
ALTER TABLE public.repository_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.download_logs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.release_views     ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow anonymous inserts to repository_views"         ON public.repository_views;
DROP POLICY IF EXISTS "Allow anon read access to repository_views"          ON public.repository_views;
DROP POLICY IF EXISTS "Allow authenticated read access to repository_views" ON public.repository_views;
DROP POLICY IF EXISTS "anon_insert_repository_views"                        ON public.repository_views;
DROP POLICY IF EXISTS "anon_select_repository_views"                        ON public.repository_views;
DROP POLICY IF EXISTS "authenticated_select_repository_views"               ON public.repository_views;

CREATE POLICY "anon_insert_repository_views"
    ON public.repository_views FOR INSERT
    TO anon, authenticated
    WITH CHECK (true);

CREATE POLICY "authenticated_select_repository_views"
    ON public.repository_views FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "Allow anonymous inserts to download_logs"         ON public.download_logs;
DROP POLICY IF EXISTS "Allow anon read access to download_logs"          ON public.download_logs;
DROP POLICY IF EXISTS "Allow authenticated read access to download_logs" ON public.download_logs;
DROP POLICY IF EXISTS "anon_insert_download_logs"                        ON public.download_logs;
DROP POLICY IF EXISTS "anon_select_download_logs"                        ON public.download_logs;
DROP POLICY IF EXISTS "authenticated_select_download_logs"               ON public.download_logs;

CREATE POLICY "anon_insert_download_logs"
    ON public.download_logs FOR INSERT
    TO anon, authenticated
    WITH CHECK (true);

CREATE POLICY "authenticated_select_download_logs"
    ON public.download_logs FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "anon_insert_release_views"          ON public.release_views;
DROP POLICY IF EXISTS "anon_select_release_views"          ON public.release_views;
DROP POLICY IF EXISTS "authenticated_select_release_views" ON public.release_views;

CREATE POLICY "anon_insert_release_views"
    ON public.release_views FOR INSERT
    TO anon, authenticated
    WITH CHECK (true);

CREATE POLICY "authenticated_select_release_views"
    ON public.release_views FOR SELECT
    TO authenticated
    USING (true);

-- ── 9.8 Storage Bucket Policies ───────────────────────────────────────────────

DROP POLICY IF EXISTS "updates: public read"          ON storage.objects;
DROP POLICY IF EXISTS "updates: authenticated write"  ON storage.objects;
DROP POLICY IF EXISTS "updates: authenticated update" ON storage.objects;
DROP POLICY IF EXISTS "updates: authenticated delete" ON storage.objects;

CREATE POLICY "updates: public read"
    ON storage.objects FOR SELECT
    USING (bucket_id = 'updates');

CREATE POLICY "updates: authenticated write"
    ON storage.objects FOR INSERT
    TO authenticated
    WITH CHECK (bucket_id = 'updates');

CREATE POLICY "updates: authenticated update"
    ON storage.objects FOR UPDATE
    TO authenticated
    USING (bucket_id = 'updates');

CREATE POLICY "updates: authenticated delete"
    ON storage.objects FOR DELETE
    TO authenticated
    USING (bucket_id = 'updates');

DROP POLICY IF EXISTS "repo-storage: public read"          ON storage.objects;
DROP POLICY IF EXISTS "repo-storage: authenticated write"  ON storage.objects;
DROP POLICY IF EXISTS "repo-storage: authenticated update" ON storage.objects;
DROP POLICY IF EXISTS "repo-storage: authenticated delete" ON storage.objects;

CREATE POLICY "repo-storage: public read"
    ON storage.objects FOR SELECT
    USING (bucket_id = 'repo-storage');

CREATE POLICY "repo-storage: authenticated write"
    ON storage.objects FOR INSERT
    TO authenticated
    WITH CHECK (bucket_id = 'repo-storage');

CREATE POLICY "repo-storage: authenticated update"
    ON storage.objects FOR UPDATE
    TO authenticated
    USING (bucket_id = 'repo-storage');

CREATE POLICY "repo-storage: authenticated delete"
    ON storage.objects FOR DELETE
    TO authenticated
    USING (bucket_id = 'repo-storage');

DROP POLICY IF EXISTS "alias-jsons: public read"          ON storage.objects;
DROP POLICY IF EXISTS "alias-jsons: write"                ON storage.objects;
DROP POLICY IF EXISTS "alias-jsons: update"               ON storage.objects;
DROP POLICY IF EXISTS "alias-jsons: delete"               ON storage.objects;
DROP POLICY IF EXISTS "alias-jsons: authenticated write"  ON storage.objects;
DROP POLICY IF EXISTS "alias-jsons: authenticated update" ON storage.objects;
DROP POLICY IF EXISTS "alias-jsons: authenticated delete" ON storage.objects;

CREATE POLICY "alias-jsons: public read"
    ON storage.objects FOR SELECT
    USING (bucket_id = 'alias-jsons');

CREATE POLICY "alias-jsons: authenticated write"
    ON storage.objects FOR INSERT
    TO authenticated
    WITH CHECK (bucket_id = 'alias-jsons');

CREATE POLICY "alias-jsons: authenticated update"
    ON storage.objects FOR UPDATE
    TO authenticated
    USING (bucket_id = 'alias-jsons');

CREATE POLICY "alias-jsons: authenticated delete"
    ON storage.objects FOR DELETE
    TO authenticated
    USING (bucket_id = 'alias-jsons');

-- ── 9.9 device_tokens & app_access_settings ───────────────────────────────────
ALTER TABLE public.app_access_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_access_settings: public read"          ON public.app_access_settings;
DROP POLICY IF EXISTS "app_access_settings: authenticated write"  ON public.app_access_settings;

CREATE POLICY "app_access_settings: public read"
    ON public.app_access_settings FOR SELECT
    USING (true);

CREATE POLICY "app_access_settings: authenticated write"
    ON public.app_access_settings FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

ALTER TABLE public.device_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "device_tokens: anon insert"          ON public.device_tokens;
DROP POLICY IF EXISTS "device_tokens: authenticated manage" ON public.device_tokens;

CREATE POLICY "device_tokens: anon insert"
    ON public.device_tokens FOR INSERT
    TO anon, authenticated
    WITH CHECK (true);

CREATE POLICY "device_tokens: authenticated manage"
    ON public.device_tokens FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

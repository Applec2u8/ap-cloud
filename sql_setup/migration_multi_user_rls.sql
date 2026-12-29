-- ==============================================================================
-- AP-Cloud Multi-User Auth, Ownership & Strict RLS Migration
-- ==============================================================================
-- Description:
--   1. Creates `public.profiles` synced with `auth.users` via trigger.
--   2. Creates `public.user_storage_configs` for per-user storage routing & credentials.
--   3. Adds `owner_id` to `repositories` and `releases`, backfilling existing rows
--      to the earliest existing auth user (primary admin).
--   4. Enforces strict multi-user RLS policies:
--        - private: only owner (`auth.uid() = owner_id`) can read/write/delete
--        - public: everyone can read/download, only owner can modify/delete
--        - storage configs & commit links: strictly owner-only
--
-- Safety & Idempotency:
--   Safe to run multiple times on existing databases.
-- ==============================================================================

-- ── 1. Profiles Table ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.profiles (
    id           UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    username     TEXT,
    email        TEXT,
    display_name TEXT,
    avatar_url   TEXT,
    role         TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS username   TEXT,
    ADD COLUMN IF NOT EXISTS avatar_url TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_username_lower
    ON public.profiles (lower(username))
    WHERE username IS NOT NULL;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "profiles: select own" ON public.profiles;
DROP POLICY IF EXISTS "profiles: update own" ON public.profiles;
DROP POLICY IF EXISTS "profiles: insert own" ON public.profiles;

CREATE POLICY "profiles: select own"
    ON public.profiles FOR SELECT
    TO authenticated
    USING (auth.uid() = id);

CREATE POLICY "profiles: insert own"
    ON public.profiles FOR INSERT
    TO authenticated
    WITH CHECK (auth.uid() = id);

CREATE POLICY "profiles: update own"
    ON public.profiles FOR UPDATE
    TO authenticated
    USING (auth.uid() = id)
    WITH CHECK (auth.uid() = id);

-- Safe username generator (lowercase alphanumeric + hyphen/underscore, unique)
CREATE OR REPLACE FUNCTION public.generate_unique_username(p_seed TEXT, p_user_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_base      TEXT;
    v_candidate TEXT;
    v_suffix    INT := 0;
BEGIN
    v_base := lower(regexp_replace(COALESCE(p_seed, ''), '[^a-zA-Z0-9_-]+', '-', 'g'));
    v_base := trim(both '-' from v_base);
    IF length(v_base) < 2 THEN
        v_base := 'user';
    END IF;
    v_base := left(v_base, 28);
    v_candidate := v_base;

    WHILE EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE lower(p.username) = lower(v_candidate)
          AND p.id <> p_user_id
    ) LOOP
        v_suffix := v_suffix + 1;
        v_candidate := v_base || '-' || v_suffix::TEXT;
    END LOOP;

    RETURN v_candidate;
END;
$$;

-- Auto-create profile on user signup
CREATE OR REPLACE FUNCTION public.handle_new_user_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_has_admin BOOLEAN;
    v_seed      TEXT;
    v_username  TEXT;
BEGIN
    SELECT EXISTS (SELECT 1 FROM public.profiles WHERE role = 'admin') INTO v_has_admin;

    v_seed := COALESCE(
        NULLIF(trim(NEW.raw_user_meta_data->>'username'), ''),
        NULLIF(trim(split_part(COALESCE(NEW.email, ''), '@', 1)), ''),
        NULLIF(trim(NEW.raw_user_meta_data->>'display_name'), ''),
        'user'
    );
    v_username := public.generate_unique_username(v_seed, NEW.id);

    INSERT INTO public.profiles (id, username, email, display_name, role)
    VALUES (
        NEW.id,
        v_username,
        NEW.email,
        COALESCE(NEW.raw_user_meta_data->>'display_name', split_part(COALESCE(NEW.email, ''), '@', 1)),
        CASE WHEN NOT v_has_admin THEN 'admin' ELSE 'user' END
    )
    ON CONFLICT (id) DO UPDATE
        SET email = COALESCE(EXCLUDED.email, public.profiles.email),
            username = COALESCE(public.profiles.username, EXCLUDED.username),
            updated_at = now();

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user_profile();

-- Backfill existing auth.users into public.profiles & assign usernames
DO $$
DECLARE
    v_first_user_id UUID;
    v_rec           RECORD;
    v_seed          TEXT;
BEGIN
    SELECT id INTO v_first_user_id
    FROM auth.users
    ORDER BY created_at ASC
    LIMIT 1;

    INSERT INTO public.profiles (id, email, display_name, role)
    SELECT
        u.id,
        u.email,
        COALESCE(u.raw_user_meta_data->>'display_name', split_part(COALESCE(u.email, ''), '@', 1)),
        CASE WHEN u.id = v_first_user_id THEN 'admin' ELSE 'user' END
    FROM auth.users u
    ON CONFLICT (id) DO NOTHING;

    FOR v_rec IN
        SELECT id, email, display_name
        FROM public.profiles
        WHERE username IS NULL OR length(trim(username)) = 0
        ORDER BY created_at ASC
    LOOP
        v_seed := COALESCE(
            NULLIF(trim(split_part(COALESCE(v_rec.email, ''), '@', 1)), ''),
            NULLIF(trim(v_rec.display_name), ''),
            'user'
        );
        UPDATE public.profiles
        SET username = public.generate_unique_username(v_seed, v_rec.id)
        WHERE id = v_rec.id;
    END LOOP;
END;
$$;

-- Safe public profile lookup RPC (exposes only non-sensitive public fields)
DROP FUNCTION IF EXISTS public.get_public_profile(TEXT);
CREATE OR REPLACE FUNCTION public.get_public_profile(p_username TEXT)
RETURNS TABLE (
    id           UUID,
    username     TEXT,
    display_name TEXT,
    avatar_url   TEXT,
    created_at   TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT p.id, p.username, p.display_name, p.avatar_url, p.created_at
    FROM public.profiles p
    WHERE lower(p.username) = lower(trim(ltrim(COALESCE(p_username, ''), '@')))
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_public_profile(TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.get_public_profile(TEXT) TO anon, authenticated;

-- Safe public profile lookup by user UUID (for Repo header owner link)
DROP FUNCTION IF EXISTS public.get_public_profile_by_id(UUID);
CREATE OR REPLACE FUNCTION public.get_public_profile_by_id(p_user_id UUID)
RETURNS TABLE (
    id           UUID,
    username     TEXT,
    display_name TEXT,
    avatar_url   TEXT,
    created_at   TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT p.id, p.username, p.display_name, p.avatar_url, p.created_at
    FROM public.profiles p
    WHERE p.id = p_user_id
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_public_profile_by_id(UUID) FROM public;
GRANT EXECUTE ON FUNCTION public.get_public_profile_by_id(UUID) TO anon, authenticated;

-- Username availability check for authenticated users editing their own profile
CREATE OR REPLACE FUNCTION public.is_username_available(p_username TEXT)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT NOT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE lower(p.username) = lower(trim(COALESCE(p_username, '')))
          AND p.id <> auth.uid()
    );
$$;

REVOKE ALL ON FUNCTION public.is_username_available(TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.is_username_available(TEXT) TO authenticated;

-- Avatars public storage bucket (owner-scoped write/update/delete)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'avatars',
    'avatars',
    true,
    5242880,
    ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/gif']
)
ON CONFLICT (id) DO UPDATE
    SET public = true,
        file_size_limit = 5242880,
        allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

DROP POLICY IF EXISTS "avatars: public read"         ON storage.objects;
DROP POLICY IF EXISTS "avatars: owner insert"        ON storage.objects;
DROP POLICY IF EXISTS "avatars: owner update"        ON storage.objects;
DROP POLICY IF EXISTS "avatars: owner delete"        ON storage.objects;

CREATE POLICY "avatars: public read"
    ON storage.objects FOR SELECT
    USING (bucket_id = 'avatars');

CREATE POLICY "avatars: owner insert"
    ON storage.objects FOR INSERT
    TO authenticated
    WITH CHECK (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = auth.uid()::text
    );

CREATE POLICY "avatars: owner update"
    ON storage.objects FOR UPDATE
    TO authenticated
    USING (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = auth.uid()::text
    )
    WITH CHECK (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = auth.uid()::text
    );

CREATE POLICY "avatars: owner delete"
    ON storage.objects FOR DELETE
    TO authenticated
    USING (
        bucket_id = 'avatars'
        AND (storage.foldername(name))[1] = auth.uid()::text
    );


-- ── 2. Per-User Storage Configs Table ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.user_storage_configs (
    user_id          UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    storage_routing  JSONB,
    mega_email       TEXT,
    mega_password    TEXT,
    mega_root_folder TEXT,
    gdrive_folder_id TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.user_storage_configs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "user_storage_configs: owner all" ON public.user_storage_configs;
CREATE POLICY "user_storage_configs: owner all"
    ON public.user_storage_configs FOR ALL
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);


-- ── 3. Add owner_id to repositories & releases + Backfill ─────────────────────
ALTER TABLE public.repositories
    ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES auth.users(id) ON DELETE CASCADE DEFAULT auth.uid();

ALTER TABLE public.releases
    ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES auth.users(id) ON DELETE CASCADE DEFAULT auth.uid();

CREATE INDEX IF NOT EXISTS idx_repositories_owner_id ON public.repositories(owner_id);
CREATE INDEX IF NOT EXISTS idx_releases_owner_id     ON public.releases(owner_id);

-- Backfill existing repositories & releases to the primary admin user
DO $$
DECLARE
    v_admin_id UUID;
BEGIN
    SELECT id INTO v_admin_id
    FROM public.profiles
    WHERE role = 'admin'
    ORDER BY created_at ASC
    LIMIT 1;

    IF v_admin_id IS NULL THEN
        SELECT id INTO v_admin_id
        FROM auth.users
        ORDER BY created_at ASC
        LIMIT 1;
    END IF;

    IF v_admin_id IS NOT NULL THEN
        UPDATE public.repositories
        SET owner_id = v_admin_id
        WHERE owner_id IS NULL;

        UPDATE public.releases r
        SET owner_id = COALESCE(
            (SELECT repo.owner_id FROM public.repositories repo WHERE repo.id = r.repository_id),
            v_admin_id
        )
        WHERE r.owner_id IS NULL;
    END IF;
END;
$$;


-- ── 4. Strict Multi-User RLS Policies ─────────────────────────────────────────

-- 4.1 repositories
ALTER TABLE public.repositories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can manage repositories"                   ON public.repositories;
DROP POLICY IF EXISTS "Public repositories are viewable by everyone"      ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can view all repositories"   ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can insert repositories"     ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can update repositories"     ON public.repositories;
DROP POLICY IF EXISTS "Authenticated users can delete repositories"     ON public.repositories;
DROP POLICY IF EXISTS "repositories: public or owner select"            ON public.repositories;
DROP POLICY IF EXISTS "repositories: owner insert"                      ON public.repositories;
DROP POLICY IF EXISTS "repositories: owner update"                      ON public.repositories;
DROP POLICY IF EXISTS "repositories: owner delete"                      ON public.repositories;

CREATE POLICY "repositories: public or owner select"
    ON public.repositories FOR SELECT
    USING (visibility = 'public' OR auth.uid() = owner_id);

CREATE POLICY "repositories: owner insert"
    ON public.repositories FOR INSERT
    TO authenticated
    WITH CHECK (auth.uid() = COALESCE(owner_id, auth.uid()));

CREATE POLICY "repositories: owner update"
    ON public.repositories FOR UPDATE
    TO authenticated
    USING (auth.uid() = owner_id)
    WITH CHECK (auth.uid() = owner_id);

CREATE POLICY "repositories: owner delete"
    ON public.repositories FOR DELETE
    TO authenticated
    USING (auth.uid() = owner_id);

-- 4.2 commits
ALTER TABLE public.commits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public commits are viewable by everyone" ON public.commits;
DROP POLICY IF EXISTS "Authenticated users can manage commits"  ON public.commits;
DROP POLICY IF EXISTS "commits: public or owner select"         ON public.commits;
DROP POLICY IF EXISTS "commits: owner insert"                   ON public.commits;
DROP POLICY IF EXISTS "commits: owner update"                   ON public.commits;
DROP POLICY IF EXISTS "commits: owner delete"                   ON public.commits;

CREATE POLICY "commits: public or owner select"
    ON public.commits FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id
              AND (r.visibility = 'public' OR r.owner_id = auth.uid())
        )
    );

CREATE POLICY "commits: owner insert"
    ON public.commits FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "commits: owner update"
    ON public.commits FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "commits: owner delete"
    ON public.commits FOR DELETE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    );

-- 4.3 releases
ALTER TABLE public.releases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Client admins can update release visibility"  ON public.releases;
DROP POLICY IF EXISTS "Public releases are viewable by everyone"     ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can view all releases"    ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can insert releases"      ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can update releases"      ON public.releases;
DROP POLICY IF EXISTS "Authenticated users can delete releases"      ON public.releases;
DROP POLICY IF EXISTS "releases: public or owner select"             ON public.releases;
DROP POLICY IF EXISTS "releases: owner insert"                       ON public.releases;
DROP POLICY IF EXISTS "releases: owner update"                       ON public.releases;
DROP POLICY IF EXISTS "releases: owner delete"                       ON public.releases;

CREATE POLICY "releases: public or owner select"
    ON public.releases FOR SELECT
    USING (
        is_public = true
        OR auth.uid() = owner_id
        OR (
            repository_id IS NOT NULL
            AND EXISTS (
                SELECT 1 FROM public.repositories r
                WHERE r.id = repository_id AND r.owner_id = auth.uid()
            )
        )
    );

CREATE POLICY "releases: owner insert"
    ON public.releases FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = COALESCE(owner_id, auth.uid())
        AND (
            repository_id IS NULL
            OR EXISTS (
                SELECT 1 FROM public.repositories r
                WHERE r.id = repository_id AND r.owner_id = auth.uid()
            )
        )
    );

CREATE POLICY "releases: owner update"
    ON public.releases FOR UPDATE
    TO authenticated
    USING (
        auth.uid() = owner_id
        OR (
            repository_id IS NOT NULL
            AND EXISTS (
                SELECT 1 FROM public.repositories r
                WHERE r.id = repository_id AND r.owner_id = auth.uid()
            )
        )
    )
    WITH CHECK (
        auth.uid() = COALESCE(owner_id, auth.uid())
    );

CREATE POLICY "releases: owner delete"
    ON public.releases FOR DELETE
    TO authenticated
    USING (
        auth.uid() = owner_id
        OR (
            repository_id IS NOT NULL
            AND EXISTS (
                SELECT 1 FROM public.repositories r
                WHERE r.id = repository_id AND r.owner_id = auth.uid()
            )
        )
    );

-- 4.4 link_aliases
ALTER TABLE public.link_aliases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public link aliases are viewable by everyone" ON public.link_aliases;
DROP POLICY IF EXISTS "Authenticated users can insert link aliases"  ON public.link_aliases;
DROP POLICY IF EXISTS "Authenticated users can update link aliases"  ON public.link_aliases;
DROP POLICY IF EXISTS "Authenticated users can delete link aliases"  ON public.link_aliases;
DROP POLICY IF EXISTS "link_aliases: public or owner select"         ON public.link_aliases;
DROP POLICY IF EXISTS "link_aliases: owner insert"                   ON public.link_aliases;
DROP POLICY IF EXISTS "link_aliases: owner update"                   ON public.link_aliases;
DROP POLICY IF EXISTS "link_aliases: owner delete"                   ON public.link_aliases;

CREATE POLICY "link_aliases: public or owner select"
    ON public.link_aliases FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id
              AND (r.visibility = 'public' OR r.owner_id = auth.uid())
        )
    );

CREATE POLICY "link_aliases: owner insert"
    ON public.link_aliases FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "link_aliases: owner update"
    ON public.link_aliases FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "link_aliases: owner delete"
    ON public.link_aliases FOR DELETE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

-- 4.5 file_visibility
ALTER TABLE public.file_visibility ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "file_visibility: public read"          ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: authenticated insert" ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: authenticated update" ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: authenticated delete" ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: public or owner read" ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: owner insert"         ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: owner update"         ON public.file_visibility;
DROP POLICY IF EXISTS "file_visibility: owner delete"         ON public.file_visibility;

CREATE POLICY "file_visibility: public or owner read"
    ON public.file_visibility FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id
              AND (r.visibility = 'public' OR r.owner_id = auth.uid())
        )
    );

CREATE POLICY "file_visibility: owner insert"
    ON public.file_visibility FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "file_visibility: owner update"
    ON public.file_visibility FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "file_visibility: owner delete"
    ON public.file_visibility FOR DELETE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repo_id AND r.owner_id = auth.uid()
        )
    );

-- 4.6 repo_commit_links (strictly owner-only)
ALTER TABLE public.repo_commit_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "repo_commit_links: authenticated select" ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: authenticated insert" ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: authenticated update" ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: authenticated delete" ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: owner select"         ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: owner insert"         ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: owner update"         ON public.repo_commit_links;
DROP POLICY IF EXISTS "repo_commit_links: owner delete"         ON public.repo_commit_links;

CREATE POLICY "repo_commit_links: owner select"
    ON public.repo_commit_links FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "repo_commit_links: owner insert"
    ON public.repo_commit_links FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "repo_commit_links: owner update"
    ON public.repo_commit_links FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

CREATE POLICY "repo_commit_links: owner delete"
    ON public.repo_commit_links FOR DELETE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

-- 4.7 Analytics tables (owner-scoped select, anon insert preserved)
DROP POLICY IF EXISTS "authenticated_select_repository_views" ON public.repository_views;
CREATE POLICY "authenticated_select_repository_views"
    ON public.repository_views FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS "authenticated_select_download_logs" ON public.download_logs;
CREATE POLICY "authenticated_select_download_logs"
    ON public.download_logs FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS "authenticated_select_release_views" ON public.release_views;
CREATE POLICY "authenticated_select_release_views"
    ON public.release_views FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.repositories r
            WHERE r.id = repository_id AND r.owner_id = auth.uid()
        )
    );

-- ==============================================================================
-- AP-Cloud <-> AP Save Sync Handshake & Per-Owner Unique Repo Name Migration
-- ==============================================================================
-- Description:
--   1. Creates `public.app_auth_handshakes` for short-lived, one-time browser
--      handshake & manual pair codes (no raw credentials in URLs).
--      RLS is enabled with zero client policies — only Edge Functions using
--      the Service Role key can read/exchange/revoke handshake records.
--   2. Adds a per-owner case-insensitive unique index on `public.repositories`
--      so the same account cannot create duplicate repository names.
--
-- Safety & Idempotency:
--   Safe to run multiple times on existing databases.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.app_auth_handshakes (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    state         TEXT NOT NULL UNIQUE,
    code          TEXT NOT NULL UNIQUE,
    user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    access_token  TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    redirect_uri  TEXT,
    expires_at    TIMESTAMPTZ NOT NULL,
    used_at       TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_app_auth_handshakes_code
    ON public.app_auth_handshakes(code);

CREATE INDEX IF NOT EXISTS idx_app_auth_handshakes_expires
    ON public.app_auth_handshakes(expires_at);

ALTER TABLE public.app_auth_handshakes ENABLE ROW LEVEL SECURITY;

-- Enforce unique repository name per owner (case-insensitive)
CREATE UNIQUE INDEX IF NOT EXISTS idx_repositories_owner_name_unique
    ON public.repositories (owner_id, lower(name))
    WHERE owner_id IS NOT NULL;

-- Per-repository App Sync enable/disable flag (allows disabling app sync without deleting repo/commits)
ALTER TABLE public.repositories
    ADD COLUMN IF NOT EXISTS app_sync_enabled BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS local_folder_path TEXT,
    ADD COLUMN IF NOT EXISTS app_sync_manifest JSONB;

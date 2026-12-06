-- ==============================================================================
-- AP-Cloud Hybrid Storage Rollback Script
-- ==============================================================================
-- WARNING / คำเตือนสำคัญ:
--   หากระบบได้บันทึกข้อมูล Commit, Release หรือ Link Alias ที่เก็บไฟล์ไว้บน
--   Google Drive แล้ว การรันสคริปต์ Rollback นี้จะลบคอลัมน์ `storage_provider`
--   และคอลัมน์ `drive_*_id` ทั้งหมดออกจากฐานข้อมูลอย่างถาวร ทำให้ข้อมูลอ้างอิง
--   ตำแหน่งไฟล์บน Google Drive สูญหาย (แต่ไม่ได้ลบไฟล์จริงบน Google Drive หรือ
--   ข้อมูล Commit/Release เก่าที่อยู่ใน Supabase Storage)
--
--   ควรสำรองฐานข้อมูลหรือตรวจสอบให้แน่ใจก่อนรันทุกครั้ง
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. public.link_aliases
-- ------------------------------------------------------------------------------
ALTER TABLE public.link_aliases
    DROP COLUMN IF EXISTS drive_file_id;

-- ------------------------------------------------------------------------------
-- 2. public.releases
-- ------------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_releases_storage_provider;

ALTER TABLE public.releases
    DROP CONSTRAINT IF EXISTS releases_storage_provider_check;

ALTER TABLE public.releases
    DROP COLUMN IF EXISTS drive_file_id,
    DROP COLUMN IF EXISTS storage_provider;

-- ------------------------------------------------------------------------------
-- 3. public.commits
-- ------------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_commits_storage_provider;

ALTER TABLE public.commits
    DROP CONSTRAINT IF EXISTS commits_storage_provider_check;

ALTER TABLE public.commits
    DROP COLUMN IF EXISTS drive_manifest_file_id,
    DROP COLUMN IF EXISTS drive_index_file_id,
    DROP COLUMN IF EXISTS drive_archive_file_id,
    DROP COLUMN IF EXISTS drive_folder_id,
    DROP COLUMN IF EXISTS storage_provider;

-- ------------------------------------------------------------------------------
-- 4. public.repositories
-- ------------------------------------------------------------------------------
ALTER TABLE public.repositories
    DROP COLUMN IF EXISTS drive_folder_id;

COMMIT;

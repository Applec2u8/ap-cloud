-- ==============================================================================
-- AP-Cloud: Remove bucket-level file_size_limit on repo-storage (Optional)
-- Note: On Supabase Free Plan, global Storage max object size is 50 MB regardless
-- of bucket settings; AP-Cloud automatically uses chunked manifest.json for >50MB
-- archives when Storage rejects a single >50MB object.
-- On Pro Plan+, running this removes any bucket-level cap.
-- ==============================================================================

UPDATE storage.buckets
SET file_size_limit = NULL
WHERE id = 'repo-storage';

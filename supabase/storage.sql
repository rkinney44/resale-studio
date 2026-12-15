-- Resale Studio: private file storage (photos, receipts, labels).
-- Applied automatically by scripts/migrate.mjs after the migrations, whenever the database has a "storage" schema
-- (every Supabase project does; a plain local Postgres does not, and is skipped). Safe to run again, so it can also be
-- pasted into the SQL Editor by hand.
--
-- The bucket is PRIVATE and has NO access policies on purpose. With no policies on storage.objects, nobody using the
-- public (anon) key or a signed-in browser session can list, read or write files directly. The app reaches storage only
-- from the server with the service role key, and hands out short-lived signed links to signed-in team members.
--
-- The bucket name must match the STORAGE_BUCKET environment variable (default: private).
-- SQL shape per https://supabase.com/docs/guides/storage/buckets/creating-buckets (checked 2026-12-15).

insert into storage.buckets (id, name, public)
values ('private', 'private', false)
on conflict (id) do update set public = false;

-- Do NOT add policies on storage.objects for this bucket. To confirm none exist (expect zero rows that mention it):
--   select policyname, cmd, qual, with_check from pg_policies where schemaname = 'storage' and tablename = 'objects';
-- To confirm the bucket is private (expect public = false):
--   select id, public from storage.buckets where id = 'private';

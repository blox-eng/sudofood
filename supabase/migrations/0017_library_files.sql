-- The starter library's photos belong to no user: scripts/seed-library-photos.ts uploads them with
-- the service key, which check_attachment_ids exempts, and links them to their recipes. A cook still
-- creates only files of their own (the insert policy and the column grants of 0013).
alter table public.attachments alter column user_id drop not null;

-- A recipe, a technique and a piece of equipment keep one UUID for life (#11). A draft's id changes
-- from draft-<uuid> to its slug when the owner publishes it; the uuid does not, so a link that holds it
-- still names the same row. Postgres fills the existing rows. No API role can write the column.
alter table public.recipes add column uuid uuid not null default gen_random_uuid() unique;
alter table public.techniques add column uuid uuid not null default gen_random_uuid() unique;
alter table public.equipment add column uuid uuid not null default gen_random_uuid() unique;

-- 0013's view, with the uuid last (create or replace keeps the grants).
create or replace view public.recipes_current with (security_invoker = true) as
  select r.id, r.status, r.author_id, r.current_version, r.attachment_ids, r.created_at, r.updated_at,
    v.body ->> 'title' as title, v.version, v.body, v.total_minutes, v.level, v.main, v.ingredient_tags,
    v.technique_ids, v.equipment_ids, v.search, r.uuid
  from public.recipes r
  join public.recipe_versions v on v.recipe_id = r.id and v.version = r.current_version;

-- 0013's check, and a slug never looks like a UUID: a path names a row by its slug or by its uuid.
create or replace function private.check_slug(tbl regclass, slug text)
returns void
language plpgsql
stable
set search_path = ''
as $$
declare
  taken boolean;
begin
  if slug is null or slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or char_length(slug) not between 2 and 63
     or slug like 'draft-%' then
    raise exception 'A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.'
      using errcode = 'PT422';
  end if;
  if slug ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'A slug cannot look like a UUID.' using errcode = 'PT422';
  end if;
  execute format('select exists (select 1 from %s where id = $1)', tbl) into taken using slug;
  if taken then
    raise exception 'The slug % is in use.', slug using errcode = 'PT409';
  end if;
end $$;

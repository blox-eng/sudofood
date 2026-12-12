-- A done cook becomes a recipe draft based on the recipe it cooked (spec §4). The draft keeps the
-- original's uuid and version, so its credit outlives any rename. Only the Worker writes them: no
-- column grant reaches authenticated, as 0013 grants recipes' title and attachment_ids alone.
alter table public.recipes
  add column based_on_uuid uuid references public.recipes (uuid) on delete set null,
  add column based_on_version integer check (based_on_version >= 1);
create index recipes_based_on_uuid_idx on public.recipes (based_on_uuid);

-- The draft a cook became, so a second save answers the first. It follows the draft to its slug.
alter table public.cooks
  add column recipe_draft_id text references public.recipes (id) on update cascade on delete set null;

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

-- A cook suggests one replacement as a swap on the recipe's line (spec §5). It waits for the owner as
-- a draft; publishing applies it to the recipe's newest published version as the next version.
create table public.swap_suggestions (
  id uuid primary key default gen_random_uuid(),
  recipe_uuid uuid not null references public.recipes (uuid) on delete cascade,
  line_id text not null check (line_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  swap jsonb not null check (jsonb_typeof(swap) = 'object' and pg_column_size(swap) <= 8192),
  cook_id uuid references public.cooks (id) on delete set null,
  author_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  base_version integer not null check (base_version >= 1),
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  created_at timestamptz not null default now()
);
-- The same cook sends the same swap for the same line once while it waits.
create unique index swap_suggestions_once on public.swap_suggestions (author_id, recipe_uuid, line_id, (swap ->> 'id'))
  where status = 'draft';

-- Whether a suggestion is the caller's own done cook's: the recipe and version it cooked, and a line it
-- replaced. Cooks read no table of cooks themselves (0013), so this looks for them.
create function private.from_own_cook(cook uuid, recipe uuid, version integer, line text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.cooks c join public.recipes r on r.id = c.recipe_id
    where c.id = cook and c.user_id = auth.uid() and c.status = 'done' and r.uuid = recipe and c.version = from_own_cook.version
      and exists (select 1 from jsonb_array_elements(c.body -> 'ingredients') i where i ->> 'id' = line and i ? 'replacement')
  )
$$;
revoke all on function private.from_own_cook(uuid, uuid, integer, text) from public, anon;
grant execute on function private.from_own_cook(uuid, uuid, integer, text) to authenticated;

alter table public.swap_suggestions enable row level security;
create policy "own suggestions" on public.swap_suggestions for select to authenticated using (author_id = auth.uid());
create policy "from own done cook" on public.swap_suggestions for insert to authenticated
  with check (author_id = auth.uid() and status = 'draft' and private.from_own_cook(cook_id, recipe_uuid, base_version, line_id));
revoke all on public.swap_suggestions from anon, authenticated;
grant select, insert (recipe_uuid, line_id, swap, cook_id, base_version) on public.swap_suggestions to authenticated;
revoke truncate on public.swap_suggestions from service_role;
create trigger enforce_draft_limit before insert on public.swap_suggestions
  for each row execute function private.enforce_write_limit('draft');

-- What the owner reviews of a suggestion: the recipe, the line, the swap, who sent it and from which version.
create function private.swap_content(suggestion public.swap_suggestions)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'recipe', jsonb_build_object('id', r.id, 'uuid', r.uuid, 'title', v.body ->> 'title'),
    'line', jsonb_build_object('id', suggestion.line_id,
      'name', (select i ->> 'name' from jsonb_array_elements(v.body -> 'ingredients') i where i ->> 'id' = suggestion.line_id)),
    'swap', suggestion.swap,
    'handle', (select p.handle from public.profiles p where p.user_id = suggestion.author_id),
    'base_version', suggestion.base_version,
    'title', 'Swap for ' || coalesce((select i ->> 'name' from jsonb_array_elements(v.body -> 'ingredients') i where i ->> 'id' = suggestion.line_id), suggestion.line_id)
      || ' on ' || (v.body ->> 'title') || ': ' || (suggestion.swap ->> 'name'))
  from public.recipes r
  join public.recipe_versions v on v.recipe_id = r.id and v.version = suggestion.base_version
  where r.uuid = suggestion.recipe_uuid
$$;

-- 0013's queue, with the suggestions that wait.
create or replace function public.admin_drafts()
returns table (kind text, id text, version integer, content jsonb, sha256 text, created_at timestamptz)
language sql
stable
set search_path = ''
as $$
  select d.kind, d.id, d.version, d.content, private.content_sha256(d.content), d.created_at
  from (
    select 'recipe' as kind, v.recipe_id as id, v.version, private.version_content(r, v) as content, v.created_at
    from public.recipe_versions v join public.recipes r on r.id = v.recipe_id
    where v.status = 'draft' and r.status <> 'rejected'
    union all
    select 'technique', t.id, null, private.technique_content(t), t.created_at from public.techniques t where t.status = 'draft'
    union all
    select 'equipment', e.id, null, private.equipment_content(e), e.created_at from public.equipment e where e.status = 'draft'
    union all
    select 'swap', s.id::text, null, private.swap_content(s), s.created_at from public.swap_suggestions s where s.status = 'draft'
  ) d
  order by d.created_at, d.id
$$;

-- Publishes a suggestion as the recipe's next version: body is the Worker's, the newest published
-- version on_version with the swap on its line, checked before. Refused when the owner reviewed
-- other content, when a draft version waits (it would take the same number), or when the recipe
-- moved on since the Worker read it.
create function private.publish_swap(id uuid, expected_sha256 text, body jsonb, on_version integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  suggestion public.swap_suggestions;
  recipe public.recipes;
begin
  select * into suggestion from public.swap_suggestions s where s.id = publish_swap.id and s.status = 'draft' for update;
  if suggestion.id is null then
    raise exception 'No suggested swap %.', id using errcode = 'PT404';
  end if;
  perform private.check_review(private.swap_content(suggestion), expected_sha256);
  select * into recipe from public.recipes r where r.uuid = suggestion.recipe_uuid for update;
  if exists (select 1 from public.recipe_versions v where v.recipe_id = recipe.id and v.status = 'draft') then
    raise exception 'The recipe has a draft version waiting: publish or reject it first.' using errcode = 'PT409';
  end if;
  if recipe.current_version is distinct from on_version then
    raise exception 'The recipe changed while publishing; list the drafts again.' using errcode = 'PT409';
  end if;
  insert into public.recipe_versions (recipe_id, version, status, body) values (recipe.id, on_version + 1, 'published', body);
  update public.swap_suggestions s set status = 'published' where s.id = suggestion.id;
  return recipe.id;
end $$;

create function public.admin_publish_swap(id uuid, expected_sha256 text, body jsonb, on_version integer)
returns text
language sql
set search_path = ''
as $$ select private.publish_swap(id, expected_sha256, body, on_version) $$;

revoke all on function private.swap_content(public.swap_suggestions), private.publish_swap(uuid, text, jsonb, integer),
  public.admin_publish_swap(uuid, text, jsonb, integer) from public, anon, authenticated;
grant execute on function private.swap_content(public.swap_suggestions), private.publish_swap(uuid, text, jsonb, integer),
  public.admin_publish_swap(uuid, text, jsonb, integer) to service_role;

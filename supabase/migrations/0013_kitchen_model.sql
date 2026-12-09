-- PostgREST applies the impersonated role's statement_timeout, so a list query from the API stops
-- at 2 seconds with error 57014, which the Worker answers as 422 filter-too-slow.
alter role anon set statement_timeout = '2s';
alter role authenticated set statement_timeout = '2s';
notify pgrst, 'reload config';

-- The catalog. Anyone reads every row: a draft is visible to whoever has its id, and the lists add
-- status=published themselves. An author creates and edits their own rows while they are drafts;
-- the service role publishes. A published recipe version never changes.

create function private.touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end $$;

revoke all on function private.touch() from public, anon, authenticated;

create table public.capabilities (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  -- What the cook says they lack, such as "a meat thermometer".
  ask text not null check (char_length(ask) between 1 and 200)
);

create table public.ingredients (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  tags text[] not null default '{}',
  -- Grades from lowest to highest.
  grade_scale text[] not null default '{}'
);

create table public.equipment (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  capability_ids text[] not null default '{}',
  attachment_ids uuid[] not null default '{}',
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create function private.failure_symptoms(failure_modes jsonb)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(s.symptom order by m.ord, s.ord), '{}')
  from jsonb_array_elements(case jsonb_typeof(failure_modes) when 'array' then failure_modes else '[]' end)
    with ordinality m(mode, ord),
    jsonb_array_elements_text(case jsonb_typeof(m.mode -> 'symptoms') when 'array' then m.mode -> 'symptoms' else '[]' end)
    with ordinality s(symptom, ord)
$$;

create table public.techniques (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  principle text not null check (char_length(principle) between 1 and 4000),
  parameters jsonb not null default '{}' check (jsonb_typeof(parameters) = 'object'),
  needs text[] not null default '{}',
  failure_modes jsonb not null default '[]' check (jsonb_typeof(failure_modes) = 'array'),
  symptoms text[] generated always as (private.failure_symptoms(failure_modes)) stored,
  grade_hints jsonb not null default '{}' check (jsonb_typeof(grade_hints) = 'object'),
  attachment_ids uuid[] not null default '{}',
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.recipes (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title text not null check (char_length(title) between 1 and 200),
  -- Published once any version is, and current_version is then the newest published version.
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  current_version integer,
  attachment_ids uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The structural check of a version body: the keys the database reads, with their types. The full
-- JSON Schema runs in the Worker and in the library generator. Null means the body passes.
create function private.recipe_body_problem(body jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when jsonb_typeof(body) is distinct from 'object' then 'the body must be an object'
    when jsonb_typeof(body -> 'title') is distinct from 'string' or body ->> 'title' = '' then '`title` must be text'
    when jsonb_typeof(body -> 'base_servings') is distinct from 'number' or body ->> 'base_servings' !~ '^[1-9][0-9]{0,2}$'
      then '`base_servings` must be a whole number from 1'
    when jsonb_typeof(body -> 'main') is distinct from 'string' then '`main` must be text'
    when jsonb_typeof(body -> 'level') is distinct from 'string' or body ->> 'level' not in ('easy', 'medium', 'hard')
      then '`level` must be easy, medium or hard'
    when jsonb_typeof(body -> 'total_minutes') is distinct from 'number' or body ->> 'total_minutes' !~ '^[1-9][0-9]{0,5}$'
      then '`total_minutes` must be a whole number from 1'
    when jsonb_typeof(body -> 'ingredients') is distinct from 'array' then '`ingredients` must be a list'
    when exists (
      select 1 from jsonb_array_elements(body -> 'ingredients') i
      where jsonb_typeof(i -> 'id') is distinct from 'string'
        or jsonb_typeof(i -> 'name') is distinct from 'string'
        or jsonb_typeof(i -> 'tags') is distinct from 'array'
        or exists (select 1 from jsonb_array_elements(i -> 'tags') t where jsonb_typeof(t) <> 'string')
    ) then 'each ingredient must have an `id`, a `name` and a list of `tags`'
    when jsonb_typeof(body -> 'steps') is distinct from 'array' then '`steps` must be a list'
    when exists (
      select 1 from jsonb_array_elements(body -> 'steps') s
      where jsonb_typeof(s -> 'technique') is distinct from 'string'
        or jsonb_typeof(s -> 'equipment_ids') is distinct from 'array'
        or exists (select 1 from jsonb_array_elements(s -> 'equipment_ids') e where jsonb_typeof(e) <> 'string')
    ) then 'each step must have a `technique` and a list of `equipment_ids`'
  end
$$;

-- The generated columns read only bodies that passed the check above.
create function private.recipe_ingredient_tags(body jsonb)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct t order by t), '{}')
  from jsonb_array_elements(body -> 'ingredients') i, jsonb_array_elements_text(i -> 'tags') t
$$;

create function private.recipe_technique_ids(body jsonb)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct s ->> 'technique' order by s ->> 'technique'), '{}')
  from jsonb_array_elements(body -> 'steps') s
$$;

create function private.recipe_equipment_ids(body jsonb)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct e order by e), '{}')
  from jsonb_array_elements(body -> 'steps') s, jsonb_array_elements_text(s -> 'equipment_ids') e
$$;

create function private.recipe_search(body jsonb)
returns tsvector
language sql
immutable
set search_path = ''
as $$
  select to_tsvector('pg_catalog.english'::regconfig, concat_ws(' ', body ->> 'title',
    (select string_agg(i ->> 'name', ' ') from jsonb_array_elements(body -> 'ingredients') i)))
$$;

create table public.recipe_versions (
  recipe_id text not null references public.recipes (id) on delete cascade,
  version integer not null check (version >= 1),
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  body jsonb not null,
  total_minutes integer generated always as ((body ->> 'total_minutes')::integer) stored,
  level text generated always as (body ->> 'level') stored,
  main text generated always as (body ->> 'main') stored,
  ingredient_tags text[] generated always as (private.recipe_ingredient_tags(body)) stored,
  technique_ids text[] generated always as (private.recipe_technique_ids(body)) stored,
  equipment_ids text[] generated always as (private.recipe_equipment_ids(body)) stored,
  search tsvector generated always as (private.recipe_search(body)) stored,
  created_at timestamptz not null default now(),
  primary key (recipe_id, version)
);

create index recipe_versions_search_idx on public.recipe_versions using gin (search);

-- A BEFORE trigger, so a bad body is refused before the generated columns read it.
create function private.check_recipe_body()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  problem text := private.recipe_body_problem(new.body);
begin
  if problem is not null then
    raise exception 'The recipe body is not valid: %.', problem using errcode = '23514';
  end if;
  return new;
end $$;

-- Every role, the service role included: only the status of a published version may change.
create function private.keep_published_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status = 'published' and (tg_op = 'DELETE'
    or (new.recipe_id, new.version, new.body) is distinct from (old.recipe_id, old.version, old.body)) then
    raise exception 'published versions never change' using errcode = '55000';
  end if;
  return case tg_op when 'DELETE' then old else new end;
end $$;

create function private.publish_recipe()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  newest integer := (
    select max(v.version) from public.recipe_versions v
    where v.recipe_id = new.recipe_id and v.status = 'published'
  );
begin
  update public.recipes r
  set current_version = newest,
      status = case when newest is null then r.status else 'published' end
  where r.id = new.recipe_id;
  return null;
end $$;

revoke all on function private.failure_symptoms(jsonb), private.recipe_body_problem(jsonb),
  private.recipe_ingredient_tags(jsonb), private.recipe_technique_ids(jsonb),
  private.recipe_equipment_ids(jsonb), private.recipe_search(jsonb), private.check_recipe_body(),
  private.keep_published_version(), private.publish_recipe() from public, anon, authenticated;
-- The writers compute the generated columns, so they run these.
grant execute on function private.failure_symptoms(jsonb), private.recipe_ingredient_tags(jsonb),
  private.recipe_technique_ids(jsonb), private.recipe_equipment_ids(jsonb), private.recipe_search(jsonb)
  to authenticated, service_role;

create trigger check_body before insert or update of body on public.recipe_versions
  for each row execute function private.check_recipe_body();
create trigger keep_published before update or delete on public.recipe_versions
  for each row execute function private.keep_published_version();
create trigger publish after insert or update of status on public.recipe_versions
  for each row execute function private.publish_recipe();
create trigger touch before update on public.recipes
  for each row execute function private.touch();
create trigger touch before update on public.techniques
  for each row execute function private.touch();
create trigger touch before update on public.equipment
  for each row execute function private.touch();

-- Each published recipe with its current version, for the recipe lists.
create view public.recipes_current with (security_invoker = true) as
  select r.id, r.status, r.author_id, r.current_version, r.attachment_ids, r.created_at, r.updated_at,
    v.body ->> 'title' as title, v.version, v.body, v.total_minutes, v.level, v.main, v.ingredient_tags,
    v.technique_ids, v.equipment_ids, v.search
  from public.recipes r
  join public.recipe_versions v on v.recipe_id = r.id and v.version = r.current_version;

alter table public.capabilities enable row level security;
alter table public.ingredients enable row level security;
alter table public.equipment enable row level security;
alter table public.techniques enable row level security;
alter table public.recipes enable row level security;
alter table public.recipe_versions enable row level security;

grant select on public.capabilities, public.ingredients, public.equipment, public.techniques,
  public.recipes, public.recipe_versions, public.recipes_current to anon, authenticated;
grant insert (id, name, capability_ids, attachment_ids), update (name, capability_ids, attachment_ids)
  on public.equipment to authenticated;
grant insert (id, name, principle, parameters, needs, failure_modes, grade_hints, attachment_ids),
  update (name, principle, parameters, needs, failure_modes, grade_hints, attachment_ids)
  on public.techniques to authenticated;
grant insert (id, title, attachment_ids), update (title, attachment_ids) on public.recipes to authenticated;
grant insert (recipe_id, version, body), update (body) on public.recipe_versions to authenticated;

create policy "everyone reads" on public.capabilities for select to anon, authenticated using (true);
create policy "everyone reads" on public.ingredients for select to anon, authenticated using (true);
create policy "everyone reads" on public.equipment for select to anon, authenticated using (true);
create policy "everyone reads" on public.techniques for select to anon, authenticated using (true);
create policy "everyone reads" on public.recipes for select to anon, authenticated using (true);
create policy "everyone reads" on public.recipe_versions for select to anon, authenticated using (true);

create policy "own drafts: create" on public.equipment for insert to authenticated
  with check (author_id = (select auth.uid()) and status = 'draft');
create policy "own drafts: edit" on public.equipment for update to authenticated
  using (author_id = (select auth.uid()) and status = 'draft')
  with check (author_id = (select auth.uid()) and status = 'draft');
create policy "own drafts: create" on public.techniques for insert to authenticated
  with check (author_id = (select auth.uid()) and status = 'draft');
create policy "own drafts: edit" on public.techniques for update to authenticated
  using (author_id = (select auth.uid()) and status = 'draft')
  with check (author_id = (select auth.uid()) and status = 'draft');
create policy "own drafts: create" on public.recipes for insert to authenticated
  with check (author_id = (select auth.uid()) and status = 'draft');
create policy "own drafts: edit" on public.recipes for update to authenticated
  using (author_id = (select auth.uid()) and status = 'draft')
  with check (author_id = (select auth.uid()) and status = 'draft');
-- A version belongs to its recipe's author; a new version of a published recipe starts as a draft.
create policy "own drafts: create" on public.recipe_versions for insert to authenticated
  with check (status = 'draft' and exists (
    select 1 from public.recipes r where r.id = recipe_id and r.author_id = (select auth.uid())));
create policy "own drafts: edit" on public.recipe_versions for update to authenticated
  using (status = 'draft' and exists (
    select 1 from public.recipes r where r.id = recipe_id and r.author_id = (select auth.uid())))
  with check (status = 'draft');

create policy "live session only: create" on public.equipment as restrictive
  for insert to authenticated with check ((select private.session_live()));
create policy "live session only: edit" on public.equipment as restrictive
  for update to authenticated using ((select private.session_live()));
create policy "live session only: create" on public.techniques as restrictive
  for insert to authenticated with check ((select private.session_live()));
create policy "live session only: edit" on public.techniques as restrictive
  for update to authenticated using ((select private.session_live()));
create policy "live session only: create" on public.recipes as restrictive
  for insert to authenticated with check ((select private.session_live()));
create policy "live session only: edit" on public.recipes as restrictive
  for update to authenticated using ((select private.session_live()));
create policy "live session only: create" on public.recipe_versions as restrictive
  for insert to authenticated with check ((select private.session_live()));
create policy "live session only: edit" on public.recipe_versions as restrictive
  for update to authenticated using ((select private.session_live()));

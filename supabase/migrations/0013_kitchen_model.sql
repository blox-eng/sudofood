-- PostgREST applies the impersonated role's statement_timeout, so a list query from the API stops
-- at 2 seconds with error 57014, which the Worker answers as 422 filter-too-slow.
alter role anon set statement_timeout = '2s';
alter role authenticated set statement_timeout = '2s';
notify pgrst, 'reload config';

-- The catalog. Anyone reads the published rows, and an author their own drafts too; the Worker reads
-- a draft by its exact id for whoever has the id, never in a list. An author creates and edits their
-- own rows while they are drafts, and the server names them draft-<uuid>, so no author takes a name
-- in the shared namespace. The owner publishes through private.publish_version, publish_technique and
-- publish_equipment, which take the hash of the content the owner reviewed and the slug that replaces
-- the draft id. A published recipe version never changes.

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
  ask text not null check (char_length(ask) between 1 and 200),
  -- Not yet checked by the owner; only the owner clears it.
  verify boolean not null default true,
  -- Only the owner writes capabilities, so each is published; a filter on drafts finds none.
  status text generated always as ('published') stored,
  search tsvector generated always as (to_tsvector('pg_catalog.english'::regconfig, name || ' ' || ask)) stored
);

create table public.ingredients (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  tags text[] not null default '{}',
  -- Grades from lowest to highest.
  grade_scale text[] not null default '{}',
  status text generated always as ('published') stored,
  search tsvector generated always as (to_tsvector('pg_catalog.english'::regconfig, name)) stored
);

create table public.equipment (
  id text primary key default 'draft-' || gen_random_uuid() check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  capability_ids text[] not null default '{}' check (cardinality(capability_ids) <= 50),
  attachment_ids uuid[] not null default '{}' check (cardinality(attachment_ids) <= 50),
  verify boolean not null default true,
  -- Every kitchen has it (a pot, a knife), so a kitchen holds it without listing it. Only the owner sets it.
  basic boolean not null default false,
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (to_tsvector('pg_catalog.english'::regconfig, name)) stored,
  constraint equipment_size check (pg_column_size(equipment.*) <= 65536)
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

-- Each failure mode holds exactly its id (a slug), its symptoms (short lowercase words), a cause and
-- a fix: the API reads these four fields by name, so no other key of an author's reaches anyone.
create function private.failure_modes_valid(failure_modes jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(failure_modes) = 'array' and not exists (
    select 1 from jsonb_array_elements(failure_modes) m
    where jsonb_typeof(m) is distinct from 'object'
      or array(select jsonb_object_keys(m) order by 1) is distinct from array['cause', 'fix', 'id', 'symptoms']
      or jsonb_typeof(m -> 'id') is distinct from 'string'
      or (m ->> 'id') !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or char_length(m ->> 'id') > 64
      or jsonb_typeof(m -> 'cause') is distinct from 'string' or char_length(m ->> 'cause') not between 1 and 1000
      or jsonb_typeof(m -> 'fix') is distinct from 'string' or char_length(m ->> 'fix') not between 1 and 1000
      or jsonb_typeof(m -> 'symptoms') is distinct from 'array'
      or exists (select 1 from jsonb_array_elements(m -> 'symptoms') s
                 where jsonb_typeof(s) is distinct from 'string'
                   or (s #>> '{}') !~ '^[a-z0-9]+([ -][a-z0-9]+)*$' or char_length(s #>> '{}') > 40)
  )
$$;

create table public.techniques (
  id text primary key default 'draft-' || gen_random_uuid() check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  principle text not null check (char_length(principle) between 1 and 4000),
  parameters jsonb not null default '{}' check (jsonb_typeof(parameters) = 'object'),
  needs text[] not null default '{}' check (cardinality(needs) <= 50),
  -- Its steps heat food, so each lists the ingredients it heats.
  heats boolean not null default false,
  failure_modes jsonb not null default '[]' check (private.failure_modes_valid(failure_modes)),
  symptoms text[] generated always as (private.failure_symptoms(failure_modes)) stored,
  grade_hints jsonb not null default '{}' check (jsonb_typeof(grade_hints) = 'object'),
  attachment_ids uuid[] not null default '{}' check (cardinality(attachment_ids) <= 50),
  verify boolean not null default true,
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (to_tsvector('pg_catalog.english'::regconfig, name || ' ' || principle)) stored,
  constraint techniques_size check (pg_column_size(techniques.*) <= 65536)
);

create index techniques_search_idx on public.techniques using gin (search);
create index equipment_search_idx on public.equipment using gin (search);

create table public.recipes (
  id text primary key default 'draft-' || gen_random_uuid() check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title text not null check (char_length(title) between 1 and 200),
  -- Published once any version is, and current_version is then the newest published version.
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  current_version integer,
  attachment_ids uuid[] not null default '{}' check (cardinality(attachment_ids) <= 50),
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
    when exists (
      select 1 from jsonb_array_elements(body -> 'steps') s
      where s ->> 'technique' !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
        or exists (select 1 from jsonb_array_elements_text(s -> 'equipment_ids') e where e !~ '^[a-z0-9]+(-[a-z0-9]+)*$')
    ) then 'a step''s `technique` and `equipment_ids` must be ids: lowercase letters and digits, joined by hyphens'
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
  recipe_id text not null references public.recipes (id) on update cascade on delete cascade,
  version integer not null check (version >= 1),
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  body jsonb not null check (pg_column_size(body) <= 65536),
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

-- Every role, the service role included: a version that left draft never changes its body and never
-- becomes a draft again; only a draft is deleted. A rejected version follows its recipe's rename (the
-- cascade of a draft id to its slug); a published one keeps its recipe.
create function private.keep_published_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status <> 'draft' and (tg_op = 'DELETE'
    or new.status = 'draft'
    or (new.version, new.body) is distinct from (old.version, old.body)
    or (old.status = 'published' and new.recipe_id is distinct from old.recipe_id)) then
    raise exception 'published versions never change' using errcode = '55000';
  end if;
  return case tg_op when 'DELETE' then old else new end;
end $$;

-- A row becomes published, and a recipe points at a version, only inside the publish functions (or a
-- migration), never by an API role's own update: those functions check the content the owner reviewed.
create function private.publish_only_through_functions()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated', 'service_role') and (
    (new.status = 'published' and (tg_op = 'INSERT' or old.status <> 'published'))
    or (to_jsonb(new) ->> 'current_version') is distinct from
      (case tg_op when 'UPDATE' then to_jsonb(old) ->> 'current_version' end)) then
    raise exception 'Publish a draft through private.publish_version, publish_technique or publish_equipment.'
      using errcode = '42501';
  end if;
  return new;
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
  -- A rejected recipe stays rejected.
  update public.recipes r
  set current_version = newest,
      status = case when newest is null or r.status = 'rejected' then r.status else 'published' end
  where r.id = new.recipe_id;
  return null;
end $$;

revoke all on function private.failure_symptoms(jsonb), private.failure_modes_valid(jsonb), private.recipe_body_problem(jsonb),
  private.recipe_ingredient_tags(jsonb), private.recipe_technique_ids(jsonb),
  private.recipe_equipment_ids(jsonb), private.recipe_search(jsonb), private.check_recipe_body(),
  private.keep_published_version(), private.publish_only_through_functions(), private.publish_recipe()
  from public, anon, authenticated;
-- The writers check a body and compute the generated columns, so they run these.
grant execute on function private.recipe_body_problem(jsonb), private.failure_symptoms(jsonb), private.failure_modes_valid(jsonb),
  private.recipe_ingredient_tags(jsonb),
  private.recipe_technique_ids(jsonb), private.recipe_equipment_ids(jsonb), private.recipe_search(jsonb)
  to authenticated, service_role;

create trigger check_body before insert or update of body on public.recipe_versions
  for each row execute function private.check_recipe_body();
create trigger keep_published before update or delete on public.recipe_versions
  for each row execute function private.keep_published_version();
create trigger publish after insert or update of status on public.recipe_versions
  for each row execute function private.publish_recipe();
create trigger publish_only_through_functions before insert or update on public.recipe_versions
  for each row execute function private.publish_only_through_functions();
create trigger publish_only_through_functions before insert or update on public.recipes
  for each row execute function private.publish_only_through_functions();
create trigger publish_only_through_functions before insert or update on public.techniques
  for each row execute function private.publish_only_through_functions();
create trigger publish_only_through_functions before insert or update on public.equipment
  for each row execute function private.publish_only_through_functions();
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
-- TRUNCATE skips row triggers, so no API role may run it on the catalog.
revoke truncate on public.capabilities, public.ingredients, public.equipment, public.techniques,
  public.recipes, public.recipe_versions from anon, authenticated, service_role;
grant insert (name, capability_ids, attachment_ids), update (name, capability_ids, attachment_ids)
  on public.equipment to authenticated;
grant insert (name, principle, parameters, needs, heats, failure_modes, grade_hints, attachment_ids),
  update (name, principle, parameters, needs, heats, failure_modes, grade_hints, attachment_ids)
  on public.techniques to authenticated;
grant insert (title, attachment_ids), update (title, attachment_ids) on public.recipes to authenticated;
grant insert (recipe_id, version, body), update (body) on public.recipe_versions to authenticated;

create policy "everyone reads" on public.capabilities for select to anon, authenticated using (true);
create policy "everyone reads" on public.ingredients for select to anon, authenticated using (true);
create policy "published or own" on public.equipment for select to anon, authenticated
  using (status = 'published' or author_id = (select auth.uid()));
create policy "published or own" on public.techniques for select to anon, authenticated
  using (status = 'published' or author_id = (select auth.uid()));
create policy "published or own" on public.recipes for select to anon, authenticated
  using (status = 'published' or author_id = (select auth.uid()));
create policy "published or own" on public.recipe_versions for select to anon, authenticated
  using (status = 'published' or exists (
    select 1 from public.recipes r where r.id = recipe_id and r.author_id = (select auth.uid())));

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
-- A version belongs to its recipe's author; a new version of a published recipe starts as a draft,
-- and a rejected recipe takes none.
create policy "own drafts: create" on public.recipe_versions for insert to authenticated
  with check (status = 'draft' and exists (
    select 1 from public.recipes r
    where r.id = recipe_id and r.author_id = (select auth.uid()) and r.status <> 'rejected'));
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

-- A new recipe and its version 1 together, as the signed-in author: their own rights, their own limit.
create function public.create_recipe_draft(title text, attachment_ids uuid[], body jsonb)
returns text
language plpgsql
set search_path = ''
as $$
declare
  recipe_id text;
begin
  insert into public.recipes (title, attachment_ids) values (title, attachment_ids) returning id into recipe_id;
  insert into public.recipe_versions (recipe_id, version, body) values (recipe_id, 1, body);
  return recipe_id;
end $$;

revoke all on function public.create_recipe_draft(text, uuid[], jsonb) from public, anon;
grant execute on function public.create_recipe_draft(text, uuid[], jsonb) to authenticated;

-- Publishing. The owner reviews a draft, takes the SHA-256 of its content and picks its slug; the
-- function refuses the draft if the content changed since, so a draft is published exactly as it was
-- read. The content hashed is the jsonb text of:
-- - a recipe version: {title, attachment_ids} of its recipe and {body};
-- - a technique: {name, principle, parameters, needs, heats, failure_modes, grade_hints, attachment_ids};
-- - equipment: {name, capability_ids, attachment_ids}.
-- A draft id is renamed to the slug (foreign keys follow); a published recipe keeps its id.
create function private.version_content(recipe public.recipes, version public.recipe_versions)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('title', recipe.title, 'attachment_ids', recipe.attachment_ids, 'body', version.body)
$$;

create function private.technique_content(technique public.techniques)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('name', technique.name, 'principle', technique.principle, 'parameters', technique.parameters,
    'needs', technique.needs, 'heats', technique.heats, 'failure_modes', technique.failure_modes,
    'grade_hints', technique.grade_hints, 'attachment_ids', technique.attachment_ids)
$$;

create function private.equipment_content(equipment public.equipment)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('name', equipment.name, 'capability_ids', equipment.capability_ids,
    'attachment_ids', equipment.attachment_ids)
$$;

create function private.content_sha256(content jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(pg_catalog.sha256(convert_to(content::text, 'UTF8')), 'hex')
$$;

create function private.check_review(content jsonb, expected_sha256 text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if private.content_sha256(content) is distinct from expected_sha256 then
    raise exception 'The draft changed after it was reviewed. Review it again.' using errcode = 'PT409';
  end if;
end $$;

-- Whether slug may name a new row of tbl, raising why not.
create function private.check_slug(tbl regclass, slug text)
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
  execute format('select exists (select 1 from %s where id = $1)', tbl) into taken using slug;
  if taken then
    raise exception 'The slug % is in use.', slug using errcode = 'PT409';
  end if;
end $$;

create function private.publish_version(recipe_id text, version integer, expected_sha256 text, slug text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipe public.recipes;
  draft public.recipe_versions;
  unpublished text;
begin
  select * into recipe from public.recipes r where r.id = publish_version.recipe_id for update;
  select * into draft from public.recipe_versions v
    where v.recipe_id = publish_version.recipe_id and v.version = publish_version.version for update;
  if draft.status is distinct from 'draft' then
    raise exception 'No draft version % of %.', version, recipe_id using errcode = 'PT404';
  end if;
  perform private.check_review(private.version_content(recipe, draft), expected_sha256);
  -- A published recipe names only published techniques and equipment, so every cook can resolve it.
  select string_agg(n.id, ', ' order by n.id) into unpublished from (
    select t.id from unnest(draft.technique_ids) t(id)
    where not exists (select 1 from public.techniques p where p.id = t.id and p.status = 'published')
    union
    select e.id from unnest(draft.equipment_ids) e(id)
    where not exists (select 1 from public.equipment p where p.id = e.id and p.status = 'published')
  ) n;
  if unpublished is not null then
    raise exception 'The recipe names techniques or equipment that are not published: %. Publish them first.', unpublished
      using errcode = 'PT422';
  end if;
  if recipe.id like 'draft-%' then
    perform private.check_slug('public.recipes', slug);
    update public.recipes r set id = slug where r.id = recipe.id;
  elsif slug is distinct from recipe.id then
    raise exception 'The recipe % keeps its slug.', recipe.id using errcode = 'PT422';
  end if;
  update public.recipe_versions v set status = 'published'
    where v.recipe_id = slug and v.version = publish_version.version;
  return slug;
end $$;

create function private.publish_technique(id text, expected_sha256 text, slug text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  draft public.techniques;
begin
  select * into draft from public.techniques t where t.id = publish_technique.id for update;
  if draft.status is distinct from 'draft' then
    raise exception 'No draft technique %.', id using errcode = 'PT404';
  end if;
  perform private.check_review(private.technique_content(draft), expected_sha256);
  perform private.check_slug('public.techniques', slug);
  update public.techniques t set id = slug, status = 'published' where t.id = draft.id;
  -- The draft versions that name the draft id name the slug instead; the owner reviews them again.
  update public.recipe_versions v
  set body = jsonb_set(v.body, '{steps}', (
    select jsonb_agg(case when s ->> 'technique' = draft.id then jsonb_set(s, '{technique}', to_jsonb(slug)) else s end order by n)
    from jsonb_array_elements(v.body -> 'steps') with ordinality x(s, n)))
  where v.status = 'draft' and v.technique_ids @> array[draft.id];
  return slug;
end $$;

create function private.publish_equipment(id text, expected_sha256 text, slug text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  draft public.equipment;
begin
  select * into draft from public.equipment e where e.id = publish_equipment.id for update;
  if draft.status is distinct from 'draft' then
    raise exception 'No draft equipment %.', id using errcode = 'PT404';
  end if;
  perform private.check_review(private.equipment_content(draft), expected_sha256);
  perform private.check_slug('public.equipment', slug);
  update public.equipment e set id = slug, status = 'published' where e.id = draft.id;
  update public.recipe_versions v
  set body = jsonb_set(v.body, '{steps}', (
    select jsonb_agg(case when s -> 'equipment_ids' ? draft.id then jsonb_set(s, '{equipment_ids}', (
        select jsonb_agg(case when e = draft.id then slug else e end order by k)
        from jsonb_array_elements_text(s -> 'equipment_ids') with ordinality y(e, k))) else s end order by n)
    from jsonb_array_elements(v.body -> 'steps') with ordinality x(s, n)))
  where v.status = 'draft' and v.equipment_ids @> array[draft.id];
  return slug;
end $$;

revoke all on function private.version_content(public.recipes, public.recipe_versions),
  private.technique_content(public.techniques), private.equipment_content(public.equipment),
  private.content_sha256(jsonb), private.check_review(jsonb, text),
  private.check_slug(regclass, text), private.publish_version(text, integer, text, text),
  private.publish_technique(text, text, text), private.publish_equipment(text, text, text)
  from public, anon, authenticated;
grant usage on schema private to service_role;
grant execute on function private.version_content(public.recipes, public.recipe_versions),
  private.technique_content(public.techniques), private.equipment_content(public.equipment),
  private.content_sha256(jsonb), private.publish_version(text, integer, text, text),
  private.publish_technique(text, text, text), private.publish_equipment(text, text, text) to service_role;

-- What /admin reaches through PostgREST, which does not expose private: every draft waiting for the
-- owner with the content a publish hashes and its hash, and the publish functions. The service role's
-- alone.
create function public.admin_drafts()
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
  ) d
  order by d.created_at, d.id
$$;

create function public.admin_publish_version(recipe_id text, version integer, expected_sha256 text, slug text)
returns text
language sql
set search_path = ''
as $$ select private.publish_version(recipe_id, version, expected_sha256, slug) $$;

create function public.admin_publish_technique(id text, expected_sha256 text, slug text)
returns text
language sql
set search_path = ''
as $$ select private.publish_technique(id, expected_sha256, slug) $$;

create function public.admin_publish_equipment(id text, expected_sha256 text, slug text)
returns text
language sql
set search_path = ''
as $$ select private.publish_equipment(id, expected_sha256, slug) $$;

revoke all on function public.admin_drafts(), public.admin_publish_version(text, integer, text, text),
  public.admin_publish_technique(text, text, text), public.admin_publish_equipment(text, text, text)
  from public, anon, authenticated;
grant execute on function public.admin_drafts(), public.admin_publish_version(text, integer, text, text),
  public.admin_publish_technique(text, text, text), public.admin_publish_equipment(text, text, text) to service_role;

-- Drafts count against the author: every new row and every edit of a recipe, a version, a technique
-- or a piece of equipment, 10 a day per account (one "draft" pool).
insert into private.settings (key, value) values ('limit_draft_per_day', '10') on conflict (key) do nothing;

-- A cook's own hourly pools: cooks started, observations recorded, files uploaded.
insert into private.settings (key, value) values
  ('limit_cook_per_hour', '20'),
  ('limit_observation_per_hour', '300'),
  ('limit_attachment_per_hour', '30')
on conflict (key) do nothing;

-- A signed-in reporter's own daily pool; the shared pool of 0007 is left to the web form.
insert into private.settings (key, value) values ('limit_report_per_day', '10') on conflict (key) do nothing;

alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('cook_log', 'cook_session', 'report', 'suggestion', 'photo', 'log_edit', 'handle', 'draft',
    'cook', 'observation', 'attachment'));

-- 0007's refusal, with drafts in the daily pools of the account's own, and cooks, observations and
-- files in hourly pools.
-- Why one more write of this kind by this cook (none for a report from the web form) is refused, or
-- nulls when it is not. PT503 is a pool for everyone; PT429 is the cook's own.
create or replace function private.write_refusal(cook uuid, write_kind text, out code text, out message text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  breather constant text := 'sudo.food is taking a breather. Try again tomorrow.';
  per_hour integer;
  sent integer;
  oldest timestamptz;
  minutes integer;
begin
  if write_kind = 'report' and cook is null then
    if (select count(*) from private.write_ledger l
        where l.kind = 'report' and l.user_id is null and l.at >= private.since_midnight())
       >= private.setting('limit_reports_per_day') then
      code := 'PT503';
      message := breather;
    end if;
    return;
  end if;

  if write_kind in ('log_edit', 'handle', 'draft', 'report') then
    if (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind = write_kind and l.at >= private.since_midnight())
       >= private.setting('limit_' || write_kind || '_per_day') then
      code := 'PT429';
      message := 'You''ve reached today''s limit for your account. Try again tomorrow.';
    end if;
    return;
  end if;

  if write_kind in ('cook_log', 'suggestion', 'photo') then
    if public.count_public_writes_today() >= private.setting('limit_public_writes_per_day') then
      code := 'PT503';
      message := breather;
      return;
    end if;
    if (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind in ('cook_log', 'suggestion', 'photo') and l.at >= private.since_midnight())
         >= private.setting('limit_account_writes_per_day')
       or (write_kind = 'photo' and (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind = 'photo' and l.at >= private.since_midnight())
         >= private.setting('limit_photo_per_day')) then
      code := 'PT429';
      message := 'You''ve reached today''s limit for your account. Try again tomorrow.';
      return;
    end if;
    if write_kind = 'photo' then
      return;
    end if;
  end if;

  per_hour := private.setting('limit_' || write_kind || '_per_hour');
  select count(*), min(l.at) into sent, oldest from private.write_ledger l
    where l.user_id = cook and l.kind = write_kind and l.at > now() - interval '1 hour';
  if sent >= per_hour then
    minutes := greatest(1, ceil(extract(epoch from oldest + interval '1 hour' - now()) / 60))::integer;
    code := 'PT429';
    message := format('You''ve %s %s in the last hour. Try again in %s %s.',
      case when write_kind in ('cook_session', 'cook') then 'started' when write_kind = 'attachment' then 'uploaded' else 'sent' end,
      sent || ' ' || case write_kind when 'cook_log' then 'cook log' when 'cook_session' then 'cook' when 'cook' then 'cook'
        when 'observation' then 'observation' when 'attachment' then 'file' else 'suggestion' end
        || case when sent = 1 then '' else 's' end,
      minutes, case when minutes = 1 then 'minute' else 'minutes' end);
  end if;
end $$;


-- 0012's trigger function: a draft or an observation counts against the signed-in cook, as edits
-- count against the cook who makes them. The owner's changes and the library (the service role,
-- migrations) count not.
create or replace function private.enforce_write_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  write_kind text := tg_argv[0];
  cook uuid := case when write_kind in ('draft', 'observation') then auth.uid() else (to_jsonb(new) ->> 'user_id')::uuid end;
  refusal record;
begin
  if write_kind in ('log_edit', 'handle', 'draft', 'observation') and (auth.uid() is null or cook is distinct from auth.uid()) then
    return new;
  end if;

  if cook is not null then
    perform pg_advisory_xact_lock(hashtext('write_limit:' || cook::text));
  end if;
  refusal := private.write_refusal(cook, write_kind);
  if refusal.code is not null then
    raise exception '%', refusal.message using errcode = refusal.code;
  end if;

  insert into private.write_ledger (user_id, kind, at)
    values (cook, write_kind, case when tg_op = 'INSERT' then new.created_at else now() end);
  return new;
end $$;

create trigger enforce_draft_limit before insert or update of title, attachment_ids on public.recipes
  for each row execute function private.enforce_write_limit('draft');
create trigger enforce_draft_limit before insert or update of body on public.recipe_versions
  for each row execute function private.enforce_write_limit('draft');
create trigger enforce_draft_limit before insert or update of name, principle, parameters, needs, heats, failure_modes,
  grade_hints, attachment_ids on public.techniques
  for each row execute function private.enforce_write_limit('draft');
create trigger enforce_draft_limit before insert or update of name, capability_ids, attachment_ids on public.equipment
  for each row execute function private.enforce_write_limit('draft');

-- A cook's kitchen: their equipment, their pantry and the techniques they avoid. Their own alone.
create table public.kitchens (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  equipment_ids text[] not null default '{}' check (cardinality(equipment_ids) <= 200),
  -- [{ingredient_id, grade?, grams?}]
  pantry jsonb not null default '[]' check (jsonb_typeof(pantry) = 'array' and pg_column_size(pantry) <= 65536),
  avoided_technique_ids text[] not null default '{}' check (cardinality(avoided_technique_ids) <= 50),
  updated_at timestamptz not null default now()
);

-- One recipe version resolved for one kitchen. Private while it cooks; public once done, under the
-- handle it was started with, unless the owner hides it. Step states live in body.steps[].state.
create table public.cooks (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  handle text not null,
  recipe_id text not null,
  version integer not null,
  servings integer not null check (servings between 1 and 100),
  body jsonb not null check (jsonb_typeof(body) = 'object' and pg_column_size(body) <= 131072),
  current_step integer not null default 1 check (current_step >= 1),
  status text not null default 'cooking' check (status in ('cooking', 'done', 'abandoned')),
  rating integer check (rating between 1 and 5),
  notes text check (char_length(notes) <= 4000),
  hidden boolean not null default false,
  attachment_ids uuid[] not null default '{}' check (cardinality(attachment_ids) <= 50),
  retry_of uuid references public.cooks (id) on delete set null,
  -- The expiry of the newest photo link that added a photo: that link and every older one are spent.
  photo_link_spent_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as
    (to_tsvector('pg_catalog.english'::regconfig, coalesce(body ->> 'title', '') || ' ' || coalesce(notes, ''))) stored,
  foreign key (recipe_id, version) references public.recipe_versions (recipe_id, version) on update cascade
);

create index cooks_recipe_idx on public.cooks (recipe_id, created_at);
create index cooks_user_idx on public.cooks (user_id, created_at);
create index cooks_search_idx on public.cooks using gin (search);
create index cooks_attachments_idx on public.cooks using gin (attachment_ids);

-- What happened at one step of a cook. The client names it, so a retry stores it once.
create table public.observations (
  cook_id uuid not null references public.cooks (id) on delete cascade,
  id text not null check (id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  step integer not null check (step >= 1),
  answer text check (char_length(answer) <= 200),
  actual jsonb check (jsonb_typeof(actual) = 'object' and pg_column_size(actual) <= 4096),
  failure_mode_id text check (char_length(failure_mode_id) <= 200),
  note text check (char_length(note) <= 4000),
  attachment_ids uuid[] not null default '{}' check (cardinality(attachment_ids) <= 50),
  created_at timestamptz not null default now(),
  primary key (cook_id, id)
);

create index observations_attachments_idx on public.observations using gin (attachment_ids);

-- One stored file. Its owner creates it pending; the Worker marks it uploaded after it checks the
-- bytes, so a cook's own token never confirms a file. A confirm first claims the file (pending to
-- confirming), so only one confirm writes it.
create table public.attachments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'confirming', 'uploaded')),
  content_type text check (char_length(content_type) <= 100),
  bytes integer check (bytes >= 0),
  storage_key text check (char_length(storage_key) <= 200),
  created_at timestamptz not null default now()
);

-- A report of a done, public cook, for the owner. Nobody but the service role reads them.
create table public.reports (
  id uuid primary key default gen_random_uuid(),
  -- Null once the cook is deleted: the moderation record stays.
  cook_id uuid references public.cooks (id) on delete set null,
  -- The signed-in reporter; null for the web form.
  user_id uuid default auth.uid() references auth.users (id) on delete set null,
  reason text not null check (char_length(reason) between 1 and 1000),
  created_at timestamptz not null default now(),
  unique (cook_id, user_id)
);

-- A cook is shown under the handle its cook had when it started.
create function private.stamp_cook_handle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.handle := (select p.handle from public.profiles p where p.user_id = new.user_id);
  if new.handle is null then
    raise exception 'Choose a handle before you start a cook.' using errcode = 'PT409';
  end if;
  return new;
end $$;

-- Every role: only a done cook that is not hidden is reported.
create function private.check_report()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.cooks c where c.id = new.cook_id and c.status = 'done' and not c.hidden) then
    raise exception 'There is no public cook % to report.', new.cook_id using errcode = 'PT404';
  end if;
  return new;
end $$;

-- Every role: a cook starts from a published version only.
create function private.check_cook_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.recipe_versions v
                 where v.recipe_id = new.recipe_id and v.version = new.version and v.status = 'published') then
    raise exception 'A cook starts from a published version.' using errcode = '42501';
  end if;
  return new;
end $$;

-- Every role: a retry names an earlier cook of the same cook, so it reveals no other cook. A missing
-- cook gets the same answer.
create function private.check_cook_retry()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.retry_of is not null
     and not exists (select 1 from public.cooks c where c.id = new.retry_of and c.user_id = new.user_id) then
    raise exception 'A retry names one of your own cooks.' using errcode = '42501';
  end if;
  return new;
end $$;

-- A cook's owner moves it from cooking to done or abandoned, and no further; once it left cooking,
-- only its rating, notes and files change. The service role is not held to this.
create function private.keep_cook_flow()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' and old.status <> 'cooking'
     and (new.status, new.body, new.current_step) is distinct from (old.status, old.body, old.current_step) then
    raise exception 'A cook that is no longer cooking keeps its status and steps.' using errcode = 'PT409';
  end if;
  return new;
end $$;

-- A signed-in user links only files they uploaded and the Worker confirmed: a link makes a file as
-- readable as the entity that lists it. Ids already listed stay. A row the service role writes for a
-- cook (cooks.user_id) is held to that cook's files; the owner's library rows are not held to this.
create function private.check_attachment_ids()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  added uuid[] := new.attachment_ids;
  owner uuid := coalesce(auth.uid(), (to_jsonb(new) ->> 'user_id')::uuid);
begin
  if owner is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    added := array(select unnest(new.attachment_ids) except select unnest(old.attachment_ids));
  end if;
  if exists (select 1 from unnest(added) a(id)
             where not exists (select 1 from public.attachments f where f.id = a.id and f.user_id = owner)) then
    raise exception 'Attach only files you uploaded.' using errcode = 'PT403';
  end if;
  if exists (select 1 from public.attachments f where f.id = any (added) and f.status <> 'uploaded') then
    raise exception 'A file is attached once its upload is confirmed.' using errcode = 'PT409';
  end if;
  return new;
end $$;

-- Every role: an observation names a step of its cook, and a failure mode only from that step's
-- technique, since debugging matches observations by that id and never by free text. Another
-- person's cook is left to the policies, so the answer tells nothing about it.
create function private.check_observation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  steps jsonb;
  technique text;
  technique_name text;
  modes text[];
begin
  if auth.uid() is not null and not private.owns_cook(new.cook_id) then
    return new;
  end if;
  select c.body -> 'steps' into steps from public.cooks c where c.id = new.cook_id;
  if jsonb_typeof(steps) is distinct from 'array' or new.step < 1 then
    return new;
  end if;
  if new.step > jsonb_array_length(steps) then
    raise exception 'The cook has % steps, not %.', jsonb_array_length(steps), new.step using errcode = 'PT400';
  end if;
  if new.failure_mode_id is null then
    return new;
  end if;
  technique := steps -> (new.step - 1) ->> 'technique';
  select t.name, array(select m ->> 'id' from jsonb_array_elements(t.failure_modes) m)
    into technique_name, modes from public.techniques t where t.id = technique;
  if not coalesce(new.failure_mode_id = any (modes), false) then
    raise exception 'Step %''s technique, %, has no failure mode ''%''. %', new.step, coalesce(technique_name, technique),
      new.failure_mode_id,
      case when coalesce(cardinality(modes), 0) = 0 then 'It has none.' else 'It has: ' || array_to_string(modes, ', ') || '.' end
      using errcode = 'PT400';
  end if;
  return new;
end $$;

-- Whether the signed-in user owns the cook. The policies ask this here, since no API role reads
-- cooks.user_id.
create function private.owns_cook(cook uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.cooks c where c.id = cook and c.user_id = (select auth.uid()))
$$;

revoke all on function private.stamp_cook_handle(), private.check_report(), private.check_cook_version(),
  private.check_cook_retry(), private.keep_cook_flow(), private.check_attachment_ids(), private.check_observation(),
  private.owns_cook(uuid) from public, anon, authenticated;
grant execute on function private.owns_cook(uuid) to authenticated;

create trigger stamp_handle before insert on public.cooks
  for each row execute function private.stamp_cook_handle();
create trigger check_cook before insert on public.reports
  for each row execute function private.check_report();
create trigger check_version before insert on public.cooks
  for each row execute function private.check_cook_version();
create trigger check_retry before insert or update of retry_of on public.cooks
  for each row execute function private.check_cook_retry();
create trigger keep_flow before update on public.cooks
  for each row execute function private.keep_cook_flow();
create trigger check_attachments before insert or update of attachment_ids on public.cooks
  for each row execute function private.check_attachment_ids();
create trigger check_attachments before insert or update of attachment_ids on public.observations
  for each row execute function private.check_attachment_ids();
create trigger check_observation before insert or update of step, failure_mode_id on public.observations
  for each row execute function private.check_observation();
create trigger check_attachments before insert or update of attachment_ids on public.recipes
  for each row execute function private.check_attachment_ids();
create trigger check_attachments before insert or update of attachment_ids on public.techniques
  for each row execute function private.check_attachment_ids();
create trigger check_attachments before insert or update of attachment_ids on public.equipment
  for each row execute function private.check_attachment_ids();
create trigger touch before update on public.kitchens
  for each row execute function private.touch();
create trigger touch before update on public.cooks
  for each row execute function private.touch();
create trigger enforce_write_limit before insert on public.cooks
  for each row execute function private.enforce_write_limit('cook');
create trigger enforce_write_limit before insert on public.observations
  for each row execute function private.enforce_write_limit('observation');
create trigger enforce_write_limit before insert on public.attachments
  for each row execute function private.enforce_write_limit('attachment');
-- A signed-in reporter counts against their own pool; the web form, without an account, against
-- one pool for everyone (0007).
create trigger enforce_write_limit before insert on public.reports
  for each row execute function private.enforce_write_limit('report');

alter table public.kitchens enable row level security;
alter table public.cooks enable row level security;
alter table public.observations enable row level security;
alter table public.attachments enable row level security;
alter table public.reports enable row level security;

grant select, delete, insert (equipment_ids, pantry, avoided_technique_ids),
  update (equipment_ids, pantry, avoided_technique_ids) on public.kitchens to authenticated;
-- No API role reads the account behind a cook or a file, nor the earlier cook a retry names (always
-- the same person's), so a person's cooks do not link across handle changes.
grant select on public.observations to anon, authenticated;
grant select (id, handle, recipe_id, version, servings, body, current_step, status, rating, notes, hidden,
  attachment_ids, created_at, updated_at, search) on public.cooks to anon, authenticated;
grant select (id, status, content_type, bytes, storage_key, created_at) on public.attachments to anon, authenticated;
-- TRUNCATE skips row triggers, so no API role may run it.
revoke truncate on public.kitchens, public.cooks, public.observations, public.attachments, public.reports
  from anon, authenticated, service_role;
-- The Worker starts a cook and marks its steps through the service key, with the resolved body it
-- checked for safety, so no cook's token writes a body or a step: a body of one's own could serve
-- raw chicken to everyone once the cook is done. The cook's own words and status are theirs.
grant delete, update (status, rating, notes, attachment_ids) on public.cooks to authenticated;
grant insert (cook_id, id, step, answer, actual, failure_mode_id, note, attachment_ids)
  on public.observations to authenticated;
grant delete, insert (content_type) on public.attachments to authenticated;
grant insert (cook_id, reason) on public.reports to authenticated;

create policy "own kitchen" on public.kitchens for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy "own or public" on public.cooks for select to anon, authenticated
  using (user_id = (select auth.uid()) or (status = 'done' and not hidden));
create policy "own cooks: edit" on public.cooks for update to authenticated
  using (user_id = (select auth.uid()) and not hidden) with check (user_id = (select auth.uid()));
create policy "own cooks: delete" on public.cooks for delete to authenticated
  using (user_id = (select auth.uid()));

-- An observation is as readable as its cook, and is written only while its cook is cooking or done,
-- and not hidden.
create policy "with its cook" on public.observations for select to anon, authenticated
  using (exists (select 1 from public.cooks c where c.id = cook_id));
create policy "own cooks: record" on public.observations for insert to authenticated
  with check (private.owns_cook(cook_id) and exists (
    select 1 from public.cooks c
    where c.id = cook_id and c.status in ('cooking', 'done') and not c.hidden));

-- How many observations of a recipe's done, public cooks name each failure mode at each step. It
-- runs as its caller, so it counts only rows the caller's role reads; grouping in the database keeps
-- PostgREST's row cap from cutting a count short.
create function public.observed_failure_modes(recipe text)
returns table (step integer, failure_mode_id text, observed integer)
language sql stable security invoker set search_path = ''
as $$
  select o.step, o.failure_mode_id, count(*)::integer
  from public.observations o
  join public.cooks c on c.id = o.cook_id
  where c.recipe_id = recipe and c.status = 'done' and not c.hidden and o.failure_mode_id is not null
  group by o.step, o.failure_mode_id
$$;
revoke execute on function public.observed_failure_modes(text) from public;
grant execute on function public.observed_failure_modes(text) to anon, authenticated;

-- A file is readable by its owner, and by anyone who can read an entity that lists it.
create policy "own or linked" on public.attachments for select to anon, authenticated
  using (user_id = (select auth.uid())
    or exists (select 1 from public.cooks c where c.attachment_ids @> array[attachments.id])
    or exists (select 1 from public.observations o where o.attachment_ids @> array[attachments.id])
    or exists (select 1 from public.recipes r where r.attachment_ids @> array[attachments.id])
    or exists (select 1 from public.techniques t where t.attachment_ids @> array[attachments.id])
    or exists (select 1 from public.equipment e where e.attachment_ids @> array[attachments.id]));
create policy "own files: create" on public.attachments for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "own files: delete" on public.attachments for delete to authenticated
  using (user_id = (select auth.uid()));

create policy "anyone signed in reports" on public.reports for insert to authenticated with check (true);

create policy "live session only" on public.kitchens as restrictive
  for all to authenticated using ((select private.session_live())) with check ((select private.session_live()));
create policy "live session only: edit" on public.cooks as restrictive
  for update to authenticated using ((select private.session_live()));
create policy "live session only: delete" on public.cooks as restrictive
  for delete to authenticated using ((select private.session_live()));
create policy "live session only: create" on public.observations as restrictive
  for insert to authenticated with check ((select private.session_live()));
create policy "live session only: create" on public.attachments as restrictive
  for insert to authenticated with check ((select private.session_live()));
create policy "live session only: delete" on public.attachments as restrictive
  for delete to authenticated using ((select private.session_live()));
create policy "live session only: create" on public.reports as restrictive
  for insert to authenticated with check ((select private.session_live()));

-- The hourly cron (src/index.ts): it keeps the project awake, prunes the wrong-code counter, removes
-- attachments not uploaded after an hour (pending, or a confirm that died), and names the stored files to remove: every upload older
-- than an hour (a confirmed one was copied to files/<id>; a late one is never read), and every file
-- that no attachment names. The Worker deletes those through Storage, up to max_files a run.
drop function public.upkeep();
create function public.upkeep(max_files integer)
returns table (key text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if max_files is null or max_files < 1 then
    raise exception 'max_files must be at least 1.' using errcode = '22023';
  end if;

  -- Rows older than the counter's 15-minute window count for nothing. At most 50,000 a run.
  delete from public.signin_failures
  where ctid in (select f.ctid from public.signin_failures f where f.at < now() - interval '15 minutes' limit 50000);

  delete from public.attachments where status <> 'uploaded' and created_at < now() - interval '1 hour';

  return query
    select o.name from storage.objects o
    where o.bucket_id = 'attachments'
      and ((o.name like 'uploads/%' and o.created_at < now() - interval '1 hour')
        or (o.name like 'files/%' and not exists (select 1 from public.attachments a where 'files/' || a.id = o.name)))
    order by o.created_at
    limit max_files;
end $$;
revoke all on function public.upkeep(integer) from public, anon, authenticated;
grant execute on function public.upkeep(integer) to service_role;

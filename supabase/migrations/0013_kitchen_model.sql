-- PostgREST applies the impersonated role's statement_timeout, so a list query from the API stops
-- at 2 seconds with error 57014, which the Worker answers as 422 filter-too-slow.
alter role anon set statement_timeout = '2s';
alter role authenticated set statement_timeout = '2s';
notify pgrst, 'reload config';

-- The catalog. Anyone reads every row: a draft is visible to whoever has its id, and the lists add
-- status=published themselves. An author creates and edits their own rows while they are drafts, and
-- the server names them draft-<uuid>, so no author takes a name in the shared namespace. The owner
-- publishes through private.publish_version, publish_technique and publish_equipment, which take the
-- hash of the content the owner reviewed and the slug that replaces the draft id. A published recipe
-- version never changes.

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
  id text primary key default 'draft-' || gen_random_uuid() check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  capability_ids text[] not null default '{}' check (cardinality(capability_ids) <= 50),
  attachment_ids uuid[] not null default '{}' check (cardinality(attachment_ids) <= 50),
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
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

create table public.techniques (
  id text primary key default 'draft-' || gen_random_uuid() check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 200),
  principle text not null check (char_length(principle) between 1 and 4000),
  parameters jsonb not null default '{}' check (jsonb_typeof(parameters) = 'object'),
  needs text[] not null default '{}' check (cardinality(needs) <= 50),
  failure_modes jsonb not null default '[]' check (jsonb_typeof(failure_modes) = 'array'),
  symptoms text[] generated always as (private.failure_symptoms(failure_modes)) stored,
  grade_hints jsonb not null default '{}' check (jsonb_typeof(grade_hints) = 'object'),
  attachment_ids uuid[] not null default '{}' check (cardinality(attachment_ids) <= 50),
  status text not null default 'draft' check (status in ('draft', 'published', 'rejected')),
  author_id uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint techniques_size check (pg_column_size(techniques.*) <= 65536)
);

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

revoke all on function private.failure_symptoms(jsonb), private.recipe_body_problem(jsonb),
  private.recipe_ingredient_tags(jsonb), private.recipe_technique_ids(jsonb),
  private.recipe_equipment_ids(jsonb), private.recipe_search(jsonb), private.check_recipe_body(),
  private.keep_published_version(), private.publish_only_through_functions(), private.publish_recipe()
  from public, anon, authenticated;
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
grant insert (name, principle, parameters, needs, failure_modes, grade_hints, attachment_ids),
  update (name, principle, parameters, needs, failure_modes, grade_hints, attachment_ids)
  on public.techniques to authenticated;
grant insert (title, attachment_ids), update (title, attachment_ids) on public.recipes to authenticated;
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

-- Publishing. The owner reviews a draft, takes the SHA-256 of its content and picks its slug; the
-- function refuses the draft if the content changed since, so a draft is published exactly as it was
-- read. The content hashed is the jsonb text of:
-- - a recipe version: {title, attachment_ids} of its recipe and {body};
-- - a technique: {name, principle, parameters, needs, failure_modes, grade_hints, attachment_ids};
-- - equipment: {name, capability_ids, attachment_ids}.
-- A draft id is renamed to the slug (foreign keys follow); a published recipe keeps its id.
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
  if slug is null or slug !~ '^[a-z0-9][a-z0-9-]{1,62}$' or slug like 'draft-%' then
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
begin
  select * into recipe from public.recipes r where r.id = publish_version.recipe_id for update;
  select * into draft from public.recipe_versions v
    where v.recipe_id = publish_version.recipe_id and v.version = publish_version.version for update;
  if draft.status is distinct from 'draft' then
    raise exception 'No draft version % of %.', version, recipe_id using errcode = 'PT404';
  end if;
  perform private.check_review(
    jsonb_build_object('title', recipe.title, 'attachment_ids', recipe.attachment_ids, 'body', draft.body),
    expected_sha256);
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
  perform private.check_review(jsonb_build_object('name', draft.name, 'principle', draft.principle,
    'parameters', draft.parameters, 'needs', draft.needs, 'failure_modes', draft.failure_modes,
    'grade_hints', draft.grade_hints, 'attachment_ids', draft.attachment_ids), expected_sha256);
  perform private.check_slug('public.techniques', slug);
  update public.techniques t set id = slug, status = 'published' where t.id = draft.id;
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
  perform private.check_review(jsonb_build_object('name', draft.name, 'capability_ids', draft.capability_ids,
    'attachment_ids', draft.attachment_ids), expected_sha256);
  perform private.check_slug('public.equipment', slug);
  update public.equipment e set id = slug, status = 'published' where e.id = draft.id;
  return slug;
end $$;

revoke all on function private.content_sha256(jsonb), private.check_review(jsonb, text),
  private.check_slug(regclass, text), private.publish_version(text, integer, text, text),
  private.publish_technique(text, text, text), private.publish_equipment(text, text, text)
  from public, anon, authenticated;
grant usage on schema private to service_role;
grant execute on function private.content_sha256(jsonb), private.publish_version(text, integer, text, text),
  private.publish_technique(text, text, text), private.publish_equipment(text, text, text) to service_role;

-- Drafts count against the author: every new row and every edit of a recipe, a version, a technique
-- or a piece of equipment, 10 a day per account (one "draft" pool).
insert into private.settings (key, value) values ('limit_draft_per_day', '10') on conflict (key) do nothing;

alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('cook_log', 'cook_session', 'report', 'suggestion', 'photo', 'log_edit', 'handle', 'draft'));

-- 0007's refusal, with drafts in the daily pools of the account's own.
-- Why one more write of this kind by this cook (none for a report) is refused, or nulls when it is not.
-- PT503 is a pool for everyone; PT429 is the cook's own.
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
  if write_kind = 'report' then
    if (select count(*) from private.write_ledger l where l.kind = 'report' and l.at >= private.since_midnight())
       >= private.setting('limit_reports_per_day') then
      code := 'PT503';
      message := breather;
    end if;
    return;
  end if;

  if write_kind in ('log_edit', 'handle', 'draft') then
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
      case write_kind when 'cook_session' then 'started' else 'sent' end,
      sent || ' ' || case write_kind when 'cook_log' then 'cook log' when 'cook_session' then 'cook' else 'suggestion' end
        || case when sent = 1 then '' else 's' end,
      minutes, case when minutes = 1 then 'minute' else 'minutes' end);
  end if;
end $$;


-- 0012's trigger function: a draft counts against the signed-in author, as edits count against the
-- cook who makes them. The owner's changes and the library (the service role, migrations) count not.
create or replace function private.enforce_write_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  write_kind text := tg_argv[0];
  cook uuid := case write_kind when 'draft' then auth.uid() else (to_jsonb(new) ->> 'user_id')::uuid end;
  refusal record;
begin
  if write_kind in ('log_edit', 'handle', 'draft') and (auth.uid() is null or cook is distinct from auth.uid()) then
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
create trigger enforce_draft_limit before insert or update of name, principle, parameters, needs, failure_modes,
  grade_hints, attachment_ids on public.techniques
  for each row execute function private.enforce_write_limit('draft');
create trigger enforce_draft_limit before insert or update of name, capability_ids, attachment_ids on public.equipment
  for each row execute function private.enforce_write_limit('draft');

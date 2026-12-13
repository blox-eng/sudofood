-- Open Food Facts codes as links (#12). A link is a row of its own; a holder keeps the row's id in a
-- list, as recipes keep attachment_ids. sudo.food stores the code and never a product's data: names,
-- pictures and nutrition stay at Open Food Facts.
create table public.links (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source = 'openfoodfacts'),
  code_kind text not null check (code_kind in ('category', 'label', 'product')),
  code text not null,
  created_at timestamptz not null default now(),
  unique (source, code_kind, code),
  check (case when code_kind = 'product' then code ~ '^[0-9]{8,14}$'
              else code ~ '^[a-z]{2}:[a-z0-9]+(-[a-z0-9]+)*$' end)
);

-- A link names a code and no cook, so anyone may read it. Only the Worker makes one.
alter table public.links enable row level security;
create policy "anyone reads links" on public.links for select to anon, authenticated using (true);
revoke all on public.links from anon, authenticated;
grant select on public.links to anon, authenticated;
revoke truncate on public.links from service_role;

-- A new link is a row no role deletes, so each cook makes few: limit_link_per_day new rows a day, and
-- everyone together limit_links_per_day, counted in the write ledger as drafts and cooks are.
insert into private.settings (key, value) values ('limit_link_per_day', '200'), ('limit_links_per_day', '5000')
on conflict (key) do nothing;
-- 0022's kinds, and links.
alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('report', 'handle', 'draft', 'cook', 'observation', 'attachment', 'download', 'link'));

-- The ids of codes, in the order given, made the first time a code is seen. A code of digits is a
-- product whatever kind was asked, so a barcode never becomes a category. cook is whom a new row
-- counts against; the Worker always names one, and only a migration's seed names none.
create function public.link_ids_for(codes text[], code_kind text, cook uuid default null)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  ids uuid[] := '{}';
  wanted text;
  kind text;
  found uuid;
  made boolean;
  per_cook integer := private.setting('limit_link_per_day');
  everyone integer := private.setting('limit_links_per_day');
begin
  if cook is not null then
    perform pg_advisory_xact_lock(hashtext('write_limit:' || cook::text));
  end if;
  foreach wanted in array codes loop
    kind := case when wanted ~ '^[0-9]+$' then 'product' else link_ids_for.code_kind end;
    select l.id into found from public.links l
      where l.source = 'openfoodfacts' and l.code_kind = kind and l.code = wanted;
    if found is null then
      if cook is not null then
        if (select count(*) from private.write_ledger w where w.kind = 'link' and w.at >= private.since_midnight()) >= everyone then
          raise exception 'sudo.food is taking a breather. Try again tomorrow.' using errcode = 'PT503';
        end if;
        if (select count(*) from private.write_ledger w
            where w.user_id = cook and w.kind = 'link' and w.at >= private.since_midnight()) >= per_cook then
          raise exception 'You''ve added % new Open Food Facts codes today. Try again tomorrow.', per_cook using errcode = 'PT429';
        end if;
      end if;
      insert into public.links (source, code_kind, code) values ('openfoodfacts', kind, wanted)
        on conflict (source, code_kind, code) do nothing
        returning id into found;
      made := found is not null;
      if not made then
        select l.id into found from public.links l
          where l.source = 'openfoodfacts' and l.code_kind = kind and l.code = wanted;
      elsif cook is not null then
        insert into private.write_ledger (user_id, kind, at) values (cook, 'link', now());
      end if;
    end if;
    ids := ids || found;
  end loop;
  return ids;
end $$;
revoke all on function public.link_ids_for(text[], text, uuid) from public, anon, authenticated;
grant execute on function public.link_ids_for(text[], text, uuid) to service_role;

-- A kind's own links, and per grade the links of the label that shows it.
alter table public.ingredients
  add column link_ids uuid[] not null default '{}',
  add column grade_link_ids jsonb not null default '{}' check (jsonb_typeof(grade_link_ids) = 'object');
create index ingredients_link_ids_idx on public.ingredients using gin (link_ids);

-- Each code answered products at world.openfoodfacts.org on 2026-12-12. Left out: the label
-- en:frozen (no products); squid uses en:squid, as en:squids did not answer that day.
update public.ingredients i set link_ids = public.link_ids_for(array[s.code], 'category')
from (values ('egg', 'en:eggs'), ('beef', 'en:beef'), ('pork', 'en:pork'), ('lamb', 'en:lamb-meat'),
  ('salmon', 'en:salmons'), ('squid', 'en:squid'), ('parmigiano', 'en:parmigiano-reggiano'),
  ('potato', 'en:potatoes')) s(id, code)
where i.id = s.id;

update public.ingredients i set grade_link_ids = s.grades
from (values
  ('egg', jsonb_build_object('free-range', to_jsonb(public.link_ids_for(array['en:free-range'], 'label')),
    'pasture-raised', to_jsonb(public.link_ids_for(array['en:pasture-raised'], 'label')))),
  ('pork', jsonb_build_object('free-range', to_jsonb(public.link_ids_for(array['en:free-range'], 'label'))))
) s(id, grades)
where i.id = s.id;

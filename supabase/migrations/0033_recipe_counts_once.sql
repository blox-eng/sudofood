-- A new recipe is one draft of the account's 10 a day, not two. create_recipe_draft (0013) writes
-- the recipe and its version 1 in one transaction, and both tables count drafts, so a cook was
-- stopped after 5 new recipes (2026-12-13). 0018's function, with the version of a recipe made in the
-- same transaction (its created_at is this transaction's now()) left uncounted. A version added to an
-- existing recipe still counts.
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
  if write_kind in ('handle', 'draft', 'observation') and (auth.uid() is null or cook is distinct from auth.uid()) then
    return new;
  end if;
  -- create_recipe_draft writes a recipe and its version 1 together: one draft, counted on the recipe.
  -- Nested: PL/pgSQL reads new.recipe_id even when the first test is false, and recipes has none.
  if write_kind = 'draft' and tg_op = 'INSERT' and tg_table_name = 'recipe_versions' then
    if exists (select 1 from public.recipes r
               where r.id = (to_jsonb(new) ->> 'recipe_id') and r.author_id = cook and r.created_at = now()) then
      return new;
    end if;
  end if;
  if write_kind = 'attachment' and cook is null then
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


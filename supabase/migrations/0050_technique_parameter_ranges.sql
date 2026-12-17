-- A technique parameter holds a known unit and a usual range: min and max are numbers, min at most max.
-- The API checks the same, so a direct write cannot get past it.
create function private.parameters_ok(parameters jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(parameters) = 'object' and not exists (
    select 1 from jsonb_each(parameters) p
    where (p.value ? 'unit' and (p.value -> 'unit') not in ('"°C"', '"min"', '"h"', '"%"', '"g"', '"ml"', '"bar"'))
      or (p.value ? 'min' and jsonb_typeof(p.value -> 'min') is distinct from 'number')
      or (p.value ? 'max' and jsonb_typeof(p.value -> 'max') is distinct from 'number')
      or case when jsonb_typeof(p.value -> 'min') = 'number' and jsonb_typeof(p.value -> 'max') = 'number'
           then (p.value ->> 'min')::numeric > (p.value ->> 'max')::numeric else false end
  )
$$;

revoke all on function private.parameters_ok(jsonb) from public, anon, authenticated;
grant execute on function private.parameters_ok(jsonb) to authenticated, service_role;

alter table public.techniques add constraint techniques_parameters check (private.parameters_ok(parameters));

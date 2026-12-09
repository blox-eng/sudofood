-- An observation's actual holds what the cook measured, by name: numbers only, at most 20, as the API
-- takes them (0013 checked only that it is an object under 4 KB). A cook's own token wrote text there,
-- which list_observations then served against its own schema.
alter table public.observations drop constraint observations_actual_check;
alter table public.observations add constraint observations_actual_check check (
  jsonb_typeof(actual) = 'object'
  and pg_column_size(actual) <= 4096
  and not jsonb_path_exists(actual, '$.* ? (@.type() != "number")')
  and jsonb_array_length(jsonb_path_query_array(actual, '$.keyvalue()')) <= 20
);

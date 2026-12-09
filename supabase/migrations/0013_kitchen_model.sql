-- PostgREST applies the impersonated role's statement_timeout, so a list query from the API stops
-- at 2 seconds with error 57014, which the Worker answers as 422 filter-too-slow.
alter role anon set statement_timeout = '2s';
alter role authenticated set statement_timeout = '2s';
notify pgrst, 'reload config';

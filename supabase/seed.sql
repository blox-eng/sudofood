-- Local settings. Each hosted project sets its own (see the go-live runbook).
insert into private.settings (key, value) values ('mcp_resource', 'http://localhost:8787/mcp')
  on conflict (key) do update set value = excluded.value;
-- Local limits (hosted projects keep migration 0007's). The test suite writes as one cook dozens of
-- times an hour and hundreds of rows a day; tests/limits.test.ts reads these values and goes one past.
insert into private.settings (key, value) values
  ('limit_cook_log_per_hour', '50'),
  ('limit_cook_session_per_hour', '50'),
  ('limit_suggestion_per_hour', '50'),
  ('limit_account_writes_per_day', '80'),
  ('limit_photo_per_day', '20'),
  ('limit_log_edit_per_day', '1000'),
  ('limit_handle_per_day', '50'),
  ('limit_reports_per_day', '1000000'),
  ('limit_public_writes_per_day', '1000000')
on conflict (key) do update set value = excluded.value;

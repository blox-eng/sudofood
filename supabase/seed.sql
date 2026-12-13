-- Local settings. Each hosted project sets its own (see the go-live runbook).
insert into private.settings (key, value) values ('mcp_resource', 'http://localhost:8787/mcp')
  on conflict (key) do update set value = excluded.value;
-- Local limits (hosted projects keep their migrations'), high enough for the test suite's writes, run
-- after run on one day; tests/signin.test.ts reads limit_handle_per_day and goes one past.
insert into private.settings (key, value) values
  ('limit_handle_per_day', '50'),
  ('limit_reports_per_day', '1000000'),
  ('limit_cooks_per_day', '1000000'),
  ('limit_observations_per_day', '1000000'),
  ('limit_attachments_per_day', '1000000'),
  ('limit_drafts_per_day', '1000000'),
  ('limit_links_per_day', '1000000'),
  ('limit_signed_in_reports_per_day', '1000000'),
  ('limit_download_bytes_per_day', '1000000000'),
  ('limit_account_download_bytes_per_day', '1000000000')
on conflict (key) do update set value = excluded.value;

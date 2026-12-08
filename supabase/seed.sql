-- Local settings. Each hosted project sets its own (see the go-live runbook).
insert into private.settings (key, value) values ('mcp_resource', 'http://localhost:8787/mcp')
  on conflict (key) do update set value = excluded.value;

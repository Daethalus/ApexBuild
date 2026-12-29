-- Writes everything the importer (import.ts) needs from ApexAgent's Postgres to
-- standard output, as one consistent snapshot. It changes nothing:
--
--   psql -U apex -d apex -q -v ON_ERROR_STOP=1 -f export.sql | gzip > export.gz
--
-- One line per row: the table, a tab, the row as JSON. Types are SQLite's
-- already: times are milliseconds, booleans 0 and 1, JSON is its text.
begin isolation level repeatable read read only;

-- What there is, also in tables that aren't exported, so the importer can tell
-- that it knows all of it.
copy (
  select '_columns', json_build_object('table', c.table_name, 'columns', json_agg(c.column_name order by c.ordinal_position))
  from information_schema.columns c
  join information_schema.tables t using (table_schema, table_name)
  where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
  group by c.table_name
) to stdout;

select format(
  'copy (select ''_count'', json_build_object(''table'', %L::text, ''rows'', count(*)) from public.%I) to stdout',
  table_name, table_name)
from information_schema.tables
where table_schema = 'public' and table_type = 'BASE TABLE'
order by table_name
\gexec

-- Parents before the rows that refer to them.
with exported (name, position) as (
  select * from unnest(array[
    'users', 'organizations', 'organization_members', 'workspaces', 'workspace_members', 'oauth_accounts', 'auth_sessions',
    'api_keys', 'mcp_oauth_clients', 'mcp_oauth_grants', 'mcp_oauth_tokens', 'registration_invites', 'github_app',
    'git_credentials', 'github_installations', 'account_model_secrets', 'workspace_environment_variables', 'connectors',
    'repositories', 'repository_access', 'agents', 'director_agents', 'knowledge_articles', 'task_labels', 'tasks',
    'task_activity', 'sessions', 'runs', 'messages', 'queued_messages', 'files', 'run_transcripts', 'run_tool_calls',
    'run_issues', 'session_repositories', 'subagents', 'tool_confirmations', 'connector_sessions', 'inbox_items',
    'escalations', 'escalation_runs', 'workflows', 'workflow_runs', 'workflow_run_nodes', 'workflow_run_logs',
    'model_discoveries', 'runtime_models'
  ]) with ordinality
),
fields as (
  select e.name, e.position, string_agg(
    case
      -- Of a run's history only the messages' ids and roles are read once it has
      -- ended (`resumeForRun`). It repeats the whole conversation in every run.
      when e.name = 'runs' and c.column_name = 'assignment' then
        $f$jsonb_set(t.assignment, '{history}', coalesce((
             select jsonb_agg(jsonb_build_object('id', m.value->'id', 'role', m.value->'role', 'versions', '[]'::jsonb) order by m.ordinality)
             from jsonb_array_elements(t.assignment->'history') with ordinality m
           ), '[]'::jsonb))::text as assignment$f$
      when c.data_type = 'timestamp with time zone' then
        format('floor(extract(epoch from t.%1$I) * 1000)::bigint as %1$I', c.column_name)
      when c.data_type = 'boolean' then format('t.%1$I::int as %1$I', c.column_name)
      when c.data_type = 'ARRAY' then format('to_json(t.%1$I)::text as %1$I', c.column_name)
      when c.data_type in ('jsonb', 'uuid', 'USER-DEFINED') then format('t.%1$I::text as %1$I', c.column_name)
      else format('t.%I', c.column_name)
    end, ', ' order by c.ordinal_position) as list
  from exported e
  join information_schema.columns c on c.table_schema = 'public' and c.table_name = e.name
  -- The full-text index is made anew.
  where c.data_type <> 'tsvector'
  group by e.name, e.position
)
select format('copy (select %L, row_to_json(r) from (select %s from public.%I t %s) r) to stdout', name,
  list || case name
    -- What the run's agent last reported, from the event log, which isn't exported.
    when 'runs' then ', (select (e.event #> ''{agent,manager}'')::text from public.session_events e
      where e.session_id = t.session_id and e.run_id = t.id and e.event->>''type'' = ''agent-updated''
      order by e.seq desc limit 1) as _agent'
    -- When the message was added to the conversation, and when its run was queued and ended.
    when 'messages' then ', (select floor(extract(epoch from e.at) * 1000)::bigint from public.session_events e
      where e.session_id = t.session_id and e.seq = t.position) as _added_at,
      floor(extract(epoch from q.created_at) * 1000)::bigint as _queued_at,
      floor(extract(epoch from q.finished_at) * 1000)::bigint as _finished_at'
    else ''
  end,
  name,
  case name
    when 'messages' then 'left join public.runs q on q.id = t.run_id order by t.session_id, t.position'
    -- A session before the ones it started.
    when 'sessions' then 'order by t.parent_session_id is not null, t.created_at'
    when 'runs' then 'order by t.created_at'
    else ''
  end)
from fields
order by position
\gexec

-- Nothing after it was cut off.
copy (select '_end', '{}'::json) to stdout;

rollback;

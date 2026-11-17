-- 0004_agent (agent-mcp wave): agent runs and personal API keys.
-- Applied by server/migrate.ts (once, in a transaction). Never edit after it ships: add 000N_*.sql.

-- One row per request to the cut's agent (POST /api/cuts/:id/agent/runs, or MCP cut_ask_agent).
-- At most one run per cut is 'running' (partial unique index below); the rest wait 'queued'.
create table if not exists agent_runs (
  id           uuid primary key default gen_random_uuid(),
  cut_id       uuid not null references cuts (id) on delete cascade,
  -- who asked (the agent acts with their role)
  by_email     text not null,
  by_name      text not null default '',
  by_picture   text,
  prompt       text not null,
  model        text not null default 'sonnet',
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  -- the asker could edit when they asked (else the run only had read-only tools)
  can_edit     boolean not null default false,
  -- 'app' (the Agent panel) or 'mcp' (cut_ask_agent)
  via          text not null default 'app',
  summary      text,
  error        text,
  -- timeline writes the run committed
  edits        integer not null default 0,
  steps        integer not null default 0,
  usage        jsonb,
  -- the timeline before the run's first write and after its last (orb-cut/1 JSON)
  pre_doc      jsonb,
  post_doc     jsonb,
  -- the model ops of each write, in order (shared/model `Op[][]`), for an exact revert
  edit_ops     jsonb,
  -- the conversation with the model (images and secrets left out)
  transcript   jsonb,
  -- the agent's message in the cut's chat (Y.Doc `chat`)
  chat_id      text,
  reverted_at  timestamptz,
  reverted_by  text,
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  heartbeat_at timestamptz,
  finished_at  timestamptz
);

create index if not exists agent_runs_cut_idx on agent_runs (cut_id, created_at desc);
create index if not exists agent_runs_open_idx on agent_runs (cut_id, created_at) where status in ('queued', 'running');
create unique index if not exists agent_runs_one_running on agent_runs (cut_id) where status = 'running';

-- Personal API keys (`ocl_…`): sha256 of the secret and its visible prefix only.
create table if not exists api_keys (
  id           uuid primary key default gen_random_uuid(),
  owner_email  text not null,
  name         text not null,
  -- hex sha256 of the full secret
  key_hash     text not null unique,
  -- the first characters of the secret ("ocl_3fa9k2Lm"), for recognising it and finding the row
  prefix       text not null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

create index if not exists api_keys_owner_idx on api_keys (owner_email, created_at desc);
create index if not exists api_keys_prefix_idx on api_keys (prefix);

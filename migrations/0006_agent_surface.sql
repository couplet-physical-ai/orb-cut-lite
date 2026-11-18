-- 0006_agent_surface: the agent-first MCP + CLI (server/capabilities/**, server/transfer.ts).
-- Applied by server/migrate.ts inside its one transaction (pooler-safe: plain DDL, no session
-- state, no CONCURRENTLY). Never edit after it ships: add 000N_*.sql.

-- One row per timeline write made through MCP or the CLI (cut_edit, cut_doc_put, cut_undo,
-- version_restore, media_delete with force): the model ops it wrote (`diffDocs(before, after)`),
-- so `cut_undo` can revert exactly that batch field by field, keeping later edits by others.
-- An undo is a batch too (`undoes` names the batch it reverted), so undoing it is a redo.
create table if not exists edit_batches (
  id           uuid primary key default gen_random_uuid(),
  cut_id       uuid not null references cuts (id) on delete cascade,
  by_email     text not null,
  by_name      text not null default '',
  via          text not null default 'mcp' check (via in ('mcp', 'cli')),
  capability   text not null check (capability in ('cut_edit', 'cut_doc_put', 'cut_undo', 'version_restore', 'media_delete')),
  summary      text not null default '',
  -- shared/model/ops.ts Op[]: what the write changed (diffDocs of the live doc before and after)
  ops          jsonb not null,
  -- the activity-log entry of the write (cut_activity joins on it)
  log_id       text,
  -- an undo: the batch it reverted
  undoes       uuid references edit_batches (id) on delete set null,
  undone_at    timestamptz,
  undone_by    text,
  -- the undo batch that reverted this one
  undone_batch uuid references edit_batches (id) on delete set null,
  created_at   timestamptz not null default now()
);
create index if not exists edit_batches_cut_created on edit_batches (cut_id, created_at desc);
create index if not exists edit_batches_log on edit_batches (cut_id, log_id);

-- Persistent idempotency keys (`idempotency_key` on every non-read capability that creates or
-- changes something): scope = caller + capability (+ cut). `running` while the first call works;
-- `done` with the result to answer a retry; rows older than 24 h are deleted.
create table if not exists idempotency_keys (
  scope      text not null,
  key        text not null,
  args_hash  text not null,
  state      text not null default 'running' check (state in ('running', 'done')),
  result     jsonb,
  created_at timestamptz not null default now(),
  primary key (scope, key)
);
create index if not exists idempotency_keys_created on idempotency_keys (created_at);

-- Server secrets shared by every process through the database (no manifest secret): `transfer`
-- signs the transfer URLs (server/transfer.ts). Created on first use with a random 32-byte key
-- (insert ... on conflict do nothing); rotating = a new row with a new kid (old URLs die).
create table if not exists app_secrets (
  name       text primary key,
  kid        integer not null default 1,
  secret     bytea not null,
  created_at timestamptz not null default now()
);

-- 0008_share_events: sharing changes in a cut's activity feed (cut_activity, `ocl activity`).
-- Who can open a cut is part of its history, but not of its timeline: these rows are merged into
-- the activity answer by time and never touch the Y.Doc log (whose entries summarize versions).
-- Applied by server/migrate.ts inside its one transaction (pooler-safe: plain DDL). Never edit
-- after it ships: add 000N_*.sql.
create table if not exists share_events (
  id         uuid primary key default gen_random_uuid(),
  cut_id     uuid not null references cuts (id) on delete cascade,
  by_email   text not null,
  by_name    text not null default '',
  summary    text not null,
  created_at timestamptz not null default now()
);
create index if not exists share_events_cut_created on share_events (cut_id, created_at desc);

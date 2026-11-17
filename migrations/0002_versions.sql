-- 0002_versions (collab): immutable snapshots of a cut's timeline.
-- Written by server/collab.ts (`snapshotCut`): automatically (at most every 60 s of editing, and
-- when the last editor leaves), by PUT /api/cuts/:id/doc (manual), restores and imports.
-- The newest 500 per cut are kept. Never edit after it ships: add 000N_*.sql.

create table if not exists cut_versions (
  cut_id     uuid not null references cuts (id) on delete cascade,
  n          integer not null check (n > 0),
  -- the orb-cut/1 timeline (shared/ydoc `ydocToCutDoc`)
  doc        jsonb not null,
  -- the main author of the changes since the previous version (null: unknown / system)
  by_email   text,
  by_name    text,
  -- the distinct activity-log summaries since the previous version, joined (truncated)
  summary    text not null default '',
  kind       text not null default 'auto' check (kind in ('auto', 'manual', 'restore', 'import')),
  -- id of the newest activity-log entry this version covers (where the next summary starts)
  log_id     text,
  created_at timestamptz not null default now(),
  primary key (cut_id, n)
);

-- 0003_media (media-render wave): uploaded media and their derived files, renders (exports).
-- Applied by server/migrate.ts (once, in a transaction). Never edit after it ships: add 000N_*.sql.
--
-- Jobs (media processing, renders) are rows: a worker claims one with FOR UPDATE SKIP LOCKED,
-- records itself in `owner` (host:pid:boot) and keeps `heartbeat_at` fresh while it runs. `store`
-- is the storage the bytes live in (fs:<dir> or s3:<endpoint>/<bucket>): a server only works on
-- rows of the storage it can read, so two servers on one database never take each other's jobs.

create table if not exists media (
  id               uuid primary key default gen_random_uuid(),
  cut_id           uuid not null references cuts (id) on delete cascade,
  name             text not null,
  kind             text not null check (kind in ('video', 'audio', 'image')),
  mime             text not null,
  -- bytes: declared at create, the real count once uploaded
  size             bigint not null default 0,
  sha256           text,
  status           text not null default 'uploading' check (status in ('uploading', 'processing', 'ready', 'failed')),
  error            text,
  proxy_status     text not null default 'none' check (proxy_status in ('none', 'queued', 'processing', 'ready', 'failed')),
  proxy_error      text,
  -- storage keys (null until made)
  original_key     text,
  proxy_key        text,
  poster_key       text,
  peaks_key        text,
  -- PeaksMeta without the url (null: no peaks yet, or silent media)
  peaks_meta       jsonb,
  -- probe results
  duration_frames  integer,
  fps              double precision,
  width            integer,
  height           integer,
  has_audio        boolean,
  duration_seconds double precision,
  codec            text,
  probe            jsonb,
  proxy_info       jsonb,
  created_by       text not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  -- the processing queue
  store            text not null default '',
  queued_at        timestamptz,
  owner            text,
  heartbeat_at     timestamptz,
  attempts         integer not null default 0
);

create index if not exists media_cut_idx on media (cut_id, lower(name));
-- dedupe: one live copy of a file per cut
create unique index if not exists media_cut_sha_idx on media (cut_id, sha256) where sha256 is not null and status in ('processing', 'ready');
create index if not exists media_queue_idx on media (store, queued_at) where status = 'processing' or proxy_status in ('queued', 'processing');

create table if not exists renders (
  id              uuid primary key default gen_random_uuid(),
  cut_id          uuid not null references cuts (id) on delete cascade,
  preset          text not null check (preset in ('preview', 'final')),
  status          text not null default 'queued' check (status in ('queued', 'rendering', 'uploading', 'ready', 'failed', 'cancelled')),
  -- RenderProgress
  progress        jsonb,
  chapter         text,
  start_frame     integer,
  end_frame       integer,
  -- the live doc snapshotted when the render was queued
  doc             jsonb not null,
  doc_version     integer,
  error           text,
  created_by      text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  started_at      timestamptz,
  finished_at     timestamptz,
  -- the output
  storage_key     text,
  manifest_key    text,
  manifest        jsonb,
  size            bigint,
  duration_frames integer,
  fps             double precision,
  width           integer,
  height          integer,
  -- the worker
  store           text not null default '',
  owner           text,
  pid             integer,
  heartbeat_at    timestamptz,
  attempts        integer not null default 0,
  cancel_requested boolean not null default false
);

create index if not exists renders_cut_idx on renders (cut_id, created_at desc);
create index if not exists renders_queue_idx on renders (store, created_at) where status in ('queued', 'rendering', 'uploading');

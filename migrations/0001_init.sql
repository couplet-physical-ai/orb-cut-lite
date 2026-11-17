-- 0001_init (foundation): people, cuts, membership, live Y.Doc state.
-- Applied by server/migrate.ts (once, in a transaction). Never edit after it ships: add 000N_*.sql.

create table if not exists users (
  email        text primary key,
  name         text not null default '',
  picture      text,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table if not exists cuts (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  description     text not null default '',
  owner_email     text not null,
  general_access  text not null default 'edit' check (general_access in ('edit', 'view', 'none')),
  -- cached from the live doc when it is stored (list cards)
  duration_frames integer,
  fps             double precision,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  archived_at     timestamptz
);

create index if not exists cuts_owner_idx on cuts (owner_email) where archived_at is null;
create index if not exists cuts_updated_idx on cuts (updated_at desc) where archived_at is null;

-- explicit access; the owner is cuts.owner_email (an 'owner' row is allowed for co-owners)
create table if not exists cut_members (
  cut_id   uuid not null references cuts (id) on delete cascade,
  email    text not null,
  role     text not null check (role in ('owner', 'editor', 'viewer')),
  added_by text,
  added_at timestamptz not null default now(),
  primary key (cut_id, email)
);

create index if not exists cut_members_email_idx on cut_members (email);

-- Hocuspocus documents (name 'cut:<uuid>'): the full Y.Doc state as one update
create table if not exists ydocs (
  name       text primary key,
  state      bytea not null,
  updated_at timestamptz not null default now()
);

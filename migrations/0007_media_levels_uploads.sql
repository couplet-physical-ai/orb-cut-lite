-- 0007_media_levels_uploads: measured loudness (FIXES item 5), upload placeholder expiry (item 15). Applied by server/migrate.ts inside its one
-- transaction (pooler-safe: plain DDL). Never edit after it ships: add 000N_*.sql.
--
-- {lufs, peak_db, mean_db} (numbers or null; shared/model/types.ts AudioLevels) measured by the
-- renderer's `levels` command: media with audio when processed (older media: in the background
-- after the server starts, server/media/levels.ts), renders on the finished MP4 (the mix).
-- null = not measured (yet) or no audio.
alter table media add column if not exists audio_levels jsonb;
alter table renders add column if not exists audio_levels jsonb;

-- media_upload placeholders (FIXES item 15): an `uploading` row declared through MCP / the CLI expires
-- at `upload_expires_at` (its upload URL's lifetime + 1 h, pushed on by a re-declare or bytes
-- arriving) when no bytes came; server/media/upload.ts `expirePlaceholders` removes it. null (the
-- browser's own uploads): never expires, as before.
alter table media add column if not exists upload_expires_at timestamptz;
create index if not exists media_upload_expiry_idx on media (upload_expires_at) where status = 'uploading' and upload_expires_at is not null;

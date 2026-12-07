-- 0010_render_master: the `master` export preset (renderer/README.md: full size and fps, x264 slow
-- CRF 15, a VBV cap of 20 Mbps at 1080p30 scaled by the square root of the pixel rate, AAC 320k), an
-- upload master for X / YouTube. renders.preset's check now allows it. Applied by server/migrate.ts
-- inside its one transaction (pooler-safe: plain DDL). Never edit after it ships: add 000N_*.sql.

alter table renders drop constraint if exists renders_preset_check;
alter table renders add constraint renders_preset_check check (preset in ('preview', 'final', 'master'));

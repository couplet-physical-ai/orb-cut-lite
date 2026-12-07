-- 0011_render_reuse: incremental export (renderer/README.md, "Incremental export"). The renderer
-- encodes the picture in chunks and keeps them in a per-cut chunk cache under WORK_DIR; a re-export
-- renders only the chunks a change touched. renders.reused_frames: how many of the export's frames
-- came from that cache instead of being rendered again (null: before 0011, or not finished). Applied by
-- server/migrate.ts inside its one transaction (pooler-safe: plain DDL). Never edit after it ships.

alter table renders add column if not exists reused_frames integer;

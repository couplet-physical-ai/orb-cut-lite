-- Applied by server/migrate.ts (once, in a transaction). Never edit after it ships: add 000N_*.sql.
--
-- Where a person's display name and photo came from (server/people.ts, server/auth.ts touchUser):
--   'claim'  a verified Google ID-token claim: never replaced by the directory
--   'bingo'  the Bingo people directory (refreshed while the person keeps signing in)
--   'email'  derived from the email address (nameFromEmail), a placeholder
-- NULL on rows written before this migration: a non-empty, non-email-derived legacy name is
-- treated like a claim (only claims could write one).

alter table users add column if not exists name_source text check (name_source in ('claim', 'bingo', 'email'));
alter table users add column if not exists picture_source text check (picture_source in ('claim', 'bingo'));

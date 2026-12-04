-- The address of the site as a second project identity (2026-12-01).
--
-- project_key is normalize(project_name)|normalize(city), and outlets disagree
-- on a project's name: one Miami tower came in as "419 NE 19th Street", as
-- "Hazelton Tower" and as a hand-loaded row with no project name; MAISON 171
-- came in under four spellings. The keys never matched, so every article landed
-- as a new row and the verdict on one did not reach the others.
--
--   address_key   the street address of the site, normalized: "419 ne 19 st".
--                 No city in it — two rows with the same address are the same
--                 project when they are in the same place or share a developer
--                 (lib/discoveries/project-key.ts: sameProject). NULL when the
--                 article gives no street number.
--
-- Existing rows are filled by POST /api/discoveries/backfill
-- { "mode": "address_keys" } (no Claude: it reads the stored name, title and
-- summary).
--
-- Idempotent — safe to re-run.

alter table discoveries add column if not exists address_key text;

create index if not exists idx_discoveries_address_key on discoveries(address_key) where address_key is not null;

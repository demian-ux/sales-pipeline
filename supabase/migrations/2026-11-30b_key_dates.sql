-- Dates and the missing signal types (2026-11-30, phase 3).
--
-- What makes a signal worth a mail is a public date on which the recipient has
-- to show something. The analyzers now extract it:
--   key_date           the next public date on which a party named in the
--                      article has to present, submit, be heard, or launch.
--                      NULL when the article gives none — never inferred, never
--                      the publication date.
--   key_date_kind      hearing | approval | bid_due | presentation |
--                      sales_launch | opening | delivery | other
--   key_date_evidence  the sentence the date came from
--   approval_stage     for signal_type = 'approval_filing':
--                      first_hearing | deferred | approved | unknown.
--                      Stored, NOT scored (an assumption still under test).
--
-- signal_type is free text, so the four new values (commission_won,
-- competition_shortlist, sales_team_change, board_deferral) need no DDL.
--
-- Idempotent — safe to re-run.

alter table discoveries add column if not exists key_date          date;
alter table discoveries add column if not exists key_date_kind     text;
alter table discoveries add column if not exists key_date_evidence text;
alter table discoveries add column if not exists approval_stage    text;

create index if not exists idx_discoveries_key_date on discoveries(key_date) where key_date is not null;

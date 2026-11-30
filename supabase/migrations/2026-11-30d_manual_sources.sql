-- Sources that are read by hand (2026-11-30, phase 5).
--
-- Board agendas, procurement portals and a foreclosure list are PDFs and
-- portals, not feeds. The run reads them once a week; these columns let that
-- reading leave a trace (source_type = 'manual' already exists):
--   check_every_days   how often the source should be read
--   last_checked_at    when it was last read
--   last_checked_note  what the reader saw
--   last_found         how many signals that reading produced
--
-- Idempotent — safe to re-run.

alter table sources add column if not exists check_every_days  integer;
alter table sources add column if not exists last_checked_at   timestamptz;
alter table sources add column if not exists last_checked_note text;
alter table sources add column if not exists last_found        integer;

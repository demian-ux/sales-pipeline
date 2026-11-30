-- Firm review queue (2026-11-30, phase 4).
--
-- Every prospect run also works specific pool firms, analysing each one to find
-- a reason to write even when no news names it. The CRM says which firms are
-- next and remembers the verdict:
--   last_reviewed_at   when a run last analysed the firm
--   next_review_at     when it comes back to the queue (null = due now)
--   review_verdict     write_now | write_no_date | wait
--   review_note        what the review found
--   watch_for          what would change a 'wait' into a mail
--
-- Idempotent — safe to re-run.

alter table firm_pool add column if not exists last_reviewed_at date;
alter table firm_pool add column if not exists next_review_at   date;
alter table firm_pool add column if not exists review_verdict   text;
alter table firm_pool add column if not exists review_note      text;
alter table firm_pool add column if not exists watch_for        text;

create index if not exists idx_firm_pool_next_review on firm_pool(next_review_at);

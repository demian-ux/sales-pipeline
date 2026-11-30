-- A reason to write, stored on the firm (2026-11-30, phase 2).
--
-- Outreach ends in the same place whatever starts it: a firm, a reason to write
-- to it now, and a date before which the mail has to go out. Until now the CRM
-- stored neither on the firm — a signal lived on the discoveries board, a firm
-- lived in the pool, and nothing joined the two.
--
-- One row = one reason for one firm. Rows are stored ONLY for
--   • firms an article names           (kind = 'signal', discovery_id set)
--   • firm reviews                     (kind = 'firm_review', phase 4)
--   • entries made by hand             (kind = 'manual')
-- A signal that fits "every hospitality designer in a focus geo" is NOT stored
-- per firm — that stays the computed join in lib/firm-pool/match.ts.
--
-- Idempotent — safe to re-run.

create table if not exists firm_reasons (
  reason_id      uuid primary key default uuid_generate_v4(),
  firm_id        uuid not null references firm_pool(firm_id) on delete cascade,
  kind           text not null,                       -- signal | firm_review | manual
  discovery_id   uuid references discoveries(id) on delete set null,   -- set when kind = 'signal'
  reason         text not null,                       -- one line: why write now, in plain words
  project_name   text,
  project_city   text,                                -- where the PROJECT is, which is often not where the firm is
  key_date       date,                                -- the date the mail has to beat
  key_date_kind  text,                                -- hearing | approval | bid_due | presentation | sales_launch | opening | delivery | other
  source_url     text,
  expires_at     date,                                -- key_date, else created_at + 45 days (set by the app)
  status         text not null default 'open',        -- open | used | expired | dismissed
  used_lead_id   text,                                -- Sheets lead_id of the person written to
  created_by     text not null,                       -- ingest | run | demi
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists idx_firm_reasons_status_date on firm_reasons(status, key_date);
create index if not exists idx_firm_reasons_firm        on firm_reasons(firm_id);
-- One reason per (firm, discovery): re-ingesting or re-posting a signal never
-- stacks a second row on the same firm.
create unique index if not exists idx_firm_reasons_firm_discovery
  on firm_reasons(firm_id, discovery_id) where discovery_id is not null;

-- Server-side only (service role), like the rest of the machine tables.
alter table firm_reasons enable row level security;

comment on table firm_reasons is
  'A reason to write to a pool firm now, with the date the mail has to beat. Stored for firms an article names, firm reviews and manual entries — never one row per category match.';

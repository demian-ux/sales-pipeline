# Oaki — sales pipeline app

Next.js 16 app on Vercel (production: sales-pipeline-gray.vercel.app). Project
guide, conventions, and architecture: [AGENTS.md](AGENTS.md).

```bash
npm run dev       # local dev server
npm run build     # production build
npm run lint      # eslint
npx tsc --noEmit  # type check
```

## API access for automation

Every `/api/*` route accepts `Authorization: Bearer <OAKI_API_KEY>` as an
alternative to the session cookie. The prospecting workflow operates the app by
API from a sandbox; the sections below document what that surface covers.

### Research triggers (API-first since 2026-08-25)

- `POST /api/research/run` → starts a Project Launches run. `202 { job_id, run_id }`.
- `POST /api/opportunities/run` → starts an Opportunity Signals run. Same shape.
- Both are idempotent under concurrency: if a run is already live they return
  `409 { job_id, already_running: true }` with the existing run's id.
- `GET /api/jobs/{job_id}` → `{ status: queued|running|done|failed, progress_pct,
  phase, mode, candidates_analyzed, new_saved, failed_sources, run }`.
- `GET /api/research/last-run` → report of the latest finished run + latest per
  mode + `sources_health` (ONLY feeds currently degraded/dead — `[]` means all
  healthy; `sources_summary: { active, ok, unhealthy }` confirms the count).
  Reading it (or polling a run/job) also sweeps killed runs: anything still
  `running` after 8 min is marked failed and the lock released.
- Scheduled ingest: Vercel cron every 6h runs `permit_filing` → `project_launch`
  → `opportunity_signal`. Until 2026-09-17 the cron never fired a run (the route
  gated on an `x-vercel-cron` header Vercel doesn't send).
- `POST /api/discoveries/ingest?mode=` remains the underlying endpoint (cron + UI).

### Sources CRUD + feed health

- `GET /api/sources` — all feeds with health columns (`health`, `consecutive_failures`,
  `last_success_at`, `last_error`). Filters: `?discovery_kind=`, `?active=`, `?health=`.
- `POST /api/sources`, `PATCH /api/sources/{id}` — create/edit. A new or changed
  URL is test-fetched first and rejected if it doesn't parse
  (`skip_validation: true` overrides). No DELETE — deactivate with `active: false`.
- Health is stamped by every ingestion run: 1–2 consecutive failed fetches =
  `degraded`, 3+ = `dead`. Requires `supabase/migrations/2026-08-25_source_health.sql`.

### Daily-workflow endpoints (2026-08-27)

- `POST /api/log-send` — compound send logger: `{ email, subject,
  gmail_thread_id, sent_at, direction?, create_if_missing?: { full_name,
  company, title?, notes? } }`. Resolves the lead by exact email (creates it
  when `create_if_missing` is given), logs the Email interaction, advances
  New Lead/Held/Nurture/Dormant → Contacted, sets `next_followup_date`
  = sent_at + 7d. Idempotent on (email, gmail_thread_id, sent_at): replays
  return `200 { already_logged: true }`. Sends that never reach this endpoint
  are picked up from Gmail by the daily sent-mail pass (see 2026-12-01 below).
- `POST /api/leads/batch` — array of leads (or `{ leads: [...] }`), max 500;
  per-item `{ ok, lead_id | error }`, same order as sent. Reads Leads and
  Companies once, decides duplicates and firms in memory, then writes the new
  firms and the new leads in one append each — a few seconds whatever the
  size. `201` when at least one lead was created, `400` when none was
  (duplicates / invalid items). If a Sheets write fails: `429` + `Retry-After`
  (quota) or `503`, still with per-item results. Run one batch at a time —
  two at once can duplicate each other.
  `PATCH /api/leads/batch` — array of `{ lead_id, changes }` (or
  `{ updates: [...] }`), max 100, per-item results.
- `PATCH /api/leads/{id}` answers `429` + `Retry-After: 60` (`retryable: true`,
  nothing written) when Google Sheets throttles (60 reads/min) — wait and retry,
  or use `PATCH /api/leads/batch` for many leads. It never 404s a real lead on a
  throttled read anymore.
- `POST /api/discoveries` (manual entry) — required: `title`, `source`,
  `work_reason` (the why-benched line; no silent parks). Optional: `url` (alias
  `source_url`), `brief_summary`, `category`, `geo`, `icp_fit_score`,
  `re_arm_at`, `discovery_kind` (or `kind` — same values, accepted since
  2026-11-30), `address`, `sponsor`, `work_categories`, `signal_type`,
  `approval_stage` (only with `signal_type: approval_filing`), `key_date` +
  `key_date_kind` + `key_date_evidence`, `city`, `project_name`, `firm_names`
  (each name that matches a pool firm gets a reason to write — the response
  carries `discovery.lands_on` and `firm_names_unmatched`), `work_status`
  (default `held`), `status`. Unknown fields → 400 listing `rejected_fields` +
  `accepted_fields`.
- `GET /api/leads` filters: `email=` (exact), `followup_due=YYYY-MM-DD|today`
  (next_followup_date on/before), `updated_after=` (incremental cursor), plus
  the existing `stage`, `temperature`, `company`, `q`.
- `GET /api/leads/{id}/interactions?limit=&offset=` — paginated, `total`
  included. `POST` there is idempotent on (gmail_thread_id, sent_at) → `200
  { already_logged: true }`. `DELETE /api/leads/{id}/interactions/{int_id}`
  removes a mis-logged row.
- `GET /api/discoveries` filters: `created_after=` / `created_before=` (row
  creation, not article pub date) and `sort_by=created_at`. `status=all` now
  really returns every row (worked + disqualified included).
- `DELETE /api/companies/{id}` (409s if leads still reference it; `?force=true`
  overrides). `POST /api/companies/merge { keep_id, merge_ids }` repoints
  Leads/Opportunities/Interactions and deletes the merged rows.

### API quirks worth knowing

- Pagination is `limit` + `offset` everywhere it exists (discoveries, leads,
  firm-pool); responses include `total`. `page`/`per_page` are rejected with a 400.
- `POST /api/leads` requires `full_name` (not `name` — the 400 says so). A
  duplicate returns `409 { duplicate_of, lead_status, do_not_contact }`.
- **`POST /api/leads` and client timeouts (curl `000`).** The create does 3–4
  sequential Sheets round-trips (dedup read, company find-or-create, append),
  so p95 can pass a 10–15 s client timeout. A `000` / timeout on the client is
  NOT a failed write: the row usually persists (observed 4 of 80 on
  2026-10-20). Treat it as "unknown", then either `GET /api/leads?email=` or
  simply retry the POST — the retry answers `409 { duplicate_of }`, which is
  the correct outcome. Use `--max-time 60` or `POST /api/leads/batch` for
  bulk loads.
- **Opt-out = `lead_status: "Do Not Contact"`** (2026-10-20). Set it with
  `PATCH /api/leads/{id} { lead_status: "Do Not Contact" }`. It drops the lead
  from every outreach surface (send queue, attention card, stakeholder
  prioritization, company roster), the dedup 409 on `POST /api/leads` reports
  `do_not_contact: true`, `GET /api/leads?status=Do%20Not%20Contact` lists the
  opt-out set, and `POST /api/log-send` still logs the send (it happened) but
  answers with `do_not_contact: true` + a warning. Check `lead_status` before
  scheduling any bump.
- From the Cowork device shell, Python `urllib` against this host hangs (the
  device proxy); `curl` works. Use `curl` (or `requests` with explicit proxy
  settings) for CRM calls from there.
- Discovery `work_status` enum includes `value-batch-consumed` (a value-outreach
  batch consumed the signal; hidden from the default board like other worked states).
- `next_followup_date` on lead PATCH accepts `null` or `''` to clear.
- Discovery list rows include both `discovery_kind` and its alias `kind`.
- `GET /api/discoveries` without `kind=` returns ONLY `project_launch` rows
  (the default board). Pass `kind=` (explicit empty) for every lane, or name
  one (`opportunity_signal`/`upstream_signal`, `offering_plan`, `permit_filing`).
  An "everything saved today" audit is `status=all&kind=&created_after=...`.
- Firm-pool GET filters: `category`, `geo`, `pool_status`, `signal_ref`,
  `untouched_since`, `fit_level` (comma list, e.g. `A,B`),
  `verification_status`, `crm_relationship`, `hq_city`, plus `limit`/`offset`.
- **The pool holds every researched firm** (2026-11-27, ~2,700 rows), not only
  the ones to contact. Always filter. Firms to write to are
  `pool_status` `active` or `parked`. `excluded` covers three cases, told apart
  by `exclusion_reason` and `fit_level`: an engaged CRM account
  (`engaged CRM account` / `warm thread`), a marginal fit (`fit_level` `C`),
  and a firm that does not fit (`fit_level` `X`, reason in `fit_reason`).
  `candidate` = not verified yet. Each row carries its research: `hq_city`,
  `hq_state`, `hq_evidence`, `fit_level`, `fit_reason`, `work_types`,
  `recent_project`, `works_outside_city`, `visualization`, `size_note`,
  `employees`, `verification_status`, `verified_at`, `source_url`,
  `research_source`, and a snapshot of the relationship with oaki
  (`crm_relationship`, `crm_leads`). `GET /api/value-outreach` returns A-level
  firms before B inside each geo.
- **Campaigns of their own.** A firm whose `signal_ref` starts with `campaign:`
  is contactable but is NOT returned by the general signal join
  (`GET /api/value-outreach`), and neither is any level C firm. The first one
  is `campaign:luxury-homes`: studios in New York, California and South Florida
  that only do private luxury homes. Read a campaign's list with
  `GET /api/firm-pool?signal_ref=campaign:luxury-homes&pool_status=parked`.
- **Geography is decided by where the FIRM is, not where the project is**
  (2026-11-26; `src/lib/discoveries/target-geo.ts`). Focus firm geos: `nyc`,
  `south_florida`, `california`, `seattle`, plus `chicago` and `dc` for
  hand-picked firms only (`GET /api/meta` → `focus_firm_geos`). A US project is
  never rejected or capped for its location; Caribbean and Middle East projects
  pass; any other non-US project is `off-geo` unless a named firm is based in a
  focus geo. Europe is no longer a focus (the `europe` geo value stays valid).
  - Discovery `region` is the PROJECT's region: `New York | Miami | California |
    Seattle | US Other | Caribbean | Middle East | Europe | Other` (legacy rows
    may still say `France`). Discovery `geo` is the project's geo and only
    orders the firm join.
  - Discovery `named_firms` = `[{firm, role, hq_city, hq_geo}]`: the firms the
    article names, with headquarters normalized. `hq_geo` in a focus geo is what
    puts an out-of-US project in scope and earns full geography points.
  - `GET /api/value-outreach?signal_ref=` returns firms by category across ALL
    focus firm geos, ordered: the project's geo first, then the geos of the
    named firms, then the rest. `?geo=` is now a manual filter (one geo, any
    value). `match` reports `project_geo`, `firm_geos` and `geo_priority`.
  - `POST /api/firm-pool/from-signal` files each example firm under its own
    `hq_geo` and skips firms based outside the open focus geos
    (`skipped_geo` in the response).
  - `POST /api/discoveries/backfill { "mode": "off_geo", "window_days": 90 }`
    re-runs gate-0 on rows the old rule rejected as off-geo. Dry run unless
    `"dry_run": false`.

- **Signals land on firms, and firms get reviewed without a signal
  (2026-11-30).**
  - `already_engaged` now means a LIVE relationship. Ingestion derives the
    relationship from the pipeline stage of the leads at the matched firm
    (`none | new_lead | contacted | replied | nurture | won | lost | dormant |
    held`): only `replied | nurture | won` store `work_status:
    already_engaged`. Any other match stays `unworked` with
    `engaged_company_id` / `engaged_company_name` set (the card badge). On the
    upstream lane the match runs on `source_org` + `named_firms`, never on
    `suggested_target_firms`. `POST /api/discoveries/backfill { "mode":
    "relationship", "window_days": 120 }` re-decides the verdicts ingestion
    wrote (rows nothing has touched since); dry run unless `"dry_run": false`.
  - `firm_reasons`: a pool firm, why to write to it now, the date the mail has
    to beat. `GET /api/firm-reasons?status=open&firm_id=&kind=&due_before=&limit=&offset=`
    → `{ reasons, total, offset, limit }`, ordered `key_date` ascending (undated
    last), each row with `firm: { firm_id, name, fit_level, geo, hq_city,
    pool_status, crm_relationship, crm_leads, is_client }`. `status=all` for
    every status. `POST /api/firm-reasons` (`kind: manual | firm_review`),
    `PATCH /api/firm-reasons/{id}` (`status`, `used_lead_id`, `key_date`,
    `key_date_kind`, `reason`; a `used_lead_id` alone marks it `used`). Open
    reasons past `expires_at` flip to `expired` on read.
  - `GET /api/firm-pool` rows carry `open_reasons` and `next_key_date`.
    Discovery rows carry `lands_on` (the firms holding a reason from that
    discovery); `GET /api/discoveries/{id}` adds `last_touch_at` to each.
  - Discoveries carry `key_date`, `key_date_kind` (`hearing | approval |
    bid_due | presentation | sales_launch | opening | delivery | other`) and
    `key_date_evidence`; `approval_filing` rows carry `approval_stage`
    (`first_hearing | deferred | approved | unknown`, stored, not scored).
    `GET /api/discoveries?sort_by=key_date` puts rows whose date is still ahead
    first, soonest first. `PATCH /api/discoveries/{id}` accepts the key-date
    fields and `approval_stage`.
  - New `signal_type` values, all KEEP: `commission_won`,
    `competition_shortlist`, `sales_team_change`, `board_deferral`.
  - `GET /api/firm-pool/review-queue?limit=8&fit_level=A,B&category=&geo=` →
    `{ queue, total, limit, touches_complete }`. `POST
    /api/firm-pool/{id}/review { verdict: write_now | write_no_date | wait,
    note, watch_for?, next_review_at?, recent_project?, visualization?,
    works_outside_city?, reason? }` — the write verdicts require `reason` and
    create a `firm_review` reason; `wait` requires `watch_for` and comes back in
    75 days by default.
  - Sources read by hand: `source_type: manual` rows are never ingested. `POST
    /api/sources` / `PATCH` accept `check_every_days`; `POST
    /api/sources/{id}/checked { note, found }` stamps a reading; `GET
    /api/research/last-run` lists the ones that are due in `sources_health`
    with `health: "due"`, and `sources_summary` gains `manual` / `manual_due`.

- **What the first v6.8 run found (2026-12-01).**
  - **The lead learns about the send.** `GET /api/gmail/sync-sent` (daily cron)
    and `POST /api/gmail/sync-sent { since?: "YYYY-MM-DD", dry_run?: boolean }`
    read Gmail's Sent folder through the app's own connection (headers only)
    and, for every recipient that is a lead: log one Email/Outbound interaction
    per mail (deduplicated by `gmail_message_id`, or by lead + day + thread for
    rows `log-send` or a person wrote), advance `New Lead → Contacted` (no other
    stage is touched), move `last_touch_date` forward, then recompute
    `firm_pool.crm_relationship` / `crm_leads`. Without `since` it continues
    from its own watermark. The response lists `lead_changes` (with the prior
    stage and date), `firm_changes`, `do_not_contact` and `interaction_ids`.
    Gmail is read at 4 messages a second (the project's quota), so a year takes
    ~20 minutes: backfill with `scripts/sync-sent-mail.ts --since=… [--apply]`,
    not through the route. Auth: cron secret, `INGEST_SECRET`, session or API key.
  - `crm_relationship` / `crm_leads` are a snapshot of the Leads sheet. A lead
    belongs to a firm through `linked_company_id` or the same normalized company
    name. The snapshot is rewritten by the sent-mail pass and by every read of
    the review queue (which also uses the live value for its own order).
  - `GET /api/firm-pool/review-queue` rows gain `mails_sent`; the response gains
    `drafts_complete`. A firm is also kept OUT of the queue when one of its
    reasons was marked `used` in the last 21 days, or when a Gmail draft saved in
    the last 21 days is addressed to one of its leads (a scheduled mail is a
    draft until the sender fires it). `drafts_complete: false` means Gmail could
    not be read and that check did not run.
  - **Ingestion creates fewer reasons** (`src/lib/discoveries/reason-rules.ts`).
    No reason when `signal_type` is `other`; when the article names more than six
    firms (a roundup — except a `competition_shortlist`); when the analysis says
    it read only the title (the row is tagged `thin-content`); or when the
    project is launched with imagery (`incumbent_viz` set, or sales launched —
    except `sales_team_change`). A row that is about no one carries no
    `key_date` either. `commission_won` / `competition_shortlist` are stored as
    `other` unless the article is dated, at most 90 days old, not a project or
    portfolio URL, and quotes the sentence stating the selection. Reasons loaded
    by hand (`POST /api/discoveries` with `firm_names`) are not gated.
  - **One project, one verdict.** Discoveries carry `address_key`, the
    normalized street address of the site (`419 ne 19 st`), next to
    `project_key`; ingestion, the DOB lane and the manual load all dedup on
    either. Two rows with the same address are the same project when they are in
    the same place or share a developer. `PATCH /api/discoveries/{id}` (and
    `POST`) with `work_status: drafted | rejected | already_engaged` carries the
    verdict to the other unjudged rows (`unworked` / `benched`) of the same
    project and returns `carried: { carried_to, reasons_dismissed,
    reasons_repointed }`: rejected / already_engaged dismiss the open reasons
    (the row's own too); drafted re-points the siblings' reasons to the drafted
    row and dismisses duplicates. A rejection whose `work_reason` says
    "duplicate" judges the row, not the project, and is not carried. Needs
    `supabase/migrations/2026-12-01_address_key.sql`; without it everything
    still runs on `project_key` alone.
  - `POST /api/discoveries/backfill { "mode": "address_keys" }` fills
    `address_key` on existing rows and lists the projects held as several live
    rows; `{ "mode": "key_dates", "limit": 40, "after": null }` extracts
    `key_date` / `approval_stage` for active, unworked rows of the last 45 days
    (Claude-bound: pass `next_after` back as `after` until `remaining` is 0).
    Both are dry runs unless `"dry_run": false`.
  - **Runs.** Opportunity signals have their own cron
    (`GET /api/discoveries/ingest/signals`, ten minutes after the launch lane)
    instead of the tail of the launch lane's function. A run no longer outlives
    its function: nothing starts in the last 20s before the deadline, an
    analysis still running 15s past it is abandoned (the article is retried next
    run), and a cron mode with under 90s left is skipped. A run reaped as stale
    keeps the step it died on in `current_step`.

### Still UI-only (needs Chrome)

- Gmail connect/OAuth flow and conversation analysis views.
- Draft review/editing UX (draft content is reachable via `/api/drafts`, but
  the review-and-approve flow is the UI).
- Apollo CSV import (`/import/apollo`) and prospecting article import UI.
- Seats Gate-1 review queue interactions (`/seats` — approve/reject exist as
  API endpoints, but the review context lives in the UI).
- Dashboard/strategic-map visualizations.

### Vercel Security Checkpoint

A burst of malformed requests can trip Vercel's attack-mode challenge: `/api/*`
then returns 403/HTML for a while (observed ~40 min on 2026-08-25) even with a
valid Bearer key. There is no per-path exemption on our plan. If you get
403/HTML from endpoints that normally work: stop, wait ~15–45 minutes, and
retry gently — hammering the challenge extends it.

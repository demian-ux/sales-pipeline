// One-off backfill endpoint for the 2026-06-25 discovery overhaul.
//
//   POST /api/discoveries/backfill { "mode": "gate", "limit": 12, "dry_run": true }
//     Re-analyzes legacy rows (icp_fit_score IS NULL): recomputes scores +
//     signal_type + ICP fit, auto-archives off-type events. Processes `limit`
//     rows per call (Claude-bound) — call repeatedly until remaining is 0.
//
//   POST /api/discoveries/backfill { "mode": "links", "dry_run": true }
//     Writes promoted_to_opportunity_id back onto discoveries from the Sheets
//     Opportunities' discovered_from_id. Cheap; one call.
//
//   POST /api/discoveries/backfill { "mode": "engaged", "limit": 500, "dry_run": true }
//     Cross-refs the whole active board (the firms attached to the work + the
//     verified principal — never the example firms) against the CRM roster, by
//     RELATIONSHIP: a firm that replied / is in nurture / won flags the row
//     already_engaged (+ work_status); any other CRM firm only gets the badge
//     and the row stays on the board. Cheap; one call.
//
//   POST /api/discoveries/backfill { "mode": "excavate", "limit": 5, "dry_run": true }
//     Resolves developer-of-record for active, above-weak, never-attempted rows
//     and writes verified_principal + excavation_status (cross-refs a resolved
//     principal to already_engaged). Claude+Tavily-bound — `limit` rows/call;
//     call until remaining is 0. dry_run reports the candidate count only.
//
//   POST /api/discoveries/backfill { "mode": "ageout", "max_age_days": 120, "dry_run": true }
//     Rejects stale project_launch signals (older than max_age_days, no verified
//     principal, still unworked). Reversible — flips work_status, deletes nothing.
//
//   POST /api/discoveries/backfill { "mode": "off_geo", "window_days": 90, "dry_run": true }
//     Re-runs gate-0 on rows rejected as `off-geo` under the old
//     project-location rule (2026-11-26 firm-geography change). Rows that now
//     pass go back to `unworked`. No Claude. Dry run unless dry_run is false.
//
//   POST /api/discoveries/backfill { "mode": "relationship", "window_days": 120, "dry_run": true }
//     Re-decides the already_engaged verdicts ingestion wrote under the old
//     "is the firm in Companies" rule (2026-11-30). Only rows nothing has
//     touched since (reviewed_at, worked_at and work_reason all null), so a
//     hand-set verdict is never downgraded. Rows with no live relationship go
//     back to `unworked` (or `rejected` by gate-0). No Claude. Dry run unless
//     dry_run is false; the response lists changed_ids so an apply can be undone.
//
//   POST /api/discoveries/backfill { "mode": "address_keys", "dry_run": true }
//     Fills discoveries.address_key (2026-12-01: the address of the site as a
//     second project identity) from the stored name, title and summary, and
//     lists the projects held as more than one live row. No Claude. Dry run
//     unless dry_run is false.
//
//   POST /api/discoveries/backfill { "mode": "key_dates", "limit": 40, "after": null, "dry_run": true }
//     Extracts key_date / key_date_kind / approval_stage for active, unworked
//     rows of the last 45 days (window_days). Claude-bound — `limit` rows per
//     call; pass the response's next_after as `after` and call until remaining
//     is 0. Roundups and rows with no event type are skipped. Dry run unless
//     dry_run is false.
//
// Same auth as ingest (lib/auth.ts: isIngestAuthorized) — Bearer ${INGEST_SECRET}
// or a valid session cookie. Start with dry_run:true to preview.

import { type NextRequest } from 'next/server'
import { isSupabaseAdminConfigured } from '@/lib/supabase'
import { isIngestAuthorized } from '@/lib/auth'
import {
  backfillGate,
  backfillPromotedLinks,
  backfillEngaged,
  backfillExcavate,
  backfillAgeout,
  backfillOffGeo,
  backfillRelationship,
} from '@/lib/discoveries/backfill'
import { backfillAddressKeys, backfillKeyDates } from '@/lib/discoveries/backfill-dec'

export const maxDuration = 300

export async function POST(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  if (!(await isIngestAuthorized(request))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await request.json().catch(() => ({}))
  const mode: string = body.mode ?? 'gate'
  const dryRun: boolean = body.dry_run === true
  const limit = Math.min(Math.max(parseInt(String(body.limit ?? 12), 10) || 12, 1), 40)

  try {
    if (mode === 'links') {
      return Response.json(await backfillPromotedLinks(dryRun))
    }
    if (mode === 'gate') {
      return Response.json(await backfillGate(limit, dryRun))
    }
    if (mode === 'engaged') {
      // Cross-ref the whole active board against companies+leads. Cheap (no
      // Claude), so process a large slice per call — its own higher bound
      // (the shared `limit` above is capped at 40 for the Claude-bound modes).
      const engagedLimit = Math.min(Math.max(parseInt(String(body.limit ?? 500), 10) || 500, 1), 1000)
      return Response.json(await backfillEngaged(engagedLimit, dryRun))
    }
    if (mode === 'excavate') {
      // Claude+Tavily-bound; small default slice. Pass limit to raise it.
      return Response.json(await backfillExcavate(Math.min(Math.max(limit, 1), 20), dryRun))
    }
    if (mode === 'ageout') {
      const maxAgeDays = Math.min(Math.max(parseInt(String(body.max_age_days ?? 120), 10) || 120, 30), 730)
      return Response.json(await backfillAgeout(maxAgeDays, dryRun))
    }
    if (mode === 'off_geo') {
      // Re-run gate-0 on rows the old project-location rule rejected as off-geo.
      // No Claude. DRY RUN UNLESS dry_run is explicitly false — it reopens rows.
      const windowDays = Math.min(Math.max(parseInt(String(body.window_days ?? 90), 10) || 90, 1), 365)
      return Response.json(await backfillOffGeo(windowDays, body.dry_run !== false))
    }
    if (mode === 'relationship') {
      // Re-decide ingestion's already_engaged verdicts by relationship. No
      // Claude. DRY RUN UNLESS dry_run is explicitly false — it reopens rows.
      const windowDays = Math.min(Math.max(parseInt(String(body.window_days ?? 120), 10) || 120, 1), 365)
      return Response.json(await backfillRelationship(windowDays, body.dry_run !== false))
    }
    if (mode === 'address_keys') {
      return Response.json(await backfillAddressKeys(body.dry_run !== false))
    }
    if (mode === 'key_dates') {
      const windowDays = Math.min(Math.max(parseInt(String(body.window_days ?? 45), 10) || 45, 1), 120)
      return Response.json(
        await backfillKeyDates({
          limit: Math.min(Math.max(parseInt(String(body.limit ?? 40), 10) || 40, 1), 80),
          dryRun: body.dry_run !== false,
          windowDays,
          after: typeof body.after === 'string' ? body.after : null,
          // Stop starting new rows 40s inside the function's wall.
          deadlineMs: Date.now() + (maxDuration - 40) * 1000,
        }),
      )
    }
    return Response.json(
      { error: `Unknown mode "${mode}" — use "gate" | "links" | "engaged" | "excavate" | "ageout" | "off_geo" | "relationship" | "address_keys" | "key_dates"` },
      { status: 400 },
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[backfill] error:', message)
    return Response.json({ error: message }, { status: 500 })
  }
}

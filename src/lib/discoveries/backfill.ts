// One-off backfills for the 2026-06-25 discovery overhaul. Run via the
// auth-guarded route POST /api/discoveries/backfill (it needs the Anthropic
// client + Sheets, which the alias-free tsx scripts can't load). Both are
// idempotent and non-destructive: a promoted/saved row is never archived, and
// a row already carrying an icp_fit_score is skipped.

import { getSupabaseAdmin } from '@/lib/supabase'
import { getOpportunities } from '@/lib/sheets'
import { analyzeArticle } from '@/lib/prompts/discoveries/analyze'
import { computeDiscoveryScore, scoreToTier } from './scoring'
import { computeIcpFit, sectorFitFromSector } from './icp'
import { geoFit, OUT_OF_GEO_SCORE_CAP, regionToGeo } from './target-geo'
import { regateRow } from './gate0'
import { isDropSignalType } from './signal-type'
import { makeProjectKey } from './project-key'
import { loadRelationshipRoster } from './roster-match'
import { matchEngagement, engagementEntities, type RosterFirm } from './engagement'
import { excavateDiscoveryPrincipal } from './excavate'
import type { DiscoverySignalTier } from '@/lib/types'

export interface GateBackfillResult {
  scanned: number
  updated: number
  archived: number
  remaining: number
  errors: string[]
  dry_run: boolean
}

// Re-analyze legacy rows (icp_fit_score IS NULL) from their stored content,
// recompute discovery_score + signal_type + ICP fit, and auto-archive off-type
// events — bringing pre-2026-06-16 rows up to the current standard. Processes at
// most `limit` rows per call so it stays inside the function's time budget; call
// repeatedly until `remaining` is 0.
export async function backfillGate(limit = 12, dryRun = false): Promise<GateBackfillResult> {
  const supabase = getSupabaseAdmin()
  const errors: string[] = []

  // Snapshot the company roster once for already_engaged tagging.
  let roster: RosterFirm[] = []
  try {
    roster = await loadRelationshipRoster()
  } catch (err) {
    errors.push(`roster load failed (already_engaged left as-is): ${err instanceof Error ? err.message : err}`)
  }

  const countRemaining = async (): Promise<number> => {
    const { count } = await supabase
      .from('discoveries')
      .select('id', { count: 'exact', head: true })
      .is('icp_fit_score', null)
    return count ?? 0
  }
  const remainingBefore = await countRemaining()

  const { data: rows, error } = await supabase
    .from('discoveries')
    .select('id, title, source_url, status, promoted_to_opportunity_id, raw_content, brief_summary, deep_analysis')
    .is('icp_fit_score', null)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw new Error(`backfill select failed: ${error.message}`)

  let updated = 0
  let archived = 0

  for (const row of rows ?? []) {
    try {
      const content =
        (row.raw_content as string | null) ||
        [row.brief_summary, row.deep_analysis].filter(Boolean).join('\n\n') ||
        (row.title as string)

      const analysis = await analyzeArticle(row.title as string, content, row.source_url as string)

      let discoveryScore = computeDiscoveryScore(analysis.scores)
      let tier: DiscoverySignalTier = analysis.signal_tier ?? scoreToTier(discoveryScore)
      const namedFirmGeos = (analysis.named_firms ?? []).map((f) => f.hq_geo)
      if (geoFit({ region: analysis.region, country: analysis.country, namedFirmGeos }) === 'none') {
        discoveryScore = Math.min(discoveryScore, OUT_OF_GEO_SCORE_CAP)
        if (tier === 'strong_opportunity') tier = 'watchlist'
      }

      // Note: re-analysis can emit a different signal_type than the original
      // ingestion (Claude sampling) — the explicit prompt + 'other' default make
      // a KEEP→DROP flip rare, and a flipped row only changes status (auditable
      // in Archived), never deleted.
      const isDrop = isDropSignalType(analysis.signal_type)
      const sectorFit = sectorFitFromSector(analysis.sector)
      const icp = computeIcpFit({
        signal_type: analysis.signal_type,
        tenure: analysis.tenure,
        has_for_sale_residential: analysis.has_for_sale_residential,
        project_stage: analysis.project_stage,
        sector_fit: sectorFit,
        viz_buyer_role: analysis.viz_buyer_role,
        est_scale_vs_floor: analysis.est_scale_vs_floor,
        incumbent_viz: analysis.incumbent_viz,
        region: analysis.region,
        country: analysis.country,
        named_firm_geos: namedFirmGeos,
      })
      const crm = roster.length
        ? matchEngagement(engagementEntities(analysis), roster)
        : null

      // Never archive a promoted/saved row. A promotion sets status='saved', but
      // guard on promoted_to_opportunity_id too in case status drifted.
      const shouldArchive =
        (isDrop || tier === 'archive') &&
        row.status === 'active' &&
        !row.promoted_to_opportunity_id
      const nextStatus = shouldArchive ? 'archived' : (row.status as string)

      if (!dryRun) {
        const { error: updErr } = await supabase
          .from('discoveries')
          .update({
            region: analysis.region,
            city: analysis.city,
            country: analysis.country,
            sector: analysis.sector,
            signal_type: analysis.signal_type,
            project_name: analysis.project_name,
            project_key: makeProjectKey(analysis.project_name, analysis.city),
            signal_tier: tier,
            discovery_score: discoveryScore,
            score_opportunity_clarity: analysis.scores.opportunity_clarity,
            score_investment_size:     analysis.scores.investment_size,
            score_timing:              analysis.scores.timing,
            score_actors:              analysis.scores.actors,
            score_sector_growth:       analysis.scores.sector_growth,
            score_region_strategic:    analysis.scores.region_strategic,
            tenure: analysis.tenure,
            has_for_sale_residential: analysis.has_for_sale_residential,
            project_stage: analysis.project_stage,
            sector_fit: sectorFit,
            viz_buyer_role: analysis.viz_buyer_role,
            viz_buyer_entity: analysis.viz_buyer_entity,
            incumbent_viz: analysis.incumbent_viz,
            est_scale_vs_floor: analysis.est_scale_vs_floor,
            icp_fit_score: icp.icp_fit_score,
            fit_tier: icp.fit_tier,
            fit_reason: icp.fit_reason,
            partner_radar: icp.partner_radar,
            already_engaged: !!crm?.engaged,
            engaged_company_id: crm?.company_id || null,
            engaged_company_name: crm?.company_name ?? null,
            status: nextStatus,
          })
          .eq('id', row.id)
        if (updErr) {
          errors.push(`update ${row.id}: ${updErr.message}`)
          continue
        }
      }

      updated++
      if (shouldArchive) archived++
    } catch (err) {
      errors.push(`${String(row.id).slice(0, 8)} "${String(row.title).slice(0, 40)}": ${err instanceof Error ? err.message : err}`)
    }
  }

  // Re-query the live NULL-icp count so progress reflects reality regardless of
  // per-row errors (errored rows stay NULL and will be retried next call). In
  // dry-run nothing was written, so the before-count still holds.
  const remaining = dryRun ? remainingBefore : await countRemaining()

  return {
    scanned: rows?.length ?? 0,
    updated,
    archived,
    remaining,
    errors,
    dry_run: dryRun,
  }
}

export interface LinksBackfillResult {
  opportunities_with_provenance: number
  updated: number
  errors: string[]
  dry_run: boolean
}

// Backfill promoted_to_opportunity_id on discoveries from the Sheets side. Each
// Opportunity carries discovered_from_id pointing at its source Discovery; older
// promotions (before the reverse-link shipped) left the Discovery's
// promoted_to_opportunity_id NULL. Write it back where missing.
export async function backfillPromotedLinks(dryRun = false): Promise<LinksBackfillResult> {
  const supabase = getSupabaseAdmin()
  const errors: string[] = []

  let opportunities: Awaited<ReturnType<typeof getOpportunities>> = []
  try {
    opportunities = await getOpportunities()
  } catch (err) {
    errors.push(`opportunities load failed: ${err instanceof Error ? err.message : err}`)
    return { opportunities_with_provenance: 0, updated: 0, errors, dry_run: dryRun }
  }
  const withProvenance = opportunities.filter((o) => o.discovered_from_id)

  let updated = 0
  for (const opp of withProvenance) {
    if (dryRun) continue
    const { data, error } = await supabase
      .from('discoveries')
      .update({ promoted_to_opportunity_id: opp.opportunity_id })
      .eq('id', opp.discovered_from_id as string)
      .is('promoted_to_opportunity_id', null)
      .select('id')
    if (error) {
      errors.push(`opp ${opp.opportunity_id} → discovery ${opp.discovered_from_id}: ${error.message}`)
      continue
    }
    if (data && data.length > 0) updated++
  }

  return {
    opportunities_with_provenance: withProvenance.length,
    updated,
    errors,
    dry_run: dryRun,
  }
}

export interface EngagedBackfillResult {
  scanned: number
  // rows flagged already_engaged (the matched firm replied / is in nurture / won)
  matched: number
  // rows that only got the firm badge (known firm, no live relationship)
  badged: number
  remaining_unengaged: number
  errors: string[]
  dry_run: boolean
  samples: { id: string; title: string; entity: string; company_name: string; relationship: string }[]
}

// Batch cross-ref (2026-07-06, Workstream B/D; by relationship 2026-11-30).
// Ingest only cross-refs NEW rows, so the active set that predates that logic
// never gets marked. This scans the active board and matches the firms ATTACHED
// to each discovery (its actors, or source org + named firms on the upstream
// lane, plus the verified principal) against the CRM roster.
//
// A firm with a live relationship (replied / nurture / won) flags the row
// already_engaged. Any other match only records the firm (engaged_company_id /
// name) so the card shows the badge — the row stays on the board. Example firms
// (suggested_target_firms) never count. Idempotent and non-destructive: a
// human-set held/rejected/drafted work_status is preserved.
export async function backfillEngaged(limit = 500, dryRun = false): Promise<EngagedBackfillResult> {
  const supabase = getSupabaseAdmin()
  const errors: string[] = []

  let roster: RosterFirm[]
  try {
    roster = await loadRelationshipRoster()
  } catch (err) {
    return {
      scanned: 0, matched: 0, badged: 0, remaining_unengaged: 0,
      errors: [`roster load failed: ${err instanceof Error ? err.message : err}`],
      dry_run: dryRun, samples: [],
    }
  }

  const { data: rows, error } = await supabase
    .from('discoveries')
    .select('id, title, discovery_kind, main_actors, developer, architect, government_body, source_org, named_firms, verified_principal, work_status, engaged_company_name')
    .eq('status', 'active')
    .or('already_engaged.is.null,already_engaged.eq.false')
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw new Error(`engaged select failed: ${error.message}`)

  let matched = 0
  let badged = 0
  const samples: EngagedBackfillResult['samples'] = []

  for (const row of rows ?? []) {
    const crm = matchEngagement(engagementEntities(row), roster)
    if (!crm) continue

    if (!crm.engaged) {
      // Known firm, no live relationship: badge it, leave it on the board.
      if (row.engaged_company_name === crm.company_name) continue
      badged++
      if (dryRun) continue
      const { error: updErr } = await supabase
        .from('discoveries')
        .update({ engaged_company_id: crm.company_id || null, engaged_company_name: crm.company_name })
        .eq('id', row.id)
      if (updErr) errors.push(`update ${String(row.id).slice(0, 8)}: ${updErr.message}`)
      continue
    }

    matched++
    if (samples.length < 20) {
      samples.push({ id: row.id as string, title: row.title as string, entity: crm.entity, company_name: crm.company_name, relationship: crm.relationship })
    }
    if (dryRun) continue

    // Preserve a human decision (drafted/held/rejected); only promote a
    // still-unworked row's work_status. The already_engaged flag itself is a
    // fact and is always set.
    const preserveWork = row.work_status && row.work_status !== 'unworked'
    const update: Record<string, unknown> = {
      already_engaged: true,
      engaged_company_id: crm.company_id || null,
      engaged_company_name: crm.company_name,
    }
    if (!preserveWork) {
      update.work_status = 'already_engaged'
      update.work_reason = `Auto cross-ref: "${crm.entity}" = CRM ${crm.company_name} (${crm.relationship})`
      update.worked_at = new Date().toISOString()
    }

    const { error: updErr } = await supabase.from('discoveries').update(update).eq('id', row.id)
    if (updErr) errors.push(`update ${String(row.id).slice(0, 8)}: ${updErr.message}`)
  }

  const { count: remaining } = await supabase
    .from('discoveries')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'active')
    .or('already_engaged.is.null,already_engaged.eq.false')

  return {
    scanned: rows?.length ?? 0,
    matched,
    badged,
    remaining_unengaged: remaining ?? 0,
    errors,
    dry_run: dryRun,
    samples,
  }
}

export interface ExcavateBackfillResult {
  scanned: number
  resolved: number
  unresolved: number
  newly_engaged: number
  remaining: number
  errors: string[]
  dry_run: boolean
}

// Batch principal excavation (2026-07-06, Workstream B). Per-row excavation
// exists on demand (POST /api/discoveries/[id]/excavate) but nothing runs it
// across the board, so every run re-excavates by hand. This resolves the
// developer-of-record for active, above-weak discoveries that were never
// attempted. Claude+Tavily-bound, so it processes at most `limit` rows per call
// — call repeatedly until `remaining` is 0. Dry-run reports the candidate count
// without spending API calls.
export async function backfillExcavate(limit = 5, dryRun = false): Promise<ExcavateBackfillResult> {
  const supabase = getSupabaseAdmin()
  const errors: string[] = []

  // Candidate predicate: active, above-weak (prime/workable/complement),
  // never-attempted rows. Applied identically to the count and the fetch.
  const countRemaining = async (): Promise<number> => {
    const { count } = await supabase
      .from('discoveries')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'active')
      .in('fit_tier', ['prime', 'workable', 'complement'])
      .or('excavation_status.is.null,excavation_status.eq.unattempted')
    return count ?? 0
  }
  const remainingBefore = await countRemaining()

  if (dryRun) {
    return { scanned: 0, resolved: 0, unresolved: 0, newly_engaged: 0, remaining: remainingBefore, errors, dry_run: true }
  }

  const { data: rows, error } = await supabase
    .from('discoveries')
    .select('id, title, project_name, city, country, brief_summary, developer, architect, main_actors, source_url, suggested_target_firms')
    .eq('status', 'active')
    .in('fit_tier', ['prime', 'workable', 'complement'])
    .or('excavation_status.is.null,excavation_status.eq.unattempted')
    .order('combined_score', { ascending: false, nullsFirst: false })
    .limit(limit)

  if (error) throw new Error(`excavate select failed: ${error.message}`)

  let roster: RosterFirm[] = []
  try {
    roster = await loadRelationshipRoster()
  } catch (err) {
    errors.push(`roster load failed (cross-ref off this run): ${err instanceof Error ? err.message : err}`)
  }

  let resolved = 0
  let unresolved = 0
  let newlyEngaged = 0

  for (const row of rows ?? []) {
    try {
      const outcome = await excavateDiscoveryPrincipal(row)
      const update: Record<string, unknown> = {
        excavation_status: outcome.excavation_status,
        verified_principal: outcome.verified_principal,
      }
      if (outcome.verified_principal) {
        resolved++
        // By relationship: a principal we merely hold people for is badged and
        // stays on the board; only a live relationship consumes the row.
        const crm = roster.length ? matchEngagement([outcome.verified_principal.firm], roster) : null
        if (crm) {
          update.engaged_company_id = crm.company_id || null
          update.engaged_company_name = crm.company_name
        }
        if (crm?.engaged) {
          newlyEngaged++
          update.already_engaged = true
          update.work_status = 'already_engaged'
          update.work_reason = `Auto cross-ref: "${crm.entity}" = CRM ${crm.company_name} (${crm.relationship})`
          update.worked_at = new Date().toISOString()
        }
      } else {
        unresolved++
      }
      const { error: updErr } = await supabase.from('discoveries').update(update).eq('id', row.id)
      if (updErr) errors.push(`update ${String(row.id).slice(0, 8)}: ${updErr.message}`)
    } catch (err) {
      errors.push(`${String(row.id).slice(0, 8)} "${String(row.title).slice(0, 40)}": ${err instanceof Error ? err.message : err}`)
    }
  }

  return {
    scanned: rows?.length ?? 0,
    resolved,
    unresolved,
    newly_engaged: newlyEngaged,
    remaining: await countRemaining(),
    errors,
    dry_run: false,
  }
}

export interface AgeoutBackfillResult {
  scanned: number
  rejected: number
  errors: string[]
  dry_run: boolean
}

// Age-out (2026-07-06, Workstream D). A project_launch signal older than
// `maxAgeDays` with no verified developer-of-record is almost certainly stale or
// superseded — reject it so it leaves the active board. Reversible (status/
// work_status are just flipped, nothing deleted) and skips saved/promoted rows.
export async function backfillAgeout(maxAgeDays = 120, dryRun = false): Promise<AgeoutBackfillResult> {
  const supabase = getSupabaseAdmin()
  const errors: string[] = []
  const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

  const { data: rows, error } = await supabase
    .from('discoveries')
    .select('id, title')
    .eq('status', 'active')
    .eq('discovery_kind', 'project_launch')
    .is('verified_principal', null)
    .lt('date_published', cutoff)
    .or('work_status.is.null,work_status.eq.unworked')
    .is('promoted_to_opportunity_id', null)

  if (error) throw new Error(`ageout select failed: ${error.message}`)

  let rejected = 0
  if (!dryRun) {
    for (const row of rows ?? []) {
      const { error: updErr } = await supabase
        .from('discoveries')
        .update({
          work_status: 'rejected',
          work_reason: `Aged out: project_launch >${maxAgeDays}d old, no verified principal`,
          worked_at: new Date().toISOString(),
        })
        .eq('id', row.id)
      if (updErr) errors.push(`update ${String(row.id).slice(0, 8)}: ${updErr.message}`)
      else rejected++
    }
  }

  return { scanned: rows?.length ?? 0, rejected: dryRun ? 0 : rejected, errors, dry_run: dryRun }
}

export interface OffGeoBackfillResult {
  window_days: number
  scanned: number
  // rejected → unworked: passes every gate-0 rule under the firm-geography rule.
  flipped_to_unworked: number
  // still rejected, but by a text rule that off-geo used to mask.
  rejected_other_rule: number
  // still off-geo (non-US project, no focus-geo firm on record).
  still_off_geo: number
  by_region: Record<string, number>
  samples: { id: string; title: string; place: string; outcome: string }[]
  errors: string[]
  dry_run: boolean
}

// Re-triage (2026-11-26, firm-geography change). Rows that gate-0 rejected as
// `off-geo` under the old project-location rule are re-run through today's
// gate-0. No Claude calls — the verdict is recomputed from stored fields.
// A row that now passes goes back to `unworked`; one that trips a different
// rule keeps `rejected` with the new reason. Only rows still carrying the
// machine verdict are touched (work_reason starts with the gate-0 off-geo
// prefix), so a human rejection is never reopened. Idempotent.
export async function backfillOffGeo(windowDays = 90, dryRun = true): Promise<OffGeoBackfillResult> {
  const supabase = getSupabaseAdmin()
  const errors: string[] = []
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString()

  const { data: rows, error } = await supabase
    .from('discoveries')
    .select('*')
    .eq('work_status', 'rejected')
    .like('work_reason', 'ingestion gate-0: off-geo%')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(2000)
  if (error) throw new Error(`off-geo select failed: ${error.message}`)

  const result: OffGeoBackfillResult = {
    window_days: windowDays,
    scanned: rows?.length ?? 0,
    flipped_to_unworked: 0,
    rejected_other_rule: 0,
    still_off_geo: 0,
    by_region: {},
    samples: [],
    errors,
    dry_run: dryRun,
  }

  for (const row of rows ?? []) {
    const reason = regateRow(row)
    const place = [row.city, row.country || row.region].filter(Boolean).join(', ')
    if (reason?.startsWith('off-geo')) {
      result.still_off_geo++
      continue
    }

    const outcome = reason ? `rejected: ${reason}` : 'unworked'
    if (reason) result.rejected_other_rule++
    else {
      result.flipped_to_unworked++
      const key = (row.region as string) || 'unknown'
      result.by_region[key] = (result.by_region[key] ?? 0) + 1
    }
    if (result.samples.length < 40) {
      result.samples.push({ id: row.id as string, title: String(row.title).slice(0, 90), place, outcome })
    }
    if (dryRun) continue

    const update: Record<string, unknown> = reason
      ? { work_reason: `ingestion gate-0: ${reason}` }
      : {
          work_status: 'unworked',
          work_reason: null,
          worked_at: null,
        }
    // The stored geo was derived under the old vocabulary; refresh it so the
    // join orders this signal correctly (opportunity signals only carry one).
    if (row.discovery_kind === 'opportunity_signal') {
      update.geo = regionToGeo(row.region as string, row.country as string, row.city as string)
    }
    const { error: updErr } = await supabase.from('discoveries').update(update).eq('id', row.id)
    if (updErr) errors.push(`update ${String(row.id).slice(0, 8)}: ${updErr.message}`)
  }

  return result
}

export interface RelationshipBackfillResult {
  window_days: number
  scanned: number
  // Resulting work_status of the re-evaluated rows.
  by_status: { already_engaged: number; unworked: number; rejected: number }
  // unworked rows whose board status is 'active' — the ones that come back to
  // the default board. (An off-type row stays archived whatever its work_status.)
  returning_to_board: number
  // …of those, how many carry the firm badge (a CRM firm, no live relationship).
  returning_with_badge: number
  by_kind: Record<string, number>
  by_relationship: Record<string, number>
  samples: { id: string; title: string; kind: string; firm: string | null; relationship: string; outcome: string }[]
  // ids flipped off already_engaged — kept so an apply can be reversed.
  changed_ids: string[]
  errors: string[]
  dry_run: boolean
}

// Re-evaluate machine-set already_engaged verdicts (2026-11-30). Until today a
// row was hidden whenever a named firm — or, on the upstream lane, a mere
// EXAMPLE firm — sat in Companies. Each such row is re-decided by today's rule
// (engagement.ts) from its stored fields; no Claude calls.
//
//   live relationship  → stays already_engaged
//   anything else      → gate-0 is re-run: 'rejected' with the rule, or 'unworked'
//                        (keeping the firm badge when a CRM firm still matches)
//
// Guard: only rows NOTHING has touched since ingestion. Ingestion stamps
// neither clock and writes no reason, while PATCH / bulk-status / the "engaged"
// and "excavate" backfills stamp worked_at (and PATCH reviewed_at). So
// reviewed_at IS NULL + worked_at IS NULL + work_reason IS NULL isolates the
// ingestion verdicts, and a hand-set verdict is never downgraded. Promoted rows
// are skipped. Idempotent.
export async function backfillRelationship(windowDays = 120, dryRun = true): Promise<RelationshipBackfillResult> {
  const supabase = getSupabaseAdmin()
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString()
  const result: RelationshipBackfillResult = {
    window_days: windowDays,
    scanned: 0,
    by_status: { already_engaged: 0, unworked: 0, rejected: 0 },
    returning_to_board: 0,
    returning_with_badge: 0,
    by_kind: {},
    by_relationship: {},
    samples: [],
    changed_ids: [],
    errors: [],
    dry_run: dryRun,
  }

  // A failed roster load must abort: with an empty roster every row would read
  // as "no relationship" and return to the board.
  const roster = await loadRelationshipRoster()
  if (roster.length === 0) throw new Error('CRM roster is empty — refusing to re-evaluate against nothing')

  const rows: Record<string, unknown>[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('discoveries')
      .select('id, title, status, discovery_kind, sector, project_type, brief_summary, tags, region, country, main_actors, developer, architect, government_body, source_org, named_firms, verified_principal, engaged_company_id, engaged_company_name')
      .eq('work_status', 'already_engaged')
      .is('reviewed_at', null)
      .is('worked_at', null)
      .is('work_reason', null)
      .is('promoted_to_opportunity_id', null)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .range(from, from + 999)
    if (error) throw new Error(`relationship select failed: ${error.message}`)
    rows.push(...((data ?? []) as Record<string, unknown>[]))
    if (!data || data.length < 1000) break
  }
  result.scanned = rows.length

  for (const row of rows) {
    const crm = matchEngagement(engagementEntities(row), roster)
    const relationship = crm?.relationship ?? 'no match'
    result.by_relationship[relationship] = (result.by_relationship[relationship] ?? 0) + 1

    if (crm?.engaged) {
      result.by_status.already_engaged++
      // Keep the verdict; point the badge at the firm that justifies it.
      if (!dryRun && row.engaged_company_name !== crm.company_name) {
        const { error } = await supabase
          .from('discoveries')
          .update({ engaged_company_id: crm.company_id || null, engaged_company_name: crm.company_name })
          .eq('id', row.id)
        if (error) result.errors.push(`update ${String(row.id).slice(0, 8)}: ${error.message}`)
      }
      continue
    }

    const gate0 = regateRow(row)
    const outcome = gate0 ? 'rejected' : 'unworked'
    result.by_status[outcome]++
    const kind = (row.discovery_kind as string) || 'project_launch'
    if (outcome === 'unworked' && row.status === 'active') {
      result.returning_to_board++
      if (crm) result.returning_with_badge++
      result.by_kind[kind] = (result.by_kind[kind] ?? 0) + 1
      if (result.samples.length < 40) {
        result.samples.push({
          id: row.id as string,
          title: String(row.title).slice(0, 90),
          kind,
          firm: crm?.company_name ?? null,
          relationship,
          outcome,
        })
      }
    }
    result.changed_ids.push(row.id as string)
    if (dryRun) continue

    const { error } = await supabase
      .from('discoveries')
      .update({
        already_engaged: false,
        engaged_company_id: crm?.company_id || null,
        engaged_company_name: crm?.company_name ?? null,
        work_status: outcome,
        work_reason: gate0 ? `ingestion gate-0: ${gate0}` : null,
      })
      .eq('id', row.id)
      // Re-assert the guard at write time: a verdict written since the select
      // (a run PATCHing the row) must win.
      .eq('work_status', 'already_engaged')
      .is('reviewed_at', null)
      .is('worked_at', null)
    if (error) result.errors.push(`update ${String(row.id).slice(0, 8)}: ${error.message}`)
  }

  return result
}

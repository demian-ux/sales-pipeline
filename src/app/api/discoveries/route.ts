// GET /api/discoveries — list with filters (ported from Terminal's
// /api/opportunities). Returns the Discovery rows the feed page renders.
// POST /api/discoveries — manual creation (2026-07-28; widened 2026-11-30 for
// signals read by hand: kind, signal_type, key_date*, approval_stage, city,
// project_name and firm_names, which stores a reason on each named pool firm).
// Out-of-feed signals
// (agent research runs, manual sweeps, the migrated bench ledger) enter the
// same machinery as ingested rows: work_status/re_arm_at and the board's
// auto-re-arm apply to them identically.

import { randomUUID } from 'crypto'
import { type NextRequest } from 'next/server'
import { z } from 'zod'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { normalizeDiscoveryKind } from '@/lib/discoveries/kind'
import { DISCOVERY_BOARD_STATUSES, WORK_STATUSES, GEOS, WORK_CATEGORIES, KEY_DATE_KINDS } from '@/lib/vocab'
import { makeAddressKey, makeProjectKey } from '@/lib/discoveries/project-key'
import { carryVerdict } from '@/lib/discoveries/verdict-carry'
import { CONSUMING_STATUSES, type WorkStatus } from '@/lib/types'
import { loadLandsOn, loadPoolRefs, insertSignalReasons } from '@/lib/firm-pool/reasons'
import { SIGNAL_TYPE_LABELS } from '@/lib/discoveries/signal-type'
import { APPROVAL_STAGES } from '@/lib/discoveries/key-date'
import type { SignalType } from '@/lib/types'
import { entityMatches } from '@/lib/discoveries/engagement'

// Every query param this route understands. An unknown param is a 400, not a
// silent no-op: `?kind=upstream_signal` used to be ignored, so a run that asked
// for signals got launches back and never knew (2026-07-14).
const KNOWN_PARAMS = new Set([
  'region', 'country', 'city', 'sector', 'opportunity_type', 'client_type',
  'score_min', 'source', 'date_from', 'date_to', 'status', 'search',
  'discovery_kind', 'kind', 'sort_by', 'tenure', 'sector_fit', 'fit_tier',
  'signal_type', 'geo', 'work_category', 'briefs_status', 'future_work_test',
  'engagement', 'work_status', 'show_worked', 'hide_disqualified',
  'created_after', 'created_before',
  'limit', 'offset',
])

// UI filter values (snake_case) → stored region values (display strings from
// the analysis prompt). Previously this worked only because ILIKE treats `_`
// as a single-char wildcard ("new_york" happened to match "New York").
const REGION_VALUES: Record<string, string> = {
  new_york:    'New York',
  miami:       'Miami',
  california:  'California',
  seattle:     'Seattle',
  us_other:    'US Other',
  caribbean:   'Caribbean',
  middle_east: 'Middle East',
  france:      'France',   // legacy rows only — new analyses file France under Europe
  europe:      'Europe',
  other:       'Other',
}

// The list view renders ~10 fields — exclude the heavy text columns
// (raw_content ~5KB + deep_analysis ~4KB per row) from the payload.
const LIST_COLUMNS =
  'id, created_at, title, date_published, source, source_url, source_type, ' +
  'region, city, country, sector, project_type, opportunity_type, target_client_types, ' +
  'investment_size, timeline, main_actors, developer, architect, government_body, ' +
  'brief_summary, why_it_matters, suggested_action, tags, ' +
  'signal_tier, discovery_score, urgency_score, confidence_score, ' +
  'signal_type, project_name, project_key, already_engaged, engaged_company_name, ' +
  'tenure, has_for_sale_residential, project_stage, sector_fit, ' +
  'viz_buyer_role, viz_buyer_entity, incumbent_viz, est_scale_vs_floor, ' +
  'icp_fit_score, fit_tier, fit_reason, partner_radar, combined_score, ' +
  'discovery_kind, source_org, signal_event, beneficiary_segment, outreach_angle, ' +
  'opportunity_score, suggested_target_firms, ' +
  'program_scope, briefs_status, work_categories, geo, future_work_test, future_work_reason, ' +
  'buyer_committed, programmatic_scope, ' +
  'verified_principal, excavation_status, deployment_horizon, intent_evidence, entitlement_evidence, ' +
  'work_status, work_reason, worked_at, reviewed_at, re_arm_at, ' +
  'key_date, key_date_kind, key_date_evidence, approval_stage, ' +
  'status, promoted_to_opportunity_id'

export async function GET(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }

  const sp = request.nextUrl.searchParams

  const unknown = [...sp.keys()].filter((k) => !KNOWN_PARAMS.has(k))
  if (unknown.length) {
    return Response.json(
      { error: `Unknown query param(s): ${unknown.join(', ')}. An ignored filter reads like a working one — rejecting instead.` },
      { status: 400 },
    )
  }
  const region     = sp.get('region')           ?? ''
  const country    = sp.get('country')          ?? ''
  const city       = sp.get('city')             ?? ''
  const sector     = sp.get('sector')           ?? ''
  const oppType    = sp.get('opportunity_type') ?? ''
  const clientType = sp.get('client_type')      ?? ''
  const scoreMin   = parseInt(sp.get('score_min') ?? '0', 10)
  const source     = sp.get('source')           ?? ''
  const dateFrom   = sp.get('date_from')        ?? ''
  const dateTo     = sp.get('date_to')          ?? ''
  // 'all' means "every board bucket" — it used to fall through as an invalid
  // enum value and silently return []. Anything else must be a real bucket.
  const status     = sp.get('status')           ?? 'active'
  if (status !== 'all' && !DISCOVERY_BOARD_STATUSES.includes(status as never)) {
    return Response.json(
      { error: `Invalid status: ${status} — expected ${DISCOVERY_BOARD_STATUSES.join(' | ')} | all` },
      { status: 400 },
    )
  }
  const search     = sp.get('search')           ?? ''
  // Which discovery mode's board to show. Defaults to the original launch
  // pipeline so the existing board (and legacy rows, which default to
  // 'project_launch') is unchanged; the board toggle sends the other value.
  // Accepts 'upstream_signal' as an alias for the stored 'opportunity_signal'
  // (the value-lane consumer uses that name); '' means all kinds. `kind` is
  // accepted as a spelling of `discovery_kind` — it used to be ignored, which
  // handed launches to a caller that asked for signals.
  // A comma-separated list is accepted (e.g. 'offering_plan,permit_filing' —
  // the board's NY-filings view); each token is normalized and validated.
  const VALID_KINDS = ['project_launch', 'opportunity_signal', 'offering_plan', 'permit_filing']
  const rawKind = sp.get('discovery_kind') ?? sp.get('kind')
  const discoveryKinds = rawKind?.includes(',')
    ? rawKind.split(',').map((k) => normalizeDiscoveryKind(k.trim()))
    : [normalizeDiscoveryKind(rawKind)]
  for (const k of discoveryKinds) {
    if (k && !VALID_KINDS.includes(k)) {
      return Response.json(
        { error: `Invalid discovery_kind: ${rawKind} — expected project_launch | opportunity_signal | upstream_signal | offering_plan | permit_filing (comma-separated ok)` },
        { status: 400 },
      )
    }
  }
  const discoveryKind = discoveryKinds.filter(Boolean)
  // Sort: 'combined' (blended fit×deal, default) | 'score' (raw discovery_score)
  // | 'date' | 're_arm' (soonest re-arm first, undated holds last — bench view)
  // | 'key_date' (rows whose key date is still ahead, soonest first; then the
  //   rest — undated or already past — by combined score).
  const sortParam  = sp.get('sort_by')
  const sortBy     = sortParam === 'date' ? 'date' : sortParam === 'score' ? 'score' : sortParam === 're_arm' ? 're_arm' : sortParam === 'created_at' ? 'created_at' : sortParam === 'key_date' ? 'key_date' : 'combined'
  // Row-creation window (2026-08-27): "what did today's runs save" used to
  // require paginating every row and filtering client-side. These filter on
  // created_at (when WE saved it), unlike date_from/date_to (article pub date).
  const createdAfter  = sp.get('created_after')  ?? ''
  const createdBefore = sp.get('created_before') ?? ''
  for (const [name, v] of [['created_after', createdAfter], ['created_before', createdBefore]] as const) {
    if (v && Number.isNaN(new Date(v).getTime())) {
      return Response.json({ error: `${name}: must be an ISO date or timestamp` }, { status: 400 })
    }
  }
  const tenure     = sp.get('tenure')            ?? ''
  const sectorFit  = sp.get('sector_fit')        ?? ''
  const fitTier    = sp.get('fit_tier')          ?? ''
  const signalType = sp.get('signal_type')       ?? ''
  // Upstream-signal filters (2026-07-10). geo + work_category are the firm-pool
  // join keys; future_work_test isolates the pre-award keepers; briefs_status
  // buckets by award state. Used by the weekly value-lane run.
  const geo          = sp.get('geo')             ?? ''
  const workCategory = sp.get('work_category')   ?? ''
  const briefsStatus = sp.get('briefs_status')   ?? ''
  const futureWork   = sp.get('future_work_test') ?? ''   // 'true' | 'false' | ''
  // 'engaged' = only worked firms | 'new' = only firms not yet in the CRM | '' = all
  const engagement = sp.get('engagement')        ?? ''
  // Work-tracking filter (2026-07-06). Default board hides worked material
  // (held/rejected/already_engaged) so runs judge only what's new. Pass an
  // explicit work_status to isolate one bucket (e.g. 'already_engaged' for the
  // existing-account view), or show_worked=true to reveal everything.
  const workStatus = sp.get('work_status')       ?? ''
  if (workStatus && workStatus !== 'all' && !WORK_STATUSES.includes(workStatus as never)) {
    return Response.json(
      { error: `Invalid work_status: ${workStatus} — expected ${WORK_STATUSES.join(' | ')} | all` },
      { status: 400 },
    )
  }
  // status=all promises "every row" — so it also disables the worked-material
  // and disqualified hides (both still overridable explicitly). Before
  // 2026-08-27 those defaults applied even under status=all, so an API consumer
  // paginating "everything" silently missed every held/rejected/already_engaged/
  // disqualified row and read fresh runs as an insert failure.
  const showWorked = sp.get('show_worked') === 'true' || (status === 'all' && sp.get('show_worked') !== 'false')
  // Hide disqualified is ON unless explicitly disabled (or status=all), but
  // never overrides an explicit fit_tier filter.
  const hideDisqParam = sp.get('hide_disqualified')
  const hideDisq   = hideDisqParam === 'true' ? true : hideDisqParam === 'false' ? false : status !== 'all'
  const limit      = Math.min(parseInt(sp.get('limit') ?? '50', 10), 100)
  const offset     = parseInt(sp.get('offset') ?? '0', 10)

  // Exact count, not estimated: `total` is how a paging consumer knows whether
  // it has seen everything, so an estimate is worse than useless there.
  const todayIso = new Date().toISOString().slice(0, 10)
  // `phase` only matters for sort_by=key_date, which is served as two ordered
  // slices (PostgREST cannot order by "is the date still ahead"): 'upcoming' =
  // key_date today or later, soonest first; 'rest' = undated or past.
  const build = (phase: 'all' | 'upcoming' | 'rest') => {
  let query = getSupabaseAdmin()
    .from('discoveries')
    .select(LIST_COLUMNS, { count: 'exact' })

  if (phase === 'upcoming') {
    query = query
      .gte('key_date', todayIso)
      .order('key_date', { ascending: true })
      .order('combined_score', { ascending: false, nullsFirst: false })
  } else if (phase === 'rest') {
    query = query
      .or(`key_date.is.null,key_date.lt.${todayIso}`)
      .order('combined_score', { ascending: false, nullsFirst: false })
      .order('date_published', { ascending: false, nullsFirst: false })
  } else if (sortBy === 'created_at') {
    query = query.order('created_at', { ascending: false })
  } else if (sortBy === 're_arm') {
    // Ascending with nulls LAST: overdue re-arms first, undated holds at the end.
    query = query
      .order('re_arm_at', { ascending: true, nullsFirst: false })
      .order('combined_score', { ascending: false, nullsFirst: false })
  } else if (sortBy === 'date') {
    query = query
      .order('date_published', { ascending: false, nullsFirst: false })
      .order('combined_score', { ascending: false, nullsFirst: false })
  } else if (sortBy === 'score') {
    query = query
      .order('discovery_score', { ascending: false, nullsFirst: false })
      .order('date_published', { ascending: false, nullsFirst: false })
  } else {
    query = query
      .order('combined_score', { ascending: false, nullsFirst: false })
      .order('date_published', { ascending: false, nullsFirst: false })
  }

  if (discoveryKind.length === 1) query = query.eq('discovery_kind', discoveryKind[0])
  else if (discoveryKind.length > 1) query = query.in('discovery_kind', discoveryKind)
  if (status !== 'all') query = query.eq('status', status)
  if (region)        query = query.ilike('region', REGION_VALUES[region] ?? region)
  if (country)       query = query.ilike('country', `%${country}%`)
  if (city)          query = query.ilike('city', `%${city}%`)
  if (sector)        query = query.eq('sector', sector)
  if (source)        query = query.ilike('source', `%${source}%`)
  if (scoreMin > 0)  query = query.gte('discovery_score', scoreMin)
  if (createdAfter)  query = query.gte('created_at', createdAfter)
  if (createdBefore) query = query.lte('created_at', /^\d{4}-\d{2}-\d{2}$/.test(createdBefore) ? createdBefore + 'T23:59:59' : createdBefore)
  if (dateFrom)      query = query.gte('date_published', dateFrom)
  if (dateTo)        query = query.lte('date_published', dateTo + 'T23:59:59')
  if (oppType)       query = query.contains('opportunity_type', [oppType])
  if (clientType)    query = query.contains('target_client_types', [clientType])
  if (tenure)        query = query.eq('tenure', tenure)
  if (sectorFit)     query = query.eq('sector_fit', sectorFit)
  if (fitTier)       query = query.eq('fit_tier', fitTier)
  if (signalType)    query = query.eq('signal_type', signalType)
  if (geo)           query = query.eq('geo', geo)
  if (briefsStatus)  query = query.eq('briefs_status', briefsStatus)
  if (workCategory)  query = query.contains('work_categories', [workCategory])
  if (futureWork === 'true')  query = query.eq('future_work_test', true)
  if (futureWork === 'false') query = query.eq('future_work_test', false)
  if (engagement === 'engaged') query = query.eq('already_engaged', true)
  if (engagement === 'new')     query = query.eq('already_engaged', false)
  // Work-status: an explicit value isolates that bucket; otherwise hide worked
  // material unless show_worked / engagement=engaged asked to reveal it.
  // `benched` (reviewed and kept) is NOT hidden — runs still consider bench
  // items; it's `unworked` that now means never-reviewed. A held row whose
  // re_arm_at has arrived comes back to the board on its own (2026-07-14).
  if (workStatus && workStatus !== 'all') {
    query = query.eq('work_status', workStatus)
  } else if (!showWorked && workStatus !== 'all' && engagement !== 'engaged') {
    const today = new Date().toISOString().slice(0, 10)
    query = query.or(
      'work_status.is.null,' +
      'work_status.not.in.(held,rejected,already_engaged,value-batch-consumed),' +
      `and(work_status.eq.held,re_arm_at.lte.${today})`,
    )
  }
  // Drop disqualified rows but KEEP legacy null-tier rows (going-forward only).
  if (hideDisq && !fitTier) query = query.or('fit_tier.is.null,fit_tier.neq.disqualified')
  if (search)        query = query.or(`title.ilike.%${search}%,brief_summary.ilike.%${search}%`)

  return query
  }

  let data: unknown[] | null = null
  let error: { code?: string; message: string } | null = null
  let count: number | null = null
  if (sortBy === 'key_date') {
    // Two slices stitched into one page. A range past the end of a slice is a
    // PostgREST 416 (PGRST103) — read as "nothing there", not as a failure.
    const pastEnd = (e: { code?: string } | null) => e?.code === 'PGRST103'
    const head = await build('upcoming').range(0, 0)
    const upcomingCount = head.error ? 0 : head.count ?? 0
    error = head.error && !pastEnd(head.error) ? head.error : null
    const rows: unknown[] = []
    if (!error && offset < upcomingCount) {
      const up = await build('upcoming').range(offset, Math.min(offset + limit, upcomingCount) - 1)
      if (up.error && !pastEnd(up.error)) error = up.error
      rows.push(...(up.data ?? []))
    }
    if (!error) {
      const restOffset = Math.max(0, offset - upcomingCount)
      const want = limit - rows.length
      // Always query the rest slice (at least one row) so `total` is exact.
      const rest = await build('rest').range(restOffset, restOffset + Math.max(want, 1) - 1)
      if (rest.error && !pastEnd(rest.error)) error = rest.error
      if (want > 0) rows.push(...(rest.data ?? []).slice(0, want))
      const restCount = rest.count ?? (pastEnd(rest.error) ? (await build('rest').range(0, 0)).count ?? 0 : 0)
      count = upcomingCount + restCount
    }
    data = rows
  } else {
    const res = await build('all').range(offset, offset + limit - 1)
    data = res.data
    error = res.error
    count = res.count
  }


  if (error) {
    console.error('[discoveries] error:', error.message)
    // 42703 = undefined column. A migration hasn't been applied yet — the
    // LIST_COLUMNS / filters reference columns that don't exist (Opportunity
    // Signals 2026-06-25, or the cold-supply fixes 2026-07-06: work_status,
    // verified_principal, …). Surface an actionable message, not a generic 500.
    if (error.code === '42703') {
      return Response.json(
        { error: 'Database is missing columns from a pending migration — apply the latest file in supabase/migrations/ (2026-07-14_review_state.sql, 2026-07-06_cold_supply_fixes.sql), or re-run supabase/schema.sql.', code: '42703' },
        { status: 503 },
      )
    }
    return Response.json({ error: error.message }, { status: 500 })
  }

  // `kind` mirrors `discovery_kind` in every row: the filter param is spelled
  // `kind`, so consumers kept looking for a `kind` field and found nothing.
  // lands_on (2026-11-30): the pool firms each row gives a reason to write to —
  // the card's "Cae sobre" line. The list carries the light form (no last touch
  // date); GET /api/discoveries/{id} has the full one.
  const list = (data as unknown as Record<string, unknown>[] | null) ?? []
  const landsOn = await loadLandsOn(getSupabaseAdmin(), list.map((d) => d.id as string))
  const rows = list.map((d) => ({ ...d, kind: d.discovery_kind, lands_on: landsOn.get(d.id as string) ?? [] }))
  return Response.json({ discoveries: rows, total: count, offset, limit })
}

// ---------------------------------------------------------------------------
// POST — manual discovery creation. Mirrors the PATCH clock semantics in
// [id]/route.ts: reviewed_at stamps now (a manual entry has, by definition,
// been looked at), worked_at only when the work_status is consuming.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const KIND_VALUES = ['project_launch', 'opportunity_signal', 'upstream_signal', 'offering_plan', 'permit_filing'] as const
const SIGNAL_TYPES = Object.keys(SIGNAL_TYPE_LABELS) as [SignalType, ...SignalType[]]

const CreateDiscoveryBody = z
  .object({
    title: z.string({ required_error: 'title is required' }).min(1, 'title is required'),
    // Where this came from — e.g. "Manual bench 2026-07-28" or "Agent research".
    source: z.string({ required_error: 'source is required' }).min(1, 'source is required'),
    // The why-benched line. Mirrors the lead held_reason philosophy: no silent parks.
    work_reason: z.string({ required_error: 'work_reason is required' }).min(1, 'work_reason is required'),
    url: z.string().url('url must be a valid URL').optional(),
    // Aliases for the field names GET returns — clients round-tripping a row
    // sent source_url/brief_summary and got a bare strict-mode 400 (2026-09-17).
    source_url: z.string().url('source_url must be a valid URL').optional(),
    brief_summary: z.string().optional(),
    // `category` lands in `sector` — the launch-lane classification column.
    category: z.string().optional(),
    geo: z.enum(GEOS, { errorMap: () => ({ message: `geo must be one of: ${GEOS.join(' | ')}` }) }).optional(),
    icp_fit_score: z.number().min(0, 'icp_fit_score must be 0–100').max(100, 'icp_fit_score must be 0–100').optional(),
    re_arm_at: z.string().regex(ISO_DATE, 're_arm_at must be YYYY-MM-DD').optional(),
    // NY-native manual lanes (2026-08-04). The AG offering-plan database has no
    // API, so accepted plans enter here with discovery_kind='offering_plan':
    // address+sponsor become the dedup identity, work_categories the value-lane
    // join key (offering plans match new_dev_marketing + development).
    discovery_kind: z.enum(KIND_VALUES).optional(),
    // `kind` is the spelling GET uses for the filter and returns on every row;
    // it was rejected here until 2026-11-30. Same values as discovery_kind.
    kind: z.enum(KIND_VALUES).optional(),
    // The event behind the signal (2026-11-30) — same vocabulary the analyzer
    // writes. approval_stage only goes with approval_filing.
    signal_type: z.enum(SIGNAL_TYPES, { errorMap: () => ({ message: `signal_type must be one of: ${SIGNAL_TYPES.join(' | ')}` }) }).optional(),
    approval_stage: z.enum(APPROVAL_STAGES, { errorMap: () => ({ message: `approval_stage must be one of: ${APPROVAL_STAGES.join(' | ')}` }) }).optional(),
    // The firms the signal names. Each one that matches a pool firm gets a
    // reason to write (firm_reasons) — the response lists them in lands_on.
    firm_names: z.array(z.string().min(1)).max(25, 'firm_names: at most 25').optional(),
    // Where the project is and what it is called — they travel onto the reasons.
    city: z.string().optional(),
    project_name: z.string().optional(),
    address: z.string().optional(),
    sponsor: z.string().optional(),
    work_categories: z.array(z.enum(WORK_CATEGORIES)).optional(),
    // The key date (2026-11-30): the next public date a named party has to
    // present, submit, be heard or launch — read by hand from the source.
    key_date: z.string().regex(ISO_DATE, 'key_date must be YYYY-MM-DD').optional(),
    key_date_kind: z.enum(KEY_DATE_KINDS, { errorMap: () => ({ message: `key_date_kind must be one of: ${KEY_DATE_KINDS.join(' | ')}` }) }).optional(),
    key_date_evidence: z.string().optional(),
    work_status: z.enum(WORK_STATUSES, { errorMap: () => ({ message: `work_status must be one of: ${WORK_STATUSES.join(' | ')}` }) }).default('held'),
    status: z.enum(DISCOVERY_BOARD_STATUSES, { errorMap: () => ({ message: `status must be one of: ${DISCOVERY_BOARD_STATUSES.join(' | ')}` }) }).default('active'),
  })
  .strict()

// Escape ilike wildcards so a title containing % or _ dedups literally.
function escapeIlike(s: string): string {
  return s.replace(/([%_\\])/g, '\\$1')
}

export async function POST(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }

  const json = await request.json().catch(() => null)
  if (!json || typeof json !== 'object') {
    return Response.json({ error: 'Body must be JSON' }, { status: 400 })
  }

  const parsed = CreateDiscoveryBody.safeParse(json)
  if (!parsed.success) {
    const unknownKeys = parsed.error.issues
      .filter((i) => i.code === 'unrecognized_keys')
      .flatMap((i) => (i as { keys?: string[] }).keys ?? [])
    if (unknownKeys.length > 0) {
      return Response.json(
        {
          error: `Unknown fields: ${unknownKeys.join(', ')}`,
          rejected_fields: unknownKeys,
          accepted_fields: Object.keys(CreateDiscoveryBody.shape),
          required_fields: ['title', 'source', 'work_reason'],
        },
        { status: 400 },
      )
    }
    const issue = parsed.error.issues[0]
    const field = issue?.path.join('.') || 'body'
    return Response.json({ error: `${field}: ${issue?.message ?? 'invalid'}` }, { status: 400 })
  }
  const body = { ...parsed.data, url: parsed.data.url ?? parsed.data.source_url }
  if (body.kind && body.discovery_kind && normalizeDiscoveryKind(body.kind) !== normalizeDiscoveryKind(body.discovery_kind)) {
    return Response.json({ error: `kind (${body.kind}) and discovery_kind (${body.discovery_kind}) disagree — send one` }, { status: 400 })
  }
  if (body.approval_stage && body.signal_type !== 'approval_filing') {
    return Response.json({ error: 'approval_stage only applies when signal_type is approval_filing' }, { status: 400 })
  }
  const discoveryKind = body.discovery_kind ?? body.kind
  const supabase = getSupabaseAdmin()

  // Soft dedup against ACTIVE rows: identical title (case-insensitive) or
  // identical non-empty url. Archived/saved rows don't block re-entry.
  const [byTitle, byUrl] = await Promise.all([
    supabase
      .from('discoveries')
      .select('id, title')
      .eq('status', 'active')
      .ilike('title', escapeIlike(body.title.trim()))
      .limit(1),
    body.url
      ? supabase.from('discoveries').select('id, title').eq('status', 'active').eq('source_url', body.url).limit(1)
      : Promise.resolve({ data: null, error: null }),
  ])
  for (const res of [byTitle, byUrl]) {
    if (res.error) {
      if (res.error.code === '42703') {
        return Response.json(
          { error: 'Database is missing columns from a pending migration — apply the latest files in supabase/migrations/ or re-run supabase/schema.sql.', code: '42703' },
          { status: 503 },
        )
      }
      return Response.json({ error: res.error.message }, { status: 500 })
    }
    const dup = res.data?.[0]
    if (dup) {
      return Response.json(
        { error: `Duplicate of active discovery ${dup.id} ("${dup.title}")`, duplicate_of: dup.id },
        { status: 409 },
      )
    }
  }

  const now = new Date().toISOString()
  const ws = body.work_status as WorkStatus
  const row: Record<string, unknown> = {
    title: body.title.trim(),
    source: body.source.trim(),
    // source_url is NOT NULL UNIQUE in the schema — synthesize a unique
    // placeholder when the signal has no URL (agent research, verbal leads).
    source_url: body.url ?? `manual://${randomUUID()}`,
    source_type: 'manual',
    status: body.status,
    work_status: ws,
    work_reason: body.work_reason.trim(),
    re_arm_at: body.re_arm_at ?? null,
    // Same two clocks as PATCH /api/discoveries/[id]: a manual entry is by
    // definition reviewed; it is "worked" only if it enters in a consuming state.
    reviewed_at: now,
    worked_at: CONSUMING_STATUSES.includes(ws) ? now : null,
  }
  if (body.brief_summary?.trim()) row.brief_summary = body.brief_summary.trim()
  if (body.category) row.sector = body.category
  if (body.geo) row.geo = body.geo
  if (body.icp_fit_score !== undefined) row.icp_fit_score = body.icp_fit_score
  if (discoveryKind) row.discovery_kind = normalizeDiscoveryKind(discoveryKind)
  if (body.signal_type) row.signal_type = body.signal_type
  if (body.approval_stage) row.approval_stage = body.approval_stage
  if (body.city?.trim()) row.city = body.city.trim()
  if (body.sponsor) row.developer = body.sponsor.trim()
  if (body.work_categories?.length) row.work_categories = body.work_categories
  if (body.key_date) {
    row.key_date = body.key_date
    row.key_date_kind = body.key_date_kind ?? 'other'
    if (body.key_date_evidence?.trim()) row.key_date_evidence = body.key_date_evidence.trim()
  }
  if (body.address) {
    // The filing identity: dedup future ingested articles about the same
    // project onto this row (address + city 'New York' for NY filings).
    row.project_name = body.address.trim()
    row.project_key = makeProjectKey(body.address, body.geo === 'nyc' ? 'New York' : null)
  } else if (body.project_name?.trim()) {
    row.project_name = body.project_name.trim()
    row.project_key = makeProjectKey(body.project_name, body.city ?? null)
  }
  // The address identity (2026-12-01): a hand-loaded row titled "419 NE 19th
  // Street, Edgewater (…)" used to carry no key at all, so the ingested articles
  // about the same tower never collapsed onto it.
  const addressKey = makeAddressKey({ names: [body.address, body.project_name, body.title], texts: [body.brief_summary] })
  if (addressKey) row.address_key = addressKey

  let { data, error } = await supabase.from('discoveries').insert(row).select().single()
  // address_key arrived with migrations/2026-12-01_address_key.sql; until it is
  // applied, save the row without it rather than refuse the load.
  if (error && (error.code === 'PGRST204' || error.code === '42703') && /address_key/.test(error.message)) {
    delete row.address_key
    ;({ data, error } = await supabase.from('discoveries').insert(row).select().single())
  }

  if (error) {
    if (error.code === '42703') {
      return Response.json(
        { error: 'Database is missing columns from a pending migration — apply the latest files in supabase/migrations/ or re-run supabase/schema.sql.', code: '42703' },
        { status: 503 },
      )
    }
    // 23505 = unique violation on source_url — same signal as the soft dedup,
    // just raced or non-active. Report it as a conflict, not a server error.
    if (error.code === '23505') {
      return Response.json({ error: `A discovery with url ${body.url} already exists` }, { status: 409 })
    }
    console.error('[discoveries] insert error:', error.message)
    return Response.json({ error: error.message }, { status: 500 })
  }

  // Reasons to write (2026-11-30): each named firm that is in the pool gets a
  // signal reason from this discovery — unless it enters already rejected.
  // Additive: a failure is reported in the response, the discovery stands.
  let landsOn: unknown[] = []
  let reasonErrors: string[] = []
  let unmatched: string[] = []
  if (body.firm_names?.length && ws !== 'rejected') {
    try {
      const pool = await loadPoolRefs(supabase)
      const result = await insertSignalReasons(supabase, pool, body.firm_names, {
        discovery_id: data.id,
        reason: body.title.trim(),
        project_name: (row.project_name as string | undefined) ?? null,
        project_city: body.city ?? null,
        key_date: body.key_date ?? null,
        key_date_kind: body.key_date ? body.key_date_kind ?? 'other' : null,
        source_url: body.url ?? null,
        created_by: 'run',
      })
      reasonErrors = result.errors
      landsOn = (await loadLandsOn(supabase, [data.id], { withTouches: true })).get(data.id) ?? []
      const landed = new Set(result.firms.map((f) => f.name))
      // Names that matched no contactable pool firm — said out loud, so a run
      // knows which firms still have to be added to the pool.
      unmatched = body.firm_names.filter((n) => ![...landed].some((l) => entityMatches(n, l)))
    } catch (err) {
      reasonErrors = [err instanceof Error ? err.message : String(err)]
    }
  }

  // A row loaded with a verdict carries it to the unjudged rows of the same
  // project already on the board (verdict-carry.ts).
  const carried = await carryVerdict(supabase, data)

  return Response.json(
    {
      discovery: { ...data, kind: data.discovery_kind, lands_on: landsOn },
      ...(carried.carried_to.length || carried.reasons_dismissed || carried.reasons_repointed ? { carried } : {}),
      ...(body.firm_names?.length ? { firm_names_unmatched: unmatched } : {}),
      ...(reasonErrors.length ? { reason_errors: reasonErrors } : {}),
    },
    { status: 201 },
  )
}

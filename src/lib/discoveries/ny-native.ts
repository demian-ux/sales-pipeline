// NY-native structured signal sourcing (2026-08-04). NY doesn't announce via
// press — it files papers. This module reads the filings the RSS lanes can't:
//
//   socrata_dob        DOB NOW new-building filings (NYC Open Data, JSON)
//                      → discovery_kind 'permit_filing', COLD-early, medium score
//   socrata_zap        DCP ZAP / ULURP project data (NYC Open Data, JSON)
//                      → discovery_kind 'opportunity_signal' (VALUE lane),
//                        work_categories development+architecture, geo nyc
//   ag_offering_plans  NYS AG offering-plan database — NO public API, and the
//                      JSP search app is not reliably scrapable headless. The
//                      lane exists as a MANUAL step: enter accepted plans via
//                      POST /api/discoveries with discovery_kind 'offering_plan'
//                      (see docs/ny-native-sources.md). The source row is kept
//                      ACTIVE so every run logs the manual step in
//                      failed_sources — visible, never silent (fixpack ronda 2).
//
// Rows enter the same discoveries table + dedup machinery as ingested articles
// (findPriorDiscovery on project_key = address/name + city), so a filing that
// later hits the press collapses onto the same row instead of duplicating.

import { getSupabaseAdmin } from '@/lib/supabase'
import { makeAddressKey, makeProjectKey } from './project-key'
import { findPriorDiscovery, hasInheritedVerdict, noteDuplicateUrl } from './dedup'
import { gate0Reason } from './gate0'
import type { IngestProgress } from './processor'
import { recordSourceOutcomes } from './source-health'

export const STRUCTURED_SOURCE_TYPES = ['socrata_dob', 'socrata_zap', 'ag_offering_plans'] as const

export interface StructuredSourceRow {
  name: string
  url: string
  source_type?: string | null
}

export function isStructuredSource(source: StructuredSourceRow): boolean {
  return (STRUCTURED_SOURCE_TYPES as readonly string[]).includes(source.source_type ?? '')
}

// The ZAP query (a filter on dcp_visibility plus a sort over the whole dataset)
// answers in 6–8s on a good day (measured 2026-12-01), so 15s tripped on a slow
// one and the source read "degraded: This operation was aborted". Thirty
// seconds, one retry, and only the columns the lane reads.
const FETCH_TIMEOUT_MS = 30_000
const FETCH_ATTEMPTS = 2
const ZAP_COLUMNS = 'project_id,project_name,project_brief,primary_applicant,app_filed_date,current_milestone,ulurp_non,ulurp_numbers'
const LOOKBACK_DAYS = 120
const MAX_RECORDS_PER_SOURCE = 100
// DOB thresholds (handoff A3): towers or big-budget only.
const DOB_MIN_STORIES = 15
const DOB_MIN_COST = 50_000_000
// ZAP thresholds (handoff A2): only major residential/mixed-use — small-ULURP
// noise is enormous.
const ZAP_MIN_UNITS = 100
const ZAP_MIN_SQFT = 200_000

// Corridor whitelist (handoff A3) — gates BROOKLYN only (the waterfront:
// Williamsburg / Greenpoint / Dumbo). A Manhattan filing that clears the size
// bar qualifies anywhere: the canonical converted hook (Extell 65th St) sits on
// none of the named corridors, so a strict Manhattan whitelist would have
// dropped the exact filings this lane exists for. Matched against address +
// job description; street names arrive as "KENT AVENUE" so neighborhood words
// only hit via the description — borough+size is the real Brooklyn filter,
// corridor words narrow it when present.
const DOB_BROOKLYN_CORRIDORS = [
  'williamsburg', 'greenpoint', 'dumbo', 'kent avenue', 'river street',
  'west street', 'commercial street', 'water street', 'front street', 'wythe',
]

type JsonRecord = Record<string, unknown>

// A normalized filing ready to insert as a discovery row.
interface StructuredSignal {
  discovery_kind: 'permit_filing' | 'opportunity_signal'
  title: string
  project_name: string
  // When set, overrides project_name as the dedup identity — used by multi-lot
  // DOB clusters, which are keyed by owner+week rather than any single address.
  project_key_name?: string
  source_url: string
  date_published: string | null
  brief_summary: string
  why_it_matters: string
  developer: string | null
  signal_tier: 'strong_opportunity' | 'watchlist'
  discovery_score: number
  // opportunity_signal extras (ZAP)
  source_org?: string | null
  signal_event?: string | null
  program_scope?: string | null
  work_categories?: string[]
  tags: string[]
}

/**
 * Run every structured (non-RSS) source for a mode, sharing the RSS runner's
 * progress object + run record. Failures are per-source (failed_sources), never
 * a reason to abort the run.
 */
export async function runStructuredIngestion(
  sources: StructuredSourceRow[],
  progress: IngestProgress,
  deadlineMs?: number,
): Promise<void> {
  const seenProjectKeys = new Set<string>()

  for (const source of sources) {
    if (deadlineMs && Date.now() > deadlineMs) {
      progress.errors.push(`Time budget reached before structured source ${source.name}`)
      return
    }
    try {
      const signals = await fetchStructuredSource(source, progress)
      for (const signal of signals) {
        const outcome = await insertStructuredSignal(signal, source.name, seenProjectKeys)
        if (outcome === 'inserted') progress.articles_new++
        else if (outcome === 'duplicate') progress.raw_articles_duplicate++
      }
      await recordSourceOutcomes([{ url: source.url, ok: true }])
    } catch (err) {
      const msg = `${source.name}: ${err instanceof Error ? err.message : String(err)}`
      progress.errors.push(msg)
      progress.failed_sources.push(source.name)
      console.error(`[ingest] Structured source failed: ${msg}`)
      // No-op for the AG manual lane (recordSourceOutcomes skips it by design).
      await recordSourceOutcomes([{ url: source.url, ok: false, error: msg }])
    }
  }
}

async function fetchStructuredSource(
  source: StructuredSourceRow,
  progress: IngestProgress,
): Promise<StructuredSignal[]> {
  switch (source.source_type) {
    case 'socrata_dob':
      return fetchDobFilings(source, progress)
    case 'socrata_zap':
      return fetchZapProjects(source, progress)
    case 'ag_offering_plans':
      // Deliberate loud failure (fixpack ronda 2: silence looks like success).
      // The source is kept ACTIVE so every offering_plan run records this in
      // failed_sources — surfaced by the board's failed-feeds banner — until
      // the sweep enters the week's plans manually or the AG exposes an API.
      throw new Error(
        'manual lane — the AG database has no API; enter this week\'s offering plans via POST /api/discoveries with discovery_kind=offering_plan (docs/ny-native-sources.md)',
      )
    default:
      throw new Error(`Unknown structured source_type: ${source.source_type}`)
  }
}

// ── DOB NOW new-building filings (Socrata) ──────────────────────────────────

async function fetchDobFilings(source: StructuredSourceRow, progress: IngestProgress): Promise<StructuredSignal[]> {
  const since = lookbackIso()
  // Borough + size are filtered SERVER-side (Socrata ::number casts verified
  // live 2026-08-04): the 100-record window must contain only qualifying
  // filings — the most-recent-citywide window is 95%+ small outer-borough homes
  // and would starve the lane.
  const where =
    `job_type='New Building' AND (borough='Manhattan' OR borough='Brooklyn')` +
    ` AND (proposed_no_of_stories::number >= ${DOB_MIN_STORIES} OR initial_cost::number >= ${DOB_MIN_COST})` +
    ` AND filing_date>'${since}'`
  const url =
    `${source.url}?$limit=${MAX_RECORDS_PER_SOURCE}&$order=filing_date%20DESC` +
    `&$where=${encodeURIComponent(where)}`
  const records = await fetchJsonArray(url)
  progress.articles_found += records.length

  interface DobFiling {
    address: string
    borough: string
    description: string
    stories: number
    cost: number
    owner: string | null
    jobId: string
    filed: string | null
  }

  const filings: DobFiling[] = []
  for (const r of records) {
    const borough = str(r, 'borough').toLowerCase()
    const address = [str(r, 'house_no', 'house__', 'house_number'), str(r, 'street_name')]
      .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
    const description = str(r, 'job_description')
    if (!address) { progress.articles_skipped_irrelevant++; continue }
    if (borough === 'brooklyn' && !matchesBrooklynCorridor(`${address} ${description}`)) {
      progress.articles_skipped_irrelevant++
      continue
    }
    filings.push({
      address,
      borough,
      description,
      stories: num(r, 'proposed_no_of_stories'),
      cost: num(r, 'initial_cost'),
      owner: str(r, 'owner_s_business_name', 'owner_business_name') || null,
      jobId: str(r, 'job_filing_number', 'job__', 'job_number') || address,
      filed: str(r, 'filing_date') || null,
    })
  }

  // Multi-lot clustering (fixpack ronda 2): same owner + same filing week = ONE
  // project split across lots (the E 125th cluster arrived as 7 rows). The lot
  // with the most stories represents the cluster; the dedup identity becomes
  // owner+week so later lots of the same batch collapse onto it across runs.
  // Filings without an owner can't cluster — they stay address-keyed.
  const groups = new Map<string, DobFiling[]>()
  for (const f of filings) {
    const key = f.owner ? `${f.owner.toLowerCase()}|${filingWeek(f.filed)}` : `addr|${f.address.toLowerCase()}`
    const g = groups.get(key)
    if (g) g.push(f)
    else groups.set(key, [f])
  }

  const signals: StructuredSignal[] = []
  for (const group of groups.values()) {
    group.sort((a, b) => b.stories - a.stories)
    const rep = group[0]
    const isCluster = group.length > 1
    const totalCost = group.reduce((s, f) => s + f.cost, 0)
    const allAddresses = group.map((f) => f.address).join(', ')

    signals.push({
      discovery_kind: 'permit_filing',
      title: isCluster
        ? `NB filings — ${rep.address} +${group.length - 1} lots, ${cap(rep.borough)}`
        : `NB filing — ${rep.address}, ${cap(rep.borough)}`,
      project_name: rep.address,
      project_key_name: isCluster && rep.owner ? `${rep.owner} NB ${filingWeek(rep.filed)}` : undefined,
      source_url: `https://data.cityofnewyork.us/resource/w9ak-ipjd.json#${encodeURIComponent(rep.jobId)}`,
      date_published: rep.filed,
      brief_summary:
        `DOB new-building filing${isCluster ? `s (${group.length} lots: ${allAddresses})` : ` at ${rep.address}`}, ${cap(rep.borough)}: ` +
        `${rep.stories ? `${rep.stories} stories${isCluster ? ' (tallest lot)' : ''}` : 'stories n/a'}, ` +
        `${totalCost ? `est. cost $${Math.round(totalCost / 1_000_000)}M` : 'cost n/a'}` +
        `${rep.owner ? `, owner ${rep.owner}` : ''}. ${rep.description}`.trim(),
      why_it_matters:
        'Pre-design window — the site exists, the design does not. The angle that converted on Extell 65th St. Speculative hook: the draft carries a conditional per the skill.',
      developer: rep.owner,
      signal_tier: 'watchlist',
      discovery_score: 55,
      tags: ['ny-native', 'dob', 'permit', ...(isCluster ? ['multi-lot'] : [])],
    })
  }
  return signals
}

// ISO-ish year-week bucket for clustering ("2026-w31"). Exact ISO week edges
// don't matter — same-batch filings land the same day or one apart.
function filingWeek(filed: string | null): string {
  const d = filed ? new Date(filed) : new Date()
  const jan1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const week = Math.floor((d.getTime() - jan1.getTime()) / (7 * 86_400_000))
  return `${d.getUTCFullYear()}-w${week}`
}

// ── DCP ZAP / ULURP projects (Socrata) ──────────────────────────────────────

async function fetchZapProjects(source: StructuredSourceRow, progress: IngestProgress): Promise<StructuredSignal[]> {
  const since = lookbackIso()
  const url =
    `${source.url}?$limit=${MAX_RECORDS_PER_SOURCE}&$order=app_filed_date%20DESC` +
    `&$select=${ZAP_COLUMNS}` +
    `&$where=${encodeURIComponent(`app_filed_date>'${since}' AND dcp_visibility='General Public'`)}`
  const records = await fetchJsonArray(url)
  progress.articles_found += records.length

  const signals: StructuredSignal[] = []
  for (const r of records) {
    const name = str(r, 'project_name')
    const brief = str(r, 'project_brief')
    const applicant = str(r, 'primary_applicant') || null
    const projectId = str(r, 'project_id')
    if (!name || !projectId) { progress.articles_skipped_irrelevant++; continue }

    // Major residential/mixed-use only: the brief must talk about that kind of
    // program AND clear a scale bar (units or sqft parsed from the brief).
    const residential = /residential|mixed[- ]use|dwelling|apartment|housing|hotel/i.test(brief)
    const units = extractNumber(brief, /([\d,]+)\s*(?:dwelling\s+)?(?:units|dwellings|apartments|residences)/i)
    const sqft = extractNumber(brief, /([\d,]+)\s*(?:sf|sq\.?\s*ft|square[- ]feet|square[- ]foot)/i)
    const major = units >= ZAP_MIN_UNITS || sqft >= ZAP_MIN_SQFT
    if (!residential || !major) { progress.articles_skipped_irrelevant++; continue }

    const stage = str(r, 'current_milestone') || str(r, 'ulurp_non')
    signals.push({
      discovery_kind: 'opportunity_signal',
      title: `ULURP/ZAP — ${name}`,
      project_name: name,
      source_url: `https://zap.planning.nyc.gov/projects/${projectId}`,
      date_published: str(r, 'app_filed_date') || null,
      brief_summary: brief.slice(0, 1200),
      why_it_matters:
        'Rezonings/ULURPs unlock districts years before the buildings — the NY version of Trafford (Brooklyn Marine Terminal came from here). Upstream value-lane signal.',
      developer: applicant,
      source_org: applicant,
      signal_event: `ULURP/ZAP filing${stage ? ` — ${stage}` : ''} (${str(r, 'ulurp_numbers') || projectId})`,
      program_scope: brief.slice(0, 600),
      work_categories: ['development', 'architecture'],
      signal_tier: 'watchlist',
      discovery_score: 60,
      tags: ['ny-native', 'zap', 'ulurp'],
    })
  }
  return signals
}

// ── Persistence (shared) ────────────────────────────────────────────────────

type InsertOutcome = 'inserted' | 'duplicate' | 'error'

async function insertStructuredSignal(
  signal: StructuredSignal,
  sourceName: string,
  seenProjectKeys: Set<string>,
): Promise<InsertOutcome> {
  const supabase = getSupabaseAdmin()

  // Dedup by address/name + city — the handoff's "dirección+sponsor, not just
  // title" requirement: the key IS the address for DOB, the project name for ZAP.
  const projectKey = makeProjectKey(signal.project_key_name ?? signal.project_name, 'New York')
  // A DOB filing is named by its address: store it as the address identity too,
  // so the press piece that later calls the building by a marketing name still
  // collapses onto this row. (A multi-lot cluster is keyed by owner + week, not
  // by any one address — it gets none.)
  const addressKey = signal.project_key_name ? null : makeAddressKey({ names: [signal.project_name] })
  const claims = [projectKey, addressKey ? `addr:${addressKey}` : null].filter((k): k is string => !!k)
  if (claims.length > 0) {
    const prior = await findPriorDiscovery(supabase, {
      project_key: projectKey,
      address_key: addressKey,
      city: 'New York',
      region: 'New York',
      developer: signal.developer,
    })
    if (prior) {
      if (hasInheritedVerdict(prior) || prior.status !== 'archived') {
        await noteDuplicateUrl(supabase, prior.id, signal.source_url)
        return 'duplicate'
      }
    }
    if (claims.some((k) => seenProjectKeys.has(k))) return 'duplicate'
    for (const k of claims) seenProjectKeys.add(k)
  }

  // Gate-0 on the filing text (affordable/conversion noise etc. — handoff A1/C).
  const gate0 = gate0Reason({
    title: signal.title,
    brief_summary: signal.brief_summary,
    region: 'New York',
    country: 'USA',
  })

  const isOpp = signal.discovery_kind === 'opportunity_signal'
  const row: Record<string, unknown> = {
    title: signal.title,
    date_published: signal.date_published,
    source: sourceName,
    source_url: signal.source_url,
    source_type: 'api',

    region: 'New York',
    city: 'New York',
    country: 'USA',
    geo: 'nyc',

    brief_summary: signal.brief_summary,
    why_it_matters: signal.why_it_matters,
    tags: signal.tags,
    developer: signal.developer,

    discovery_kind: signal.discovery_kind,
    signal_tier: signal.signal_tier,
    discovery_score: signal.discovery_score,
    ...(isOpp
      ? {
          opportunity_score: signal.discovery_score,
          source_org: signal.source_org,
          signal_event: signal.signal_event,
          program_scope: signal.program_scope,
          work_categories: signal.work_categories,
          briefs_status: 'unawarded',
          future_work_test: true,
          future_work_reason: 'Entitlement filing — buildings, briefs, and teams all still ahead',
          fit_tier: 'workable',
        }
      : {
          signal_type: 'approval_filing',
        }),

    project_name: signal.project_name,
    project_key: projectKey,
    ...(addressKey ? { address_key: addressKey } : {}),
    work_status: gate0 ? 'rejected' : 'unworked',
    work_reason: gate0 ? `ingestion gate-0: ${gate0}` : null,

    status: 'active',
  }

  let { error } = await supabase.from('discoveries').insert(row)
  // address_key arrived with migrations/2026-12-01_address_key.sql; until it is
  // applied, save the filing without it rather than lose it.
  if (error && (error.code === 'PGRST204' || error.code === '42703') && /address_key/.test(error.message)) {
    delete row.address_key
    ;({ error } = await supabase.from('discoveries').insert(row))
  }

  if (error) {
    if (error.code === '23505') return 'duplicate'
    console.error(`[ingest] structured insert error (${sourceName}):`, error.message)
    return 'error'
  }
  console.log(`[ingest] Saved ${signal.discovery_kind}${gate0 ? ` [gate-0: ${gate0}]` : ''}: "${signal.title.slice(0, 70)}"`)
  return 'inserted'
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function fetchJsonArray(url: string): Promise<JsonRecord[]> {
  let lastError: unknown
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'OakiDiscoveries/1.0 (research reader)' },
      })
      if (!response.ok) {
        // A 4xx is the query's fault and will not improve on a retry.
        const err = new Error(`HTTP ${response.status}`)
        if (response.status < 500 && response.status !== 429) throw Object.assign(err, { final: true })
        throw err
      }
      const data = await response.json()
      if (!Array.isArray(data)) throw Object.assign(new Error('Expected a JSON array (Socrata resource endpoint)'), { final: true })
      return data as JsonRecord[]
    } catch (err) {
      // An abort is our own timeout: say so, instead of "This operation was aborted".
      lastError = controller.signal.aborted ? new Error(`no answer in ${FETCH_TIMEOUT_MS / 1000}s (attempt ${attempt} of ${FETCH_ATTEMPTS})`) : err
      if ((err as { final?: boolean }).final) break
    } finally {
      clearTimeout(timeoutId)
    }
  }
  throw lastError
}

function lookbackIso(): string {
  const d = new Date()
  d.setDate(d.getDate() - LOOKBACK_DAYS)
  return d.toISOString().slice(0, 19)
}

// Tolerant field access — DOB dataset schemas vary between BIS and DOB NOW.
function str(r: JsonRecord, ...keys: string[]): string {
  for (const k of keys) {
    const v = r[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number') return String(v)
  }
  return ''
}

function num(r: JsonRecord, ...keys: string[]): number {
  const raw = str(r, ...keys)
  const parsed = Number(raw.replace(/[^0-9.]/g, ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function extractNumber(text: string, pattern: RegExp): number {
  const m = text.match(pattern)
  if (!m) return 0
  const parsed = Number(m[1].replace(/,/g, ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function matchesBrooklynCorridor(text: string): boolean {
  const t = text.toLowerCase()
  return DOB_BROOKLYN_CORRIDORS.some((c) => t.includes(c))
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s
}

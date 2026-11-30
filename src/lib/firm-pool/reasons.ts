// A reason to write, stored on the firm (2026-11-30).
//
// Outreach ends in the same place whatever starts it: a firm, a reason to write
// to it now, and a date before which the mail has to go out. firm_reasons holds
// that — but ONLY for firms an article names, firm reviews and manual entries.
// A signal that fits a whole category stays the computed join (match.ts); it is
// never expanded into one row per firm.
//
// The matching and the expiry rule are pure; the Supabase calls sit at the
// bottom so ingestion, the routes and the tests share one implementation.

import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizeEntity } from '@/lib/discoveries/engagement'
import { isFocusFirmGeo } from '@/lib/discoveries/target-geo'
import { selectAllPool } from './query'
import type { FirmReasonKind, KeyDateKind, LandsOnFirm } from '@/lib/types'
import { loadLastTouches } from './touches'

// A reason with no date stays open this long.
export const REASON_TTL_DAYS = 45

export interface PoolFirmRef {
  firm_id: string
  name: string
  pool_status: string
  exclusion_reason?: string | null
  geo?: string | null
}

export const POOL_REF_COLUMNS = 'firm_id, name, pool_status, exclusion_reason, geo'

// A firm excluded because it is a client, an engaged account or a warm thread
// (see exclusion.ts) — as opposed to one excluded for not fitting.
const CLIENT_EXCLUSION = /client|engaged|warm/i
export function isClientFirm(f: { pool_status?: string | null; exclusion_reason?: string | null; crm_relationship?: string | null }): boolean {
  return f.crm_relationship === 'won' || (f.pool_status === 'excluded' && CLIENT_EXCLUSION.test(f.exclusion_reason ?? ''))
}

/**
 * The pool firm a named firm refers to, or null. An exact match on the
 * normalized name wins; failing that, containment (the same rule entityMatches
 * applies), resolved to the MOST SPECIFIC pool name so "Rockwell" inside
 * "Rockwell Group Europe" does not fan out across every Rockwell in the pool.
 */
export function matchPoolFirm<T extends { name: string }>(name: string, pool: readonly T[]): T | null {
  const wanted = normalizeEntity(name)
  if (!wanted) return null
  let best: T | null = null
  let bestLen = 0
  for (const f of pool) {
    const n = normalizeEntity(f.name)
    if (!n) continue
    if (n === wanted) return f
    const contained = (n.length >= 5 && wanted.includes(n)) || (wanted.length >= 5 && n.includes(wanted))
    if (contained && n.length > bestLen) {
      best = f
      bestLen = n.length
    }
  }
  return best
}

export interface ReasonTarget<T> {
  firm: T
  // the name as the article gave it
  named: string
}

/**
 * Which pool firms get a reason for these named firms. A firm excluded for not
 * fitting is skipped; a firm excluded as a client / engaged account is kept —
 * those are worth seeing. With `focusGeoOnly`, firms based outside the focus
 * geos are skipped (competition finalists). One target per pool firm.
 */
export function reasonTargets<T extends PoolFirmRef>(
  names: readonly (string | null | undefined)[],
  pool: readonly T[],
  opts: { focusGeoOnly?: boolean } = {},
): ReasonTarget<T>[] {
  const out: ReasonTarget<T>[] = []
  const seen = new Set<string>()
  for (const raw of names) {
    const named = raw?.trim()
    if (!named || named.length < 2) continue
    const firm = matchPoolFirm(named, pool)
    if (!firm || seen.has(firm.firm_id)) continue
    if (firm.pool_status === 'excluded' && !isClientFirm(firm)) continue
    if (opts.focusGeoOnly && !isFocusFirmGeo(firm.geo)) continue
    seen.add(firm.firm_id)
    out.push({ firm, named })
  }
  return out
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10)

/** expires_at for a new reason: the key date, else created + 45 days. */
export function defaultExpiry(keyDate: string | null | undefined, createdAt: Date = new Date()): string {
  if (keyDate) return keyDate
  return isoDay(new Date(createdAt.getTime() + REASON_TTL_DAYS * 86_400_000))
}

/** Whole days from today to an ISO date (negative = past). */
export function daysUntil(isoDate: string, today: Date = new Date()): number {
  const a = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number)
  return Math.round((Date.UTC(y, m - 1, d) - a) / 86_400_000)
}

// ── I/O ─────────────────────────────────────────────────────────────────────

/** The whole pool as light refs — loaded once per run, like the CRM roster. */
export async function loadPoolRefs(supabase: SupabaseClient): Promise<PoolFirmRef[]> {
  const { data, error } = await selectAllPool<PoolFirmRef>(supabase, POOL_REF_COLUMNS)
  if (error) throw new Error(error.message)
  return data
}

export interface ReasonInput {
  kind: FirmReasonKind
  reason: string
  discovery_id?: string | null
  project_name?: string | null
  project_city?: string | null
  key_date?: string | null
  key_date_kind?: KeyDateKind | string | null
  source_url?: string | null
  created_by: 'ingest' | 'run' | 'demi'
}

export function reasonRow(firmId: string, input: ReasonInput): Record<string, unknown> {
  return {
    firm_id: firmId,
    kind: input.kind,
    discovery_id: input.discovery_id ?? null,
    reason: input.reason.trim().slice(0, 600),
    project_name: input.project_name?.trim() || null,
    project_city: input.project_city?.trim() || null,
    key_date: input.key_date ?? null,
    key_date_kind: input.key_date ? input.key_date_kind ?? 'other' : null,
    source_url: input.source_url ?? null,
    expires_at: defaultExpiry(input.key_date),
    status: 'open',
    created_by: input.created_by,
  }
}

export interface SignalReasonsResult {
  created: number
  firms: { firm_id: string; name: string }[]
  errors: string[]
}

/**
 * Store a signal reason on each pool firm a discovery names. Best-effort by
 * design: reasons are additive, so a failure here is reported and never fails
 * the discovery that was just saved. A (firm, discovery) pair that already has
 * a reason is left as it is.
 */
export async function insertSignalReasons(
  supabase: SupabaseClient,
  pool: readonly PoolFirmRef[],
  names: readonly (string | null | undefined)[],
  input: Omit<ReasonInput, 'kind'> & { discovery_id: string },
  opts: { focusGeoOnly?: boolean } = {},
): Promise<SignalReasonsResult> {
  const result: SignalReasonsResult = { created: 0, firms: [], errors: [] }
  const targets = reasonTargets(names, pool, opts)
  for (const { firm } of targets) {
    const { error } = await supabase.from('firm_reasons').insert(reasonRow(firm.firm_id, { ...input, kind: 'signal' }))
    if (error && error.code !== '23505') {
      result.errors.push(`${firm.name}: ${error.message}`)
      continue
    }
    if (!error) result.created++
    result.firms.push({ firm_id: firm.firm_id, name: firm.name })
  }
  return result
}

/**
 * Flip open reasons past their expires_at to 'expired'. Run lazily by the
 * routes that read reasons, so no cron is needed. Best-effort.
 */
export async function expireDueReasons(supabase: SupabaseClient): Promise<void> {
  const today = isoDay(new Date())
  const { error } = await supabase
    .from('firm_reasons')
    .update({ status: 'expired', updated_at: new Date().toISOString() })
    .eq('status', 'open')
    .lt('expires_at', today)
  if (error && error.code !== '42P01') console.warn('[firm-reasons] expiry pass warning:', error.message)
}

export interface OpenReasonSummary {
  open_reasons: number
  next_key_date: string | null
}

/** open_reasons + next_key_date per firm, for the pool list and the review queue. */
export async function openReasonSummary(supabase: SupabaseClient, firmIds?: readonly string[]): Promise<Map<string, OpenReasonSummary>> {
  const out = new Map<string, OpenReasonSummary>()
  if (firmIds && firmIds.length === 0) return out
  const rows: { firm_id: string; key_date: string | null }[] = []
  const ids = firmIds ? [...firmIds] : null
  // .in() rides the query string: chunk it. Without ids, page the whole set.
  const chunks = ids ? Array.from({ length: Math.ceil(ids.length / 150) }, (_, i) => ids.slice(i * 150, i * 150 + 150)) : [null]
  for (const chunk of chunks) {
    for (let from = 0; ; from += 1000) {
      let q = supabase.from('firm_reasons').select('firm_id, key_date').eq('status', 'open').range(from, from + 999)
      if (chunk) q = q.in('firm_id', chunk)
      const { data, error } = await q
      if (error) {
        if (error.code !== '42P01') console.warn('[firm-reasons] summary warning:', error.message)
        return out
      }
      rows.push(...(data ?? []))
      if (!data || data.length < 1000) break
    }
  }
  for (const r of rows) {
    const s = out.get(r.firm_id) ?? { open_reasons: 0, next_key_date: null }
    s.open_reasons++
    if (r.key_date && (!s.next_key_date || r.key_date < s.next_key_date)) s.next_key_date = r.key_date
    out.set(r.firm_id, s)
  }
  return out
}

const LANDS_ON_FIRM = 'firm_id, name, fit_level, geo, hq_city, pool_status, exclusion_reason, crm_relationship, crm_leads, linked_company_id'

/**
 * The firms each discovery lands on: every firm holding a reason created from
 * it, with the relationship, the people loaded and (withTouches) the last touch
 * date. Returns an empty map — never throws — when the table is missing, so a
 * board read never fails on an unapplied migration.
 */
export async function loadLandsOn(
  supabase: SupabaseClient,
  discoveryIds: readonly string[],
  opts: { withTouches?: boolean } = {},
): Promise<Map<string, LandsOnFirm[]>> {
  const out = new Map<string, LandsOnFirm[]>()
  if (discoveryIds.length === 0) return out
  const { data, error } = await supabase
    .from('firm_reasons')
    .select(`reason_id, discovery_id, status, key_date, firm:firm_pool(${LANDS_ON_FIRM})`)
    .in('discovery_id', [...discoveryIds])
    .order('created_at', { ascending: true })
  if (error || !data) return out

  type Row = { reason_id: string; discovery_id: string; status: string; key_date: string | null; firm: Record<string, unknown> | null }
  const rows = (data as unknown as Row[]).filter((r) => r.firm)
  const touches = opts.withTouches
    ? await loadLastTouches(
        supabase,
        rows.map((r) => ({
          firm_id: r.firm!.firm_id as string,
          name: r.firm!.name as string,
          linked_company_id: r.firm!.linked_company_id as string | null,
        })),
      )
    : null

  for (const r of rows) {
    const { exclusion_reason, linked_company_id, ...firm } = r.firm as Record<string, unknown>
    void linked_company_id
    const entry = {
      ...firm,
      is_client: isClientFirm({ ...firm, exclusion_reason: exclusion_reason as string | null }),
      reason_id: r.reason_id,
      reason_status: r.status,
      key_date: r.key_date,
      ...(touches ? { last_touch_at: touches.byFirm.get(firm.firm_id as string) ?? null } : {}),
    } as LandsOnFirm
    out.set(r.discovery_id, [...(out.get(r.discovery_id) ?? []), entry])
  }
  return out
}

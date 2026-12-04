// One-off passes that follow the first v6.8 run (2026-12-01). Both are modes of
// POST /api/discoveries/backfill and both are dry runs unless told otherwise.
//
//   address_keys   fills discoveries.address_key from the stored name, title and
//                  summary (no Claude) and reports the projects that sit on the
//                  board as several rows.
//   key_dates      reads the stored article text of active, unworked rows from
//                  the last 45 days and extracts key_date / key_date_kind /
//                  approval_stage, so the dated board is not empty for weeks
//                  while only new articles pass the new analyzer.

import { getSupabaseAdmin } from '@/lib/supabase'
import { extractKeyDate } from '@/lib/prompts/discoveries/extract-key-date'
import { defaultExpiry } from '@/lib/firm-pool/reasons'
import { makeAddressKey, sameProject } from './project-key'
import { cleanApprovalStage, cleanKeyDate } from './key-date'
import { aboutNoOne } from './reason-rules'
import { fetchArticleText } from './processor'

// ── address_keys ────────────────────────────────────────────────────────────

interface AddressRow {
  id: string
  title: string | null
  project_name: string | null
  brief_summary: string | null
  city: string | null
  region: string | null
  developer: string | null
  status: string
  work_status: string | null
  discovery_kind: string | null
}

export interface AddressKeysResult {
  dry_run: boolean
  // true when the column is not there yet (migration 2026-12-01 not applied):
  // the pass can then only report.
  column_missing: boolean
  scanned: number
  with_address: number
  written: number
  // Projects held as more than one live row.
  clusters: { address_key: string; rows: { id: string; title: string; work_status: string; kind: string }[] }[]
  errors: string[]
}

export async function backfillAddressKeys(dryRun = true): Promise<AddressKeysResult> {
  const supabase = getSupabaseAdmin()
  const result: AddressKeysResult = { dry_run: dryRun, column_missing: false, scanned: 0, with_address: 0, written: 0, clusters: [], errors: [] }
  const COLS = 'id, title, project_name, brief_summary, city, region, developer, status, work_status, discovery_kind'

  const probe = await supabase.from('discoveries').select('address_key').limit(1)
  if (probe.error) {
    if (probe.error.code !== '42703') throw new Error(probe.error.message)
    result.column_missing = true
    result.dry_run = true
  }

  const rows: AddressRow[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('discoveries').select(COLS).order('created_at', { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`address_keys select failed: ${error.message}`)
    rows.push(...((data ?? []) as AddressRow[]))
    if (!data || data.length < 1000) break
  }
  result.scanned = rows.length

  const keyed: { row: AddressRow; key: string }[] = []
  for (const row of rows) {
    const key = makeAddressKey({ names: [row.project_name, row.title], texts: [row.brief_summary] })
    if (key) keyed.push({ row, key })
  }
  result.with_address = keyed.length

  // Projects on the board more than once: same address, same place.
  const byKey = new Map<string, AddressRow[]>()
  for (const { row, key } of keyed) {
    if (row.status === 'archived') continue
    byKey.set(key, [...(byKey.get(key) ?? []), row])
  }
  for (const [key, group] of byKey) {
    const same = group.filter((r) => sameProject(group[0], r))
    if (same.length < 2) continue
    result.clusters.push({
      address_key: key,
      rows: same.map((r) => ({ id: r.id, title: String(r.title ?? '').slice(0, 80), work_status: r.work_status ?? 'unworked', kind: r.discovery_kind ?? 'project_launch' })),
    })
  }
  result.clusters.sort((a, b) => b.rows.length - a.rows.length)

  if (result.dry_run) return result

  // One update per distinct address (most are unique; a cluster shares one).
  const idsByKey = new Map<string, string[]>()
  for (const { row, key } of keyed) idsByKey.set(key, [...(idsByKey.get(key) ?? []), row.id])
  for (const [key, ids] of idsByKey) {
    const { error } = await supabase.from('discoveries').update({ address_key: key }).in('id', ids)
    if (error) result.errors.push(`${key}: ${error.message}`)
    else result.written += ids.length
  }
  return result
}

// ── key_dates ───────────────────────────────────────────────────────────────

/**
 * Stricter than ingestion, because nobody reads a backfilled row before it
 * shows on the dated board: the date must still be ahead, and the extractor
 * must have been able to say what KIND of date it is. On the first pass
 * (2026-12-01) every date of kind `other` was noise — a lease ending, a sale
 * closing, a webinar, a speech.
 */
export function backfillDateStands(d: { key_date: string | null; key_date_kind: string | null }, today: string = new Date().toISOString().slice(0, 10)): boolean {
  return !!d.key_date && d.key_date >= today && d.key_date_kind !== 'other'
}

const KEY_DATE_WINDOW_DAYS = 45
// Below this there is no article to read a date from.
const MIN_TEXT_CHARS = 300
const KEY_DATE_CONCURRENCY = 3

interface KeyDateRow {
  id: string
  title: string
  source_url: string | null
  date_published: string | null
  created_at: string
  signal_type: string | null
  discovery_kind: string | null
  raw_content: string | null
  named_firms: unknown[] | null
  approval_stage: string | null
}

export interface KeyDatesResult {
  dry_run: boolean
  window_days: number
  candidates: number
  // skipped before any Claude call
  skipped_about_no_one: number
  processed: number
  no_text: number
  dated: number
  staged: number
  remaining: number
  samples: { id: string; title: string; key_date: string; kind: string | null; evidence: string | null }[]
  errors: string[]
}

/**
 * Extract key_date / approval_stage for active, unworked rows of the last
 * `windowDays`. Claude-bound: processes up to `limit` rows per call, oldest
 * first from `after` (a created_at cursor) — the response's `next_after` is the
 * cursor for the next call; call until `remaining` is 0. Roundups and rows with
 * no event type are skipped (reason-rules.ts): their dates belong to no firm.
 */
export async function backfillKeyDates(
  opts: { limit?: number; dryRun?: boolean; windowDays?: number; after?: string | null; deadlineMs?: number } = {},
): Promise<KeyDatesResult & { next_after: string | null }> {
  const supabase = getSupabaseAdmin()
  const dryRun = opts.dryRun !== false
  const windowDays = opts.windowDays ?? KEY_DATE_WINDOW_DAYS
  const limit = opts.limit ?? 40
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString()
  const result: KeyDatesResult & { next_after: string | null } = {
    dry_run: dryRun, window_days: windowDays, candidates: 0, skipped_about_no_one: 0, processed: 0, no_text: 0,
    dated: 0, staged: 0, remaining: 0, samples: [], errors: [], next_after: null,
  }

  const rows: KeyDateRow[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('discoveries')
      .select('id, title, source_url, date_published, created_at, signal_type, discovery_kind, raw_content, named_firms, approval_stage')
      .eq('status', 'active')
      .eq('work_status', 'unworked')
      .is('key_date', null)
      .in('discovery_kind', ['project_launch', 'opportunity_signal'])
      .gte('created_at', opts.after && opts.after > since ? opts.after : since)
      .order('created_at', { ascending: true })
      .range(from, from + 999)
    if (error) throw new Error(`key_dates select failed: ${error.message}`)
    rows.push(...((data ?? []) as KeyDateRow[]))
    if (!data || data.length < 1000) break
  }
  const fresh = opts.after ? rows.filter((r) => r.created_at > (opts.after as string)) : rows
  const candidates = fresh.filter((r) => {
    const noOne = aboutNoOne({ signal_type: r.signal_type, named_firm_count: Array.isArray(r.named_firms) ? r.named_firms.length : 0 })
    if (noOne) result.skipped_about_no_one++
    return !noOne
  })
  result.candidates = candidates.length
  if (dryRun) {
    result.remaining = candidates.length
    return result
  }

  const batch = candidates.slice(0, limit)
  let next = 0
  let lastDone = -1
  const worker = async (): Promise<void> => {
    for (;;) {
      if (opts.deadlineMs && Date.now() > opts.deadlineMs) return
      const i = next++
      if (i >= batch.length) return
      const row = batch[i]
      try {
        let text = row.raw_content ?? ''
        if (text.trim().length < MIN_TEXT_CHARS && row.source_url?.startsWith('http')) {
          text = (await fetchArticleText(row.source_url)) ?? text
        }
        if (text.trim().length < MIN_TEXT_CHARS) {
          result.no_text++
        } else {
          const raw = await extractKeyDate(row.title, text, row.date_published)
          const keyDate = cleanKeyDate(raw, row.date_published ?? row.created_at)
          const live = backfillDateStands(keyDate) ? keyDate : null
          const stage = row.approval_stage ? null : cleanApprovalStage(raw.approval_stage, row.signal_type)
          const update: Record<string, unknown> = { ...(live ?? {}), ...(stage && stage !== 'unknown' ? { approval_stage: stage } : {}) }
          if (Object.keys(update).length) {
            const { error } = await supabase.from('discoveries').update(update).eq('id', row.id).eq('work_status', 'unworked')
            if (error) throw new Error(error.message)
            if (update.approval_stage) result.staged++
            if (live) {
              result.dated++
              if (result.samples.length < 40) {
                result.samples.push({ id: row.id, title: row.title.slice(0, 80), key_date: live.key_date as string, kind: live.key_date_kind, evidence: live.key_date_evidence })
              }
              // The open reasons this discovery gave to firms take the date too.
              await supabase
                .from('firm_reasons')
                .update({ key_date: live.key_date, key_date_kind: live.key_date_kind ?? 'other', expires_at: defaultExpiry(live.key_date), updated_at: new Date().toISOString() })
                .eq('discovery_id', row.id)
                .eq('status', 'open')
            }
          }
        }
        result.processed++
      } catch (err) {
        result.errors.push(`${row.id.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`)
        result.processed++
      }
      lastDone = Math.max(lastDone, i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(KEY_DATE_CONCURRENCY, batch.length) }, worker))

  // The cursor only advances over a contiguous prefix that was actually done.
  const done = Math.min(next, batch.length)
  const through = Math.min(lastDone, done - 1)
  result.next_after = through >= 0 ? batch[through].created_at : opts.after ?? null
  result.remaining = Math.max(0, candidates.length - (through + 1))
  return result
}

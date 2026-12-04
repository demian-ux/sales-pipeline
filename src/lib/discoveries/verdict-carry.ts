// A verdict travels with the project (2026-12-01).
//
// One development arrives as several discoveries — different outlets, different
// names, a hand-loaded row. Ingestion collapses the ones it can recognise
// (dedup.ts), but rows that were already on the board when the verdict was
// written stayed as they were: the run drafted the developer's mail from one
// Hazelton row while a second row for the same tower sat unworked, with an open
// reason on the architect.
//
// When a discovery gets a verdict that consumes the project —
//   drafted · rejected · already_engaged
// — it is carried to the other rows of the same project that nobody has judged
// yet (unworked or benched; a row with its own verdict keeps it), and their
// reasons are settled:
//   rejected / already_engaged   open reasons are dismissed — on the row itself
//                                too: no mail will come of this project;
//   drafted                      a reason on a firm the drafted row already
//                                holds one for is a duplicate and is dismissed;
//                                any other is re-pointed to the drafted row, so
//                                each firm keeps one reason per project, on the
//                                row that carries the verdict.
//
// One exception: a row rejected AS A DUPLICATE ("duplicate of ab1a63ee") is a
// verdict about that row, not about the project. Carrying it would reject the
// very row it points to. Its own reasons are dismissed; nothing travels.

import type { SupabaseClient } from '@supabase/supabase-js'
import { findProjectRows } from './dedup'

export const CARRIED_VERDICTS: readonly string[] = ['drafted', 'rejected', 'already_engaged']
const OPEN_TO_A_VERDICT: readonly string[] = ['unworked', 'benched']

export interface VerdictSource {
  id: string
  work_status?: string | null
  work_reason?: string | null
  project_key?: string | null
  address_key?: string | null
  city?: string | null
  region?: string | null
  developer?: string | null
}

export interface CarryResult {
  carried_to: { id: string; title: string | null }[]
  reasons_dismissed: number
  reasons_repointed: number
}

const NOTHING: CarryResult = { carried_to: [], reasons_dismissed: 0, reasons_repointed: 0 }

const DUPLICATE_NOTE = /\b(duplicate|duplicated|dup|dupe|duplicado|duplicada|repetid[oa])\b|same project as/i

/** A rejection that says "this ROW is a duplicate" — it does not judge the project. */
export function isDuplicateRejection(workStatus: string | null | undefined, workReason: string | null | undefined): boolean {
  return workStatus === 'rejected' && DUPLICATE_NOTE.test(workReason ?? '')
}

/** "same project as ab1a63ee: <the verdict's own reason>" */
export function carriedReason(source: Pick<VerdictSource, 'id' | 'work_status' | 'work_reason'>): string {
  const why = source.work_reason?.trim() || source.work_status || ''
  return `same project as ${source.id.slice(0, 8)}: ${why}`.slice(0, 500)
}

/**
 * Carry `source`'s verdict to the unjudged rows of the same project and settle
 * their reasons. Best-effort and additive: a failure is logged and never fails
 * the verdict that was just written. `dryRun` reports what would be carried.
 */
export async function carryVerdict(supabase: SupabaseClient, source: VerdictSource, opts: { dryRun?: boolean } = {}): Promise<CarryResult> {
  const verdict = source.work_status ?? ''
  if (!CARRIED_VERDICTS.includes(verdict)) return NOTHING
  try {
    const siblings =
      (source.project_key || source.address_key) && !isDuplicateRejection(verdict, source.work_reason)
        ? await findProjectRows(
            supabase,
            { project_key: source.project_key ?? null, address_key: source.address_key ?? null, city: source.city, region: source.region, developer: source.developer },
            { excludeId: source.id },
          )
        : []
    const targets = siblings.filter((s) => s.status !== 'archived' && OPEN_TO_A_VERDICT.includes(s.work_status ?? 'unworked'))
    const result: CarryResult = { carried_to: targets.map((t) => ({ id: t.id, title: t.title })), reasons_dismissed: 0, reasons_repointed: 0 }
    const targetIds = targets.map((t) => t.id)
    const now = new Date().toISOString()

    if (targetIds.length && !opts.dryRun) {
      const { error } = await supabase
        .from('discoveries')
        .update({ work_status: verdict, work_reason: carriedReason(source), reviewed_at: now, worked_at: now })
        .in('id', targetIds)
        // Re-checked in the write: a row judged a moment ago keeps its verdict.
        .in('work_status', [...OPEN_TO_A_VERDICT])
      if (error) throw new Error(error.message)
    }

    if (verdict === 'drafted') {
      if (targetIds.length === 0) return result
      const [{ data: theirs }, { data: mine }] = await Promise.all([
        supabase.from('firm_reasons').select('reason_id, firm_id').in('discovery_id', targetIds).eq('status', 'open'),
        supabase.from('firm_reasons').select('firm_id').eq('discovery_id', source.id),
      ])
      const held = new Set((mine ?? []).map((r) => r.firm_id as string))
      for (const r of theirs ?? []) {
        const duplicate = held.has(r.firm_id)
        held.add(r.firm_id)
        if (duplicate) result.reasons_dismissed++
        else result.reasons_repointed++
        if (opts.dryRun) continue
        const { error } = await supabase
          .from('firm_reasons')
          .update(duplicate ? { status: 'dismissed', updated_at: now } : { discovery_id: source.id, updated_at: now })
          .eq('reason_id', r.reason_id)
        if (error) console.warn('[verdict-carry] reason warning:', error.message)
      }
      return result
    }

    // rejected / already_engaged: nothing will be written about this project.
    const ids = [source.id, ...targetIds]
    const { data: open } = await supabase.from('firm_reasons').select('reason_id').in('discovery_id', ids).eq('status', 'open')
    result.reasons_dismissed = open?.length ?? 0
    if (result.reasons_dismissed && !opts.dryRun) {
      const { error } = await supabase
        .from('firm_reasons')
        .update({ status: 'dismissed', updated_at: now })
        .in('discovery_id', ids)
        .eq('status', 'open')
      if (error) console.warn('[verdict-carry] reason warning:', error.message)
    }
    return result
  } catch (err) {
    console.warn('[verdict-carry] skipped:', err instanceof Error ? err.message : err)
    return NOTHING
  }
}

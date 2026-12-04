// Firm review queue (2026-11-30).
//
// Every prospect run also works a handful of pool firms, analysing each one to
// find a reason to write even when no news names it. The CRM's job is to say
// which firms are next and to remember the verdict.
//
// A firm is IN the queue when it is contactable and nothing else is already
// moving on it:
//   • pool_status active or parked, and not a campaign firm (the same
//     exclusion the signal join applies — campaign firms have their own lane);
//   • no open reason (it already has one to act on);
//   • no reason marked used in the last 21 days (the run acted on it — BKSK
//     came up for review the morning its reason was used, 2026-12-01);
//   • no mail in the pipe: a recent draft addressed to someone at the firm,
//     which is what a scheduled mail is until the sender fires it;
//   • no value touch and no lead interaction in the last 21 days;
//   • next_review_at is empty or has arrived.
// and it is ORDERED by:
//   • fit level A before B;
//   • people already loaded and never written (new_lead) before no people;
//   • the firm reviewed longest ago first, never-reviewed firms first of all.
//
// Pure — the route and the page do the I/O and share this.

import type { CrmRelationship, FirmPool } from '@/lib/types'
import { isCampaignFirm } from './match'

export const REVIEW_QUIET_DAYS = 21
export const REVIEW_WAIT_DAYS = 75

export const REVIEW_VERDICTS = ['write_now', 'write_no_date', 'wait'] as const
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number]

export interface ReviewQueueContext {
  // YYYY-MM-DD
  today: string
  // firm ids holding an open reason
  openReasonFirmIds: ReadonlySet<string>
  // firm_id → ISO timestamp of the latest value touch or lead interaction
  lastTouch: ReadonlyMap<string, string>
  // firm_id → ISO timestamp of the latest reason marked `used`
  reasonUsedAt?: ReadonlyMap<string, string>
  // firm_id → what is waiting to go out ("draft to Julie Nelson, saved 2026-12-01")
  mailInPipe?: ReadonlyMap<string, string>
}

export interface ReviewQueueOptions {
  fitLevels?: readonly string[]
  category?: string | null
  geo?: string | null
}

type QueueFirm = Pick<
  FirmPool,
  'firm_id' | 'name' | 'pool_status' | 'signal_ref' | 'fit_level' | 'crm_relationship' | 'categories' | 'geo' | 'last_reviewed_at' | 'next_review_at'
>

const LEVEL_RANK: Record<string, number> = { A: 0, B: 1, C: 2, X: 3 }
const relationshipRank = (r: CrmRelationship | null | undefined) => (r === 'new_lead' ? 0 : !r || r === 'none' ? 1 : 2)

function addDays(isoDay: string, days: number): string {
  const [y, m, d] = isoDay.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/** today + 75 days: when a `wait` verdict comes back if no date is given. */
export function defaultNextReview(today: string): string {
  return addDays(today, REVIEW_WAIT_DAYS)
}

/** Why a firm is NOT in the queue, or null when it is. */
export function reviewBlock(f: QueueFirm, ctx: ReviewQueueContext): string | null {
  if (f.pool_status !== 'active' && f.pool_status !== 'parked') return `pool status ${f.pool_status}`
  if (isCampaignFirm(f)) return 'campaign firm'
  if (ctx.openReasonFirmIds.has(f.firm_id)) return 'has an open reason'
  const quietSince = addDays(ctx.today, -REVIEW_QUIET_DAYS)
  const used = ctx.reasonUsedAt?.get(f.firm_id)
  if (used && used.slice(0, 10) > quietSince) return `reason used ${used.slice(0, 10)}`
  const pipe = ctx.mailInPipe?.get(f.firm_id)
  if (pipe) return `mail in the pipe: ${pipe}`
  const touched = ctx.lastTouch.get(f.firm_id)
  if (touched && touched.slice(0, 10) > quietSince) return `touched ${touched.slice(0, 10)}`
  if (f.next_review_at && f.next_review_at > ctx.today) return `comes back ${f.next_review_at}`
  return null
}

/** The whole queue, in working order. The caller slices it to its limit. */
export function reviewQueue<T extends QueueFirm>(firms: readonly T[], ctx: ReviewQueueContext, opts: ReviewQueueOptions = {}): T[] {
  const levels = opts.fitLevels?.length ? new Set(opts.fitLevels.map((l) => l.toUpperCase())) : null
  return firms
    .filter((f) => !levels || (!!f.fit_level && levels.has(f.fit_level)))
    .filter((f) => !opts.category || (f.categories ?? []).includes(opts.category as never))
    .filter((f) => !opts.geo || f.geo === opts.geo)
    .filter((f) => reviewBlock(f, ctx) === null)
    .sort(
      (a, b) =>
        (LEVEL_RANK[a.fit_level ?? ''] ?? 9) - (LEVEL_RANK[b.fit_level ?? ''] ?? 9) ||
        relationshipRank(a.crm_relationship) - relationshipRank(b.crm_relationship) ||
        // never reviewed ('') sorts before any date
        (a.last_reviewed_at ?? '').localeCompare(b.last_reviewed_at ?? '') ||
        a.name.localeCompare(b.name),
    )
}

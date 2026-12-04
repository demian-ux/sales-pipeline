// Everything the review queue needs to know about each firm besides the firm
// row itself (2026-12-01): open reasons, reasons just used, the last touch,
// mail waiting to go out, and the relationship as the Leads sheet has it NOW.
//
// One loader for the route and the pool page, so the two can never disagree
// about why a firm is or is not in the queue. Every source fails OPEN and says
// so: a queue that is slightly too long is better than one that will not load.

import type { SupabaseClient } from '@supabase/supabase-js'
import { getLeads } from '@/lib/sheets'
import { getGmailClient } from '@/lib/gmail/client'
import { listPendingDrafts, type PendingDraft } from '@/lib/gmail/sent-sync'
import { sentDay } from '@/lib/gmail/sent-plan'
import type { CrmRelationship } from '@/lib/types'
import { openReasonSummary } from './reasons'
import { loadLastTouches, type LastTouches } from './touches'
import { firmsByLead, relationshipChanges, writeRelationshipChanges, type FirmLinkRef } from './relationship'
import { REVIEW_QUIET_DAYS, type ReviewQueueContext } from './review'

// A draft older than this is treated as abandoned, not as mail in the pipe.
export const DRAFT_PIPE_DAYS = REVIEW_QUIET_DAYS

type ContextFirm = FirmLinkRef & { crm_relationship?: CrmRelationship | null; crm_leads?: number | null }

export interface ReviewContext {
  ctx: ReviewQueueContext
  touches: LastTouches
  // false when Gmail's drafts could not be read: the queue then cannot see a
  // mail that is drafted or scheduled and not yet sent.
  drafts_complete: boolean
}

// Drafts change a few times a day; the queue is read several times per run.
const DRAFTS_TTL_MS = 60_000
let draftsCache: { at: number; drafts: PendingDraft[] } | null = null

async function pendingDrafts(): Promise<PendingDraft[] | null> {
  if (draftsCache && Date.now() - draftsCache.at < DRAFTS_TTL_MS) return draftsCache.drafts
  try {
    const gmail = await getGmailClient()
    if (!gmail) return null
    const drafts = await listPendingDrafts(gmail)
    draftsCache = { at: Date.now(), drafts }
    return drafts
  } catch (err) {
    console.warn('[review-queue] drafts not read:', err instanceof Error ? err.message : err)
    return null
  }
}

/** firm_id → ISO timestamp of the latest reason marked used in the last `days`. */
async function recentlyUsedReasons(supabase: SupabaseClient, days: number): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const since = new Date(Date.now() - days * 86_400_000).toISOString()
  const { data, error } = await supabase
    .from('firm_reasons')
    .select('firm_id, updated_at')
    .eq('status', 'used')
    .gte('updated_at', since)
    .limit(1000)
  if (error) {
    if (error.code !== '42P01') console.warn('[review-queue] used reasons not read:', error.message)
    return out
  }
  for (const r of data ?? []) if (!out.has(r.firm_id) || r.updated_at > (out.get(r.firm_id) as string)) out.set(r.firm_id, r.updated_at)
  return out
}

/**
 * Load the queue's context for these firms. Also corrects crm_relationship and
 * crm_leads ON the firm objects to what the Leads sheet says now, and writes
 * the corrections back to firm_pool (best-effort) so the snapshot converges.
 */
export async function loadReviewContext<T extends ContextFirm>(
  supabase: SupabaseClient,
  firms: T[],
  today: string = new Date().toISOString().slice(0, 10),
): Promise<ReviewContext> {
  const [reasons, usedAt, touches, drafts, leads] = await Promise.all([
    openReasonSummary(supabase),
    recentlyUsedReasons(supabase, REVIEW_QUIET_DAYS),
    loadLastTouches(supabase, firms),
    pendingDrafts(),
    getLeads().catch(() => []),
  ])

  // The relationship, live. getLeads() degrades to [] on a failed read — then
  // the stored snapshot stands.
  if (leads.length > 0) {
    const changes = relationshipChanges(firms, leads)
    if (changes.length) {
      const byId = new Map(changes.map((c) => [c.firm_id, c]))
      for (const f of firms) {
        const c = byId.get(f.firm_id)
        if (c) {
          f.crm_relationship = c.to
          f.crm_leads = c.leads_to
        }
      }
      writeRelationshipChanges(supabase, changes).catch((err) =>
        console.warn('[review-queue] relationship write-back warning:', err instanceof Error ? err.message : err),
      )
    }
  }

  const mailInPipe = new Map<string, string>()
  if (drafts && leads.length > 0) {
    const firmsOf = firmsByLead(firms, leads)
    const leadByEmail = new Map<string, (typeof leads)[number]>()
    for (const l of leads) {
      const email = (l.email ?? '').toLowerCase().trim()
      if (email && !leadByEmail.has(email)) leadByEmail.set(email, l)
    }
    const cutoff = Date.now() - DRAFT_PIPE_DAYS * 86_400_000
    for (const d of drafts) {
      if (d.saved_ms && d.saved_ms < cutoff) continue
      for (const addr of d.recipients) {
        const lead = leadByEmail.get(addr)
        if (!lead) continue
        for (const firmId of firmsOf.get(lead.lead_id) ?? []) {
          if (!mailInPipe.has(firmId)) mailInPipe.set(firmId, `draft to ${lead.full_name}${d.saved_ms ? `, saved ${sentDay(d.saved_ms)}` : ''}`)
        }
      }
    }
  }

  return {
    ctx: { today, openReasonFirmIds: new Set(reasons.keys()), lastTouch: touches.byFirm, reasonUsedAt: usedAt, mailInPipe },
    touches,
    drafts_complete: drafts !== null && leads.length > 0,
  }
}

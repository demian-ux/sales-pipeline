// The lead learns about the send (2026-12-01).
//
// Reads Gmail's Sent folder through the connection the app already holds and
// applies sent-plan.ts: an Interaction per mail to a lead, New Lead → Contacted,
// last_touch_date forward, then the pool's relationship snapshot. Read-only on
// Gmail; nothing is sent or drafted.
//
// Runs daily (cron GET /api/gmail/sync-sent) from a watermark kept in
// app_secrets, and on demand with an explicit `since` for a backfill. Idempotent
// — a mail already logged is recognised by its Gmail message id, or by lead +
// day + thread for the rows log-send and people wrote.

import type { gmail_v1 } from 'googleapis'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { readInteractionsSnapshot, readLeadsSnapshot, saveInteractions, updateLeadsFields } from '@/lib/sheets'
import type { Lead } from '@/lib/types'
import { refreshPoolRelationships, type RelationshipChange } from '@/lib/firm-pool/relationship'
import { getGmailClient } from './client'
import { parseAddresses, planSentSync, type LeadChange, type SentMessage, type SentPlan } from './sent-plan'

const WATERMARK_KEY = 'gmail_sent_sync'
// Each run re-reads this much before the watermark: Sent is eventually
// consistent and a mail can land with an earlier internal date.
const OVERLAP_DAYS = 3
// With no watermark and no `since`, how far back the first run looks.
const FIRST_RUN_DAYS = 30
// The bucket sets the pace; the pool only keeps slow responses from stalling it.
const FETCH_CONCURRENCY = 8

function header(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string {
  return headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? ''
}

// Gmail meters reads per user per minute, and this project's allowance is far
// below the documented default: measured 2026-12-01, about 480 messages.get in a
// minute is where "Quota exceeded … Units per minute per user" starts. So reads
// draw from ONE bucket for the whole process: a burst of 60 (a mailbox's drafts
// answer in a couple of seconds) refilled at 4 a second (a year of Sent takes
// about twenty minutes). A quota error empties the bucket and pauses every
// worker for half a minute — a worker that retries on its own while the others
// keep reading never sees the window clear, which is how the first two backfill
// attempts died.
const BURST = 60
const REFILL_PER_SECOND = 4
const QUOTA_PAUSE_MS = 30_000
let tokens = BURST
let lastRefill = Date.now()
let pausedUntil = 0
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function throttle(): Promise<void> {
  for (;;) {
    const now = Date.now()
    if (now < pausedUntil) {
      await sleep(pausedUntil - now)
      continue
    }
    tokens = Math.min(BURST, tokens + ((now - lastRefill) / 1000) * REFILL_PER_SECOND)
    lastRefill = now
    if (tokens >= 1) {
      tokens -= 1
      return
    }
    await sleep(Math.ceil(((1 - tokens) / REFILL_PER_SECOND) * 1000))
  }
}

async function withGmailRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await throttle()
    try {
      return await fn()
    } catch (err) {
      // googleapis reports the HTTP status as `status` and/or `code`.
      const e = err as { code?: number | string; status?: number | string; message?: string }
      const status = Number(e.status ?? e.code)
      const quota = status === 429 || /quota exceeded|rate limit/i.test(e.message ?? '')
      if (quota && attempt < 8) {
        tokens = 0
        pausedUntil = Math.max(pausedUntil, Date.now() + QUOTA_PAUSE_MS)
        continue
      }
      if (status >= 500 && attempt < 4) {
        await sleep(500 * 2 ** attempt)
        continue
      }
      throw err
    }
  }
}

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = next++
        if (i >= items.length) return
        out[i] = await fn(items[i])
      }
    }),
  )
  return out
}

/** Ids of every message in Sent since `sinceMs`. */
export async function listSentIds(gmail: gmail_v1.Gmail, sinceMs: number): Promise<string[]> {
  const ids: string[] = []
  let pageToken: string | undefined
  do {
    const res = await withGmailRetry(() =>
      gmail.users.messages.list({ userId: 'me', q: `in:sent after:${Math.floor(sinceMs / 1000)}`, maxResults: 500, pageToken }),
    )
    for (const m of res.data.messages ?? []) if (m.id) ids.push(m.id)
    pageToken = res.data.nextPageToken ?? undefined
  } while (pageToken)
  return ids
}

/** Recipients, subject and date of each message — headers only, never the body. */
export async function fetchSentMessages(gmail: gmail_v1.Gmail, ids: readonly string[]): Promise<SentMessage[]> {
  const fetched = await mapPool(ids, FETCH_CONCURRENCY, async (id) => {
    const res = await withGmailRetry(() =>
      gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['To', 'Cc', 'Bcc', 'Subject'] }),
    )
    const h = res.data.payload?.headers ?? undefined
    const sentMs = Number(res.data.internalDate)
    if (!Number.isFinite(sentMs)) return null
    return {
      message_id: id,
      thread_id: res.data.threadId ?? '',
      sent_ms: sentMs,
      subject: header(h, 'Subject'),
      recipients: parseAddresses(header(h, 'To'), header(h, 'Cc'), header(h, 'Bcc')),
    } satisfies SentMessage
  })
  return fetched.filter((m): m is SentMessage => m !== null)
}

export interface PendingDraft {
  draft_id: string
  recipients: string[]
  subject: string
  // ms epoch — when the draft was last saved
  saved_ms: number
}

/** Every draft sitting in the mailbox, with who it is addressed to. */
export async function listPendingDrafts(gmail: gmail_v1.Gmail): Promise<PendingDraft[]> {
  const ids: string[] = []
  let pageToken: string | undefined
  do {
    const res = await withGmailRetry(() => gmail.users.drafts.list({ userId: 'me', maxResults: 500, pageToken }))
    for (const d of res.data.drafts ?? []) if (d.id) ids.push(d.id)
    pageToken = res.data.nextPageToken ?? undefined
  } while (pageToken)

  const drafts = await mapPool(ids, FETCH_CONCURRENCY, async (id) => {
    try {
      const res = await withGmailRetry(() => gmail.users.drafts.get({ userId: 'me', id, format: 'metadata' }))
      const h = res.data.message?.payload?.headers ?? undefined
      return {
        draft_id: id,
        recipients: parseAddresses(header(h, 'To'), header(h, 'Cc'), header(h, 'Bcc')),
        subject: header(h, 'Subject'),
        saved_ms: Number(res.data.message?.internalDate) || 0,
      } satisfies PendingDraft
    } catch {
      // A draft sent or deleted between the list and the get.
      return null
    }
  })
  return drafts.filter((d): d is PendingDraft => d !== null)
}

// ── Watermark ───────────────────────────────────────────────────────────────

async function readWatermark(): Promise<number | null> {
  if (!isSupabaseAdminConfigured()) return null
  const { data } = await getSupabaseAdmin().from('app_secrets').select('value').eq('key', WATERMARK_KEY).maybeSingle()
  const t = Date.parse((data?.value as { synced_through?: string } | null)?.synced_through ?? '')
  return Number.isNaN(t) ? null : t
}

async function writeWatermark(throughMs: number, summary: SentPlan['stats']): Promise<void> {
  if (!isSupabaseAdminConfigured()) return
  const { error } = await getSupabaseAdmin()
    .from('app_secrets')
    .upsert(
      { key: WATERMARK_KEY, value: { synced_through: new Date(throughMs).toISOString(), last_run: summary }, updated_at: new Date().toISOString() },
      { onConflict: 'key' },
    )
  if (error) console.warn('[gmail-sent] watermark write warning:', error.message)
}

// ── The pass ────────────────────────────────────────────────────────────────

export class GmailNotConnectedError extends Error {
  constructor() {
    super('Gmail is not connected — connect it in /settings')
  }
}

export interface SentSyncResult {
  dry_run: boolean
  since: string
  stats: SentPlan['stats'] & { messages_listed: number; messages_fetched: number; firms_changed: number }
  lead_changes: LeadChange[]
  firm_changes: RelationshipChange[]
  do_not_contact: SentPlan['do_not_contact']
  // ids of the Interaction rows written (empty on a dry run)
  interaction_ids: string[]
  warnings: string[]
}

export async function syncSentMail(opts: { since?: string | null; dryRun?: boolean } = {}): Promise<SentSyncResult> {
  const gmail = await getGmailClient()
  if (!gmail) throw new GmailNotConnectedError()
  const dryRun = !!opts.dryRun
  const startedMs = Date.now()
  const warnings: string[] = []

  let sinceMs: number
  if (opts.since) {
    sinceMs = Date.parse(opts.since)
    if (Number.isNaN(sinceMs)) throw new Error(`since: "${opts.since}" is not a date`)
  } else {
    const mark = await readWatermark()
    sinceMs = mark !== null ? mark - OVERLAP_DAYS * 86_400_000 : startedMs - FIRST_RUN_DAYS * 86_400_000
  }

  const listed = await listSentIds(gmail, sinceMs)
  // A message whose id is already on an Interaction row was handled by an
  // earlier run: no need to fetch it again.
  const known = new Set((await readInteractionsSnapshot()).map((i) => i.gmail_message_id).filter(Boolean))
  const toFetch = listed.filter((id) => !known.has(id))
  const messages = await fetchSentMessages(gmail, toFetch)

  // The sheet is read AFTER Gmail: a backfill spends twenty minutes fetching,
  // and the plan must be made against the leads as they stand when it is
  // written, not as they stood before. Both reads THROW on failure: an empty
  // lead list would match nothing, and an empty interaction list would log
  // every mail a second time.
  const [{ leads }, interactions] = await Promise.all([readLeadsSnapshot(), readInteractionsSnapshot()])
  const plan = planSentSync(messages, leads, interactions)

  // The relationship snapshot as it will stand once the stages are written.
  const stageAfter = new Map(plan.leadChanges.filter((c) => c.updates.pipeline_stage).map((c) => [c.lead_id, c.updates.pipeline_stage as string]))
  const leadsAfter = leads.map((l) => (stageAfter.has(l.lead_id) ? { ...l, pipeline_stage: stageAfter.get(l.lead_id) as Lead['pipeline_stage'] } : l))

  if (!dryRun) {
    // Interactions first: if the lead update then fails, the next run finds the
    // mails logged and still repairs the stage (planSentSync advances any
    // New Lead that has a logged outbound mail).
    await saveInteractions(plan.interactions)
    const written = await updateLeadsFields(new Map(plan.leadChanges.map((c) => [c.lead_id, c.updates])))
    if (written.not_found.length) warnings.push(`${written.not_found.length} lead(s) disappeared from the sheet mid-run`)
    if (written.unwritten.length) warnings.push(`Leads tab is missing columns; not written: ${written.unwritten.join(', ')}`)
  }

  let firmChanges: RelationshipChange[] = []
  if (isSupabaseAdminConfigured()) {
    try {
      firmChanges = (await refreshPoolRelationships(getSupabaseAdmin(), { dryRun, leads: leadsAfter })).changed
    } catch (err) {
      warnings.push(`firm relationships not refreshed: ${err instanceof Error ? err.message : err}`)
    }
  }

  if (!dryRun) await writeWatermark(startedMs, plan.stats)

  return {
    dry_run: dryRun,
    since: new Date(sinceMs).toISOString(),
    stats: { ...plan.stats, messages_listed: listed.length, messages_fetched: toFetch.length, firms_changed: firmChanges.length },
    lead_changes: plan.leadChanges,
    firm_changes: firmChanges,
    do_not_contact: plan.do_not_contact,
    interaction_ids: dryRun ? [] : plan.interactions.map((i) => i.interaction_id),
    warnings,
  }
}

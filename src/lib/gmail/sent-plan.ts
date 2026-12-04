// What a batch of sent mail means for the leads (2026-12-01).
//
// Mails go out through the cloud sender (an Apps Script reading the queue
// sheet), and nothing told the lead: stage, last_touch_date and Interactions
// stayed empty, so a person who had received a full cadence still read
// "New Lead, never written". Everything derived from that was wrong — the
// firm's relationship, its last touch, the review queue's order and its 21-day
// quiet rule.
//
// The repair reads Gmail's Sent folder (the one record every sender shares) and
// decides, per recipient address that belongs to a lead:
//   • one Interaction row per mail not already logged;
//   • stage New Lead → Contacted. Only from New Lead: every other stage was set
//     by a person or by a reply, and a logged send never overrides that;
//   • last_touch_date moved forward, never back.
//
// Pure — the Gmail and Sheets calls live in sent-sync.ts.

import { randomUUID } from 'crypto'
import type { Interaction, Lead } from '@/lib/types'

// The day a mail "was sent" is the day on the sender's calendar.
export const SENT_TZ = 'America/Argentina/Buenos_Aires'

const DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: SENT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' })

/** YYYY-MM-DD of a timestamp (ms epoch) on the sender's calendar. */
export function sentDay(ms: number): string {
  return DAY_FMT.format(new Date(ms))
}

const ADDRESS = /[a-z0-9._%+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi

/** Every address in one or more To / Cc / Bcc header values, lowercased, once each. */
export function parseAddresses(...headerValues: (string | null | undefined)[]): string[] {
  const out = new Set<string>()
  for (const v of headerValues) for (const m of (v ?? '').matchAll(ADDRESS)) out.add(m[0].toLowerCase())
  return [...out]
}

export interface SentMessage {
  message_id: string
  thread_id: string
  // ms epoch (Gmail internalDate)
  sent_ms: number
  subject: string
  // To + Cc + Bcc, lowercased
  recipients: string[]
}

type PlanLead = Pick<Lead, 'lead_id' | 'company_id' | 'email' | 'full_name' | 'pipeline_stage' | 'lead_status' | 'last_touch_date'>
type PlanInteraction = Pick<Interaction, 'lead_id' | 'channel' | 'direction' | 'gmail_thread_id' | 'gmail_message_id' | 'sent_at'>

export interface LeadChange {
  lead_id: string
  full_name: string
  company_id: string
  mails: number
  last_sent: string
  // what the lead held before, so an apply can be undone
  prior_stage: string
  prior_last_touch_date: string
  updates: Partial<Pick<Lead, 'pipeline_stage' | 'last_touch_date'>>
}

export interface SentPlan {
  interactions: Interaction[]
  // only leads with something to write
  leadChanges: LeadChange[]
  stats: {
    messages: number
    messages_to_leads: number
    leads_matched: number
    interactions_new: number
    already_logged: number
    stage_advanced: number
    touch_dates_moved: number
    // New Lead with a mail already logged by hand or by log-send
    advanced_from_log: number
  }
  // sent to a lead marked Do Not Contact — logged like any other, and reported
  do_not_contact: { lead_id: string; full_name: string; last_sent: string }[]
}

// A row a person or log-send wrote carries no message id; it is the same mail
// when it is the same lead, the same day and (if it has one) the same thread.
function isLogged(existing: readonly PlanInteraction[], msg: SentMessage, day: string): boolean {
  return existing.some((i) => {
    if (i.gmail_message_id) return i.gmail_message_id === msg.message_id
    return (i.sent_at ?? '').slice(0, 10) === day && (!i.gmail_thread_id || i.gmail_thread_id === msg.thread_id)
  })
}

export function planSentSync(
  messages: readonly SentMessage[],
  leads: readonly PlanLead[],
  interactions: readonly PlanInteraction[],
  now: Date = new Date(),
): SentPlan {
  const leadByEmail = new Map<string, PlanLead>()
  for (const l of leads) {
    const email = (l.email ?? '').toLowerCase().trim()
    if (email && !leadByEmail.has(email)) leadByEmail.set(email, l)
  }

  const loggedByLead = new Map<string, PlanInteraction[]>()
  for (const i of interactions) {
    if (i.channel !== 'Email' || i.direction !== 'Outbound') continue
    loggedByLead.set(i.lead_id, [...(loggedByLead.get(i.lead_id) ?? []), i])
  }

  const nowIso = now.toISOString()
  const out: Interaction[] = []
  const seen = new Map<string, { lead: PlanLead; mails: number; last: string }>()
  let toLeads = 0
  let already = 0

  for (const msg of [...messages].sort((a, b) => a.sent_ms - b.sent_ms)) {
    const day = sentDay(msg.sent_ms)
    let matched = false
    for (const addr of msg.recipients) {
      const lead = leadByEmail.get(addr)
      if (!lead) continue
      matched = true
      const s = seen.get(lead.lead_id) ?? { lead, mails: 0, last: '' }
      s.mails++
      if (day > s.last) s.last = day
      seen.set(lead.lead_id, s)

      const logged = loggedByLead.get(lead.lead_id) ?? []
      if (isLogged(logged, msg, day)) {
        already++
        continue
      }
      const row: Interaction = {
        interaction_id: `int_${randomUUID()}`,
        lead_id: lead.lead_id,
        company_id: lead.company_id,
        channel: 'Email',
        direction: 'Outbound',
        subject: msg.subject,
        gmail_thread_id: msg.thread_id,
        gmail_message_id: msg.message_id,
        sent_at: day,
        created_at: nowIso,
      }
      out.push(row)
      loggedByLead.set(lead.lead_id, [...logged, row])
    }
    if (matched) toLeads++
  }

  // A lead that already has a logged outbound mail and still reads New Lead is
  // the same wrong state, whoever logged the mail (and it is how a run that
  // wrote the Interactions but failed before the stages repairs itself).
  let fromLog = 0
  for (const l of leads) {
    if (l.pipeline_stage !== 'New Lead' || seen.has(l.lead_id)) continue
    const logged = loggedByLead.get(l.lead_id) ?? []
    const days = logged.map((i) => (i.sent_at ?? '').slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    if (days.length === 0) continue
    seen.set(l.lead_id, { lead: l, mails: logged.length, last: days.sort().at(-1) as string })
    fromLog++
  }

  const leadChanges: LeadChange[] = []
  const doNotContact: SentPlan['do_not_contact'] = []
  let advanced = 0
  let moved = 0
  for (const { lead, mails, last } of seen.values()) {
    if (lead.lead_status === 'Do Not Contact') doNotContact.push({ lead_id: lead.lead_id, full_name: lead.full_name, last_sent: last })
    const updates: LeadChange['updates'] = {}
    if (lead.pipeline_stage === 'New Lead') {
      updates.pipeline_stage = 'Contacted'
      advanced++
    }
    const prior = (lead.last_touch_date ?? '').slice(0, 10)
    if (!prior || last > prior) {
      updates.last_touch_date = last
      moved++
    }
    if (Object.keys(updates).length === 0) continue
    leadChanges.push({
      lead_id: lead.lead_id,
      full_name: lead.full_name,
      company_id: lead.company_id,
      mails,
      last_sent: last,
      prior_stage: lead.pipeline_stage ?? '',
      prior_last_touch_date: lead.last_touch_date ?? '',
      updates,
    })
  }

  return {
    interactions: out,
    leadChanges,
    stats: {
      messages: messages.length,
      messages_to_leads: toLeads,
      leads_matched: seen.size - fromLog,
      interactions_new: out.length,
      already_logged: already,
      stage_advanced: advanced,
      touch_dates_moved: moved,
      advanced_from_log: fromLog,
    },
    do_not_contact: doNotContact,
  }
}

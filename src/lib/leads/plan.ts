// Pure lead-creation decisions — validation, duplicate detection, company
// resolution, lead building. NO Sheets I/O in this file, so it is unit-testable
// on invented rows (tests/lead-batch.test.ts) and shared by both paths:
//
//   • createLeadFromJson (create.ts)   — one person, reads/writes per call
//   • createLeadsBatch (create-batch.ts) — N people: read once, planLeadBatch()
//     decides everything in memory, write once
//
// One schema + one set of rules so the two paths can never drift apart.

import { randomUUID } from 'crypto'
import { z } from 'zod'
import type {
  Company,
  Lead,
  LeadStatus,
  RelationshipTemperature,
  LinkedInConnectionStatus,
  LinkedInDMStatus,
  LinkedInWarmth,
} from '@/lib/types'
import { cleanName, PIPELINE_STAGES, LEAD_STATUSES } from '@/lib/vocab'

const TEMPERATURES = ['Hot', 'Warm', 'Cool', 'Cold'] as const satisfies readonly RelationshipTemperature[]
const LINKEDIN_CONNECTION_STATUSES = ['Not Connected', 'Connection Ready', 'Connection Sent', 'Connected', 'Unknown'] as const satisfies readonly LinkedInConnectionStatus[]
const LINKEDIN_DM_STATUSES = ['Not Started', 'DM Ready', 'DM Sent', 'Replied', 'Not Interested', 'Unknown'] as const satisfies readonly LinkedInDMStatus[]
const LINKEDIN_WARMTHS = ['Passive', 'Aware', 'Connected', 'Warm', 'Engaged', 'Active'] as const satisfies readonly LinkedInWarmth[]

const score = z.coerce.number().min(1, 'Scores must be between 1 and 10').max(10, 'Scores must be between 1 and 10').optional()

export const CreateLeadBody = z
  .object({
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    full_name: z.string().optional(),
    company_name: z.string().min(1, 'company_name is required').optional(),
    // Alias: API clients naturally send `company` — accept it as company_name.
    company: z.string().optional(),
    company_id: z.string().optional(),
    campaign_id: z.string().optional(),
    email: z.string().email('Invalid email').or(z.literal('')).optional(),
    linkedin_url: z.string().optional(),
    linkedin_connection_status: z.enum(LINKEDIN_CONNECTION_STATUSES).optional(),
    linkedin_dm_status: z.enum(LINKEDIN_DM_STATUSES).optional(),
    linkedin_warmth: z.enum(LINKEDIN_WARMTHS).optional(),
    last_linkedin_touch_date: z.string().optional(),
    linkedin_notes: z.string().optional(),
    title: z.string().optional(),
    website: z.string().optional(),
    location: z.string().optional(),
    source: z.string().optional(),
    pipeline_stage: z.enum(PIPELINE_STAGES).optional(),
    lead_status: z.enum(LEAD_STATUSES).optional(),
    business_fit_score: score,
    taste_score: score,
    relationship_score: score,
    opportunity_score: score,
    priority_score: score,
    relationship_temperature: z.enum(TEMPERATURES).optional(),
    next_action: z.string().optional(),
    next_followup_date: z.string().optional(),
    known_pain_points: z.string().optional(),
    preferred_communication_style: z.string().optional(),
    owner: z.string().optional(),
    notes: z.string().optional(),
    held_reason: z.string().optional(),
    held_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'held_until must be YYYY-MM-DD').or(z.literal('')).optional(),
  })
  .refine(
    (b) => !!b.full_name?.trim() || (!!b.first_name?.trim() && !!b.last_name?.trim()),
    { message: 'full_name (or first_name + last_name) is required' },
  )
  // A lead created directly in Held (e.g. a discovery parked before drafting so
  // the dedup sweep sees it as worked) must carry a reason.
  .refine(
    (b) => b.pipeline_stage !== 'Held' || !!b.held_reason?.trim(),
    { message: 'held_reason is required when creating a lead in the Held stage' },
  )

export type CreateLeadInput = z.infer<typeof CreateLeadBody>

export type LeadFailure = {
  ok: false
  status: number
  error: string
  duplicate_of?: string
  lead_status?: LeadStatus
  do_not_contact?: boolean
}

export interface ParsedLeadInput {
  body: CreateLeadInput
  first_name: string
  last_name: string
  full_name: string
  company_name: string
  // force: true skips the duplicate guard for this person.
  force: boolean
}

// ─── Validation ─────────────────────────────────────────────────────────────

export function parseLeadInput(json: unknown): { ok: true; input: ParsedLeadInput } | LeadFailure {
  const parsed = CreateLeadBody.safeParse(json)
  if (!parsed.success) {
    // The most common API-client stumble: sending `name` instead of
    // `full_name`. Say exactly which field to use instead of the generic error.
    if (typeof json === 'object' && json !== null && 'name' in json) {
      return { ok: false, status: 400, error: 'Unknown field `name` — use `full_name` (or `first_name` + `last_name`)' }
    }
    const issue = parsed.error.issues[0]
    const field = issue?.path?.join('.')
    return { ok: false, status: 400, error: issue ? (field ? `${field}: ${issue.message}` : issue.message) : 'Invalid body' }
  }
  const body = parsed.data
  const first_name = cleanName(body.first_name)
  const last_name = cleanName(body.last_name)
  return {
    ok: true,
    input: {
      body,
      first_name,
      last_name,
      full_name: cleanName(body.full_name) || cleanName(`${first_name} ${last_name}`),
      company_name: cleanName(body.company_name || body.company),
      force: (json as Record<string, unknown>)?.['force'] === true,
    },
  }
}

// ─── Duplicate guard ────────────────────────────────────────────────────────
// A person is a duplicate when the email matches exactly, or the normalized
// full name AND the normalized firm name both match.

const emailKey = (email?: string) => (email ?? '').toLowerCase().trim()

function nameCompanyKey(fullName?: string, companyName?: string): string {
  const n = cleanName(fullName).toLowerCase()
  const c = cleanName(companyName).toLowerCase()
  return n && c ? `${n}\u0000${c}` : ''
}

type Candidate = { email?: string; full_name: string; company_name: string }

// Lookup over a list of leads that answers exactly what
// `leads.find(emailMatches || nameAndFirmMatch)` would — the EARLIEST matching
// lead — without rescanning the list for every person in a batch.
export class LeadDedupIndex {
  private byEmail = new Map<string, { lead: Lead; pos: number }>()
  private byNameCompany = new Map<string, { lead: Lead; pos: number }>()
  private next = 0

  constructor(leads: readonly Lead[] = []) {
    for (const l of leads) this.add(l)
  }

  add(lead: Lead): void {
    const pos = this.next++
    const e = emailKey(lead.email)
    if (e && !this.byEmail.has(e)) this.byEmail.set(e, { lead, pos })
    const k = nameCompanyKey(lead.full_name, lead.company_name)
    if (k && !this.byNameCompany.has(k)) this.byNameCompany.set(k, { lead, pos })
  }

  find(c: Candidate): Lead | undefined {
    const e = emailKey(c.email)
    const k = nameCompanyKey(c.full_name, c.company_name)
    const byEmail = e ? this.byEmail.get(e) : undefined
    const byName = k ? this.byNameCompany.get(k) : undefined
    if (byEmail && byName) return byEmail.pos <= byName.pos ? byEmail.lead : byName.lead
    return (byEmail ?? byName)?.lead
  }
}

export function findDuplicateLead(leads: readonly Lead[], c: Candidate): Lead | undefined {
  return new LeadDedupIndex(leads).find(c)
}

export function duplicateFailure(dup: Lead): LeadFailure & { duplicate_of: string } {
  const doNotContact = dup.lead_status === 'Do Not Contact'
  return {
    ok: false,
    status: 409,
    error: doNotContact
      ? `Duplicate of existing lead ${dup.lead_id} (${dup.full_name} at ${dup.company_name}) — lead_status is Do Not Contact. Do not write to them.`
      : `Duplicate of existing lead ${dup.lead_id} (${dup.full_name} at ${dup.company_name}). Pass force: true to create anyway.`,
    duplicate_of: dup.lead_id,
    // Surfaced so a client's dedup step sees the opt-out without a second GET.
    lead_status: dup.lead_status,
    do_not_contact: doNotContact,
  }
}

// ─── Company + lead building ────────────────────────────────────────────────

export const unknownCompanyIdError = (companyId: string) =>
  `company_id ${companyId} does not exist. Omit it and pass company_name to create the company, or reference a real one.`
export const COMPANY_REQUIRED_ERROR = 'company_name is required (or pass an existing company_id)'

export const companyNameKey = (name?: string) => (name ?? '').trim().toLowerCase()

export function buildLead(input: ParsedLeadInput, ids: { lead_id: string; company_id: string; now: string }): Lead {
  const { body } = input
  return {
    lead_id: ids.lead_id,
    company_id: ids.company_id,
    campaign_id: body.campaign_id || undefined,
    first_name: input.first_name,
    last_name: input.last_name,
    full_name: input.full_name,
    email: body.email || undefined,
    linkedin_url: body.linkedin_url || undefined,
    linkedin_connection_status: body.linkedin_connection_status || (body.linkedin_url ? 'Not Connected' : undefined),
    linkedin_dm_status: body.linkedin_dm_status || (body.linkedin_url ? 'Not Started' : undefined),
    linkedin_warmth: body.linkedin_warmth || (body.linkedin_url ? 'Passive' : undefined),
    last_linkedin_touch_date: body.last_linkedin_touch_date || undefined,
    linkedin_notes: body.linkedin_notes || undefined,
    title: body.title || undefined,
    company_name: input.company_name,
    website: body.website || undefined,
    location: body.location || undefined,
    source: body.source || undefined,
    pipeline_stage: body.pipeline_stage || 'New Lead',
    lead_status: body.lead_status || 'Active',
    business_fit_score: body.business_fit_score ? Number(body.business_fit_score) : undefined,
    taste_score: body.taste_score ? Number(body.taste_score) : undefined,
    relationship_score: body.relationship_score ? Number(body.relationship_score) : undefined,
    opportunity_score: body.opportunity_score ? Number(body.opportunity_score) : undefined,
    priority_score: body.priority_score ? Number(body.priority_score) : undefined,
    relationship_temperature: body.relationship_temperature || undefined,
    next_action: body.next_action || undefined,
    next_followup_date: body.next_followup_date || undefined,
    known_pain_points: body.known_pain_points || undefined,
    preferred_communication_style: body.preferred_communication_style || undefined,
    owner: body.owner || undefined,
    notes: body.notes || undefined,
    held_reason: body.held_reason || undefined,
    held_until: body.held_until || undefined,
    created_at: ids.now,
    updated_at: ids.now,
  }
}

// ─── Batch plan ─────────────────────────────────────────────────────────────

export type PlannedItem =
  | { kind: 'create'; lead: Lead }
  // `batchIndex` is set when the duplicate is an EARLIER ITEM OF THIS BATCH
  // (not a row already in the sheet), so the writer can tell which results
  // depend on a row that still has to be written.
  | { kind: 'failure'; failure: LeadFailure; batchIndex?: number }

export interface LeadBatchPlan {
  // One entry per input item, same order.
  items: PlannedItem[]
  // Firms to create — each exactly once, in first-appearance order.
  newCompanies: Company[]
  // Leads to create, in input order. Every company_id is either an existing
  // Companies row or one of `newCompanies`.
  newLeads: Lead[]
}

export interface PlanOptions {
  now?: string
  newLeadId?: () => string
  newCompanyId?: () => string
}

// Decide a whole batch against in-memory rows. Items are processed in order,
// and each accepted person joins the duplicate index before the next item is
// looked at — so the same person twice in one batch creates one lead and
// returns the second as a duplicate of the first, exactly as the old
// one-at-a-time loop did.
export function planLeadBatch(
  rawItems: readonly unknown[],
  existingLeads: readonly Lead[],
  existingCompanies: readonly Company[],
  opts: PlanOptions = {},
): LeadBatchPlan {
  const now = opts.now ?? new Date().toISOString()
  const newLeadId = opts.newLeadId ?? (() => `lead_${randomUUID()}`)
  const newCompanyId = opts.newCompanyId ?? (() => `co_${randomUUID()}`)

  const dedup = new LeadDedupIndex(existingLeads)
  const createdAtIndex = new Map<string, number>() // lead_id → item index, for this batch's own leads

  const companyIds = new Set<string>()
  const companyByName = new Map<string, Company>() // first row wins, like findOrCreateCompanyByName
  for (const c of existingCompanies) {
    companyIds.add(c.company_id)
    const key = companyNameKey(c.company_name)
    if (key && !companyByName.has(key)) companyByName.set(key, c)
  }

  const items: PlannedItem[] = []
  const newCompanies: Company[] = []
  const newLeads: Lead[] = []

  rawItems.forEach((raw, index) => {
    const parsed = parseLeadInput(raw)
    if (!parsed.ok) {
      items.push({ kind: 'failure', failure: parsed })
      return
    }
    const input = parsed.input

    if (!input.force) {
      const dup = dedup.find({ email: input.body.email, full_name: input.full_name, company_name: input.company_name })
      if (dup) {
        items.push({ kind: 'failure', failure: duplicateFailure(dup), batchIndex: createdAtIndex.get(dup.lead_id) })
        return
      }
    }

    // Resolve the company — see create.ts for why a lead must never carry a
    // company_id that has no Companies row.
    let company_id: string
    if (input.body.company_id) {
      if (!companyIds.has(input.body.company_id)) {
        items.push({ kind: 'failure', failure: { ok: false, status: 400, error: unknownCompanyIdError(input.body.company_id) } })
        return
      }
      company_id = input.body.company_id
    } else if (input.company_name) {
      const key = companyNameKey(input.company_name)
      let company = companyByName.get(key)
      if (!company) {
        company = {
          company_id: newCompanyId(),
          company_name: input.company_name.trim(),
          created_at: now,
          updated_at: now,
          website: input.body.website || undefined,
          location: input.body.location || undefined,
        }
        companyByName.set(key, company)
        newCompanies.push(company)
      }
      company_id = company.company_id
    } else {
      items.push({ kind: 'failure', failure: { ok: false, status: 400, error: COMPANY_REQUIRED_ERROR } })
      return
    }

    const lead = buildLead(input, { lead_id: newLeadId(), company_id, now })
    dedup.add(lead)
    createdAtIndex.set(lead.lead_id, index)
    newLeads.push(lead)
    items.push({ kind: 'create', lead })
  })

  return { items, newCompanies, newLeads }
}

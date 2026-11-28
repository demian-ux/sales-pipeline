// Bulk lead creation: read once, decide in memory, write once (2026-11-28).
//
// The old POST /api/leads/batch called createLeadFromJson per person — two
// full reads of the Leads tab, a Companies read and one or two writes EACH,
// in series. 343 people took ~14 minutes and kept running into the Sheets
// per-minute quota. This path costs the same handful of calls whether the
// batch has 5 people or 500:
//
//   1. read Leads + Companies            (2 reads, in parallel)
//   2. planLeadBatch() — validation, duplicates, firms; pure, in memory
//   3. append the new firms              (1 write, skipped when there are none)
//   4. append the new leads              (1 write)
//
// Firms are written BEFORE leads so a lead can never point at a company_id
// that has no Companies row. If a write fails, every affected item says so in
// its own result.
//
// KNOWN GAP, deliberately not solved here: two batches running at the same
// time can duplicate each other. Each one reads the sheet before the other
// writes, so neither sees the other's people or firms. (The old one-by-one
// loop had the same gap, only narrower.) Run one batch at a time. If that ever
// stops being enough, the fix is a lock around this function or a re-read
// just before the leads write — Sheets has no unique constraint to lean on.
//
// This file takes its Sheets access as a parameter (`LeadBatchIO`) and imports
// nothing from lib/sheets, so the tests drive it with in-memory fakes.

import type { Company, Lead, LeadStatus } from '@/lib/types'
import { planLeadBatch, type PlanOptions } from './plan'

export type BatchItemResult =
  | { ok: true; lead_id: string; lead: Lead }
  | { ok: false; error: string; duplicate_of?: string; lead_status?: LeadStatus; do_not_contact?: boolean }

export interface BatchCreateBody {
  results: BatchItemResult[]
  created: number
  failed: number
  // Only present when a Sheets write failed — the per-item results carry the detail.
  error?: string
}

export interface BatchCreateOutcome {
  status: number
  body: BatchCreateBody | { error: string }
  retryAfterSeconds?: number
}

export interface LeadBatchIO {
  // Both reads must THROW on failure (never degrade to an empty list — that
  // would silently switch the duplicate guard off).
  readLeads(): Promise<{ leads: Lead[]; headers: string[] | null }>
  readCompanies(): Promise<{ companies: Company[]; headers: string[] | null }>
  // Each append is one all-or-nothing call.
  appendCompanies(companies: Company[], headers: string[] | null): Promise<void>
  appendLeads(leads: Lead[], headers: string[] | null): Promise<void>
  // True when the error is the Sheets quota (429) — i.e. nothing was applied.
  isRateLimit(e: unknown): boolean
}

const RETRY_AFTER_SECONDS = 60
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e))

export async function createLeadsBatch(
  items: readonly unknown[],
  io: LeadBatchIO,
  opts: PlanOptions = {},
): Promise<BatchCreateOutcome> {
  const startedAt = Date.now()

  // 1) Read both tabs once.
  let leadSnap: Awaited<ReturnType<LeadBatchIO['readLeads']>>
  let companySnap: Awaited<ReturnType<LeadBatchIO['readCompanies']>>
  try {
    ;[leadSnap, companySnap] = await Promise.all([io.readLeads(), io.readCompanies()])
  } catch (e) {
    const rateLimited = io.isRateLimit(e)
    console.error('[leads/batch] read failed — nothing written:', e)
    return {
      status: rateLimited ? 429 : 503,
      body: {
        error: rateLimited
          ? 'Google Sheets rate limit hit while reading Leads/Companies — nothing was written. Retry after 60s.'
          : `Could not read Leads/Companies (${describe(e)}) — nothing was written. Retry.`,
      },
      ...(rateLimited ? { retryAfterSeconds: RETRY_AFTER_SECONDS } : {}),
    }
  }

  // 2) Decide everything in memory.
  const plan = planLeadBatch(items, leadSnap.leads, companySnap.companies, opts)

  // 3) + 4) Write firms, then leads. `written` ends up holding the lead_ids
  // that are really in the sheet; `whyNot` explains the ones that are not.
  const written = new Set<string>()
  let whyNot = ''
  let writeError: string | undefined
  let rateLimited = false
  let reads = 2
  let writes = 0

  if (plan.newLeads.length > 0) {
    let companiesOk = true
    if (plan.newCompanies.length > 0) {
      try {
        writes++
        await io.appendCompanies(plan.newCompanies, companySnap.headers)
      } catch (e) {
        // No lead is written without its firm. Firm rows that did land despite
        // the error are harmless: a retry finds them by name and reuses them.
        companiesOk = false
        rateLimited = io.isRateLimit(e)
        writeError = `Writing ${plan.newCompanies.length} new firm(s) to Companies failed (${describe(e)}). No lead was written.`
        whyNot = 'Not created — writing the new firms to Companies failed, so no lead of this batch was written. Retry the batch.'
        console.error('[leads/batch] Companies write failed:', e)
      }
    }

    if (companiesOk) {
      try {
        writes++
        await io.appendLeads(plan.newLeads, leadSnap.headers)
        for (const l of plan.newLeads) written.add(l.lead_id)
      } catch (e) {
        console.error('[leads/batch] Leads write failed:', e)
        rateLimited = io.isRateLimit(e)
        const firmsNote = plan.newCompanies.length > 0
          ? ` ${plan.newCompanies.length} new firm(s) were already added to Companies; they stay there and are reused on retry.`
          : ''
        writeError = `Writing ${plan.newLeads.length} lead(s) to Leads failed (${describe(e)}).${firmsNote}`
        whyNot = `Not created — the Leads write failed.${firmsNote} Retry this item.`

        // A 429 means Google applied nothing. Any other error can arrive after
        // the rows landed, so look before telling the caller to retry.
        if (!rateLimited) {
          try {
            reads++
            const after = new Set((await io.readLeads()).leads.map((l) => l.lead_id))
            for (const l of plan.newLeads) if (after.has(l.lead_id)) written.add(l.lead_id)
            if (written.size === plan.newLeads.length) writeError = undefined // it did land after all
          } catch (checkErr) {
            console.error('[leads/batch] post-failure check failed:', checkErr)
            whyNot = `Write status unknown — the Leads write returned an error and the check afterwards failed too.${firmsNote} Search Leads for this person before retrying.`
          }
        }
      }
    }
  }

  // 5) One result per item, in input order.
  const results: BatchItemResult[] = plan.items.map((item) => {
    if (item.kind === 'create') {
      return written.has(item.lead.lead_id)
        ? { ok: true, lead_id: item.lead.lead_id, lead: item.lead }
        : { ok: false, error: whyNot }
    }
    const f = item.failure
    if (f.duplicate_of) {
      // A duplicate of an earlier item of this batch only stands if that item
      // was really written — otherwise duplicate_of would name a lead that
      // does not exist.
      if (item.batchIndex !== undefined && !written.has(f.duplicate_of)) {
        return { ok: false, error: `Not created — same person as item ${item.batchIndex + 1} of this batch, which was not written. ${whyNot}` }
      }
      return { ok: false, error: f.error, duplicate_of: f.duplicate_of, lead_status: f.lead_status, do_not_contact: f.do_not_contact }
    }
    return { ok: false, error: f.error }
  })

  const created = results.filter((r) => r.ok).length
  const body: BatchCreateBody = { results, created, failed: results.length - created, ...(writeError ? { error: writeError } : {}) }

  console.log(
    `[leads/batch] ${items.length} items → ${created} created, ${body.failed} not created, ` +
    `${plan.newCompanies.length} new firms · ${reads} reads, ${writes} writes · ${Date.now() - startedAt}ms`,
  )

  if (created > 0) return { status: 201, body }
  if (writeError) {
    return rateLimited
      ? { status: 429, body, retryAfterSeconds: RETRY_AFTER_SECONDS }
      : { status: 503, body }
  }
  return { status: 400, body }
}

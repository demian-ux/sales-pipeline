// Shared lead-creation core. POST /api/leads, POST /api/leads/batch and
// POST /api/log-send all create leads — one validation schema + one code path
// so field aliases, dedup and company resolution can never drift apart.

import { randomUUID } from 'crypto'
import { getLeads, createLead, getCompanyById, findOrCreateCompanyByName } from '@/lib/sheets'
import type { Lead } from '@/lib/types'
import {
  parseLeadInput,
  findDuplicateLead,
  duplicateFailure,
  buildLead,
  unknownCompanyIdError,
  COMPANY_REQUIRED_ERROR,
  type LeadFailure,
} from './plan'

// The schema and the pure rules live in ./plan (no Sheets I/O there) so the
// batch path — read once, decide in memory, write once — applies the very same
// validation, duplicate guard and lead shape as this one-person path.
export { CreateLeadBody } from './plan'

export type CreateLeadResult = { ok: true; status: 201; lead: Lead } | LeadFailure

// Validate + dedup + resolve company + insert. `json` is the raw request body
// for one lead. Returns a result object rather than a Response so batch/compound
// endpoints can aggregate per-item outcomes.
export async function createLeadFromJson(json: unknown): Promise<CreateLeadResult> {
  const parsed = parseLeadInput(json)
  if (!parsed.ok) return parsed
  const input = parsed.input
  const { body, full_name, company_name } = input

  // Duplicate guard beyond exact email: normalized name + company too.
  // Pass force: true to create anyway.
  if (!input.force) {
    const dup = findDuplicateLead(await getLeads(), { email: body.email, full_name, company_name })
    if (dup) return duplicateFailure(dup)
  }

  const now = new Date().toISOString()
  const lead_id = `lead_${randomUUID()}`

  // Resolve the company FIRST, and make sure the row actually exists.
  //
  // This used to mint `comp_${uuid}` and write it onto the lead without ever
  // creating the Companies row, so the reference pointed at nothing — 114 of
  // 185 leads carried a dangling company_id by 14 Jul 2026. A lead whose
  // company doesn't resolve drops out of every company-joined view silently.
  //
  //   • explicit company_id → it must exist, or this is a 400. A caller
  //     inventing an id is exactly how the dangling refs got written.
  //   • company_name → find-or-create by name, reusing the existing row when
  //     the firm is already known rather than minting a second id for it.
  let company_id: string
  if (body.company_id) {
    const known = await getCompanyById(body.company_id)
    if (!known) {
      return {
        ok: false,
        status: 400,
        error: unknownCompanyIdError(body.company_id),
      }
    }
    company_id = known.company_id
  } else if (company_name) {
    const { company } = await findOrCreateCompanyByName(company_name, {
      website: body.website || undefined,
      location: body.location || undefined,
    })
    company_id = company.company_id
  } else {
    return { ok: false, status: 400, error: COMPANY_REQUIRED_ERROR }
  }

  const lead = buildLead(input, { lead_id, company_id, now })

  await createLead(lead)
  return { ok: true, status: 201, lead }
}

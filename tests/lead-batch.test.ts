// Bulk lead creation (2026-11-28): read once, decide in memory, write once.
//
// Part 1 exercises the pure decisions (planLeadBatch) on invented rows.
// Part 2 drives createLeadsBatch against an in-memory fake of the two tabs and
// counts the calls — nothing here touches Google Sheets.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { Company, Lead } from '../src/lib/types'
import { planLeadBatch, findDuplicateLead, type PlannedItem } from '../src/lib/leads/plan'
import { createLeadsBatch, type LeadBatchIO, type BatchCreateBody, type BatchItemResult } from '../src/lib/leads/create-batch'

// ── Fixtures ────────────────────────────────────────────────────────────────

const NOW = '2026-11-28T12:00:00.000Z'

function lead(over: Partial<Lead> & { lead_id: string; full_name: string; company_name: string }): Lead {
  const [first_name, ...rest] = over.full_name.split(' ')
  return {
    company_id: 'co_existing',
    first_name,
    last_name: rest.join(' '),
    pipeline_stage: 'New Lead',
    lead_status: 'Active',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

const company = (company_id: string, company_name: string): Company => ({
  company_id,
  company_name,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
})

const STUDIO_NORTE = company('co_norte', 'Studio Norte')
const ANA = lead({ lead_id: 'lead_ana', full_name: 'Ana Prueba', company_name: 'Studio Norte', company_id: 'co_norte', email: 'ana@studionorte.test' })
const OPTED_OUT = lead({ lead_id: 'lead_bruno', full_name: 'Bruno Baja', company_name: 'Studio Norte', company_id: 'co_norte', email: 'bruno@studionorte.test', lead_status: 'Do Not Contact' })

// Deterministic ids so assertions can name them.
function ids() {
  let l = 0
  let c = 0
  return { now: NOW, newLeadId: () => `lead_new_${++l}`, newCompanyId: () => `co_new_${++c}` }
}

const plan = (items: unknown[], leads: Lead[] = [ANA, OPTED_OUT], companies: Company[] = [STUDIO_NORTE]) =>
  planLeadBatch(items, leads, companies, ids())

const kinds = (items: PlannedItem[]) => items.map((i) => i.kind)
function failureOf(item: PlannedItem) {
  assert.equal(item.kind, 'failure')
  return (item as Extract<PlannedItem, { kind: 'failure' }>).failure
}
function leadOf(item: PlannedItem) {
  assert.equal(item.kind, 'create')
  return (item as Extract<PlannedItem, { kind: 'create' }>).lead
}

// ── Part 1 · pure decisions ─────────────────────────────────────────────────

test('the same person twice in one batch: one is created, the second is a duplicate of the first', () => {
  const p = plan([
    { full_name: 'Carla Nueva', company: 'Taller Sur', email: 'carla@tallersur.test' },
    { full_name: '  carla   NUEVA ', company: 'taller sur' }, // same name + firm, no email
    { full_name: 'C. Nueva', company: 'Otra Firma', email: 'CARLA@tallersur.test' }, // same email, other name
  ])
  assert.deepEqual(kinds(p.items), ['create', 'failure', 'failure'])
  assert.equal(p.newLeads.length, 1)
  const first = leadOf(p.items[0])
  for (const i of [1, 2]) {
    const f = failureOf(p.items[i])
    assert.equal(f.duplicate_of, first.lead_id)
    assert.equal(f.status, 409)
    assert.equal(f.do_not_contact, false)
    assert.match(f.error, /Pass force: true to create anyway/)
  }
  // The rejected third item named a new firm — it must not create it.
  assert.deepEqual(p.newCompanies.map((c) => c.company_name), ['Taller Sur'])
})

test('three people from one new firm create a single company', () => {
  const p = plan([
    { full_name: 'Dario Uno', company: 'Estudio Río', website: 'https://estudiorio.test', location: 'Miami' },
    { full_name: 'Elena Dos', company_name: 'estudio río' },
    { first_name: 'Fabio', last_name: 'Tres', company: '  Estudio Río  ' },
  ])
  assert.deepEqual(kinds(p.items), ['create', 'create', 'create'])
  assert.equal(p.newCompanies.length, 1)
  const firm = p.newCompanies[0]
  assert.equal(firm.company_name, 'Estudio Río')
  assert.equal(firm.website, 'https://estudiorio.test') // hints come from the first person naming it
  assert.equal(firm.location, 'Miami')
  assert.deepEqual(p.newLeads.map((l) => l.company_id), [firm.company_id, firm.company_id, firm.company_id])
  assert.equal(p.newLeads[2].full_name, 'Fabio Tres')
})

test('a firm that already exists is reused by name, not created again', () => {
  const p = plan([{ full_name: 'Gina Cuatro', company: '  STUDIO norte ' }])
  assert.equal(p.newCompanies.length, 0)
  assert.equal(leadOf(p.items[0]).company_id, 'co_norte')
})

test('a person who already exists returns duplicate_of and the rest are created', () => {
  const p = plan([
    { full_name: 'Hugo Cinco', company: 'Studio Norte' },
    { full_name: 'Ana Prueba', company: 'Studio Norte' }, // already in the sheet
    { full_name: 'Otro Nombre', company: 'Firma X', email: 'ANA@studionorte.test' }, // her email
    { full_name: 'Iris Seis', company: 'Firma X' },
  ])
  assert.deepEqual(kinds(p.items), ['create', 'failure', 'failure', 'create'])
  assert.equal(failureOf(p.items[1]).duplicate_of, 'lead_ana')
  assert.equal(failureOf(p.items[2]).duplicate_of, 'lead_ana')
  assert.equal(failureOf(p.items[1]).lead_status, 'Active')
  assert.deepEqual(p.newLeads.map((l) => l.full_name), ['Hugo Cinco', 'Iris Seis'])
})

test('force: true creates the person despite the duplicate', () => {
  const p = plan([
    { full_name: 'Ana Prueba', company: 'Studio Norte', email: 'ana@studionorte.test', force: true },
    { full_name: 'Ana Prueba', company: 'Studio Norte' }, // not forced → still a duplicate, of the ORIGINAL row
    { full_name: 'Ana Prueba', company: 'Studio Norte', force: 'true' }, // only the boolean counts
  ])
  assert.deepEqual(kinds(p.items), ['create', 'failure', 'failure'])
  const forced = leadOf(p.items[0])
  assert.notEqual(forced.lead_id, 'lead_ana')
  assert.equal(forced.company_id, 'co_norte')
  assert.equal(failureOf(p.items[1]).duplicate_of, 'lead_ana')
  assert.equal(failureOf(p.items[2]).duplicate_of, 'lead_ana')
})

test('a duplicate of a Do Not Contact lead says so', () => {
  const p = plan([
    { full_name: 'Bruno Baja', company: 'Studio Norte' },
    { full_name: 'Alguien Más', company: 'Firma Y', email: 'bruno@studionorte.test' },
  ])
  for (const item of p.items) {
    const f = failureOf(item)
    assert.equal(f.duplicate_of, 'lead_bruno')
    assert.equal(f.lead_status, 'Do Not Contact')
    assert.equal(f.do_not_contact, true)
    assert.match(f.error, /Do Not Contact\. Do not write to them\./)
  }
  assert.equal(p.newLeads.length, 0)
  assert.equal(p.newCompanies.length, 0)
})

test('an item that fails validation writes nothing and does not shift the order of results', () => {
  const p = plan([
    { full_name: 'Julia Siete', company: 'Firma Z' },
    { name: 'Kevin Ocho', company: 'Firma Fantasma' }, // `name` instead of `full_name`
    { full_name: 'Lara Nueve', company: 'Firma Z', email: 'not-an-email' },
    { full_name: 'Mario Diez' }, // no firm
    { full_name: 'Nora Once', company_id: 'co_inventado' }, // firm id that does not exist
    { full_name: 'Omar Doce', company: 'Firma Z', pipeline_stage: 'Held' }, // Held without a reason
    'not even an object',
    { full_name: 'Pia Trece', company_id: 'co_norte' },
  ])
  assert.deepEqual(kinds(p.items), ['create', 'failure', 'failure', 'failure', 'failure', 'failure', 'failure', 'create'])
  assert.equal(failureOf(p.items[1]).error, 'Unknown field `name` — use `full_name` (or `first_name` + `last_name`)')
  assert.equal(failureOf(p.items[2]).error, 'email: Invalid email')
  assert.equal(failureOf(p.items[3]).error, 'company_name is required (or pass an existing company_id)')
  assert.match(failureOf(p.items[4]).error, /^company_id co_inventado does not exist\./)
  assert.equal(failureOf(p.items[5]).error, 'held_reason is required when creating a lead in the Held stage')
  for (const i of [1, 2, 3, 4, 5, 6]) {
    const f = failureOf(p.items[i])
    assert.equal(f.status, 400)
    assert.equal(f.duplicate_of, undefined)
  }
  // Only the two valid people are queued; the firm named only by the invalid
  // item was never created.
  assert.deepEqual(p.newLeads.map((l) => l.full_name), ['Julia Siete', 'Pia Trece'])
  assert.deepEqual(p.newCompanies.map((c) => c.company_name), ['Firma Z'])
  assert.equal(leadOf(p.items[7]).company_id, 'co_norte')
})

test('every planned lead points at a company that exists or is about to be written', () => {
  const p = plan([
    { full_name: 'Quique A', company: 'Firma Nueva 1' },
    { full_name: 'Rita B', company: 'Studio Norte' },
    { full_name: 'Saul C', company: 'Firma Nueva 2' },
    { full_name: 'Tina D', company: 'firma nueva 1' },
    { full_name: 'Uma E', company_id: 'co_norte', company: 'Lo Que Sea' },
  ])
  const known = new Set(['co_norte', ...p.newCompanies.map((c) => c.company_id)])
  assert.equal(p.newCompanies.length, 2)
  assert.equal(new Set(p.newCompanies.map((c) => c.company_id)).size, 2)
  for (const l of p.newLeads) assert.ok(known.has(l.company_id), `${l.full_name} → ${l.company_id}`)
})

test('a planned lead carries the same defaults as the one-person path', () => {
  const l = leadOf(plan([{ full_name: ' Vera   Efe ', company: 'Studio Norte', linkedin_url: 'https://linkedin.test/in/vera', priority_score: '7' }]).items[0])
  assert.equal(l.full_name, 'Vera Efe')
  assert.equal(l.pipeline_stage, 'New Lead')
  assert.equal(l.lead_status, 'Active')
  assert.equal(l.linkedin_connection_status, 'Not Connected')
  assert.equal(l.linkedin_dm_status, 'Not Started')
  assert.equal(l.linkedin_warmth, 'Passive')
  assert.equal(l.priority_score, 7)
  assert.equal(l.created_at, NOW)
  assert.equal(l.updated_at, NOW)
})

test('the duplicate lookup returns the earliest matching row, as leads.find() did', () => {
  const byName = lead({ lead_id: 'lead_1', full_name: 'Walter Ge', company_name: 'Firma W' })
  const byEmail = lead({ lead_id: 'lead_2', full_name: 'Otro', company_name: 'Otra', email: 'w@firmaw.test' })
  const candidate = { full_name: 'Walter Ge', company_name: 'Firma W', email: 'w@firmaw.test' }
  assert.equal(findDuplicateLead([byName, byEmail], candidate)?.lead_id, 'lead_1')
  assert.equal(findDuplicateLead([byEmail, byName], candidate)?.lead_id, 'lead_2')
  // Name alone, or firm alone, is not a match.
  assert.equal(findDuplicateLead([byName], { full_name: 'Walter Ge', company_name: 'Firma Distinta' }), undefined)
  assert.equal(findDuplicateLead([byName], { full_name: 'Otro Walter', company_name: 'Firma W' }), undefined)
})

// ── Part 2 · the batch against a fake sheet ─────────────────────────────────

class FakeSheet implements LeadBatchIO {
  leads: Lead[]
  companies: Company[]
  log: string[] = []
  failReads = false
  failCompanies: Error | null = null
  failLeads: Error | null = null
  leadsLandDespiteError = false

  constructor(leads: Lead[] = [ANA, OPTED_OUT], companies: Company[] = [STUDIO_NORTE]) {
    this.leads = [...leads]
    this.companies = [...companies]
  }

  count(op: string) {
    return this.log.filter((l) => l === op).length
  }

  async readLeads() {
    this.log.push('read Leads')
    if (this.failReads) throw quotaError()
    return { leads: [...this.leads], headers: ['lead_id'] }
  }
  async readCompanies() {
    this.log.push('read Companies')
    return { companies: [...this.companies], headers: ['company_id'] }
  }
  async appendCompanies(companies: Company[]) {
    this.log.push('write Companies')
    if (this.failCompanies) throw this.failCompanies
    this.companies.push(...companies)
  }
  async appendLeads(leads: Lead[]) {
    this.log.push('write Leads')
    if (this.failLeads) {
      if (this.leadsLandDespiteError) this.leads.push(...leads)
      throw this.failLeads
    }
    this.leads.push(...leads)
  }
  isRateLimit(e: unknown) {
    return (e as { code?: number })?.code === 429
  }
}

const quotaError = () => Object.assign(new Error('Quota exceeded'), { code: 429 })
const serverError = () => Object.assign(new Error('Backend error'), { code: 500 })

const bodyOf = (b: unknown) => b as BatchCreateBody
const failed = (r: BatchItemResult) => r as Extract<BatchItemResult, { ok: false }>

function people(n: number, firms: number): unknown[] {
  return Array.from({ length: n }, (_, i) => ({
    full_name: `Persona ${i}`,
    company: `Firma Inventada ${i % firms}`,
    email: `persona${i}@inventada.test`,
  }))
}

test('100 new people cost two reads and two writes, firms first', async () => {
  const sheet = new FakeSheet()
  const out = await createLeadsBatch(people(100, 30), sheet, ids())
  const body = bodyOf(out.body)

  assert.equal(out.status, 201)
  assert.equal(body.created, 100)
  assert.equal(body.failed, 0)
  assert.equal(body.error, undefined)
  assert.deepEqual([...sheet.log].sort(), ['read Companies', 'read Leads', 'write Companies', 'write Leads'])
  assert.ok(sheet.log.indexOf('write Companies') < sheet.log.indexOf('write Leads'))

  assert.equal(sheet.companies.length, 1 + 30)
  assert.equal(sheet.leads.length, 2 + 100)
  const companyIds = new Set(sheet.companies.map((c) => c.company_id))
  for (const l of sheet.leads) assert.ok(companyIds.has(l.company_id))

  // Response shape: one result per item, same order, { ok, lead_id, lead }.
  assert.equal(body.results.length, 100)
  body.results.forEach((r, i) => {
    assert.ok(r.ok)
    assert.deepEqual(Object.keys(r).sort(), ['lead', 'lead_id', 'ok'])
    assert.equal(r.lead.full_name, `Persona ${i}`)
    assert.equal(r.lead_id, r.lead.lead_id)
  })
})

test('a mixed batch keeps one result per item, in order, with the duplicate fields only on duplicates', async () => {
  const sheet = new FakeSheet()
  const out = await createLeadsBatch(
    [
      { full_name: 'Xime Nueva', company: 'Studio Norte' },
      { full_name: 'Ana Prueba', company: 'Studio Norte' },
      { name: 'Sin Campo', company: 'Studio Norte' },
      { full_name: 'Xime Nueva', company: 'Studio Norte' },
      { full_name: 'Bruno Baja', company: 'Studio Norte' },
    ],
    sheet,
    ids(),
  )
  const body = bodyOf(out.body)
  assert.equal(out.status, 201)
  assert.deepEqual(body.results.map((r) => r.ok), [true, false, false, false, false])
  assert.equal(body.created, 1)
  assert.equal(body.failed, 4)

  const created = body.results[0]
  assert.ok(created.ok)
  assert.deepEqual(failed(body.results[1]), {
    ok: false,
    error: 'Duplicate of existing lead lead_ana (Ana Prueba at Studio Norte). Pass force: true to create anyway.',
    duplicate_of: 'lead_ana',
    lead_status: 'Active',
    do_not_contact: false,
  })
  assert.deepEqual(Object.keys(body.results[2]).sort(), ['error', 'ok'])
  assert.equal(failed(body.results[3]).duplicate_of, created.lead_id)
  assert.equal(failed(body.results[4]).do_not_contact, true)

  // No firm was new, so Companies was never written.
  assert.equal(sheet.count('write Companies'), 0)
  assert.equal(sheet.count('write Leads'), 1)
  assert.equal(sheet.leads.length, 3)
})

test('a batch with nothing to create writes nothing and answers 400', async () => {
  const sheet = new FakeSheet()
  const out = await createLeadsBatch([{ full_name: 'Ana Prueba', company: 'Studio Norte' }, { name: 'x' }], sheet, ids())
  assert.equal(out.status, 400)
  assert.equal(bodyOf(out.body).created, 0)
  assert.equal(sheet.log.filter((l) => l.startsWith('write')).length, 0)
})

test('if the leads write fails after firms were created, every item says so', async () => {
  const sheet = new FakeSheet()
  sheet.failLeads = serverError()
  const out = await createLeadsBatch(
    [
      { full_name: 'Yago Uno', company: 'Firma Recién Creada' },
      { full_name: 'Ana Prueba', company: 'Studio Norte' }, // duplicate of a row that IS in the sheet
      { full_name: 'Yago Uno', company: 'Firma Recién Creada' }, // duplicate of item 1, which never landed
      { full_name: 'Zoe Dos', company: 'Studio Norte' },
    ],
    sheet,
    ids(),
  )
  const body = bodyOf(out.body)
  assert.equal(out.status, 503)
  assert.equal(body.created, 0)
  assert.equal(body.failed, 4)
  assert.match(body.error ?? '', /Writing 2 lead\(s\) to Leads failed/)

  for (const i of [0, 3]) {
    const r = failed(body.results[i])
    assert.equal(r.ok, false)
    assert.match(r.error, /Leads write failed/)
    assert.match(r.error, /1 new firm\(s\) were already added to Companies/)
    assert.equal(r.duplicate_of, undefined)
  }
  // Still a true duplicate: the lead it points at exists.
  assert.equal(failed(body.results[1]).duplicate_of, 'lead_ana')
  // Must NOT hand back the id of a lead that was never written.
  assert.equal(failed(body.results[2]).duplicate_of, undefined)
  assert.match(failed(body.results[2]).error, /same person as item 1 of this batch, which was not written/)

  // The firm row exists, no lead points at nothing, and the write was not retried.
  assert.equal(sheet.companies.length, 2)
  assert.equal(sheet.leads.length, 2)
  assert.equal(sheet.count('write Leads'), 1)
  assert.equal(sheet.count('read Leads'), 2) // the second read is the "did it land?" check
})

test('a leads write that errors but did land is reported as created, not retried', async () => {
  const sheet = new FakeSheet()
  sheet.failLeads = serverError()
  sheet.leadsLandDespiteError = true
  const out = await createLeadsBatch(people(3, 1), sheet, ids())
  const body = bodyOf(out.body)
  assert.equal(out.status, 201)
  assert.equal(body.created, 3)
  assert.equal(body.error, undefined)
  assert.equal(sheet.count('write Leads'), 1)
  assert.equal(sheet.leads.length, 5)
})

test('if the firms write fails, no lead is written', async () => {
  const sheet = new FakeSheet()
  sheet.failCompanies = serverError()
  const out = await createLeadsBatch(
    [{ full_name: 'Abel Uno', company: 'Firma Que Falla' }, { full_name: 'Bea Dos', company: 'Studio Norte' }],
    sheet,
    ids(),
  )
  const body = bodyOf(out.body)
  assert.equal(out.status, 503)
  assert.equal(body.created, 0)
  assert.equal(sheet.count('write Leads'), 0)
  assert.equal(sheet.leads.length, 2)
  for (const r of body.results) assert.match(failed(r).error, /writing the new firms to Companies failed/)
})

test('a quota error on the leads write answers 429 with Retry-After and does not re-read', async () => {
  const sheet = new FakeSheet()
  sheet.failLeads = quotaError()
  const out = await createLeadsBatch(people(2, 1), sheet, ids())
  assert.equal(out.status, 429)
  assert.equal(out.retryAfterSeconds, 60)
  assert.equal(bodyOf(out.body).created, 0)
  assert.equal(sheet.count('read Leads'), 1)
})

test('a failed read stops the batch before anything is decided or written', async () => {
  const sheet = new FakeSheet()
  sheet.failReads = true
  const out = await createLeadsBatch(people(5, 2), sheet, ids())
  assert.equal(out.status, 429)
  assert.equal(out.retryAfterSeconds, 60)
  assert.match((out.body as { error: string }).error, /nothing was written/)
  assert.equal(sheet.log.filter((l) => l.startsWith('write')).length, 0)
})

test('500 people against a 2,000-row sheet are decided in well under a second', async () => {
  const existing = Array.from({ length: 2000 }, (_, i) =>
    lead({ lead_id: `lead_old_${i}`, full_name: `Vieja ${i}`, company_name: `Firma Vieja ${i % 400}`, email: `vieja${i}@vieja.test` }),
  )
  const existingFirms = Array.from({ length: 400 }, (_, i) => company(`co_old_${i}`, `Firma Vieja ${i}`))
  const sheet = new FakeSheet(existing, existingFirms)
  const batch = [...people(450, 120), ...existing.slice(0, 50).map((l) => ({ full_name: l.full_name, company: l.company_name }))]

  const t0 = performance.now()
  const out = await createLeadsBatch(batch, sheet, ids())
  const ms = performance.now() - t0

  const body = bodyOf(out.body)
  assert.equal(body.created, 450)
  assert.equal(body.failed, 50)
  assert.equal(sheet.log.length, 4) // still 2 reads + 2 writes
  assert.ok(ms < 1000, `in-memory work took ${Math.round(ms)}ms`)
})

// Fuzzy-match a discovery's named entities (developers, architects, main
// actors) against the Companies roster, so wrong attachments (and missed
// stronger matches) are visible before promoting.

import { getCompanies, getLeads } from '@/lib/sheets'
import { entityMatches, normalizeEntity, relationshipFromStages, type RosterFirm } from './engagement'

export interface RosterMatch {
  entity: string
  company_id: string
  company_name: string
  contact_count: number
  leads: {
    lead_id: string
    full_name: string
    title?: string
    relationship_temperature?: string
    pipeline_stage?: string
  }[]
}

// The name matcher lives in engagement.ts (pure, so tests can import it without
// the Sheets client); re-exported here for the existing callers.
export { entityMatches }

export function extractDiscoveryEntities(d: {
  main_actors?: string[] | null
  developer?: string | null
  architect?: string | null
  government_body?: string | null
}): string[] {
  return [...(d.main_actors ?? []), d.developer, d.architect, d.government_body]
    .filter((e): e is string => !!e && e.trim().length > 1)
}

// The roster the engagement rule runs against: every distinct firm the CRM
// knows — from Companies AND from leads whose company has no Company row yet —
// each with the relationship its leads add up to (see engagement.ts). Loaded
// once per run. Deduped by normalized name.
export async function loadRelationshipRoster(): Promise<RosterFirm[]> {
  const [companies, leads] = await Promise.all([getCompanies(), getLeads()])
  const companyIds = new Set(companies.map((c) => c.company_id))
  const stagesById = new Map<string, string[]>()
  const stagesByName = new Map<string, { name: string; stages: string[] }>()
  for (const l of leads) {
    if (l.company_id && companyIds.has(l.company_id)) {
      stagesById.set(l.company_id, [...(stagesById.get(l.company_id) ?? []), l.pipeline_stage])
    } else if (l.company_name) {
      const key = normalizeEntity(l.company_name)
      if (!key) continue
      const entry = stagesByName.get(key) ?? { name: l.company_name, stages: [] }
      entry.stages.push(l.pipeline_stage)
      stagesByName.set(key, entry)
    }
  }

  const byKey = new Map<string, RosterFirm & { stages: string[] }>()
  for (const c of companies) {
    if (!c.company_name) continue
    const key = normalizeEntity(c.company_name)
    if (!key) continue
    const stages = stagesById.get(c.company_id) ?? []
    const prior = byKey.get(key)
    if (prior) prior.stages.push(...stages)
    else byKey.set(key, { company_id: c.company_id, company_name: c.company_name, relationship: 'none', lead_count: 0, stages: [...stages] })
  }
  for (const [key, entry] of stagesByName) {
    const prior = byKey.get(key)
    if (prior) prior.stages.push(...entry.stages)
    else byKey.set(key, { company_id: '', company_name: entry.name, relationship: 'none', lead_count: 0, stages: [...entry.stages] })
  }
  return [...byKey.values()].map(({ stages, ...firm }) => ({
    ...firm,
    relationship: relationshipFromStages(stages),
    lead_count: stages.length,
  }))
}

export async function matchEntitiesToRoster(entities: string[]): Promise<RosterMatch[]> {
  if (entities.length === 0) return []
  const [companies, leads] = await Promise.all([getCompanies(), getLeads()])

  const matches: RosterMatch[] = []
  for (const company of companies) {
    const matchedEntity = entities.find((e) => entityMatches(e, company.company_name))
    if (!matchedEntity) continue
    const companyLeads = leads.filter((l) => l.company_id === company.company_id)
    matches.push({
      entity: matchedEntity,
      company_id: company.company_id,
      company_name: company.company_name,
      contact_count: companyLeads.length,
      leads: companyLeads.map((l) => ({
        lead_id: l.lead_id,
        full_name: l.full_name,
        title: l.title,
        relationship_temperature: l.relationship_temperature,
        pipeline_stage: l.pipeline_stage,
      })),
    })
  }
  matches.sort((a, b) => b.contact_count - a.contact_count)
  return matches
}

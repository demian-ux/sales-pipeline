// The relationship with a pool firm, read from its leads (2026-12-01).
//
// firm_pool.crm_relationship and crm_leads are a SNAPSHOT of the Leads sheet:
// the best pipeline stage among the people at the firm, and how many there are.
// Until now only a one-off script wrote it, so it went stale the moment a lead
// moved. It is now recomputed by the daily sent-mail pass and by every read of
// the review queue, which writes back whatever it finds changed.
//
// A lead belongs to a firm through the firm's linked CRM company, or — when the
// lead's company has no such link — through the same normalized name. The last-
// touch lookup (touches.ts) uses the same rule, so "people loaded", "last
// touched" and "relationship" always describe the same set of leads.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { CrmRelationship } from '@/lib/types'
import { normalizeEntity, relationshipFromStages } from '@/lib/discoveries/engagement'
import { readLeadsSnapshot } from '@/lib/sheets'
import { selectAllPool } from './query'

export interface FirmLinkRef {
  firm_id: string
  name: string
  linked_company_id?: string | null
}

export interface LeadLinkRef {
  lead_id: string
  company_id?: string | null
  company_name?: string | null
  pipeline_stage?: string | null
}

/**
 * firm_id → the leads at that firm. Several pool rows can point at the same CRM
 * company (a firm listed twice, or a loose link), so a lead may belong to more
 * than one firm — each firm is looked up on its own, never "last link wins".
 */
export function leadsByFirm<L extends LeadLinkRef>(firms: readonly FirmLinkRef[], leads: readonly L[]): Map<string, L[]> {
  const byCompany = new Map<string, L[]>()
  const byName = new Map<string, L[]>()
  for (const l of leads) {
    if (l.company_id) byCompany.set(l.company_id, [...(byCompany.get(l.company_id) ?? []), l])
    const key = l.company_name ? normalizeEntity(l.company_name) : ''
    if (key) byName.set(key, [...(byName.get(key) ?? []), l])
  }
  const out = new Map<string, L[]>()
  for (const f of firms) {
    const linked = f.linked_company_id ? byCompany.get(f.linked_company_id) ?? [] : []
    const named = byName.get(normalizeEntity(f.name)) ?? []
    if (linked.length === 0 && named.length === 0) continue
    const seen = new Set(linked.map((l) => l.lead_id))
    out.set(f.firm_id, [...linked, ...named.filter((l) => !seen.has(l.lead_id))])
  }
  return out
}

/** lead_id → the firm ids it belongs to (the inverse of leadsByFirm). */
export function firmsByLead(firms: readonly FirmLinkRef[], leads: readonly LeadLinkRef[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const [firmId, ls] of leadsByFirm(firms, leads)) {
    for (const l of ls) out.set(l.lead_id, [...(out.get(l.lead_id) ?? []), firmId])
  }
  return out
}

export interface FirmRelationship {
  relationship: CrmRelationship
  leads: number
}

/** The relationship and head count for every firm (firms with no lead: none / 0). */
export function firmRelationships(firms: readonly FirmLinkRef[], leads: readonly LeadLinkRef[]): Map<string, FirmRelationship> {
  const byFirm = leadsByFirm(firms, leads)
  const out = new Map<string, FirmRelationship>()
  for (const f of firms) {
    const stages = (byFirm.get(f.firm_id) ?? []).map((l) => l.pipeline_stage)
    out.set(f.firm_id, { relationship: relationshipFromStages(stages), leads: stages.length })
  }
  return out
}

export interface RelationshipChange {
  firm_id: string
  name: string
  from: string | null
  to: CrmRelationship
  leads_from: number | null
  leads_to: number
}

type SnapshotFirm = FirmLinkRef & { crm_relationship?: string | null; crm_leads?: number | null }

/** The firms whose stored snapshot differs from what the leads say. */
export function relationshipChanges(firms: readonly SnapshotFirm[], leads: readonly LeadLinkRef[]): RelationshipChange[] {
  const fresh = firmRelationships(firms, leads)
  const out: RelationshipChange[] = []
  for (const f of firms) {
    const now = fresh.get(f.firm_id)
    if (!now) continue
    if ((f.crm_relationship ?? 'none') === now.relationship && (f.crm_leads ?? 0) === now.leads) continue
    out.push({
      firm_id: f.firm_id,
      name: f.name,
      from: f.crm_relationship ?? null,
      to: now.relationship,
      leads_from: f.crm_leads ?? null,
      leads_to: now.leads,
    })
  }
  return out
}

// ── I/O ─────────────────────────────────────────────────────────────────────

/** Write a set of relationship changes, one update per distinct (relationship, count). */
export async function writeRelationshipChanges(supabase: SupabaseClient, changes: readonly RelationshipChange[]): Promise<void> {
  const groups = new Map<string, string[]>()
  for (const c of changes) {
    const key = `${c.to}|${c.leads_to}`
    groups.set(key, [...(groups.get(key) ?? []), c.firm_id])
  }
  for (const [key, ids] of groups) {
    const [rel, count] = key.split('|')
    for (let i = 0; i < ids.length; i += 150) {
      const { error } = await supabase
        .from('firm_pool')
        .update({ crm_relationship: rel, crm_leads: Number(count) })
        .in('firm_id', ids.slice(i, i + 150))
      if (error) throw new Error(`relationship ${key}: ${error.message}`)
    }
  }
}

/**
 * Recompute crm_relationship + crm_leads for the whole pool from the Leads
 * sheet. `leads` lets a caller that already holds the sheet (or a planned
 * future state of it, for a dry run) skip the read. Refuses to run on an empty
 * lead list: a failed Sheets read must never reset every firm to "none".
 */
export async function refreshPoolRelationships(
  supabase: SupabaseClient,
  opts: { dryRun?: boolean; leads?: readonly LeadLinkRef[] } = {},
): Promise<{ firms: number; changed: RelationshipChange[] }> {
  const leads = opts.leads ?? (await readLeadsSnapshot()).leads
  if (leads.length === 0) throw new Error('No leads read from the sheet — refusing to recompute relationships from nothing')
  const { data, error } = await selectAllPool<SnapshotFirm>(supabase, 'firm_id, name, linked_company_id, crm_relationship, crm_leads')
  if (error) throw new Error(error.message)
  const changed = relationshipChanges(data, leads)
  if (!opts.dryRun && changed.length) await writeRelationshipChanges(supabase, changed)
  return { firms: data.length, changed }
}

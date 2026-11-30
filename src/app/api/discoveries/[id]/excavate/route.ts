// POST /api/discoveries/[id]/excavate — on-demand principal excavation
// (2026-07-06, Workstream B). Resolves the signal's developer/designer-of-record
// and writes verified_principal + excavation_status. If the resolved principal
// is a CRM firm it is recorded on the row (the card badge); only a firm with a
// live relationship (replied / nurture / won) drops the row into the
// existing-account view (work_status = already_engaged).

import { type NextRequest } from 'next/server'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { excavateDiscoveryPrincipal } from '@/lib/discoveries/excavate'
import { loadRelationshipRoster } from '@/lib/discoveries/roster-match'
import { matchEngagement } from '@/lib/discoveries/engagement'

export const maxDuration = 60

export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return Response.json({ error: 'ANTHROPIC_API_KEY not configured' }, { status: 503 })
  }

  const { id } = await params
  const supabase = getSupabaseAdmin()

  const { data: d, error } = await supabase
    .from('discoveries')
    .select('id, title, project_name, city, country, brief_summary, developer, architect, main_actors, source_url, suggested_target_firms')
    .eq('id', id)
    .single()

  if (error || !d) {
    return Response.json({ error: 'Discovery not found' }, { status: 404 })
  }

  let outcome
  try {
    outcome = await excavateDiscoveryPrincipal(d)
  } catch (err) {
    console.error('[excavate] error:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'Excavation failed' }, { status: 500 })
  }

  const update: Record<string, unknown> = {
    excavation_status: outcome.excavation_status,
    verified_principal: outcome.verified_principal,
  }

  // Cross-ref the resolved principal by RELATIONSHIP (lib/discoveries/
  // engagement.ts). Best-effort; a roster read failure must not fail the
  // excavation.
  if (outcome.verified_principal) {
    try {
      const crm = matchEngagement([outcome.verified_principal.firm], await loadRelationshipRoster())
      if (crm) {
        update.engaged_company_id = crm.company_id || null
        update.engaged_company_name = crm.company_name
      }
      if (crm?.engaged) {
        update.already_engaged = true
        update.work_status = 'already_engaged'
        update.work_reason = `Auto cross-ref: "${crm.entity}" = CRM ${crm.company_name} (${crm.relationship})`
        update.worked_at = new Date().toISOString()
      }
    } catch (err) {
      console.warn('[excavate] roster cross-ref skipped:', err instanceof Error ? err.message : err)
    }
  }

  const { data: updated, error: updateError } = await supabase
    .from('discoveries')
    .update(update)
    .eq('id', id)
    .select()
    .single()

  if (updateError) {
    return Response.json({ error: updateError.message }, { status: 500 })
  }

  return Response.json({
    discovery: updated,
    excavation_status: outcome.excavation_status,
    verified_principal: outcome.verified_principal,
    reasoning: outcome.reasoning,
  })
}

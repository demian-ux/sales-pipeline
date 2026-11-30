// When was a firm last touched? (2026-11-30)
//
// Two ledgers hold the answer: value_touches (Supabase, one row per value-lane
// mail) and Interactions (Sheets, one row per logged exchange with a lead). The
// "Cae sobre" line and the review queue both need the later of the two.
//
// Fails OPEN on the Sheets side: if Interactions cannot be read, the value
// touches still answer and the caller is told the picture is partial.

import type { SupabaseClient } from '@supabase/supabase-js'
import { getInteractions, getLeads } from '@/lib/sheets'
import { normalizeEntity } from '@/lib/discoveries/engagement'

export interface FirmTouchRef {
  firm_id: string
  name: string
  linked_company_id?: string | null
}

export interface LastTouches {
  // firm_id → ISO timestamp of the latest touch
  byFirm: Map<string, string>
  // false when the Sheets interactions could not be read
  complete: boolean
}

export async function loadLastTouches(supabase: SupabaseClient, firms: readonly FirmTouchRef[]): Promise<LastTouches> {
  const byFirm = new Map<string, string>()
  const bump = (firmId: string, at?: string | null) => {
    if (!at) return
    const iso = new Date(at)
    if (Number.isNaN(iso.getTime())) return
    const v = iso.toISOString()
    if (!byFirm.has(firmId) || v > (byFirm.get(firmId) as string)) byFirm.set(firmId, v)
  }

  const wanted = new Set(firms.map((f) => f.firm_id))
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('value_touches')
      .select('firm_id, sent_at')
      .not('sent_at', 'is', null)
      .range(from, from + 999)
    if (error) break
    for (const t of data ?? []) if (wanted.has(t.firm_id)) bump(t.firm_id, t.sent_at)
    if (!data || data.length < 1000) break
  }

  let complete = true
  try {
    const [leads, interactions] = await Promise.all([getLeads(), getInteractions()])
    const firmByCompany = new Map<string, string>()
    const firmByName = new Map<string, string>()
    for (const f of firms) {
      if (f.linked_company_id) firmByCompany.set(f.linked_company_id, f.firm_id)
      const key = normalizeEntity(f.name)
      if (key) firmByName.set(key, f.firm_id)
    }
    const firmByLead = new Map<string, string>()
    for (const l of leads) {
      const firmId =
        (l.company_id && firmByCompany.get(l.company_id)) ||
        (l.company_name && firmByName.get(normalizeEntity(l.company_name)))
      if (firmId) firmByLead.set(l.lead_id, firmId)
    }
    for (const i of interactions) {
      const firmId = firmByLead.get(i.lead_id) ?? (i.company_id ? firmByCompany.get(i.company_id) : undefined)
      if (firmId) bump(firmId, i.sent_at || i.created_at)
    }
  } catch {
    complete = false
  }

  return { byFirm, complete }
}

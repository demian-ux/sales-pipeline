// GET   /api/firm-reasons/{id} — one reason, with its firm.
// PATCH /api/firm-reasons/{id} — status, used_lead_id, key_date, key_date_kind,
//                                reason.
//
// Marking a reason `used` records who was written to (used_lead_id, the Sheets
// lead_id) and takes the firm out of the "Con motivo" view. Changing key_date
// moves expires_at with it, unless the reason is already closed.
//
// The body is `.strict()`: an unknown key is a 400, never a 200 that drops it.

import { type NextRequest } from 'next/server'
import { z } from 'zod'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { FIRM_REASON_STATUSES, KEY_DATE_KINDS } from '@/lib/vocab'
import { defaultExpiry, isClientFirm } from '@/lib/firm-pool/reasons'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const FIRM_COLUMNS = 'firm_id, name, fit_level, geo, hq_city, pool_status, exclusion_reason, crm_relationship, crm_leads'

const PatchBody = z
  .object({
    status:        z.enum(FIRM_REASON_STATUSES).optional(),
    used_lead_id:  z.string().min(1).nullable().optional(),
    key_date:      z.string().regex(ISO_DATE, 'key_date must be YYYY-MM-DD').nullable().optional(),
    key_date_kind: z.enum(KEY_DATE_KINDS).nullable().optional(),
    reason:        z.string().min(1).optional(),
  })
  .strict()

function shape(row: Record<string, unknown>) {
  const f = row.firm as Record<string, unknown> | null
  if (!f) return row
  const { exclusion_reason, ...rest } = f
  return { ...row, firm: { ...rest, is_client: isClientFirm({ ...f, exclusion_reason: exclusion_reason as string | null }) } }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  const { id } = await params
  const { data, error } = await getSupabaseAdmin()
    .from('firm_reasons')
    .select(`*, firm:firm_pool(${FIRM_COLUMNS})`)
    .eq('reason_id', id)
    .maybeSingle()
  if (error) return Response.json({ error: error.message }, { status: 500 })
  if (!data) return Response.json({ error: 'Reason not found' }, { status: 404 })
  return Response.json({ reason: shape(data) })
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  const { id } = await params
  let body: unknown
  try { body = await request.json() } catch { return Response.json({ error: 'Body must be JSON' }, { status: 400 }) }
  const parsed = PatchBody.safeParse(body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.length ? ` (${issue.path.join('.')})` : ''
    return Response.json({ error: `${issue?.message ?? 'Invalid body'}${where}` }, { status: 400 })
  }
  const b = parsed.data
  if (Object.keys(b).length === 0) {
    return Response.json({ error: `Nothing to update — provide at least one of: ${Object.keys(PatchBody.shape).join(', ')}` }, { status: 400 })
  }

  const supabase = getSupabaseAdmin()
  const { data: current, error: readErr } = await supabase
    .from('firm_reasons')
    .select('status, key_date, key_date_kind, created_at')
    .eq('reason_id', id)
    .maybeSingle()
  if (readErr) return Response.json({ error: readErr.message }, { status: 500 })
  if (!current) return Response.json({ error: 'Reason not found' }, { status: 404 })

  const update: Record<string, unknown> = { ...b, updated_at: new Date().toISOString() }
  // A lead id with no status means "this is who I wrote to": the reason is used.
  if (b.used_lead_id && b.status === undefined) update.status = 'used'
  const nextStatus = (update.status as string | undefined) ?? current.status
  if (b.key_date !== undefined) {
    if (b.key_date === null) update.key_date_kind = null
    else if (b.key_date_kind === undefined && !current.key_date_kind) update.key_date_kind = 'other'
    // The date moved: the reason lives until the new one (only while open).
    if (nextStatus === 'open') update.expires_at = defaultExpiry(b.key_date, new Date(current.created_at))
  }

  const { data, error } = await supabase
    .from('firm_reasons')
    .update(update)
    .eq('reason_id', id)
    .select(`*, firm:firm_pool(${FIRM_COLUMNS})`)
    .single()
  if (error) return Response.json({ error: error.message }, { status: 500 })
  return Response.json({ reason: shape(data) })
}

// GET  /api/firm-reasons — reasons to write, each with its firm.
//        ?status=open (default; 'all' for every status) &firm_id= &kind=
//        &due_before=YYYY-MM-DD (key_date on or before) &limit= &offset=
//        Order: key_date ascending with undated reasons last, then newest.
//        → { reasons, total, offset, limit }
// POST /api/firm-reasons — add a reason by hand or from a firm review
//        (kind = manual | firm_review). Signal reasons are written by
//        ingestion and by POST /api/discoveries { firm_names }.
//
// A reason is a firm, why to write to it now, and the date the mail has to
// beat. Nothing here drafts or sends: a reason is read by the run, and every
// mail it leads to is still one piece of copy reviewed by hand.

import { type NextRequest } from 'next/server'
import { z } from 'zod'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { FIRM_REASON_KINDS, FIRM_REASON_STATUSES, KEY_DATE_KINDS } from '@/lib/vocab'
import { expireDueReasons, isClientFirm, reasonRow } from '@/lib/firm-pool/reasons'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const KNOWN_PARAMS = new Set(['status', 'firm_id', 'kind', 'due_before', 'limit', 'offset'])
const FIRM_COLUMNS = 'firm_id, name, fit_level, geo, hq_city, pool_status, exclusion_reason, crm_relationship, crm_leads'

function missingTable(error: { code?: string }) {
  return error.code === '42P01' || error.code === 'PGRST205'
    ? Response.json(
        { error: 'firm_reasons table missing — apply supabase/migrations/2026-11-30_firm_reasons.sql', code: '42P01' },
        { status: 503 },
      )
    : null
}

// The firm block every reason row carries. exclusion_reason is folded into
// is_client so a caller never has to parse free text.
function shapeFirm(f: Record<string, unknown> | null) {
  if (!f) return null
  const { exclusion_reason, ...rest } = f
  return { ...rest, is_client: isClientFirm({ ...f, exclusion_reason: exclusion_reason as string | null }) }
}

export async function GET(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  const sp = request.nextUrl.searchParams
  const unknown = [...sp.keys()].filter((k) => !KNOWN_PARAMS.has(k))
  if (unknown.length) {
    return Response.json({ error: `Unknown query param(s): ${unknown.join(', ')}. Known: ${[...KNOWN_PARAMS].join(', ')}` }, { status: 400 })
  }
  const status    = sp.get('status') ?? 'open'
  const firmId    = sp.get('firm_id') ?? ''
  const kind      = sp.get('kind') ?? ''
  const dueBefore = sp.get('due_before') ?? ''
  const limit     = Math.min(Math.max(parseInt(sp.get('limit') ?? '100', 10) || 100, 1), 500)
  const offset    = Math.max(0, parseInt(sp.get('offset') ?? '0', 10) || 0)

  if (status !== 'all' && !FIRM_REASON_STATUSES.includes(status as never)) {
    return Response.json({ error: `Invalid status: ${status} — expected ${FIRM_REASON_STATUSES.join(' | ')} | all` }, { status: 400 })
  }
  if (kind && !FIRM_REASON_KINDS.includes(kind as never)) {
    return Response.json({ error: `Invalid kind: ${kind} — expected ${FIRM_REASON_KINDS.join(' | ')}` }, { status: 400 })
  }
  if (dueBefore && !ISO_DATE.test(dueBefore)) {
    return Response.json({ error: 'due_before: must be YYYY-MM-DD' }, { status: 400 })
  }

  const supabase = getSupabaseAdmin()
  // Lazy expiry: an open reason past its expires_at is closed before reading.
  await expireDueReasons(supabase)

  let query = supabase
    .from('firm_reasons')
    .select(`*, firm:firm_pool(${FIRM_COLUMNS})`, { count: 'exact' })
    .order('key_date', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)
  if (status !== 'all') query = query.eq('status', status)
  if (firmId)    query = query.eq('firm_id', firmId)
  if (kind)      query = query.eq('kind', kind)
  if (dueBefore) query = query.lte('key_date', dueBefore)

  const { data, error, count } = await query
  if (error) return missingTable(error) ?? Response.json({ error: error.message }, { status: 500 })

  const reasons = (data ?? []).map((r) => ({ ...r, firm: shapeFirm(r.firm as Record<string, unknown> | null) }))
  return Response.json({ reasons, total: count ?? reasons.length, offset, limit })
}

const CreateBody = z
  .object({
    firm_id:       z.string().uuid('firm_id must be a pool firm id'),
    kind:          z.enum(['manual', 'firm_review'], { errorMap: () => ({ message: 'kind must be manual | firm_review (signal reasons come from discoveries)' }) }).default('manual'),
    reason:        z.string().min(1, 'reason is required'),
    project_name:  z.string().nullable().optional(),
    project_city:  z.string().nullable().optional(),
    key_date:      z.string().regex(ISO_DATE, 'key_date must be YYYY-MM-DD').nullable().optional(),
    key_date_kind: z.enum(KEY_DATE_KINDS).nullable().optional(),
    source_url:    z.string().nullable().optional(),
    created_by:    z.enum(['run', 'demi']).default('run'),
  })
  .strict()

export async function POST(request: Request) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  let body: unknown
  try { body = await request.json() } catch { return Response.json({ error: 'Body must be JSON' }, { status: 400 }) }
  const parsed = CreateBody.safeParse(body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.length ? ` (${issue.path.join('.')})` : ''
    return Response.json({ error: `${issue?.message ?? 'Invalid body'}${where}` }, { status: 400 })
  }
  const b = parsed.data

  const { data, error } = await getSupabaseAdmin()
    .from('firm_reasons')
    .insert(reasonRow(b.firm_id, { ...b, discovery_id: null }))
    .select(`*, firm:firm_pool(${FIRM_COLUMNS})`)
    .single()

  if (error) {
    // 23503 = the firm_id is not in the pool.
    if (error.code === '23503') return Response.json({ error: `No pool firm with id ${b.firm_id}` }, { status: 404 })
    return missingTable(error) ?? Response.json({ error: error.message }, { status: 500 })
  }
  return Response.json({ reason: { ...data, firm: shapeFirm(data.firm as Record<string, unknown> | null) } }, { status: 201 })
}

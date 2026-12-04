// GET single Discovery (with lands_on: the pool firms it gives a reason to write
// to); PATCH board status (active | saved | archived), and/or
// work_status (unworked | benched | drafted | held | rejected | already_engaged),
// and/or re_arm_at (the date a held row returns to the active board), and/or
// the key date (key_date, key_date_kind, key_date_evidence) and approval_stage.
// A work_status of drafted / rejected / already_engaged is carried to the other
// unjudged rows of the same project; the response then includes `carried`.

import { type NextRequest } from 'next/server'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { WORK_STATUSES, DISCOVERY_BOARD_STATUSES, KEY_DATE_KINDS } from '@/lib/vocab'
import { APPROVAL_STAGES } from '@/lib/discoveries/key-date'
import { defaultExpiry } from '@/lib/firm-pool/reasons'
import { CONSUMING_STATUSES, type WorkStatus } from '@/lib/types'
import { rejectUnknownKeys } from '@/lib/api/strict-body'
import { loadLandsOn } from '@/lib/firm-pool/reasons'
import { carryVerdict } from '@/lib/discoveries/verdict-carry'

const ALLOWED_STATUS = DISCOVERY_BOARD_STATUSES
const ALLOWED_WORK_STATUS = WORK_STATUSES
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const WRITABLE = ['status', 'work_status', 'work_reason', 're_arm_at', 'key_date', 'key_date_kind', 'key_date_evidence', 'approval_stage'] as const

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }

  const { id } = await params
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('discoveries')
    .select('*')
    .eq('id', id)
    .single()

  if (error) {
    return Response.json({ error: error.message }, { status: 404 })
  }
  // lands_on (2026-11-30): the pool firms holding a reason from this discovery,
  // each with its relationship, people loaded (crm_leads) and last touch date.
  const landsOn = (await loadLandsOn(supabase, [id], { withTouches: true })).get(id) ?? []
  return Response.json({ discovery: { ...data, lands_on: landsOn } })
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }

  const { id } = await params
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return Response.json({ error: 'Body must be JSON' }, { status: 400 })
  }
  const unknown = rejectUnknownKeys(body, WRITABLE)
  if (unknown) return unknown

  // Build the update from whichever of status / work_status is present. Invalid
  // values return an explicit 400 — never a silent no-op, since the automation
  // relies on distinguishing "landed" from "dropped".
  const update: Record<string, unknown> = {}

  if (body.status !== undefined) {
    if (!ALLOWED_STATUS.includes(body.status)) {
      return Response.json({ error: `Invalid status: ${body.status}` }, { status: 400 })
    }
    update.status = body.status
  }

  if (body.work_status !== undefined) {
    if (!ALLOWED_WORK_STATUS.includes(body.work_status)) {
      return Response.json({ error: `Invalid work_status: ${body.work_status}` }, { status: 400 })
    }
    const ws = body.work_status as WorkStatus
    const now = new Date().toISOString()
    update.work_status = ws
    // Two different clocks, and the distinction is the whole point (2026-07-14):
    //   reviewed_at — a verdict was written. 'benched' sets it; that's what makes
    //     a benched row "reviewed and kept" rather than untouched backlog.
    //   worked_at   — a run CONSUMED the row (drafted/held/rejected/already_engaged).
    // 'unworked' means never reviewed, so it clears both (an explicit re-arm).
    update.reviewed_at = ws === 'unworked' ? null : now
    update.worked_at = CONSUMING_STATUSES.includes(ws) ? now : null
    if (body.work_reason !== undefined) {
      update.work_reason = body.work_reason === null ? null : String(body.work_reason)
    }
  } else if (body.work_reason !== undefined) {
    // Allow updating just the reason without changing the state.
    update.work_reason = body.work_reason === null ? null : String(body.work_reason)
  }

  // re_arm_at: the date a held row comes back to the active board. null clears it.
  if (body.re_arm_at !== undefined) {
    if (body.re_arm_at === null) {
      update.re_arm_at = null
    } else if (typeof body.re_arm_at === 'string' && ISO_DATE.test(body.re_arm_at)) {
      update.re_arm_at = body.re_arm_at
    } else {
      return Response.json(
        { error: `Invalid re_arm_at: ${body.re_arm_at} — expected YYYY-MM-DD or null` },
        { status: 400 },
      )
    }
  }

  // Key date (2026-11-30): a run that reads the board agenda or the bid notice
  // can set or correct the date the mail has to beat. null clears it (and its
  // kind and evidence with it).
  if (body.key_date !== undefined) {
    if (body.key_date === null) {
      update.key_date = null
      update.key_date_kind = null
      update.key_date_evidence = null
    } else if (typeof body.key_date === 'string' && ISO_DATE.test(body.key_date)) {
      update.key_date = body.key_date
    } else {
      return Response.json({ error: `Invalid key_date: ${body.key_date} — expected YYYY-MM-DD or null` }, { status: 400 })
    }
  }
  if (body.key_date_kind !== undefined && body.key_date !== null) {
    if (body.key_date_kind !== null && !KEY_DATE_KINDS.includes(body.key_date_kind)) {
      return Response.json({ error: `Invalid key_date_kind: ${body.key_date_kind} — expected ${KEY_DATE_KINDS.join(' | ')}` }, { status: 400 })
    }
    update.key_date_kind = body.key_date_kind
  }
  if (body.key_date_evidence !== undefined && body.key_date !== null) {
    update.key_date_evidence = body.key_date_evidence === null ? null : String(body.key_date_evidence)
  }
  if (body.approval_stage !== undefined) {
    if (body.approval_stage !== null && !(APPROVAL_STAGES as readonly string[]).includes(body.approval_stage)) {
      return Response.json({ error: `Invalid approval_stage: ${body.approval_stage} — expected ${APPROVAL_STAGES.join(' | ')} or null` }, { status: 400 })
    }
    update.approval_stage = body.approval_stage
  }

  if (Object.keys(update).length === 0) {
    return Response.json(
      { error: `Nothing to update — provide at least one of: ${WRITABLE.join(', ')}` },
      { status: 400 },
    )
  }

  const { data, error } = await getSupabaseAdmin()
    .from('discoveries')
    .update(update)
    .eq('id', id)
    .select()
    .single()

  if (error) return Response.json({ error: error.message }, { status: 500 })

  // The date moved on the signal: move it on the OPEN reasons it gave to firms,
  // so "Con motivo" never shows a date the discovery no longer carries.
  if (update.key_date !== undefined) {
    const { error: reasonErr } = await getSupabaseAdmin()
      .from('firm_reasons')
      .update({
        key_date: data.key_date,
        key_date_kind: data.key_date ? data.key_date_kind ?? 'other' : null,
        expires_at: defaultExpiry(data.key_date),
        updated_at: new Date().toISOString(),
      })
      .eq('discovery_id', id)
      .eq('status', 'open')
    if (reasonErr && reasonErr.code !== '42P01') console.warn('[discoveries] reason date sync warning:', reasonErr.message)
  }

  // A verdict that consumes the project (drafted / rejected / already_engaged)
  // travels to the other unjudged rows of the same project and settles their
  // reasons — see lib/discoveries/verdict-carry.ts. Reported, so a run sees
  // which rows it no longer has to judge.
  if (update.work_status !== undefined) {
    const carried = await carryVerdict(getSupabaseAdmin(), data)
    if (carried.carried_to.length || carried.reasons_dismissed || carried.reasons_repointed) {
      return Response.json({ discovery: data, carried })
    }
  }
  return Response.json({ discovery: data })
}

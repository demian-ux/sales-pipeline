// POST /api/firm-pool/{id}/review — record what a firm review found.
//
//   { verdict, note, watch_for?, next_review_at?,
//     recent_project?, visualization?, works_outside_city?,     // refreshed research, optional
//     reason?: { reason, project_name?, project_city?, key_date?, key_date_kind?, source_url? } }
//
// Stamps last_reviewed_at and verified_at with today.
//   write_now / write_no_date  require `reason`, and create a firm_review row in
//                              firm_reasons — the firm then shows in "Con motivo".
//   wait                       requires watch_for; next_review_at defaults to
//                              today + 75 days.
//
// Nothing here drafts or sends: the verdict is a note for the run and for Demi.

import { type NextRequest } from 'next/server'
import { z } from 'zod'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { KEY_DATE_KINDS } from '@/lib/vocab'
import { REVIEW_VERDICTS, defaultNextReview } from '@/lib/firm-pool/review'
import { reasonRow } from '@/lib/firm-pool/reasons'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const Body = z
  .object({
    verdict:            z.enum(REVIEW_VERDICTS, { errorMap: () => ({ message: `verdict must be one of: ${REVIEW_VERDICTS.join(' | ')}` }) }),
    note:               z.string().min(1, 'note is required'),
    watch_for:          z.string().min(1).optional(),
    next_review_at:     z.string().regex(ISO_DATE, 'next_review_at must be YYYY-MM-DD').optional(),
    recent_project:     z.string().nullable().optional(),
    visualization:      z.string().nullable().optional(),
    works_outside_city: z.string().nullable().optional(),
    reason: z
      .object({
        reason:        z.string().min(1, 'reason.reason is required'),
        project_name:  z.string().nullable().optional(),
        project_city:  z.string().nullable().optional(),
        key_date:      z.string().regex(ISO_DATE, 'reason.key_date must be YYYY-MM-DD').nullable().optional(),
        key_date_kind: z.enum(KEY_DATE_KINDS).nullable().optional(),
        source_url:    z.string().nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  const { id } = await params
  let body: unknown
  try { body = await request.json() } catch { return Response.json({ error: 'Body must be JSON' }, { status: 400 }) }
  const parsed = Body.safeParse(body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.length ? ` (${issue.path.join('.')})` : ''
    return Response.json({ error: `${issue?.message ?? 'Invalid body'}${where}` }, { status: 400 })
  }
  const b = parsed.data
  const writes = b.verdict === 'write_now' || b.verdict === 'write_no_date'
  if (writes && !b.reason) {
    return Response.json({ error: `verdict ${b.verdict} requires reason: { reason, project_name?, project_city?, key_date?, key_date_kind?, source_url? }` }, { status: 400 })
  }
  if (!writes && b.reason) {
    return Response.json({ error: 'verdict wait takes no reason — a reason means there is something to write about (write_now | write_no_date)' }, { status: 400 })
  }
  if (b.verdict === 'wait' && !b.watch_for) {
    return Response.json({ error: 'verdict wait requires watch_for: what would change this wait into a mail' }, { status: 400 })
  }

  const today = new Date().toISOString().slice(0, 10)
  const update: Record<string, unknown> = {
    last_reviewed_at: today,
    verified_at: today,
    review_verdict: b.verdict,
    review_note: b.note.trim(),
    watch_for: b.watch_for?.trim() ?? null,
    // wait comes back in 75 days unless told otherwise; a write verdict comes
    // back only if the run gave a date (its open reason keeps it out meanwhile).
    next_review_at: b.next_review_at ?? (b.verdict === 'wait' ? defaultNextReview(today) : null),
    updated_at: new Date().toISOString(),
  }
  for (const k of ['recent_project', 'visualization', 'works_outside_city'] as const) {
    if (b[k] !== undefined) update[k] = b[k]
  }

  const supabase = getSupabaseAdmin()
  const { data: firm, error } = await supabase.from('firm_pool').update(update).eq('firm_id', id).select().single()
  if (error) {
    if (error.code === 'PGRST116') return Response.json({ error: 'Firm not found' }, { status: 404 })
    if (error.code === '42703' || error.code === 'PGRST204') {
      return Response.json(
        { error: 'firm_pool is missing the review columns — apply supabase/migrations/2026-11-30c_firm_review.sql', code: '42703' },
        { status: 503 },
      )
    }
    return Response.json({ error: error.message }, { status: 500 })
  }

  let reason = null
  if (writes && b.reason) {
    const { data, error: reasonErr } = await supabase
      .from('firm_reasons')
      .insert(reasonRow(id, { ...b.reason, kind: 'firm_review', created_by: 'run' }))
      .select()
      .single()
    if (reasonErr) {
      // The review itself landed; say plainly that the reason did not.
      return Response.json({ error: `Review saved, but the reason was not stored: ${reasonErr.message}`, firm }, { status: 500 })
    }
    reason = data
  }

  return Response.json({ firm, reason }, { status: 201 })
}

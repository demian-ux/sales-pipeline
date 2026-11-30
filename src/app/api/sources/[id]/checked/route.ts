// POST /api/sources/{id}/checked { note, found } — a source read by hand was
// just read. Stamps last_checked_at (now), last_checked_note and last_found
// (how many signals the reading produced; 0 is a valid, useful answer).
//
// Only for source_type 'manual': feeds are stamped by ingestion itself.

import { type NextRequest } from 'next/server'
import { z } from 'zod'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { manualSourceState } from '@/lib/discoveries/manual-sources'

const Body = z
  .object({
    note:  z.string().min(1, 'note is required — what the reading saw, even if nothing'),
    found: z.number().int().min(0, 'found must be 0 or more').default(0),
  })
  .strict()

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  const { id } = await params
  let json: unknown
  try { json = await request.json() } catch { return Response.json({ error: 'Body must be JSON' }, { status: 400 }) }
  const parsed = Body.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return Response.json({ error: `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}` }, { status: 400 })
  }
  const b = parsed.data

  const supabase = getSupabaseAdmin()
  const { data: current, error: readErr } = await supabase.from('sources').select('id, source_type').eq('id', id).maybeSingle()
  if (readErr) return Response.json({ error: readErr.message }, { status: 500 })
  if (!current) return Response.json({ error: `No source ${id}` }, { status: 404 })
  if (current.source_type !== 'manual') {
    return Response.json(
      { error: `Source ${id} is a ${current.source_type} source — only sources read by hand (source_type 'manual') are stamped here; feeds are stamped by ingestion.` },
      { status: 400 },
    )
  }

  const { data, error } = await supabase
    .from('sources')
    .update({ last_checked_at: new Date().toISOString(), last_checked_note: b.note.trim(), last_found: b.found })
    .eq('id', id)
    .select()
    .single()
  if (error) {
    if (error.code === '42703' || error.code === 'PGRST204') {
      return Response.json(
        { error: 'sources is missing the manual-reading columns — apply supabase/migrations/2026-11-30d_manual_sources.sql', code: '42703' },
        { status: 503 },
      )
    }
    return Response.json({ error: error.message }, { status: 500 })
  }
  return Response.json({ source: { ...data, ...manualSourceState(data) } })
}

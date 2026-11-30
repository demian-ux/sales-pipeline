// GET /api/firm-pool/review-queue?limit=8&fit_level=A,B&category=&geo=
//
// The pool firms a run should analyse next, in working order — see
// lib/firm-pool/review.ts for the rule. Each row carries the research fields
// the run needs to start (website, work_types, recent_project,
// works_outside_city, visualization, verified_at, crm_leads) and the last
// review. `total` is how many firms are in the queue; `queue` is the first
// `limit` of them.

import { type NextRequest } from 'next/server'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { FIT_LEVELS, GEOS, WORK_CATEGORIES } from '@/lib/vocab'
import { expireDueReasons, openReasonSummary } from '@/lib/firm-pool/reasons'
import { loadLastTouches } from '@/lib/firm-pool/touches'
import { reviewQueue } from '@/lib/firm-pool/review'
import type { FirmPool } from '@/lib/types'

const KNOWN_PARAMS = new Set(['limit', 'fit_level', 'category', 'geo'])

const QUEUE_COLUMNS =
  'firm_id, name, domain, website, categories, geo, hq_city, hq_state, pool_status, signal_ref, linked_company_id, ' +
  'fit_level, fit_reason, work_types, recent_project, works_outside_city, visualization, verified_at, ' +
  'crm_relationship, crm_leads, last_reviewed_at, next_review_at, review_verdict, review_note, watch_for'

export async function GET(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  const sp = request.nextUrl.searchParams
  const unknown = [...sp.keys()].filter((k) => !KNOWN_PARAMS.has(k))
  if (unknown.length) {
    return Response.json({ error: `Unknown query param(s): ${unknown.join(', ')}. Known: ${[...KNOWN_PARAMS].join(', ')}` }, { status: 400 })
  }
  const limit = Math.min(Math.max(parseInt(sp.get('limit') ?? '8', 10) || 8, 1), 100)
  const fitLevels = (sp.get('fit_level') ?? 'A,B').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
  const category = sp.get('category') ?? ''
  const geo = sp.get('geo') ?? ''

  const badLevel = fitLevels.find((l) => !FIT_LEVELS.includes(l as never))
  if (badLevel) return Response.json({ error: `Invalid fit_level: ${badLevel} — expected ${FIT_LEVELS.join(' | ')} (comma-separated ok)` }, { status: 400 })
  if (category && !WORK_CATEGORIES.includes(category as never)) {
    return Response.json({ error: `Invalid category: ${category} — expected ${WORK_CATEGORIES.join(' | ')}` }, { status: 400 })
  }
  if (geo && !GEOS.includes(geo as never)) {
    return Response.json({ error: `Invalid geo: ${geo} — expected ${GEOS.join(' | ')}` }, { status: 400 })
  }

  const supabase = getSupabaseAdmin()
  const firms: FirmPool[] = []
  for (let from = 0; ; from += 1000) {
    let q = supabase
      .from('firm_pool')
      .select(QUEUE_COLUMNS)
      .in('pool_status', ['active', 'parked'])
      .in('fit_level', fitLevels)
      .order('name', { ascending: true })
      .range(from, from + 999)
    if (category) q = q.contains('categories', [category])
    if (geo) q = q.eq('geo', geo)
    const { data, error } = await q
    if (error) {
      if (error.code === '42703') {
        return Response.json(
          { error: 'firm_pool is missing the review columns — apply supabase/migrations/2026-11-30c_firm_review.sql', code: '42703' },
          { status: 503 },
        )
      }
      return Response.json({ error: error.message }, { status: 500 })
    }
    firms.push(...((data ?? []) as unknown as FirmPool[]))
    if (!data || data.length < 1000) break
  }

  await expireDueReasons(supabase)
  const [reasons, touches] = await Promise.all([
    openReasonSummary(supabase),
    loadLastTouches(supabase, firms),
  ])

  const queue = reviewQueue(firms, {
    today: new Date().toISOString().slice(0, 10),
    openReasonFirmIds: new Set(reasons.keys()),
    lastTouch: touches.byFirm,
  })

  return Response.json({
    queue: queue.slice(0, limit).map(({ signal_ref, linked_company_id, ...f }) => {
      void signal_ref
      void linked_company_id
      return { ...f, last_touch_at: touches.byFirm.get(f.firm_id) ?? null }
    }),
    total: queue.length,
    limit,
    // false when the Sheets interactions could not be read: the 21-day quiet
    // rule then ran on value touches alone.
    touches_complete: touches.complete,
  })
}

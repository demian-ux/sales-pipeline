// Discoveries ingestion endpoint.
//
// POST: kicks off a single-mode run in the background via `after()` and returns
//   `202 { run_id }` immediately. `?mode=opportunity_signal` runs the Opportunity
//   Signals pipeline; default (`project_launch`) runs the original direct-ICP
//   pipeline. The UI polls `/api/discoveries/ingest/[runId]` for progress.
//   API-first aliases: POST /api/research/run and POST /api/opportunities/run
//   start the same runs; GET /api/jobs/[jobId] polls them.
//
// GET: returns recent runs (auth required), OR — when called with the
//   Vercel cron markers (`x-vercel-cron-schedule` / `vercel-cron` UA) — kicks off a background run of the
//   permit filings and the launch lane (one run record each). Opportunity signals
//   run from their own cron: GET /api/discoveries/ingest/signals.
//
// Three+1 auth paths (see `lib/auth.ts: isIngestAuthorized`):
//   - Vercel cron header
//   - `Authorization: Bearer ${INGEST_SECRET}`
//   - Valid `oaki_session` cookie
//   - Open access when basic auth is not configured (local dev)

import { type NextRequest } from 'next/server'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { startBackgroundRun, startCronRun } from '@/lib/discoveries/run-manager'
import { isIngestAuthorized, isVercelCronRequest } from '@/lib/auth'
import { normalizeIngestMode } from '@/lib/discoveries/kind'
import type { DiscoveryKind } from '@/lib/types'

export const maxDuration = 300

// The modes THIS cron runs, in order. 'permit_filing' (the DOB new-building
// lane, 2026-08-04) runs FIRST: it is a ~10s structured fetch, and behind the
// news mode it was deadline-starved on every cycle from 2026-08-05 to
// 2026-08-13. 'opportunity_signal' has its own cron since 2026-12-01
// (/api/discoveries/ingest/signals, ten minutes later): sharing this function
// left it under a minute on most cycles, and it was killed at the wall three
// times in three days. 'offering_plan' is manual-entry only (the AG database
// has no API), so it is not cron-run.
const CRON_MODES: DiscoveryKind[] = ['permit_filing', 'project_launch']

// Accepts 'upstream_signal' as an alias for 'opportunity_signal'; anything else
// (or absent) falls back to 'project_launch'.
function parseMode(value: string | null): DiscoveryKind {
  return normalizeIngestMode(value)
}

export async function POST(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  if (!(await isIngestAuthorized(request))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return startBackgroundRun(parseMode(request.nextUrl.searchParams.get('mode')), maxDuration)
}

export async function GET(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }

  // Authorize FIRST — the cron header alone is client-spoofable. Vercel cron
  // requests authenticate via `Authorization: Bearer ${CRON_SECRET}` (sent
  // automatically when the env var is set); see lib/auth.ts.
  if (!(await isIngestAuthorized(request))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  if (isVercelCronRequest(request)) return startCronRun(CRON_MODES, maxDuration)

  const { data, error } = await getSupabaseAdmin()
    .from('ingestion_runs')
    .select('*')
    .order('started_at', { ascending: false })
    .limit(10)

  if (error) return Response.json({ error: error.message }, { status: 500 })
  return Response.json({ runs: data })
}

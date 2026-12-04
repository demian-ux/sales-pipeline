// The Opportunity Signals cron (2026-12-01).
//
// GET, called by Vercel cron ten minutes after the launch lane's cron, starts a
// background opportunity_signal run with a function budget of its own. Until
// now the lane ran at the tail of /api/discoveries/ingest with whatever the
// launch lane had left — often under a minute — and was killed at the wall.
//
// Same auth as the ingest endpoint (lib/auth.ts: isIngestAuthorized); public in
// the middleware through the /api/discoveries/ingest prefix. A request that is
// authorized but is not a cron (a person opening the URL) starts nothing.

import { type NextRequest } from 'next/server'
import { isSupabaseAdminConfigured } from '@/lib/supabase'
import { isIngestAuthorized, isVercelCronRequest } from '@/lib/auth'
import { startCronRun } from '@/lib/discoveries/run-manager'

export const maxDuration = 300

export async function GET(request: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return Response.json({ error: 'Supabase not configured' }, { status: 503 })
  }
  if (!(await isIngestAuthorized(request))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!isVercelCronRequest(request)) {
    return Response.json({ error: 'Cron only — start a signals run with POST /api/opportunities/run' }, { status: 405 })
  }
  return startCronRun(['opportunity_signal'], maxDuration)
}

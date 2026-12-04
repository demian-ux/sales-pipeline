// The sent-mail pass: tell the leads about mail that left through Gmail.
//
//   GET   Vercel cron (daily). Reads Sent since the last run and applies it.
//   POST  { since?: "YYYY-MM-DD", dry_run?: boolean } — on demand. `since` is
//         for a backfill; without it the pass continues from its watermark.
//
// What it writes: one Interaction per mail to a lead, New Lead → Contacted,
// last_touch_date forward, and firm_pool.crm_relationship / crm_leads. See
// lib/gmail/sent-plan.ts for the rule. Nothing is sent or drafted.
//
// Auth: public in the middleware (a cron carries no cookie) and checked here —
// CRON_SECRET / INGEST_SECRET bearer, session cookie, or the API key.

import { type NextRequest } from 'next/server'
import { isIngestAuthorized, verifyApiKey } from '@/lib/auth'
import { GmailNotConnectedError, syncSentMail } from '@/lib/gmail/sent-sync'
import { rejectUnknownKeys } from '@/lib/api/strict-body'

export const maxDuration = 300

async function authorized(request: NextRequest): Promise<boolean> {
  if (await isIngestAuthorized(request)) return true
  const auth = request.headers.get('authorization')
  return !!auth?.startsWith('Bearer ') && (await verifyApiKey(auth.slice('Bearer '.length)))
}

async function run(opts: { since?: string | null; dryRun?: boolean }): Promise<Response> {
  try {
    const result = await syncSentMail(opts)
    console.log('[gmail-sent] run:', JSON.stringify({ dry_run: result.dry_run, since: result.since, ...result.stats, warnings: result.warnings }))
    return Response.json(result)
  } catch (err) {
    if (err instanceof GmailNotConnectedError) return Response.json({ error: err.message }, { status: 409 })
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[gmail-sent] run failed:', msg)
    return Response.json({ error: msg }, { status: /^since:/.test(msg) ? 400 : 500 })
  }
}

export async function GET(request: NextRequest) {
  if (!(await authorized(request))) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  return run({})
}

export async function POST(request: NextRequest) {
  if (!(await authorized(request))) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await request.json().catch(() => ({}))
  if (!body || typeof body !== 'object') return Response.json({ error: 'Body must be JSON' }, { status: 400 })
  const unknown = rejectUnknownKeys(body, ['since', 'dry_run'])
  if (unknown) return unknown
  if (body.since !== undefined && body.since !== null && typeof body.since !== 'string') {
    return Response.json({ error: 'since: expected "YYYY-MM-DD"' }, { status: 400 })
  }
  if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') {
    return Response.json({ error: 'dry_run: expected true or false' }, { status: 400 })
  }
  return run({ since: body.since ?? null, dryRun: body.dry_run === true })
}

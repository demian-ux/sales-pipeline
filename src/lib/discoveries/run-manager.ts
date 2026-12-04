// Shared run-starting machinery for the ingestion endpoints (2026-08-25).
// Extracted from /api/discoveries/ingest so the API-first trigger routes
// (POST /api/research/run, POST /api/opportunities/run) start runs through
// exactly the same path as the UI button and the cron.

import { after } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { runIngestion, createIngestProgress } from '@/lib/discoveries/processor'
import { runStructuredIngestion, isStructuredSource } from '@/lib/discoveries/ny-native'
import type { DiscoveryKind } from '@/lib/types'

export interface SourceRow { name: string; url: string; source_type?: string | null }

// A run that has shown no sign of life for this long is considered dead
// (the serverless function was killed). Its candidates keep status='new'
// and are reclaimed by the next run. Every run route has maxDuration = 300s,
// so anything still 'running' past 8 minutes was hard-killed by the platform.
// Swept on every run start AND on every status read (run/job poll, last-run),
// so a killed run fails within minutes instead of sitting 'running' until the
// next trigger (run 767704a2 sat 16h, 2026-09-15).
const STALE_RUN_MINUTES = 8

export async function cleanupStaleRuns(): Promise<void> {
  const supabase = getSupabaseAdmin()
  const cutoff = new Date(Date.now() - STALE_RUN_MINUTES * 60_000).toISOString()
  const { data: stale } = await supabase
    .from('ingestion_runs')
    .select('id, current_step')
    .eq('status', 'running')
    .lt('started_at', cutoff)
  if (!stale || stale.length === 0) return
  // Keep the step the run died on: "Marked stale" alone said nothing about
  // WHERE it was killed (the 1-Dec signals run named no source and no phase).
  for (const run of stale) {
    const at = run.current_step ? ` Last step: ${String(run.current_step).slice(0, 160)}.` : ''
    await supabase
      .from('ingestion_runs')
      .update({
        status: 'failed',
        finished_at: new Date().toISOString(),
        current_step: `Marked stale — function was killed before finishing; unprocessed articles will be reclaimed.${at}`,
      })
      .eq('id', run.id)
      .eq('status', 'running')
  }
  console.warn(`[ingest] Cleaned up ${stale.length} stale run(s) stuck at 'running'`)
}

// Structured (Socrata/API) sources are dispatched to the NY-native runner;
// everything else goes through the RSS pipeline. Structured runs first (fast,
// deterministic), then runIngestion — which also finalizes the shared run
// record — processes the RSS sources with the same progress object.
export async function runModeIngestion(
  sources: SourceRow[],
  runId: string,
  deadlineMs: number,
  mode: DiscoveryKind,
): Promise<void> {
  const structured = sources.filter(isStructuredSource)
  const rss = sources.filter((s) => !isStructuredSource(s))
  const progress = createIngestProgress()
  if (structured.length > 0) {
    await runStructuredIngestion(structured, progress, deadlineMs)
  }
  await runIngestion(rss, runId, progress, deadlineMs, mode)
}

// Active sources for a mode, ordered by sort_order. Tolerates a pre-migration
// schema (no discovery_kind column, code 42703): launch falls back to all active
// sources (legacy behaviour); opportunity_signal returns none until migrated.
export async function loadActiveSources(mode: DiscoveryKind): Promise<{ sources: SourceRow[] } | { error: string }> {
  const supabase = getSupabaseAdmin()

  const ordered = await supabase
    .from('sources')
    .select('name, url, source_type')
    .eq('active', true)
    // Sources read by hand (board agendas, portals) are not feeds: never fetch them.
    .neq('source_type', 'manual')
    .eq('discovery_kind', mode)
    .order('sort_order', { ascending: true })

  if (!ordered.error) return { sources: ordered.data ?? [] }

  if (ordered.error.code === '42703') {
    if (mode === 'opportunity_signal') return { sources: [] }
    const legacy = await supabase
      .from('sources')
      .select('name, url, source_type')
      .eq('active', true)
    // Sources read by hand (board agendas, portals) are not feeds: never fetch them.
    .neq('source_type', 'manual')
      .order('sort_order', { ascending: true })
    if (!legacy.error) return { sources: legacy.data ?? [] }
    const noOrder = await supabase.from('sources').select('name, url, source_type').eq('active', true).neq('source_type', 'manual')
    return noOrder.error ? { error: noOrder.error.message } : { sources: noOrder.data ?? [] }
  }

  // Some other error (e.g. sort_order quirk) — retry without ordering.
  const noOrder = await supabase
    .from('sources')
    .select('name, url, source_type')
    .eq('active', true)
    // Sources read by hand (board agendas, portals) are not feeds: never fetch them.
    .neq('source_type', 'manual')
    .eq('discovery_kind', mode)
  return noOrder.error ? { error: noOrder.error.message } : { sources: noOrder.data ?? [] }
}

export async function markRunFailed(runId: string, currentStep: string): Promise<void> {
  await getSupabaseAdmin()
    .from('ingestion_runs')
    .update({
      status: 'failed',
      finished_at: new Date().toISOString(),
      current_step: currentStep,
      progress_percent: 100,
    })
    .eq('id', runId)
}

// Single-mode manual run: pre-create the run record so the caller can poll it
// immediately, then do the heavy work in `after()`. `maxDurationSeconds` is the
// calling route's exported maxDuration — the deadline stops 30s inside it.
// Idempotent under concurrency: a live run yields 409 with its run_id instead
// of a second parallel run.
export async function startBackgroundRun(mode: DiscoveryKind, maxDurationSeconds: number): Promise<Response> {
  const supabase = getSupabaseAdmin()

  await cleanupStaleRuns()

  // Refuse to start a second concurrent run — the previous one is still live.
  const { data: liveRuns } = await supabase
    .from('ingestion_runs')
    .select('id')
    .eq('status', 'running')
    .limit(1)
  if (liveRuns && liveRuns.length > 0) {
    return Response.json(
      { error: 'A research run is already in progress', run_id: liveRuns[0].id, job_id: liveRuns[0].id, already_running: true },
      { status: 409 },
    )
  }

  const { data: run, error: runError } = await supabase
    .from('ingestion_runs')
    .insert({ status: 'running', current_step: `Queued (${mode})`, progress_percent: 0 })
    .select('id')
    .single()

  if (runError || !run) {
    return Response.json({ error: 'Failed to create run record' }, { status: 500 })
  }

  const loaded = await loadActiveSources(mode)
  if ('error' in loaded) {
    await markRunFailed(run.id, `Sources query failed: ${loaded.error}`)
    return Response.json({ error: `Sources query failed: ${loaded.error}` }, { status: 500 })
  }
  if (loaded.sources.length === 0) {
    const msg = mode === 'opportunity_signal'
      ? 'No active opportunity-signal sources configured'
      : 'No active sources configured'
    await markRunFailed(run.id, msg)
    return Response.json({ error: msg }, { status: 400 })
  }

  // Stop cleanly 30s inside the wall; deferred candidates carry to the next run.
  const deadlineMs = Date.now() + (maxDurationSeconds - 30) * 1000
  after(async () => {
    try {
      await runModeIngestion(loaded.sources, run.id, deadlineMs, mode)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[ingest] background run crashed:', message)
      await markRunFailed(run.id, `Background run crashed: ${message}`)
    }
  })

  return Response.json(
    { run_id: run.id, job_id: run.id, status: 'running', mode, sources_count: loaded.sources.length },
    { status: 202 },
  )
}

// A news mode needs at least this much of the function's budget to be worth
// starting: fetching the feeds and storing raw articles alone takes about a
// minute. With less, it is skipped this cycle rather than started and killed.
const MIN_MODE_BUDGET_MS = 90_000

// Cron run: process the given modes sequentially, each with its own run record,
// all sharing one wall-clock deadline. `maxDurationSeconds` is the calling
// route's exported maxDuration. A mode that does not fit in what is left is
// skipped and picked up by the next cycle.
//
// Since 2026-12-01 the two news lanes no longer share one function: launches
// run from /api/discoveries/ingest and signals from /api/discoveries/ingest/signals
// ten minutes later. Sharing meant signals got whatever launches left — often
// under a minute — and three signals runs in three days were killed at the wall.
export async function startCronRun(modes: DiscoveryKind[], maxDurationSeconds: number): Promise<Response> {
  const supabase = getSupabaseAdmin()

  await cleanupStaleRuns()

  const { data: liveRuns } = await supabase
    .from('ingestion_runs')
    .select('id')
    .eq('status', 'running')
    .limit(1)
  if (liveRuns && liveRuns.length > 0) {
    return Response.json(
      { skipped: true, reason: 'A research run is already in progress', run_id: liveRuns[0].id },
      { status: 200 },
    )
  }

  // Pre-create a run row synchronously so a 'running' row exists the instant we
  // return — this closes the check-then-insert window between the guard above
  // and the first insert (matching the manual POST path). The first mode that
  // actually has sources reuses this row; later modes create their own.
  const { data: firstRun, error: firstRunError } = await supabase
    .from('ingestion_runs')
    .insert({ status: 'running', current_step: 'Queued (cron)', progress_percent: 0 })
    .select('id')
    .single()
  if (firstRunError || !firstRun) {
    return Response.json({ error: 'Failed to create run record' }, { status: 500 })
  }

  const deadlineMs = Date.now() + (maxDurationSeconds - 30) * 1000

  after(async () => {
    let pendingRunId: string | null = firstRun.id
    for (const mode of modes) {
      const left = deadlineMs - Date.now()
      // The structured permit lane is a ~10s fetch; only the news lanes need the floor.
      if (left <= 0 || (mode !== 'permit_filing' && left < MIN_MODE_BUDGET_MS)) {
        console.warn(`[ingest] Cron: ${Math.max(0, Math.round(left / 1000))}s left, not enough for ${mode}; skipping it this cycle`)
        continue
      }
      try {
        const loaded = await loadActiveSources(mode)
        if ('error' in loaded) {
          console.error(`[ingest] Cron ${mode} sources query failed: ${loaded.error}`)
          continue
        }
        if (loaded.sources.length === 0) {
          console.log(`[ingest] Cron ${mode}: no active sources, skipping`)
          continue
        }
        // Reuse the pre-created row for the first mode that runs; create a fresh
        // run record for subsequent modes.
        let runId: string
        if (pendingRunId) {
          runId = pendingRunId
          pendingRunId = null
        } else {
          const { data: run, error: runError } = await supabase
            .from('ingestion_runs')
            .insert({ status: 'running', current_step: `Queued (${mode})`, progress_percent: 0 })
            .select('id')
            .single()
          if (runError || !run) {
            console.error(`[ingest] Cron ${mode}: failed to create run record`)
            continue
          }
          runId = run.id
        }
        try {
          await runModeIngestion(loaded.sources, runId, deadlineMs, mode)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error(`[ingest] Cron ${mode} run crashed:`, message)
          await markRunFailed(runId, `Background run crashed: ${message}`)
        }
      } catch (err) {
        console.error(`[ingest] Cron ${mode} unexpected error:`, err instanceof Error ? err.message : err)
      }
    }
    // The pre-created row was never consumed (no mode had sources, or none fit
    // in the time left) — finalize it so it doesn't strand at 'running'.
    if (pendingRunId) {
      await markRunFailed(pendingRunId, 'No mode ran this cycle (no active sources, or not enough time left)')
    }
  })

  return Response.json({ status: 'running', modes }, { status: 202 })
}

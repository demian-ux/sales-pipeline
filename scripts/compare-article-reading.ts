// How much of an article the triage and the analysis read, measured on stored
// articles (2026-12-22). Read-only: nothing is written to Supabase or Sheets.
//
//   npx tsx --env-file=.env.local scripts/compare-article-reading.ts long [--n=10] [--out=<file>]
//   npx tsx --env-file=.env.local scripts/compare-article-reading.ts week --from=2026-12-14 --to=2026-12-21 [--out=<file>]
//
// long  the N longest stored articles, re-read in full (ARTICLE_MAX_CHARS) from
//       the publisher when it answers: triage + analysis on the configured
//       models. Reports duration, stop reason and tokens of every call.
// week  every article the triage skipped in the window: triage again reading
//       1,200 characters and reading the stored text, on the old and the
//       configured triage model. The ones that now pass go through the analysis.
//   npx tsx --env-file=.env.local scripts/compare-article-reading.ts financing --from=2026-11-30 [--out=<file>]
// financing  every discovery filed as a loan since the date, analyzed again:
//       which ones the pre-sale financing rule would keep.

import { writeFileSync } from 'fs'
import { ai, MODEL } from '@/lib/ai/client'
import { env } from '@/lib/env'
import { getSupabaseAdmin } from '@/lib/supabase'
import { classifyArticle } from '@/lib/prompts/discoveries/classify'
import { analyzeArticle } from '@/lib/prompts/discoveries/analyze'
import { analyzeOpportunitySignal } from '@/lib/prompts/discoveries/analyze-opportunity-signal'
import { fetchArticleTextWithJina } from '@/lib/prospecting/jinaReader'
import { isDropEvent, isPreSaleFinancing } from '@/lib/discoveries/signal-type'
import { reasonBlock } from '@/lib/discoveries/reason-rules'

const OLD_TRIAGE_MODEL = 'claude-haiku-4-5'
const OLD_TRIAGE_CHARS = 1200

interface CallLog { label: string; model: string; ms: number; stop: string | null; input: number; output: number; error?: string }
const calls: CallLog[] = []
let currentLabel = ''

// Record every model call the real functions make, without changing them.
const realCreate = ai.messages.create.bind(ai.messages)
;(ai.messages as unknown as { create: unknown }).create = async (params: { model: string }, opts?: unknown) => {
  const label = currentLabel
  const t0 = Date.now()
  try {
    const r = await (realCreate as (p: unknown, o?: unknown) => Promise<{ stop_reason: string | null; usage: { input_tokens: number; output_tokens: number } }>)(params, opts)
    calls.push({ label, model: params.model, ms: Date.now() - t0, stop: r.stop_reason, input: r.usage.input_tokens, output: r.usage.output_tokens })
    return r
  } catch (err) {
    calls.push({ label, model: params.model, ms: Date.now() - t0, stop: null, input: 0, output: 0, error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}

const args = process.argv.slice(2)
const arg = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1]

async function pool<T, R>(items: T[], size: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

interface Row { research_run_id?: string | null; id: string; url: string; title: string; source: string; published_at: string | null; raw_content: string | null; status: string; skip_reason: string | null }

async function long() {
  const n = Number(arg('n') ?? 10)
  const { data, error } = await getSupabaseAdmin()
    .from('raw_articles')
    .select('id,url,title,source,published_at,raw_content,status,skip_reason')
    .in('status', ['saved_discovery', 'archived'])
    .not('url', 'ilike', '%news.google.com%')
    .gte('first_seen_at', new Date(Date.now() - 30 * 86400_000).toISOString())
    .order('first_seen_at', { ascending: false })
    .limit(1000)
  if (error) throw error
  const rows = (data as Row[]).filter((r) => (r.raw_content ?? '').length >= 9000).slice(0, n * 2)

  const results: unknown[] = []
  // One at a time: the point is the duration of each call on its own.
  for (const r of rows) {
    if (results.length >= n) break
    let content = r.raw_content ?? ''
    let from = 'stored'
    try {
      const full = await fetchArticleTextWithJina(r.url)
      if (full.length > content.length) { content = full; from = 'publisher' }
    } catch { /* keep the stored text */ }
    const before = calls.length
    currentLabel = r.id
    const triage = await classifyArticle(r.title, content, r.url)
    let tier: string | null = null
    let firms = 0
    let failure: string | null = null
    try {
      const a = await analyzeArticle(r.title, content, r.url, r.published_at)
      tier = a.signal_tier
      firms = a.named_firms.length
      const s = await analyzeOpportunitySignal(r.title, content, r.url, r.published_at)
      void s
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err)
    }
    const mine = calls.slice(before)
    results.push({ title: r.title.slice(0, 70), chars: content.length, from, triage: triage?.should_analyze ?? null, tier, firms, failure, calls: mine })
    console.log(`${String(content.length).padStart(6)} chars (${from})  ${mine.map((c) => `${c.model.replace('claude-', '')} ${(c.ms / 1000).toFixed(1)}s in=${c.input} out=${c.output} ${c.stop ?? c.error}`).join(' | ')}  ${failure ?? ''}`)
  }
  return results
}

async function week() {
  const from = arg('from')
  const to = arg('to')
  if (!from || !to) throw new Error('week needs --from=YYYY-MM-DD --to=YYYY-MM-DD')
  // --status=saved_discovery checks the other side: articles that went through must still go through.
  const status = arg('status') ?? 'skipped_classifier'
  const only = arg('arms')?.split(',')
  const { data, error } = await getSupabaseAdmin()
    .from('raw_articles')
    .select('id,url,title,source,published_at,raw_content,status,skip_reason,research_run_id')
    .eq('status', status)
    .gte('first_seen_at', from)
    .lt('first_seen_at', to)
    .limit(2000)
  if (error) throw error
  let rows = data as Row[]
  if (status !== 'skipped_classifier') {
    // Only the launch runs go through the triage; signal runs skip it.
    const { data: runs, error: runsError } = await getSupabaseAdmin()
      .from('ingestion_runs').select('id').eq('discovery_kind', 'project_launch').gte('started_at', from).lt('started_at', to)
    if (runsError) throw runsError
    const launch = new Set((runs ?? []).map((r) => r.id as string))
    rows = rows.filter((r) => r.research_run_id && launch.has(r.research_run_id))
  }
  const newModel = env.ANTHROPIC_CLASSIFIER_MODEL

  const triage = async (r: Row, model: string, chars: number, arm: string) => {
    ;(env as { ANTHROPIC_CLASSIFIER_MODEL: string }).ANTHROPIC_CLASSIFIER_MODEL = model
    currentLabel = `${r.id}:${arm}`
    const c = await classifyArticle(r.title, (r.raw_content ?? '').slice(0, chars), r.url)
    return c ? c.should_analyze : null
  }

  // The model is a shared setting, so each arm runs as its own pass.
  const arms: Array<[string, string, number]> = [
    ['old_1200', OLD_TRIAGE_MODEL, OLD_TRIAGE_CHARS],
    ['old_full', OLD_TRIAGE_MODEL, env.ARTICLE_MAX_CHARS],
    ['new_1200', newModel, OLD_TRIAGE_CHARS],
    ['new_full', newModel, env.ARTICLE_MAX_CHARS],
  ]
  const verdicts: Record<string, Array<boolean | null>> = {}
  for (const [arm, model, chars] of arms) {
    if (only && !only.includes(arm)) continue
    verdicts[arm] = await pool(rows, 4, (r) => {
      // A text that fits in 1,200 characters reads the same in both lengths.
      if (arm.endsWith('_full') && verdicts[arm.replace('_full', '_1200')] && (r.raw_content ?? '').length <= OLD_TRIAGE_CHARS) return Promise.resolve(verdicts[arm.replace('_full', '_1200')][rows.indexOf(r)])
      return triage(r, model, chars, arm)
    })
    const pass = verdicts[arm].filter((v) => v === true).length
    const unsure = verdicts[arm].filter((v) => v === null).length
    console.log(`${arm.padEnd(9)} ${model.padEnd(18)} pass ${pass} / ${rows.length}   no answer ${unsure}`)
  }
  ;(env as { ANTHROPIC_CLASSIFIER_MODEL: string }).ANTHROPIC_CLASSIFIER_MODEL = newModel

  // What the analysis makes of the ones the new setup lets through.
  if (only) {
    const titles = (want: boolean) => rows.filter((_, i) => verdicts.new_full?.[i] === want).map((r) => `${(r.raw_content ?? '').length} | ${r.title.slice(0, 110)}`)
    return { window: { from, to }, status, rows: rows.length, pass: titles(true), fail: titles(false) }
  }
  const passing = rows.filter((_, i) => verdicts.new_full[i] !== false)
  const analyzed = await pool(passing, 3, async (r) => {
    currentLabel = `${r.id}:analysis`
    const i = rows.indexOf(r)
    try {
      const a = await analyzeArticle(r.title, r.raw_content ?? '', r.url, r.published_at)
      return { id: r.id, title: r.title.slice(0, 90), source: r.source, chars: (r.raw_content ?? '').length, old_reason: r.skip_reason, new_1200: verdicts.new_1200[i], old_full: verdicts.old_full[i], tier: a.signal_tier, relevant: a.is_relevant, signal_type: a.signal_type, region: a.region, thin: a.thin_content, firms: a.named_firms.map((f) => `${f.firm} (${f.role}, ${f.hq_geo})`) }
    } catch (err) {
      return { id: r.id, title: r.title.slice(0, 90), source: r.source, chars: (r.raw_content ?? '').length, error: err instanceof Error ? err.message : String(err) }
    }
  })
  for (const a of analyzed) console.log(JSON.stringify(a))

  return {
    window: { from, to },
    skipped: rows.length,
    longer_than_1200: rows.filter((r) => (r.raw_content ?? '').length > OLD_TRIAGE_CHARS).length,
    pass: Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k, v.filter((x) => x === true).length])),
    no_answer: Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k, v.filter((x) => x === null).length])),
    analyzed,
  }
}

// Every stored discovery filed as a loan since --from, analyzed again: which
// ones the pre-sale financing rule (signal-type.ts) would now keep.
async function financing() {
  const from = arg('from')
  if (!from) throw new Error('financing needs --from=YYYY-MM-DD')
  const { data, error } = await getSupabaseAdmin()
    .from('discoveries')
    .select('id,title,source_url,date_published,raw_content,city,tenure,project_stage,created_at')
    .eq('signal_type', 'financing')
    .gte('created_at', from)
    .order('created_at')
    .limit(500)
  if (error) throw error
  const rows = data as Array<{ id: string; title: string; source_url: string; date_published: string | null; raw_content: string | null; city: string | null; tenure: string | null; project_stage: string | null; created_at: string }>
  const out = await pool(rows, 3, async (r) => {
    currentLabel = `${r.id}:financing`
    const base = { id: r.id, day: r.created_at.slice(0, 10), title: r.title.slice(0, 100), city: r.city, was: `${r.tenure}/${r.project_stage}`, kept_on_stored_fields: !isDropEvent({ signal_type: 'financing', tenure: r.tenure, project_stage: r.project_stage }) }
    try {
      const a = await analyzeArticle(r.title, r.raw_content ?? '', r.source_url, r.date_published)
      const firms = a.named_firms.length
      const kept = !isDropEvent(a)
      const noReason = reasonBlock({ signal_type: a.signal_type, named_firm_count: firms, thin: a.thin_content || (r.raw_content ?? '').trim().length < 150, incumbent_viz: a.incumbent_viz, project_stage: a.project_stage })
      return { ...base, now: `${a.signal_type} ${a.tenure}/${a.project_stage}`, tier: a.signal_tier, kept, pre_sale_loan: isPreSaleFinancing(a), no_reason: kept ? noReason : null, developer: a.developer, architect: a.architect, incumbent: a.incumbent_viz }
    } catch (err) {
      return { ...base, error: err instanceof Error ? err.message : String(err) }
    }
  })
  for (const o of out) console.log(JSON.stringify(o))
  return out
}

async function main() {
  const mode = args[0]
  console.log(`triage model ${env.ANTHROPIC_CLASSIFIER_MODEL} · analysis model ${MODEL} · reads up to ${env.ARTICLE_MAX_CHARS} chars · timeout ${env.ANTHROPIC_TIMEOUT_MS}ms`)
  const result = mode === 'long' ? await long() : mode === 'week' ? await week() : mode === 'financing' ? await financing() : null
  if (!result) throw new Error('usage: compare-article-reading.ts long|week|financing')

  const byModel: Record<string, { calls: number; input: number; output: number; maxMs: number; truncated: number; errors: number }> = {}
  for (const c of calls) {
    const m = (byModel[c.model] ??= { calls: 0, input: 0, output: 0, maxMs: 0, truncated: 0, errors: 0 })
    m.calls++; m.input += c.input; m.output += c.output; m.maxMs = Math.max(m.maxMs, c.ms)
    if (c.stop === 'max_tokens') m.truncated++
    if (c.error) m.errors++
  }
  console.log('\ncalls by model:', JSON.stringify(byModel, null, 2))
  const out = arg('out')
  if (out) writeFileSync(out, JSON.stringify({ result, byModel, calls }, null, 2))
}

main().catch((err) => { console.error(err); process.exit(1) })

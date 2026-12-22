// Discoveries ingestion pipeline. Ported from Opportunity Terminal, adapted to:
//   - the renamed `discoveries` table (was `opportunities`)
//   - the unified ai client (with timeouts + jsonrepair parsing)
//   - the lazy Supabase admin client
//
// One run = fetch RSS sources in parallel → dedup raw articles → classify
// each candidate cheaply → for the keepers, run deep analysis → store as
// Discovery rows. Caps per-run and per-source to keep cost predictable.

import { getSupabaseAdmin } from '@/lib/supabase'
import { classifyArticle } from '@/lib/prompts/discoveries/classify'
import { analyzeArticle } from '@/lib/prompts/discoveries/analyze'
import { analyzeOpportunitySignal } from '@/lib/prompts/discoveries/analyze-opportunity-signal'
import { computeDiscoveryScore, scoreToTier } from './scoring'
import { computeIcpFit, sectorFitFromSector } from './icp'
import { computeOpportunityScore, fitTierFromScore, briefsStatusToTiming } from './opportunity-score'
import { segmentToSector, getSegmentConfig } from './opportunity-segments'
import { geoFit, OUT_OF_GEO_SCORE_CAP, regionToGeo } from './target-geo'
import { isDropEvent } from './signal-type'
import { gate0Reason } from './gate0'
import { cleanKeyDate, cleanApprovalStage, reasonFirmNames } from './key-date'
import { aboutNoOne, reasonBlock, selectionBlock, THIN_CONTENT_CHARS } from './reason-rules'
import { makeAddressKey, makeProjectKey } from './project-key'
import { findPriorDiscovery, hasInheritedVerdict, noteDuplicateUrl } from './dedup'
import { loadRelationshipRoster } from './roster-match'
import { loadPoolRefs, insertSignalReasons, type PoolFirmRef } from '@/lib/firm-pool/reasons'
import { entityMatches, matchEngagement, engagementColumns, engagementEntities, type RosterFirm } from './engagement'
import { fetchRSSFeed, type RawArticleFromRSS } from './rss'
import { recordSourceOutcomes } from './source-health'
import { resolveGoogleNewsUrl, isGoogleNewsUrl } from './googleNewsResolver'
import type { DiscoverySignalTier, DiscoveryKind, SuggestedTargetFirm, FitTier, NamedFirm } from '@/lib/types'

// CRM roster snapshot with each firm's relationship, loaded once per run for
// the engagement cross-reference (avoids a Sheets read per article).
type CompanyRoster = RosterFirm[]

/**
 * Resolves a Google News redirect URL, swallowing any resolution error and
 * returning the original URL as a fallback. We never want a Google News
 * decoding failure to drop an otherwise good discovery — the downstream
 * find-firms UI now surfaces the error clearly if Jina later fails.
 */
async function resolveSourceUrlSafe(url: string): Promise<string> {
  if (!isGoogleNewsUrl(url)) return url
  try {
    return await resolveGoogleNewsUrl(url)
  } catch (err) {
    console.warn(`[ingest] Google News URL resolve failed for ${url}: ${err instanceof Error ? err.message : err}`)
    return url
  }
}

interface Source {
  name: string
  url: string
}

interface SourceFetchResult {
  source: Source
  articles: RawArticleFromRSS[]
  error?: string
}

interface CandidateArticle {
  source: Source
  article: RawArticleFromRSS
  // analysis_attempts already recorded on the raw_articles row (0 for fresh
  // articles). Threaded through so terminal status updates can increment it.
  priorAttempts: number
}

export interface IngestProgress {
  articles_new: number
  articles_found: number
  raw_articles_new: number
  raw_articles_duplicate: number
  articles_skipped_old: number
  articles_skipped_irrelevant: number
  articles_analyzed: number
  failed_sources: string[]
  errors: string[]
}

export interface IngestResult {
  success: boolean
  partial?: boolean
  run_id: string
  sources_processed: number
  articles_found: number
  raw_articles_new: number
  raw_articles_duplicate: number
  articles_skipped_old: number
  articles_skipped_irrelevant: number
  articles_analyzed: number
  articles_new: number
  errors: string[]
  failed_sources: string[]
}

const MAX_NEW_PER_RUN = 50
const MAX_PER_SOURCE = 2
const ARTICLE_FRESHNESS_DAYS = 365
const MIN_CONTENT_LENGTH_FOR_ANALYSIS = 600
const ARTICLE_FETCH_TIMEOUT_MS = 8_000
// An article whose analysis failed transiently is retried on later runs,
// up to this many total attempts, before being skipped for good.
const MAX_ANALYSIS_ATTEMPTS = 3
// Concurrent classify→analyze chains. 3 stays well inside API rate limits
// while cutting wall-clock roughly 3× vs the old serial loop.
const ANALYSIS_CONCURRENCY = 3
// Run-time budget (2026-12-01). The signals run of 1-Dec started with 53s left,
// spent them storing raw articles, then began three analyses (each a Claude
// call of up to 90s) and was killed at the wall with its record still
// 'running' — reaped six hours later, nothing saved, no source named. Three
// rules now keep a run inside its function:
//   • no candidate STARTS in the last 20s before the deadline;
//   • a candidate still running 15s past the deadline is abandoned (its raw
//     article stays 'new' and the next run reclaims it) and the run record is
//     finalized — the wall is 30s past the deadline;
//   • candidate preparation stops at the deadline too.
const START_CUTOFF_MS = 20_000
const HARD_STOP_GRACE_MS = 15_000

export function createIngestProgress(): IngestProgress {
  return {
    articles_new: 0,
    articles_found: 0,
    raw_articles_new: 0,
    raw_articles_duplicate: 0,
    articles_skipped_old: 0,
    articles_skipped_irrelevant: 0,
    articles_analyzed: 0,
    failed_sources: [],
    errors: [],
  }
}

export async function runIngestion(
  sources: Source[],
  runId: string,
  progress: IngestProgress = createIngestProgress(),
  // Wall-clock deadline (ms epoch). On Vercel the function is hard-killed at
  // `maxDuration` — without a deadline the run record stays 'running' forever
  // and unprocessed candidates are stranded. We stop cleanly before the wall;
  // deferred candidates keep status='new' and are reclaimed by the next run.
  deadlineMs?: number,
  // Which discovery mode this run is for. 'project_launch' = the original
  // direct-ICP pipeline; 'opportunity_signal' = upstream demand events mapped
  // to target design/dev firms (a different analyzer + scorer + no DROP gate).
  mode: DiscoveryKind = 'project_launch',
): Promise<IngestResult> {
  const supabase = getSupabaseAdmin()

  console.log(`[ingest] Starting (${mode}) — ${sources.length} sources | max ${MAX_NEW_PER_RUN} candidates | max ${MAX_PER_SOURCE}/source`)
  await updateRunProgress(runId, progress, 'Starting research', 1)

  // Supply-health instrumentation: stamp which mode this run is, once. Covers
  // every run-creation path (manual + both cron branches) since they all funnel
  // here. Tolerate 42703 (column not added until the 2026-07-06 migration runs).
  {
    const { error: kindErr } = await supabase
      .from('ingestion_runs')
      .update({ discovery_kind: mode })
      .eq('id', runId)
    if (kindErr && kindErr.code !== '42703') {
      console.warn('[ingest] discovery_kind stamp warning:', kindErr.message)
    }
  }

  // Load the CRM company roster once for already_engaged cross-reference.
  // Tolerate a Sheets failure — cross-ref is additive, never a reason to fail
  // the whole run; the tag just stays false this run.
  let roster: CompanyRoster = []
  try {
    roster = await loadRelationshipRoster()
    console.log(`[ingest] Loaded ${roster.length} CRM firms for the engagement cross-reference`)
  } catch (err) {
    console.warn(`[ingest] Company roster load failed — already_engaged tagging off this run: ${err instanceof Error ? err.message : err}`)
  }

  // Load the firm pool once too: a discovery that names a pool firm stores a
  // reason to write on that firm (firm_reasons). Additive — a failed load only
  // means no reasons are written this run.
  let pool: PoolFirmRef[] = []
  try {
    pool = await loadPoolRefs(getSupabaseAdmin())
  } catch (err) {
    console.warn(`[ingest] Firm pool load failed — no firm reasons this run: ${err instanceof Error ? err.message : err}`)
  }

  // project_keys claimed during THIS run. The DB SELECT in processArticle
  // catches cross-run duplicates; this set closes the within-run race where two
  // concurrent workers both pass the SELECT before either has inserted. The
  // check+add runs synchronously (no await between), so the single-threaded
  // event loop guarantees only one worker can claim a given key.
  const seenProjectKeys = new Set<string>()

  const freshnessCutoff = new Date()
  freshnessCutoff.setDate(freshnessCutoff.getDate() - ARTICLE_FRESHNESS_DAYS)

  await updateRunProgress(runId, progress, `Scanning ${sources.length} sources`, 5)
  const sourceResults = await Promise.all(sources.map(fetchSourceArticles))
  // Stamp per-source health (last_success_at / consecutive_failures / health)
  // so a dead feed is visible on the source row, not just in this run's errors.
  await recordSourceOutcomes(sourceResults.map((r) => ({ url: r.source.url, ok: !r.error, error: r.error })))
  progress.articles_found += sourceResults.reduce((sum, r) => sum + r.articles.length, 0)
  await updateRunProgress(runId, progress, `Found ${progress.articles_found} articles`, 15)

  const candidates = await prepareCandidateArticles(sourceResults, freshnessCutoff, runId, progress, deadlineMs)
  await updateRunProgress(runId, progress, `Prepared ${candidates.length} candidates`, 40)

  // Process candidates with a small worker pool — the serial loop took
  // 15-40s per article and routinely outlived the function's time budget.
  // 3 concurrent chains sit comfortably inside API rate limits.
  let nextIndex = 0
  let completed = 0

  let abandoned = 0
  const takeNext = (): number | null => {
    if (nextIndex >= candidates.length) return null
    if (deadlineMs && Date.now() > deadlineMs - START_CUTOFF_MS) return null
    return nextIndex++
  }

  const processCandidate = async ({ source, article, priorAttempts }: CandidateArticle): Promise<void> => {
    // Opportunity-signal mode skips the cheap classifier: it is tuned for the
    // launch lens ("is there a development signal") and would wrongly drop
    // upstream demand events (a museum expansion, a competition, an airport
    // program). Opp volume is lower, so we analyze every prepared candidate.
    if (mode === 'project_launch') {
      const classification = await classifyArticle(article.title, article.content, article.link)
      if (classification && !classification.should_analyze) {
        progress.articles_skipped_irrelevant++
        await updateRawArticleStatus(article.link, 'skipped_classifier', classification.reason)
        console.log(`[ingest] Classifier skipped: "${article.title.slice(0, 70)}" — ${classification.reason}`)
        return
      }
      if (!classification) {
        console.log(`[ingest] Classifier inconclusive, analyzing: "${article.title.slice(0, 70)}"`)
      }
    }

    progress.articles_analyzed++
    console.log(`[ingest] Analyzing (${mode}): "${article.title.slice(0, 70)}"`)

    try {
      // Resolve Google News redirect URLs FIRST so enrichment fetches the
      // real publisher page, not Google's interstitial.
      const resolvedUrl = await resolveSourceUrlSafe(article.link)
      const enrichedArticle = await enrichArticleForAnalysis(article, resolvedUrl)
      const result = mode === 'opportunity_signal'
        ? await processOpportunitySignal(enrichedArticle, resolvedUrl, roster, pool, seenProjectKeys)
        : await processArticle(enrichedArticle, resolvedUrl, roster, pool, seenProjectKeys)
      // articles_new counts new ACTIVE discoveries only. Off-type (DROP) rows are
      // still inserted, but as status='archived' and return 'archived', so they
      // don't inflate this count.
      if (result === 'saved_strong' || result === 'saved_watchlist') {
        progress.articles_new++
      }
      await updateRawArticleAfterProcessing(article.link, result, enrichedArticle.content, priorAttempts)
    } catch (err) {
      const msg = `${source.name} / "${article.title.slice(0, 60)}": ${err instanceof Error ? err.message : String(err)}`
      progress.errors.push(msg)
      // 'failed' is retryable: the next run reclaims this article until
      // MAX_ANALYSIS_ATTEMPTS is reached. Never tombstone on a transient error.
      await updateRawArticleStatus(article.link, 'failed', msg, undefined, priorAttempts)
      console.error(`[ingest] Article error: ${msg}`)
    }
  }

  // A candidate may not outlive the run: past the hard stop it is abandoned.
  // The promise itself cannot be cancelled — it is left to finish or die with
  // the function — but the run stops waiting for it and closes its record.
  const hardStopMs = deadlineMs ? deadlineMs + HARD_STOP_GRACE_MS : null
  const processBounded = async (candidate: CandidateArticle): Promise<boolean> => {
    if (hardStopMs === null) {
      await processCandidate(candidate)
      return true
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const finished = await Promise.race([
      processCandidate(candidate).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, hardStopMs - Date.now()))
      }),
    ])
    clearTimeout(timer)
    return finished
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = takeNext()
      if (idx === null) return
      if (!(await processBounded(candidates[idx]))) {
        abandoned++
        console.warn(`[ingest] Abandoned at the time limit: "${candidates[idx].article.title.slice(0, 60)}"`)
        return
      }
      completed++
      const pct = candidates.length === 0
        ? 95
        : 40 + Math.round((completed / candidates.length) * 55)
      await updateRunProgress(
        runId,
        progress,
        `Processed ${completed} of ${candidates.length} candidates — ${progress.articles_new} saved`,
        Math.min(97, pct),
      )
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(ANALYSIS_CONCURRENCY, Math.max(candidates.length, 1)) }, worker),
  )

  const deferred = candidates.length - nextIndex + abandoned
  if (deferred > 0) {
    const note = `Time budget reached — ${deferred} candidate(s) deferred to the next run${abandoned ? ` (${abandoned} cut off mid-analysis)` : ''}`
    progress.errors.push(note)
    console.warn(`[ingest] ${note}`)
  }

  const finalStep = deferred > 0
    ? `Research complete — ${deferred} deferred to next run`
    : 'Research complete'

  const finalUpdate = {
    finished_at: new Date().toISOString(),
    sources_count: sources.length,
    articles_found: progress.articles_found,
    raw_articles_new: progress.raw_articles_new,
    raw_articles_duplicate: progress.raw_articles_duplicate,
    articles_skipped_old: progress.articles_skipped_old,
    articles_skipped_irrelevant: progress.articles_skipped_irrelevant,
    articles_analyzed: progress.articles_analyzed,
    articles_new: progress.articles_new,
    errors: progress.errors,
    current_step: finalStep,
    progress_percent: 100,
    status: 'done',
  }

  // Write failed_sources too, but tolerate the column not existing yet
  // (migration 2026-06-09). A failed final update would strand the run as
  // 'running' forever, so fall back to the legacy column set on error.
  const { error: finishError } = await supabase
    .from('ingestion_runs')
    .update({ ...finalUpdate, failed_sources: progress.failed_sources })
    .eq('id', runId)
  if (finishError) {
    const { error: fallbackError } = await supabase
      .from('ingestion_runs')
      .update(finalUpdate)
      .eq('id', runId)
    if (fallbackError) {
      console.error('[ingest] FAILED to finalize run record:', fallbackError.message)
    }
  }

  console.log(
    `[ingest] Finished — ${progress.articles_new} saved / ${progress.articles_found} found / ` +
    `${progress.articles_analyzed} deeply analyzed / ${progress.failed_sources.length} failed sources` +
    (deferred > 0 ? ` / ${deferred} deferred` : ''),
  )

  return {
    success: true,
    partial: deferred > 0,
    run_id: runId,
    sources_processed: sources.length,
    articles_found: progress.articles_found,
    raw_articles_new: progress.raw_articles_new,
    raw_articles_duplicate: progress.raw_articles_duplicate,
    articles_skipped_old: progress.articles_skipped_old,
    articles_skipped_irrelevant: progress.articles_skipped_irrelevant,
    articles_analyzed: progress.articles_analyzed,
    articles_new: progress.articles_new,
    errors: progress.errors,
    failed_sources: progress.failed_sources,
  }
}

// ─── Candidate preparation ─────────────────────────────────────────────────

// `deadlineMs`: storing a few hundred raw articles is a few hundred round trips;
// a run that started late must not spend past its deadline here.
async function prepareCandidateArticles(
  sourceResults: SourceFetchResult[],
  freshnessCutoff: Date,
  runId: string,
  progress: IngestProgress,
  deadlineMs?: number,
): Promise<CandidateArticle[]> {
  const candidates: CandidateArticle[] = []
  const outOfTime = () => !!deadlineMs && Date.now() > deadlineMs - START_CUTOFF_MS
  let cutShort = false

  for (const [sourceIndex, { source, articles, error }] of sourceResults.entries()) {
    if (candidates.length >= MAX_NEW_PER_RUN) break
    // Out of time: keep walking the sources only to record the ones that
    // failed to fetch — a dead feed must be named even on a run cut short.
    if (outOfTime()) {
      cutShort = true
      if (error) {
        progress.errors.push(error)
        progress.failed_sources.push(source.name)
      }
      continue
    }

    const prepPercent = 15 + Math.round((sourceIndex / Math.max(sourceResults.length, 1)) * 25)
    await updateRunProgress(runId, progress, `Preparing candidates from ${source.name}`, prepPercent)

    if (error) {
      progress.errors.push(error)
      progress.failed_sources.push(source.name)
      continue
    }
    if (articles.length === 0) continue

    let sourceCandidates = 0
    for (const article of articles) {
      if (candidates.length >= MAX_NEW_PER_RUN) break
      if (sourceCandidates >= MAX_PER_SOURCE) break
      if (outOfTime()) {
        cutShort = true
        break
      }
      if (!article.link || !article.title) continue

      const rawStatus = await storeRawArticle(article, source.url, runId)
      if (rawStatus.status === 'duplicate') {
        // No progress write here: one per already-stored article doubled the
        // round trips of this phase (hundreds per run) for a line nobody reads.
        progress.raw_articles_duplicate++
        continue
      }

      let priorAttempts = 0
      if (rawStatus.status === 'retry') {
        // Seen before but never successfully analyzed (still 'new' after a
        // killed run, or 'failed' after a transient error) — reclaim it.
        priorAttempts = rawStatus.attempts
        console.log(`[ingest] Reclaiming unprocessed article (attempt ${priorAttempts + 1}): "${article.title.slice(0, 60)}"`)
      } else if (rawStatus.status === 'error') {
        progress.errors.push(rawStatus.error)
        const isDup = await isAlreadyAnalyzed(article.link)
        if (isDup) {
          progress.raw_articles_duplicate++
          continue
        }
      } else {
        progress.raw_articles_new++
      }

      if (isOlderThan(article.pubDate, freshnessCutoff)) {
        progress.articles_skipped_old++
        await updateRawArticleStatus(article.link, 'skipped_old', `Published before ${freshnessCutoff.toISOString().slice(0, 10)}`)
        continue
      }

      if (!looksRelevantEnough(article)) {
        progress.articles_skipped_irrelevant++
        await updateRawArticleStatus(article.link, 'skipped_irrelevant', 'No development/real-estate/architecture/urban/infrastructure signal in title or snippet')
        continue
      }

      candidates.push({ source, article, priorAttempts })
      sourceCandidates++
    }
  }

  if (cutShort) {
    const note = 'Time budget reached while preparing candidates — the remaining sources wait for the next run'
    progress.errors.push(note)
    console.warn(`[ingest] ${note}`)
  }
  return candidates
}

// ─── Per-article persistence ───────────────────────────────────────────────

type ProcessResult = 'saved_strong' | 'saved_watchlist' | 'archived' | 'error'

// `resolvedUrl` is the publisher URL (Google News redirects already resolved
// by the caller, who also used it for content enrichment). Stored as
// source_url so downstream Jina/find-firms flows get a clean URL.
// Throws on analysis failure — the caller records 'failed' (retryable).
async function processArticle(article: RawArticleFromRSS, resolvedUrl: string, roster: CompanyRoster, pool: PoolFirmRef[], seenProjectKeys: Set<string>): Promise<ProcessResult> {
  const supabase = getSupabaseAdmin()
  const publishedAt = article.pubDate ? safeIsoDate(article.pubDate) : null
  const analysis = await analyzeArticle(article.title, article.content, article.link, publishedAt)

  // A commission or a shortlist is a claim that a firm was JUST chosen. When
  // the page cannot support it (a portfolio URL, no news date, old news, no
  // sentence stating the selection) the row is stored as `other` — decided
  // here, before the event-type gate and the ICP axis read the type.
  const notASelection = selectionBlock({
    signal_type: analysis.signal_type,
    selection_evidence: analysis.selection_evidence,
    published_at: publishedAt,
    url: resolvedUrl,
  })
  if (notASelection) {
    console.log(`[ingest] ${analysis.signal_type} → other (${notASelection}): "${article.title.slice(0, 60)}"`)
    analysis.signal_type = 'other'
    analysis.subject_firms = []
  }
  // Classified from the title: saved, but never a reason to write on its own.
  const thin = analysis.thin_content || article.content.trim().length < THIN_CONTENT_CHARS

  let discoveryScore = computeDiscoveryScore(analysis.scores)
  let tier: DiscoverySignalTier = analysis.signal_tier ?? scoreToTier(discoveryScore)

  // Deterministic geo cap: out-of-scope discoveries can never be strong
  // opportunities, however good the project. Enforced in code — not in the
  // prompt — so rubric drift can't reintroduce geography bleed. Scope is where
  // the FIRMS are (2026-11-26): a US project, a Caribbean / Middle East project,
  // or any project with a named focus-geo firm is in scope; the cap only bites
  // when none of those holds (a Brisbane resort by an Australian architect).
  const namedFirms = cleanNamedFirms(analysis.named_firms)
  const namedFirmGeos = namedFirms.map((f) => f.hq_geo)
  if (geoFit({ region: analysis.region, country: analysis.country, namedFirmGeos }) === 'none') {
    discoveryScore = Math.min(discoveryScore, OUT_OF_GEO_SCORE_CAP)
    if (tier === 'strong_opportunity') tier = 'watchlist'
  }

  if (tier === 'archive') {
    // Genuinely off-topic (not even a recognized off-type event). Never inserted.
    await recordAnalyzed(article, 'archive')
    return 'archived'
  }

  // Event-type gate: a recognized off-type event (resale, financing, completion,
  // policy, roundup, infrastructure, …) is still INSERTED — but as status
  // 'archived' so it's auditable/recoverable in the Archived view — rather than
  // surfacing on the active board. KEEP types stay 'active'.
  // The exception is a loan for a for-sale project that has not started
  // selling (signal-type.ts).
  const isDrop = isDropEvent(analysis)
  const status: 'active' | 'archived' = isDrop ? 'archived' : 'active'

  // Project-level dedup + reject-resurrection guard. Keyed on the analyzer's
  // project_name + city, and now matched across BOTH kinds and every board
  // status (see lib/discoveries/dedup.ts for why).
  const projectKey = makeProjectKey(analysis.project_name, analysis.city)
  // The second identity: the address of the site (project-key.ts). Outlets
  // disagree on a project's name; they rarely disagree on where it is.
  const addressKey = makeAddressKey({
    names: [analysis.project_address, analysis.project_name, analysis.title || article.title],
    texts: [analysis.brief_summary],
  })
  const claims = [projectKey, addressKey ? `addr:${addressKey}` : null].filter((k): k is string => !!k)
  if (!isDrop && claims.length > 0) {
    const prior = await findPriorDiscovery(supabase, {
      project_key: projectKey,
      address_key: addressKey,
      city: analysis.city,
      region: analysis.region,
      developer: analysis.developer,
    })
    if (prior) {
      // A rejected / already_engaged verdict is about the project, so this
      // article inherits it instead of re-entering the board as fresh material.
      if (hasInheritedVerdict(prior)) {
        console.log(`[ingest] Inheriting ${prior.work_status} verdict for "${analysis.project_name}" — "${article.title.slice(0, 50)}"`)
        await noteDuplicateUrl(supabase, prior.id, resolvedUrl)
        await recordAnalyzed(article, tier)
        return 'archived'
      }
      // A live row for this project already exists (in either lane).
      if (prior.status !== 'archived') {
        console.log(`[ingest] Duplicate project (already on the board): "${analysis.project_name}" — "${article.title.slice(0, 50)}"`)
        await noteDuplicateUrl(supabase, prior.id, resolvedUrl)
        await recordAnalyzed(article, tier)
        return 'archived'
      }
      // Otherwise the prior row was archived as an off-type DROP — a judgment
      // about that article, not this project. A real launch signal still lands.
    }
    // Within-run duplicate: claim the key synchronously so a concurrent worker
    // processing the same project via a different outlet loses the race here
    // rather than both inserting.
    if (claims.some((k) => seenProjectKeys.has(k))) {
      console.log(`[ingest] Duplicate project (already seen this run): "${analysis.project_name ?? addressKey}" — "${article.title.slice(0, 50)}"`)
      await recordAnalyzed(article, tier)
      return 'archived'
    }
    for (const k of claims) seenProjectKeys.add(k)
  }

  // Gate-0 (2026-08-04): standing-rulings auto-kills, mirrored at ingestion so
  // the feed doesn't accumulate what the runs will reject anyway. Applied only
  // to KEEP-type rows — the segment/geo rules are verdicts about the PROJECT,
  // so inserting them as work_status='rejected' correctly makes later articles
  // inherit the rejection. (DROP-type rows stay untouched: an off-type article
  // carries no project verdict — see lib/discoveries/dedup.ts.)
  const gate0 = isDrop ? null : gate0Reason({
    title: analysis.title || article.title,
    sector: analysis.sector,
    project_type: analysis.project_type,
    brief_summary: analysis.brief_summary,
    tags: analysis.tags,
    region: analysis.region,
    country: analysis.country,
    named_firm_geos: namedFirmGeos,
  })

  // CRM cross-reference, decided by the RELATIONSHIP (see engagement.ts): only
  // a firm that replied, is in nurture or is a client takes the row off the
  // board. A firm we merely hold people for stays on it, badged.
  const crm = roster.length ? matchEngagement(engagementEntities(analysis), roster) : null
  const engaged = crm?.engaged ? crm : null

  // ICP-fit: a second, additive axis — does this match the kind of deal oaki
  // sells into? sector_fit is derived from the sector the analyzer picked; the
  // rest are extracted ICP signals. combined_score is DB-generated (not written).
  const sectorFit = sectorFitFromSector(analysis.sector)
  const icp = computeIcpFit({
    signal_type: analysis.signal_type,
    tenure: analysis.tenure,
    has_for_sale_residential: analysis.has_for_sale_residential,
    project_stage: analysis.project_stage,
    deployment_horizon: analysis.deployment_horizon,
    sector_fit: sectorFit,
    viz_buyer_role: analysis.viz_buyer_role,
    est_scale_vs_floor: analysis.est_scale_vs_floor,
    incumbent_viz: analysis.incumbent_viz,
    region: analysis.region,
    country: analysis.country,
    named_firm_geos: namedFirmGeos,
  })

  const crmColumns = engagementColumns(crm, gate0)
  // A roundup's date (an art week, an awards night) is not a date any named
  // firm has to meet: no key date on a row that is about no one.
  const noOne = aboutNoOne({ signal_type: analysis.signal_type, named_firm_count: namedFirms.length })
  const keyDate = cleanKeyDate(noOne ? null : analysis, publishedAt)
  const { data: saved, error } = await insertDiscovery(supabase, {
    title: analysis.title || article.title,
    date_published: publishedAt,
    source: article.sourceName,
    source_url: resolvedUrl,
    source_type: 'rss',

    region: analysis.region,
    city: analysis.city,
    country: analysis.country,

    sector: analysis.sector,
    project_type: analysis.project_type,
    opportunity_type: analysis.opportunity_type,
    target_client_types: analysis.target_client_types,

    investment_size: analysis.investment_size,
    timeline: analysis.timeline,
    main_actors: analysis.main_actors,
    developer: analysis.developer,
    architect: analysis.architect,
    named_firms: namedFirms,
    government_body: analysis.government_body,

    brief_summary: analysis.brief_summary,
    why_it_matters: analysis.why_it_matters,
    deep_analysis: analysis.deep_analysis,
    suggested_action: analysis.suggested_action,
    tags: thin ? [...new Set([...analysis.tags, 'thin-content'])] : analysis.tags,

    signal_tier: tier,
    discovery_score: discoveryScore,
    urgency_score: analysis.urgency_score,
    confidence_score: analysis.confidence_score,

    score_opportunity_clarity: analysis.scores.opportunity_clarity,
    score_investment_size:     analysis.scores.investment_size,
    score_timing:              analysis.scores.timing,
    score_actors:              analysis.scores.actors,
    score_sector_growth:       analysis.scores.sector_growth,
    score_region_strategic:    analysis.scores.region_strategic,

    // Event-type gate + project identity + CRM cross-reference
    signal_type:          analysis.signal_type,
    project_name:         analysis.project_name,
    project_key:          projectKey,
    address_key:          addressKey,
    // Work-tracking: a firm with a LIVE relationship starts as already_engaged
    // so it drops off the new-signal board into the existing-account view; a
    // gate-0 hit enters pre-rejected with the rule that fired; everything else
    // starts unworked — badged with the CRM firm when one matched.
    // (2026-07-06 / gate-0 2026-08-04 / by relationship 2026-11-30)
    ...crmColumns,

    // The date a mail would have to beat, validated in code (key-date.ts), and
    // the stage of an approval filing (stored, not scored).
    ...keyDate,
    approval_stage: cleanApprovalStage(analysis.approval_stage, analysis.signal_type),

    // ICP-fit layer (combined_score is DB-generated — never inserted)
    tenure:                   analysis.tenure,
    has_for_sale_residential: analysis.has_for_sale_residential,
    project_stage:            analysis.project_stage,
    // Capital events + entitlement grading (2026-07-06)
    entitlement_evidence:     analysis.entitlement_evidence,
    deployment_horizon:       analysis.deployment_horizon,
    intent_evidence:          analysis.intent_evidence,
    intent_source_url:        analysis.intent_source_url,
    sector_fit:               sectorFit,
    viz_buyer_role:           analysis.viz_buyer_role,
    viz_buyer_entity:         analysis.viz_buyer_entity,
    incumbent_viz:            analysis.incumbent_viz,
    est_scale_vs_floor:       analysis.est_scale_vs_floor,
    icp_fit_score:            icp.icp_fit_score,
    fit_tier:                 icp.fit_tier,
    fit_reason:               icp.fit_reason,
    partner_radar:            icp.partner_radar,

    status,
    raw_content: article.content.slice(0, 5000),
  })

  if (error) {
    if (error.code === '23505') {
      // Same story already saved as a discovery (e.g. reached via another
      // feed that resolved to the same publisher URL). A duplicate is not a
      // failure — record it so it stops being retried.
      console.log(`[ingest] Duplicate discovery (already saved): "${article.title.slice(0, 60)}"`)
      await recordAnalyzed(article, tier)
      return 'archived'
    }
    console.error('[ingest] discoveries insert error:', error.message)
    return 'error'
  }

  await recordAnalyzed(article, isDrop ? 'archive' : tier)

  if (isDrop) {
    console.log(`[ingest] Archived off-type (${analysis.signal_type}): "${article.title.slice(0, 60)}"`)
    return 'archived'
  }

  // A reason to write, stored on the pool firms the signal is about: normally
  // every firm the article names (plus the developer and the architect); for
  // the firm-subject types, the winner / the focus-geo finalists / the incoming
  // brokerage / the developer and architect of record (key-date.ts). Not for
  // rows gate-0 rejected — those never reach a mail — and not when the article
  // cannot support a reason (reason-rules.ts): no event type, a roundup, a thin
  // read, or a project already launched with imagery.
  const noReason = reasonBlock({
    signal_type: analysis.signal_type,
    named_firm_count: namedFirms.length,
    thin,
    incumbent_viz: analysis.incumbent_viz,
    project_stage: analysis.project_stage,
  })
  if (noReason) console.log(`[ingest] No firm reason (${noReason}): "${article.title.slice(0, 60)}"`)
  if (saved?.id && crmColumns.work_status !== 'rejected' && !noReason) {
    await saveSignalReasons(supabase, pool, saved.id, {
      ...reasonFirmNames({
        signal_type: analysis.signal_type,
        named_firms: namedFirms,
        developer: analysis.developer,
        architect: analysis.architect,
        subject_firms: analysis.subject_firms,
      }),
      reason: analysis.title || article.title,
      project_name: analysis.project_name,
      project_city: analysis.city,
      source_url: resolvedUrl,
      key_date: keyDate.key_date,
      key_date_kind: keyDate.key_date_kind,
    })
  }

  console.log(`[ingest] Saved ${tier === 'strong_opportunity' ? 'STRONG' : 'WATCHLIST'}${engaged ? ` [engaged: ${engaged.company_name}]` : ''}: "${article.title.slice(0, 60)}"`)
  return tier === 'strong_opportunity' ? 'saved_strong' : 'saved_watchlist'
}

// Opportunity-signal counterpart to processArticle. Uses the opportunity-signal
// analyzer + the dedicated (non-dollar-weighted) opportunity score, BYPASSES the
// launch-mode DROP gate and the ICP-fit axis (both score the source org, which
// is never the prospect here), and cross-references the suggested TARGET FIRMS
// (not the source org's actors) against the CRM roster. opportunity_score is
// mirrored into discovery_score so the DB-generated combined_score and every
// existing board sort/index/filter work unchanged for opp rows.
async function processOpportunitySignal(
  article: RawArticleFromRSS,
  resolvedUrl: string,
  roster: CompanyRoster,
  pool: PoolFirmRef[],
  seenProjectKeys: Set<string>,
): Promise<ProcessResult> {
  const supabase = getSupabaseAdmin()
  const publishedAt = article.pubDate ? safeIsoDate(article.pubDate) : null
  const analysis = await analyzeOpportunitySignal(article.title, article.content, article.link, publishedAt)

  // Not a real upstream demand signal (named/awarded design team, not a
  // demand-creating event, or off-segment) — record and drop, never inserted.
  if (!analysis.is_opportunity_signal) {
    console.log(`[ingest] Not an opportunity signal: "${article.title.slice(0, 60)}"`)
    await recordAnalyzed(article, 'archive')
    return 'archived'
  }

  // Firms the article names, with normalized HQ. Scope (gate-0, cap, geography
  // points) is decided by where THESE are based — never by the analyzer's
  // illustrative example firms, and never by the project's location alone.
  const namedFirms = cleanNamedFirms(analysis.named_firms)
  const namedFirmGeos = namedFirms.map((f) => f.hq_geo)

  const cfg = getSegmentConfig(analysis.segment)
  const opp = computeOpportunityScore({
    segment: analysis.segment,
    creates_design_demand: analysis.creates_design_demand,
    design_scope: analysis.design_scope,
    // timing is derived from the analyzer's canonical briefs_status.
    timing: briefsStatusToTiming(analysis.briefs_status),
    targets: analysis.targets,
    region: analysis.region,
    country: analysis.country,
    named_firm_geos: namedFirmGeos,
    // Pre-award gates: an awarded brief or a failed future-work test hard-rejects.
    briefs_status: analysis.briefs_status,
    future_work_test: analysis.future_work_test,
  })

  // Deterministic geo cap — same guarantee as launch mode: out-of-scope work
  // can never tier strong, however good the signal.
  let score = opp.opportunity_score
  let fitTier: FitTier = opp.fit_tier
  if (geoFit({ region: analysis.region, country: analysis.country, namedFirmGeos }) === 'none') {
    score = Math.min(score, OUT_OF_GEO_SCORE_CAP)
    // The cap lowered the score below its original band — re-derive fit_tier
    // from the capped score so the card badge can never contradict the stored
    // opportunity_score ("Prime 55"). Only downgrade; a hard disqualifier stays.
    if (fitTier !== 'disqualified') fitTier = fitTierFromScore(score)
  }

  // Surfacing + board tier are driven by the opportunity fit_tier (the axis the
  // card shows), NOT scoreToTier — so the badge and the board never disagree.
  // Weak/disqualified signals are recorded but not surfaced (mirrors launch's
  // archive-but-recoverable posture).
  if (fitTier === 'weak' || fitTier === 'disqualified') {
    await recordAnalyzed(article, 'archive')
    return 'archived'
  }
  const tier: DiscoverySignalTier = fitTier === 'prime' ? 'strong_opportunity' : 'watchlist'

  // Event-level dedup + reject-resurrection guard. Matched across BOTH kinds:
  // the same project must not live as an active launch AND an active signal
  // (Anantara Miami did exactly that on 14 Jul).
  const projectKey = makeProjectKey(analysis.event_name, analysis.city)
  const addressKey = makeAddressKey({
    names: [analysis.event_name, analysis.title || article.title],
    texts: [analysis.brief_summary],
  })
  const claims = [projectKey, addressKey ? `addr:${addressKey}` : null].filter((k): k is string => !!k)
  if (claims.length > 0) {
    const prior = await findPriorDiscovery(supabase, {
      project_key: projectKey,
      address_key: addressKey,
      city: analysis.city,
      region: analysis.region,
    })
    if (prior) {
      if (hasInheritedVerdict(prior)) {
        console.log(`[ingest] Inheriting ${prior.work_status} verdict for "${analysis.event_name}" — "${article.title.slice(0, 50)}"`)
        await noteDuplicateUrl(supabase, prior.id, resolvedUrl)
        await recordAnalyzed(article, tier)
        return 'archived'
      }
      if (prior.status !== 'archived') {
        console.log(`[ingest] Duplicate opportunity event (already on the board): "${analysis.event_name}" — "${article.title.slice(0, 50)}"`)
        await noteDuplicateUrl(supabase, prior.id, resolvedUrl)
        await recordAnalyzed(article, tier)
        return 'archived'
      }
    }
    if (claims.some((k) => seenProjectKeys.has(k))) {
      console.log(`[ingest] Duplicate opportunity event (already seen this run): "${analysis.event_name ?? addressKey}" — "${article.title.slice(0, 50)}"`)
      await recordAnalyzed(article, tier)
      return 'archived'
    }
    for (const k of claims) seenProjectKeys.add(k)
  }

  // LOCKED RULE (deterministic, not prompt-dependent): never propose emailing
  // the source org. Drop any example firm that name-matches the source org
  // BEFORE it can reach the card or the CRM cross-ref, and dedup by name.
  // These are ILLUSTRATIVE category examples now (2026-07-10) — the value lane
  // broadcasts to the whole matched category via the firm pool, so no firm is
  // ranked as "the" lead.
  const seenFirm = new Set<string>()
  const cleanFirms = analysis.suggested_target_firms.filter((f) => {
    if (!f.firm) return false
    if (analysis.source_org && entityMatches(f.firm, analysis.source_org)) return false
    const key = f.firm.trim().toLowerCase()
    if (seenFirm.has(key)) return false
    seenFirm.add(key)
    return true
  })

  // Gate-0: same rules as the launch lane; a hit inserts pre-rejected with the
  // rule named. Geography no longer rejects US work (2026-11-26) — the upstream
  // feeds carry no geo terms, and Dallas/Nashville-grade events are exactly
  // what focus-geo firms compete for.
  const gate0 = gate0Reason({
    title: analysis.title || article.title,
    brief_summary: analysis.brief_summary,
    tags: analysis.tags,
    region: analysis.region,
    country: analysis.country,
    named_firm_geos: namedFirmGeos,
  })

  // CRM cross-reference on the firms ATTACHED to the work (source org + the
  // firms the article names) — never on the example firms, which only keep
  // their per-firm in_crm flag for the card. Decided by relationship.
  const crm = roster.length
    ? matchEngagement(engagementEntities({ discovery_kind: 'opportunity_signal', source_org: analysis.source_org, named_firms: namedFirms }), roster)
    : null
  const engaged = crm?.engaged ? crm : null
  const suggestedFirms: SuggestedTargetFirm[] = cleanFirms.map((f) => ({
    firm: f.firm,
    why_fit: f.why_fit,
    geography: f.geography,
    hq_city: f.hq_city,
    hq_geo: f.hq_geo,
    in_crm: roster.length > 0 && roster.some((c) => c.company_name && entityMatches(f.firm, c.company_name)),
    apollo_org_id: null,
    // Illustrative examples — never a card's primary prospect. The value lane
    // matches the firm pool by work_categories across the focus firm geos, not
    // these names.
    confidence: 'unverified_hint' as const,
  }))

  const crmColumns = engagementColumns(crm, gate0)
  // Same two guards as the launch lane (reason-rules.ts): a thin read is saved
  // without a reason, and a roundup carries neither a reason nor a key date.
  // The upstream lane has no signal_type; its competitions segment is the one
  // place where many named firms are the event itself (the finalists).
  const thin = analysis.thin_content || article.content.trim().length < THIN_CONTENT_CHARS
  const reasonType = analysis.segment === 'competitions' ? 'competition_shortlist' : null
  const noOne = aboutNoOne({ signal_type: reasonType, named_firm_count: namedFirms.length })
  const keyDate = cleanKeyDate(noOne ? null : analysis, publishedAt)
  const { data: saved, error } = await insertDiscovery(supabase, {
    title: analysis.title || article.title,
    date_published: publishedAt,
    source: article.sourceName,
    source_url: resolvedUrl,
    source_type: 'rss',

    region: analysis.region,
    city: analysis.city,
    country: analysis.country,
    sector: segmentToSector(analysis.segment),
    named_firms: namedFirms,

    brief_summary: analysis.brief_summary,
    why_it_matters: analysis.why_it_matters,
    deep_analysis: analysis.deep_analysis,
    suggested_action: analysis.suggested_action,
    tags: thin ? [...new Set([...analysis.tags, 'thin-content'])] : analysis.tags,

    signal_tier: tier,
    discovery_score: score,         // mirror → drives combined_score + sort
    opportunity_score: score,
    urgency_score: analysis.urgency_score,
    confidence_score: analysis.confidence_score,

    // Opportunity-signal columns
    discovery_kind: 'opportunity_signal',
    source_org: analysis.source_org,           // == the handoff's buyer_org
    signal_event: analysis.signal_event,
    beneficiary_segment: analysis.beneficiary_segment || cfg.label,
    outreach_angle: analysis.outreach_angle,
    suggested_target_firms: suggestedFirms,

    // Upstream-signal fields (2026-07-10) — the a/b/c test stored as fields, plus
    // the firm-pool join key (work_categories). `geo` is the PROJECT's geo: it
    // orders the join (same-geo firms first) and no longer gates it.
    program_scope:      analysis.program_scope,
    briefs_status:      analysis.briefs_status,
    work_categories:    analysis.work_categories,
    geo:                regionToGeo(analysis.region, analysis.country, analysis.city),
    future_work_test:   analysis.future_work_test,
    future_work_reason: analysis.future_work_reason,
    buyer_committed:    analysis.buyer_committed,
    programmatic_scope: analysis.programmatic_scope,

    // Reused identity + CRM-cross-ref + fit columns
    project_name: analysis.event_name,
    project_key: projectKey,
    address_key: addressKey,
    ...crmColumns,
    ...keyDate,
    fit_tier: fitTier,
    fit_reason: opp.fit_reason,

    status: 'active',
    raw_content: article.content.slice(0, 5000),
  })

  if (error) {
    if (error.code === '23505') {
      console.log(`[ingest] Duplicate opportunity (already saved): "${article.title.slice(0, 60)}"`)
      await recordAnalyzed(article, tier)
      return 'archived'
    }
    console.error('[ingest] opportunity insert error:', error.message)
    return 'error'
  }

  await recordAnalyzed(article, tier)

  // A reason to write on every pool firm the article NAMES. The example firms
  // get none: the category join reaches them, computed, as before.
  const noReason = reasonBlock({ signal_type: reasonType, named_firm_count: namedFirms.length, thin })
  if (noReason) console.log(`[ingest] No firm reason (${noReason}): "${article.title.slice(0, 60)}"`)
  if (saved?.id && crmColumns.work_status !== 'rejected' && !noReason) {
    await saveSignalReasons(supabase, pool, saved.id, {
      names: namedFirms.map((f) => f.firm),
      reason: analysis.signal_event || analysis.title || article.title,
      project_name: analysis.event_name,
      project_city: analysis.city,
      source_url: resolvedUrl,
      key_date: keyDate.key_date,
      key_date_kind: keyDate.key_date_kind,
    })
  }
  console.log(`[ingest] Saved OPPORTUNITY ${tier === 'strong_opportunity' ? 'STRONG' : 'WATCHLIST'} [${cfg.label}]${engaged ? ` [engaged: ${engaged.company_name}]` : ''}: "${article.title.slice(0, 60)}"`)
  return tier === 'strong_opportunity' ? 'saved_strong' : 'saved_watchlist'
}

async function recordAnalyzed(article: RawArticleFromRSS, tier: DiscoverySignalTier): Promise<void> {
  const supabase = getSupabaseAdmin()
  const { error } = await supabase.from('analyzed_articles').insert({
    url: article.link,
    title: article.title,
    source: article.sourceName,
    published_at: article.pubDate ? safeIsoDate(article.pubDate) : null,
    signal_tier: tier,
  })
  if (error && error.code !== '23505') {
    console.warn('[ingest] analyzed_articles insert warning:', error.message)
  }
}

// ─── Raw-article tracking ──────────────────────────────────────────────────

type RawStoreResult =
  | { status: 'inserted' }
  | { status: 'duplicate' }
  | { status: 'retry'; attempts: number }
  | { status: 'error'; error: string }

async function storeRawArticle(article: RawArticleFromRSS, sourceFeedUrl: string, runId: string): Promise<RawStoreResult> {
  const supabase = getSupabaseAdmin()
  const normalizedUrl = normalizeArticleUrl(article.link)
  const publishedAt = article.pubDate ? safeIsoDate(article.pubDate) : null

  const { error } = await supabase.from('raw_articles').insert({
    url: article.link,
    normalized_url: normalizedUrl,
    title: article.title,
    source: article.sourceName,
    source_feed_url: sourceFeedUrl,
    published_at: publishedAt,
    raw_content: article.content.slice(0, 10_000),
    research_run_id: runId,
    status: 'new',
  })

  if (!error) return { status: 'inserted' }
  if (error.code === '23505') {
    // Already stored. Distinguish "fully handled" from "never successfully
    // analyzed": rows still 'new' (a previous run was killed mid-flight) or
    // 'failed' (transient analysis error) get reclaimed as candidates until
    // MAX_ANALYSIS_ATTEMPTS is exhausted.
    const { data: existing } = await supabase
      .from('raw_articles')
      .select('status, analysis_attempts')
      .eq('normalized_url', normalizedUrl)
      .maybeSingle()

    await supabase
      .from('raw_articles')
      .update({
        last_seen_at: new Date().toISOString(),
        research_run_id: runId,
      })
      .eq('normalized_url', normalizedUrl)

    const attempts = Number(existing?.analysis_attempts ?? 0)
    const reclaimable =
      existing &&
      (existing.status === 'new' || existing.status === 'failed') &&
      attempts < MAX_ANALYSIS_ATTEMPTS

    if (reclaimable) return { status: 'retry', attempts }
    return { status: 'duplicate' }
  }
  return { status: 'error', error: `raw_articles insert failed: ${error.message}` }
}

async function updateRawArticleAfterProcessing(
  url: string,
  result: ProcessResult,
  rawContent?: string,
  priorAttempts?: number,
): Promise<void> {
  const statusByResult: Record<ProcessResult, string> = {
    saved_strong:    'saved_discovery',
    saved_watchlist: 'saved_discovery',
    archived:        'archived',
    error:           'failed',
  }
  await updateRawArticleStatus(url, statusByResult[result], undefined, rawContent, priorAttempts)
}

async function updateRawArticleStatus(
  url: string,
  status: string,
  skipReason?: string,
  rawContent?: string,
  priorAttempts?: number,
): Promise<void> {
  const supabase = getSupabaseAdmin()
  const normalizedUrl = normalizeArticleUrl(url)
  const update: Record<string, string | number | null> = {
    status,
    skip_reason: skipReason ?? null,
    last_seen_at: new Date().toISOString(),
  }

  if (status === 'saved_discovery' || status === 'archived' || status === 'failed') {
    update.analyzed_at = new Date().toISOString()
    update.analysis_attempts = (priorAttempts ?? 0) + 1
  }
  if (rawContent) {
    update.raw_content = rawContent.slice(0, 10_000)
  }

  const { error } = await supabase
    .from('raw_articles')
    .update(update)
    .eq('normalized_url', normalizedUrl)

  if (error && error.code !== '42P01') {
    console.warn('[ingest] raw_articles update warning:', error.message)
  }
}

// ─── Run progress tracking ─────────────────────────────────────────────────

async function updateRunProgress(
  runId: string,
  progress: IngestProgress,
  currentStep: string,
  progressPercent: number,
): Promise<void> {
  const supabase = getSupabaseAdmin()
  const { error } = await supabase
    .from('ingestion_runs')
    .update({
      articles_found: progress.articles_found,
      raw_articles_new: progress.raw_articles_new,
      raw_articles_duplicate: progress.raw_articles_duplicate,
      articles_skipped_old: progress.articles_skipped_old,
      articles_skipped_irrelevant: progress.articles_skipped_irrelevant,
      articles_analyzed: progress.articles_analyzed,
      articles_new: progress.articles_new,
      errors: progress.errors,
      current_step: currentStep,
      progress_percent: Math.max(0, Math.min(99, progressPercent)),
    })
    .eq('id', runId)

  if (error && error.code !== '42703') {
    console.warn('[ingest] progress update warning:', error.message)
  }
}

// ─── Source fetching ───────────────────────────────────────────────────────

async function fetchSourceArticles(source: Source): Promise<SourceFetchResult> {
  try {
    const articles = await fetchRSSFeed(source.url, source.name)
    return { source, articles }
  } catch (err) {
    return {
      source,
      articles: [],
      error: `${source.name}: fetch failed — ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

// ─── Content enrichment (paywall-tolerant best effort) ─────────────────────

// `fetchUrl` is the resolved publisher URL — fetching the raw Google News
// redirect URL used to return Google's interstitial page as "content".
async function enrichArticleForAnalysis(
  article: RawArticleFromRSS,
  fetchUrl?: string,
): Promise<RawArticleFromRSS> {
  if (article.content.trim().length >= MIN_CONTENT_LENGTH_FOR_ANALYSIS) return article

  const enrichedContent = await fetchArticleText(fetchUrl ?? article.link)
  if (!enrichedContent || enrichedContent.length <= article.content.length) return article

  return { ...article, content: enrichedContent }
}

export async function fetchArticleText(url: string): Promise<string | null> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), ARTICLE_FETCH_TIMEOUT_MS)

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'OakiDiscoveries/1.0 (research reader)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
    })
    if (!response.ok) return null

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) return null

    const html = await response.text()
    return stripHtmlForAnalysis(html).slice(0, 8000)
  } catch {
    return null
  } finally {
    clearTimeout(timeoutId)
  }
}

function stripHtmlForAnalysis(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// ─── Helpers ───────────────────────────────────────────────────────────────

async function isAlreadyAnalyzed(url: string): Promise<boolean> {
  const supabase = getSupabaseAdmin()
  const [analyzed, discovery] = await Promise.all([
    supabase.from('analyzed_articles').select('id').eq('url', url).maybeSingle(),
    supabase.from('discoveries').select('id').eq('source_url', url).maybeSingle(),
  ])
  return !!(analyzed.data ?? discovery.data)
}

function normalizeArticleUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    for (const key of [...parsed.searchParams.keys()]) {
      if (
        key.toLowerCase().startsWith('utm_') ||
        ['fbclid', 'gclid', 'mc_cid', 'mc_eid'].includes(key.toLowerCase())
      ) {
        parsed.searchParams.delete(key)
      }
    }
    return parsed.toString()
  } catch {
    return url.trim()
  }
}

// Trim + dedup the analyzer's named firms (by name) before they are stored or
// used for scope. Order is preserved.
function cleanNamedFirms(firms: NamedFirm[] | null | undefined): NamedFirm[] {
  const seen = new Set<string>()
  const out: NamedFirm[] = []
  for (const f of firms ?? []) {
    const name = f.firm?.trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ firm: name, role: f.role, hq_city: (f.hq_city ?? '').trim(), hq_geo: f.hq_geo })
  }
  return out
}

// Insert a discovery row. `named_firms` (2026-11-26) and `address_key`
// (2026-12-01) arrived with migrations; if one is not applied yet PostgREST
// rejects the unknown column, so retry once without it rather than lose the
// discovery (the decisions were already made in code — only the stored detail
// is dropped).
async function insertDiscovery(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  row: Record<string, unknown>,
) {
  const first = await supabase.from('discoveries').insert(row).select('id').single()
  const missing =
    first.error && (first.error.code === 'PGRST204' || first.error.code === '42703')
      ? /named_firms|address_key/.exec(first.error.message)?.[0]
      : undefined
  if (!missing) return first
  console.warn(`[ingest] discoveries.${missing} missing — apply the latest files in supabase/migrations/. Inserting without it.`)
  const rest = { ...row }
  delete rest[missing]
  return supabase.from('discoveries').insert(rest).select('id').single()
}

// Store the signal as a reason to write on each pool firm it names. Additive:
// a failure is logged and never fails the discovery that was just saved.
async function saveSignalReasons(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  pool: PoolFirmRef[],
  discoveryId: string,
  input: {
    names: (string | null | undefined)[]
    reason: string
    project_name?: string | null
    project_city?: string | null
    source_url?: string | null
    key_date?: string | null
    key_date_kind?: string | null
    focusGeoOnly?: boolean
  },
): Promise<void> {
  if (pool.length === 0) return
  try {
    const { names, focusGeoOnly, ...rest } = input
    const r = await insertSignalReasons(supabase, pool, names, { ...rest, discovery_id: discoveryId, created_by: 'ingest' }, { focusGeoOnly })
    if (r.firms.length) console.log(`[ingest] Lands on: ${r.firms.map((f) => f.name).join(', ')}`)
    for (const e of r.errors) console.warn(`[ingest] firm reason warning: ${e}`)
  } catch (err) {
    console.warn(`[ingest] firm reasons skipped: ${err instanceof Error ? err.message : err}`)
  }
}

function safeIsoDate(pubDate: string): string | null {
  const date = new Date(pubDate)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function isOlderThan(pubDate: string | null, cutoff: Date): boolean {
  if (!pubDate) return false
  const date = new Date(pubDate)
  return !Number.isNaN(date.getTime()) && date < cutoff
}

const RELEVANCE_KEYWORDS = [
  'adaptive reuse', 'airport', 'architecture', 'architect', 'brownfield',
  'building', 'capital improvement', 'commercial real estate', 'construction',
  'cultural district', 'developer', 'development', 'downtown', 'hotel',
  'housing', 'infrastructure', 'interior design', 'investment', 'land use',
  'master plan', 'mixed-use', 'mixed use', 'office tower', 'planning approval',
  'project', 'property', 'public realm', 'real estate', 'redevelopment',
  'renovation', 'residential', 'resort', 'rezoning', 'rfp', 'tender',
  'transit', 'urban', 'urbanism', 'zoning',
  // Opportunity-signal lanes — demand-creating events the launch keyword set
  // would otherwise pre-drop (museums, lounges, competitions, flagships, …).
  'lounge', 'terminal', 'museum', 'gallery', 'library', 'university', 'civic',
  'cultural', 'competition', 'flagship', 'experience center', 'branded residences',
  'exhibition', 'performing arts', 'hospitality',
  'aeroport', 'amenagement', 'chantier', 'developpement', 'immobilier',
  'logement', 'urbanisme',
]

function looksRelevantEnough(article: RawArticleFromRSS): boolean {
  const haystack = `${article.title} ${article.content}`.toLowerCase()
  return RELEVANCE_KEYWORDS.some((keyword) => haystack.includes(keyword))
}


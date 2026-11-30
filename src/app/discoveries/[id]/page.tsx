import Link from 'next/link'
import { notFound } from 'next/navigation'
import { format } from 'date-fns'
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import DiscoveryScoreBadge from '@/components/discoveries/DiscoveryScoreBadge'
import FitTierBadge from '@/components/discoveries/FitTierBadge'
import StatusUpdater from '@/components/discoveries/StatusUpdater'
import GenerateOutreach from '@/components/discoveries/GenerateOutreach'
import LandsOn from '@/components/discoveries/LandsOn'
import { loadLandsOn } from '@/lib/firm-pool/reasons'
import { IconArrowLeft, IconExternalLink, IconCheck } from '@/components/ui/icons'
import { isGoogleNewsUrl, resolveGoogleNewsUrl } from '@/lib/discoveries/googleNewsResolver'
import { extractDiscoveryEntities, matchEntitiesToRoster, type RosterMatch } from '@/lib/discoveries/roster-match'
import type { Discovery, DiscoverySector } from '@/lib/types'

export const dynamic = 'force-dynamic'

const SECTOR_LABELS: Record<DiscoverySector, string> = {
  hospitality: 'Hospitality',
  aviation_hospitality: 'Aviation / Lounges',
  luxury_residential: 'Luxury Residential',
  mixed_use: 'Mixed-Use',
  airports: 'Airport infra',
  office: 'Office',
  transport: 'Transport',
  cultural: 'Cultural / Civic',
  retail: 'Retail',
  other: 'Other',
}

const CLIENT_TYPE_LABELS: Record<string, string> = {
  architecture_firm:     'Architecture Firm',
  real_estate_developer: 'Developer',
  interior_designer:     'Interior Designer',
  urban_planner:         'Urban Planner',
}

const OPPORTUNITY_TYPE_LABELS: Record<string, string> = {
  service: 'Service',
  tender:  'Tender / RFP',
  trend:   'Strategic Trend',
}

const TENURE_LABELS: Record<string, string> = {
  for_sale:       'For-sale',
  rental:         'Rental',
  owner_occupied: 'Owner-occupied',
  mixed:          'Mixed-use',
  unknown:        'Unknown',
}

const STAGE_LABELS: Record<string, string> = {
  pre_entitlement:    'Pre-entitlement',
  entitled_no_design: 'Entitled, no design',
  design_in_hand:     'Design in hand',
  sales_launch:       'Sales launch',
  under_construction: 'Under construction',
  built_stabilized:   'Built / stabilized',
  financing_only:     'Financing only',
}

const SECTOR_FIT_LABELS: Record<string, string> = { high: 'High', medium: 'Medium', low: 'Low' }

const VIZ_BUYER_LABELS: Record<string, string> = {
  developer_marketing: 'Developer marketing',
  developer_principal: 'Developer principal',
  architect:           'Architect',
  broker:              'Broker',
  none_identified:     'None identified',
}

const SCALE_LABELS: Record<string, string> = {
  above:   'Above floor',
  near:    'Near floor',
  below:   'Below floor',
  unknown: 'Unknown',
}

export default async function DiscoveryDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params

  // Gracefully handle the pre-provisioning case
  if (!isSupabaseAdminConfigured()) {
    return (
      <div style={{ padding: '28px 32px', maxWidth: 720 }}>
        <Link href="/discoveries" style={{ fontSize: 12, color: 'var(--text-faint)', display: 'block', marginBottom: 16 }}>
          ← Discoveries
        </Link>
        <div style={{
          padding: 20,
          background: 'var(--accent-dim)',
          border: '1px solid rgba(200,169,110,0.3)',
          borderRadius: 'var(--r-md)',
        }}>
          <div style={{ color: 'var(--accent)', fontWeight: 600, marginBottom: 6 }}>Supabase not provisioned.</div>
          <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.6 }}>
            Discovery detail pages need Supabase. Set the env vars and run <code>supabase/schema.sql</code>, then return here.
          </div>
        </div>
      </div>
    )
  }

  const { data, error } = await getSupabaseAdmin()
    .from('discoveries')
    .select('*')
    .eq('id', id)
    .single()

  if (error || !data) notFound()
  const d = data as Discovery & { promoted_to_opportunity_id?: string | null }
  const isOpp = d.discovery_kind === 'opportunity_signal'
  const targetFirms = d.suggested_target_firms ?? []

  // Self-heal Google News redirect URLs left over from older ingest runs.
  // Jina Reader returns HTTP 451 on news.google.com URLs, so the find-firms
  // flow dead-ends without this. We resolve once on first view, persist back,
  // and every subsequent view uses the cached publisher URL. Failures are
  // silent — the find-firms UI will surface them clearly if Jina later fails.
  if (isGoogleNewsUrl(d.source_url)) {
    try {
      const resolved = await resolveGoogleNewsUrl(d.source_url)
      if (resolved !== d.source_url) {
        const { error: updateErr } = await getSupabaseAdmin()
          .from('discoveries')
          .update({ source_url: resolved })
          .eq('id', d.id)
        // Unique-constraint violation = another discovery already has this
        // resolved URL (same article surfaced via two GNews queries). Use the
        // resolved URL in-memory for this render anyway so find-firms works.
        if (updateErr && updateErr.code !== '23505') {
          console.warn(`[discovery/${d.id}] persist resolved URL failed: ${updateErr.message}`)
        }
        d.source_url = resolved
      }
    } catch (err) {
      console.warn(`[discovery/${d.id}] Google News resolve failed: ${err instanceof Error ? err.message : err}`)
    }
  }

  // Roster matches: do any of the relevant firms already exist as Companies
  // with contacts? For launch rows the relevant entities are the project actors
  // (developer/architect/main_actors); for opportunity signals they are the
  // suggested TARGET FIRMS (the prospects). Failure here must not break the page.
  const rosterEntities = isOpp
    ? targetFirms.map((f) => f.firm).filter(Boolean)
    : extractDiscoveryEntities(d)
  let rosterMatches: RosterMatch[] = []
  try {
    rosterMatches = await matchEntitiesToRoster(rosterEntities)
  } catch (err) {
    console.warn(`[discovery/${d.id}] roster match failed: ${err instanceof Error ? err.message : err}`)
  }

  // The pool firms holding a reason created from this discovery.
  const landsOn = (await loadLandsOn(getSupabaseAdmin(), [d.id], { withTouches: true })).get(d.id) ?? []

  const location = [d.city, d.country].filter(Boolean).join(', ')
  const pubDate = d.date_published ? format(new Date(d.date_published), 'dd MMM yyyy') : null

  return (
    <div style={{ padding: '28px 32px', maxWidth: 1120, display: 'flex', flexDirection: 'column', gap: 18 }}>
      <Link href="/discoveries" style={{
        display: 'flex', alignItems: 'center', gap: 6,
        fontSize: 12, color: 'var(--text-faint)',
        textDecoration: 'none', alignSelf: 'flex-start',
      }}>
        <IconArrowLeft size={12} /> Discoveries
      </Link>

      {/* Hero */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <DiscoveryScoreBadge score={d.discovery_score} size="lg" />
          <h1 style={{ flex: 1, fontSize: 22, fontWeight: 600, lineHeight: 1.3, margin: 0 }}>
            {d.title}
          </h1>
        </div>

        {/* Source meta */}
        <div style={{
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10,
          fontSize: 12, color: 'var(--text-muted)',
          paddingLeft: 52,
        }}>
          <a
            href={d.source_url}
            target="_blank"
            rel="noopener noreferrer"
            style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--text-muted)' }}
          >
            {d.source}
            <IconExternalLink size={11} style={{ opacity: 0.5 }} />
          </a>
          {pubDate && <span>{pubDate}</span>}
          {location && <span>{location}</span>}
          {d.region && d.region !== d.city && <span style={{ color: 'var(--text-faint)' }}>{d.region}</span>}
        </div>

        {/* Classification badges */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, paddingLeft: 52 }}>
          {isOpp && d.beneficiary_segment && <Tag tone="blue">{d.beneficiary_segment}</Tag>}
          {d.sector && <Tag>{SECTOR_LABELS[d.sector as DiscoverySector] ?? d.sector}</Tag>}
          {(d.opportunity_type ?? []).map((t) => (
            <Tag key={t} tone="blue">{OPPORTUNITY_TYPE_LABELS[t] ?? t}</Tag>
          ))}
          {(d.target_client_types ?? []).map((ct) => (
            <Tag key={ct}>{CLIENT_TYPE_LABELS[ct] ?? ct}</Tag>
          ))}
        </div>
      </div>

      {/* Opportunity Signal — the upstream event, the angle, and the targets */}
      {isOpp && (
        <Section title="Opportunity signal">
          <div style={{
            padding: 16,
            border: '1px solid var(--border)',
            borderRadius: 'var(--r-md)',
            background: 'var(--surface)',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}>
            {d.signal_event && (
              <div style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.6 }}>
                <span style={{ color: 'var(--text-faint)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.1em' }}>Event&nbsp;</span>
                {d.signal_event}
              </div>
            )}
            {d.source_org && (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Buyer: <strong>{d.source_org}</strong> — the reason to reach out, never the target. Reach the CATEGORY of firms that could win the work.
              </div>
            )}
            {d.program_scope && (
              <div style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.6 }}>
                <span style={{ color: 'var(--text-faint)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.1em' }}>Program scope&nbsp;</span>
                {d.program_scope}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {typeof d.future_work_test === 'boolean' && (
                <span
                  title={d.future_work_reason ?? undefined}
                  style={{
                    fontSize: 11, fontWeight: 600,
                    color: d.future_work_test ? 'var(--green)' : 'var(--text-faint)',
                    background: d.future_work_test ? 'var(--green-dim)' : 'var(--surface-2)',
                    border: `1px solid ${d.future_work_test ? 'rgba(76,175,134,0.3)' : 'var(--border)'}`,
                    borderRadius: 'var(--r-xs)', padding: '2px 8px',
                  }}
                >
                  {d.future_work_test ? '✓ Future-work test' : '✗ Future-work test'}
                </span>
              )}
              {d.briefs_status && <Tag>Briefs {d.briefs_status.replace(/_/g, ' ')}</Tag>}
              {(d.work_categories ?? []).map((c) => (
                <Tag key={c} tone="blue">{c.replace(/_/g, ' ')}</Tag>
              ))}
            </div>
            {d.future_work_reason && (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>{d.future_work_reason}</div>
            )}
            {d.outreach_angle && (
              <div style={{
                background: 'var(--accent-dim)',
                border: '1px solid rgba(200,169,110,0.25)',
                borderRadius: 'var(--r-md)',
                padding: '12px 16px',
                fontSize: 13,
                color: 'var(--text)',
                lineHeight: 1.6,
                fontStyle: 'italic',
              }}>
                “{d.outreach_angle}”
              </div>
            )}
            {targetFirms.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <span style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.12em', color: 'var(--text-faint)' }} title="Illustrative examples of firms in the target category — the value lane broadcasts to the whole matched category via the firm pool, not to one named firm">
                  Example firms · category
                </span>
                {targetFirms.map((f, i) => (
                  <div key={`${f.firm}-${i}`} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <div style={{ fontSize: 13, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <strong>{f.firm}</strong>
                      {f.in_crm && <span style={{ fontSize: 10, color: 'var(--blue)' }}>◆ in CRM</span>}
                      {f.geography && <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>· {f.geography}</span>}
                    </div>
                    {f.why_fit && <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>{f.why_fit}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </Section>
      )}

      {/* Firms finder — hands off to the import/prospecting page (same proven
          pipeline as the standalone Import flow). The page reads ?url=,
          ?discoveryId=, and (opp mode) ?segment= from the query string,
          auto-runs the analysis, and shows a "Promote N to Opportunity" button
          that posts back to /api/discoveries/[id]/promote-firms so the
          resulting Opportunities get attached to this Discovery. */}
      <Section title={isOpp ? 'Target firms — promote to Opportunity' : 'Firms — promote to Opportunity'}>
        <FindFirmsLink
          discoveryId={d.id}
          sourceUrl={d.source_url}
          segment={isOpp ? d.beneficiary_segment ?? null : null}
          alreadyPromotedOpportunityId={d.promoted_to_opportunity_id}
        />
      </Section>

      {/* Two-column body */}
      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 18 }}>
        {/* Left — analysis */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {d.why_it_matters && (
            <Section title="Why it matters">
              <p style={bodyText}>{d.why_it_matters}</p>
            </Section>
          )}

          {d.brief_summary && (
            <Section title="Summary">
              <p style={{ ...bodyText, color: 'var(--text-muted)' }}>{d.brief_summary}</p>
            </Section>
          )}

          <Section title="Deep analysis">
            {d.deep_analysis ? (
              <div style={{ ...bodyText, color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>
                {d.deep_analysis}
              </div>
            ) : (
              <p style={{ fontSize: 13, color: 'var(--text-faint)', fontStyle: 'italic' }}>
                Not available for this article.
              </p>
            )}
          </Section>

          {d.suggested_action && (
            <Section title="Suggested action">
              <div style={{
                background: 'var(--accent-dim)',
                border: '1px solid rgba(200,169,110,0.25)',
                borderRadius: 'var(--r-md)',
                padding: '12px 16px',
              }}>
                <p style={{ ...bodyText, color: 'var(--text)', margin: 0 }}>{d.suggested_action}</p>
              </div>
            </Section>
          )}

          {d.tags && d.tags.length > 0 && (
            <Section title="Tags">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {d.tags.map((tag) => (
                  <span key={tag} style={{
                    fontSize: 11,
                    padding: '2px 8px',
                    borderRadius: 'var(--r-xs)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-faint)',
                  }}>
                    {tag}
                  </span>
                ))}
              </div>
            </Section>
          )}

          <GenerateOutreach discoveryId={d.id} />
        </div>

        {/* Right — metadata */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* The pool firms this discovery gives a reason to write to */}
          {landsOn.length > 0 && (
            <Panel title="Cae sobre">
              <LandsOn firms={landsOn} detailed />
            </Panel>
          )}

          {/* Roster matches — suggested attachments */}
          {rosterMatches.length > 0 && (
            <Panel title="In your roster">
              {rosterMatches.map((m) => (
                <div key={m.company_id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ fontSize: 12, color: 'var(--text)' }}>
                    Mentions <strong>{m.entity}</strong> — {m.contact_count > 0
                      ? `${m.contact_count} contact${m.contact_count === 1 ? '' : 's'} at ${m.company_name}`
                      : `${m.company_name} is in your Companies (no contacts yet)`}
                  </div>
                  {m.leads.slice(0, 4).map((l) => (
                    <Link
                      key={l.lead_id}
                      href={`/leads/${l.lead_id}`}
                      style={{ fontSize: 12, color: 'var(--accent)', textDecoration: 'none' }}
                    >
                      → {l.full_name}{l.title ? ` · ${l.title}` : ''}
                    </Link>
                  ))}
                </div>
              ))}
              <p style={{ fontSize: 11, color: 'var(--text-faint)', margin: 0, lineHeight: 1.5 }}>
                Verify who is actually buying/building before attaching — promote to the entity of record.
              </p>
            </Panel>
          )}

          {/* Opportunity score (opp mode) — the upstream-demand ranking axis */}
          {isOpp && d.fit_tier && (
            <Panel title="Opportunity">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <FitTierBadge tier={d.fit_tier} score={d.opportunity_score} scoreLabel="Opportunity" size="md" />
              </div>
              {d.fit_reason && (
                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0, lineHeight: 1.5 }}>
                  {d.fit_reason}
                </p>
              )}
              <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, marginTop: 2, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {d.opportunity_score != null && <MetaRow label="Opportunity score" value={String(d.opportunity_score)} />}
                {d.beneficiary_segment && <MetaRow label="Segment" value={d.beneficiary_segment} />}
                {d.urgency_score != null && <MetaRow label="Urgency" value={String(d.urgency_score)} />}
                {d.confidence_score != null && <MetaRow label="Confidence" value={String(d.confidence_score)} />}
              </div>
            </Panel>
          )}

          {/* ICP fit — the second axis: can oaki sell into this deal? (launch) */}
          {!isOpp && d.fit_tier && (
            <Panel title="ICP fit">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <FitTierBadge tier={d.fit_tier} score={d.icp_fit_score} size="md" />
                {d.partner_radar && <Tag>Partner radar</Tag>}
              </div>
              {d.fit_reason && (
                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0, lineHeight: 1.5 }}>
                  {d.fit_reason}
                </p>
              )}
              <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, marginTop: 2, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {d.tenure            && <MetaRow label="Tenure"       value={TENURE_LABELS[d.tenure] ?? d.tenure} />}
                {d.project_stage     && <MetaRow label="Stage"        value={STAGE_LABELS[d.project_stage] ?? d.project_stage} />}
                {d.sector_fit        && <MetaRow label="Sector fit"   value={SECTOR_FIT_LABELS[d.sector_fit] ?? d.sector_fit} />}
                {d.viz_buyer_role    && <MetaRow label="Viz buyer"    value={VIZ_BUYER_LABELS[d.viz_buyer_role] ?? d.viz_buyer_role} />}
                {d.viz_buyer_entity  && <MetaRow label="Buyer entity" value={d.viz_buyer_entity} />}
                {d.est_scale_vs_floor && <MetaRow label="Scale"       value={SCALE_LABELS[d.est_scale_vs_floor] ?? d.est_scale_vs_floor} />}
                {d.incumbent_viz     && <MetaRow label="Incumbent"    value={d.incumbent_viz} />}
              </div>
            </Panel>
          )}

          {/* Score breakdown (launch mode only — opp rows have no sub-scores) */}
          {!isOpp && (
          <Panel title="Score breakdown">
            <ScoreBar label="Opportunity Clarity" value={d.score_opportunity_clarity} weight={35} />
            <ScoreBar label="Investment Size"     value={d.score_investment_size}     weight={20} />
            <ScoreBar label="Timing"              value={d.score_timing}              weight={15} />
            <ScoreBar label="Key Actors"          value={d.score_actors}              weight={10} />
            <ScoreBar label="Sector Growth"       value={d.score_sector_growth}       weight={10} />
            <ScoreBar label="Region Strategic"    value={d.score_region_strategic}    weight={10} />
            <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, marginTop: 4, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <MetaRow label="Urgency"    value={d.urgency_score    != null ? String(d.urgency_score)    : '—'} />
              <MetaRow label="Confidence" value={d.confidence_score != null ? String(d.confidence_score) : '—'} />
            </div>
          </Panel>
          )}

          {/* Project details */}
          {(d.investment_size || d.timeline || d.project_type || d.developer || d.architect || d.government_body) && (
            <Panel title="Project details">
              {d.investment_size && <MetaRow label="Investment" value={d.investment_size} />}
              {d.timeline        && <MetaRow label="Timeline"   value={d.timeline} />}
              {d.project_type    && <MetaRow label="Type"       value={d.project_type} />}
              {d.developer       && <MetaRow label="Developer"  value={d.developer} />}
              {d.architect       && <MetaRow label="Architect"  value={d.architect} />}
              {d.government_body && <MetaRow label="Government" value={d.government_body} />}
            </Panel>
          )}

          {/* Key actors */}
          {d.main_actors && d.main_actors.length > 0 && (
            <Panel title="Key actors">
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {d.main_actors.map((actor) => (
                  <li key={actor} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)' }}>
                    <span style={{ color: 'var(--text-faint)' }}>—</span>
                    {actor}
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <StatusUpdater discoveryId={d.id} currentStatus={d.status} />
        </div>
      </div>
    </div>
  )
}

const bodyText: React.CSSProperties = {
  fontSize: 13,
  lineHeight: 1.7,
  color: 'var(--text)',
  margin: 0,
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <h2 style={{
        fontSize: 10,
        fontWeight: 600,
        textTransform: 'uppercase',
        letterSpacing: '0.12em',
        color: 'var(--text-faint)',
        margin: 0,
      }}>
        {title}
      </h2>
      {children}
    </div>
  )
}

// Hands off to /import/prospecting with the article URL pre-filled. That page
// auto-runs the pipeline and (because ?discoveryId is present) shows a
// Promote-to-Opportunity action that attaches the resulting Opportunities back
// to this Discovery. Keeping this as a server component (plain Link, no client
// JS) since the actual interactive work lives on the destination page.
function FindFirmsLink({
  discoveryId,
  sourceUrl,
  segment,
  alreadyPromotedOpportunityId,
}: {
  discoveryId: string
  sourceUrl: string
  segment?: string | null
  alreadyPromotedOpportunityId?: string | null
}) {
  const href = `/import/prospecting?url=${encodeURIComponent(sourceUrl)}&discoveryId=${encodeURIComponent(discoveryId)}${segment ? `&segment=${encodeURIComponent(segment)}` : ''}`
  return (
    <div style={{
      padding: 16,
      border: '1px solid var(--border)',
      borderRadius: 'var(--r-md)',
      background: 'var(--surface)',
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
    }}>
      {alreadyPromotedOpportunityId && (
        <div style={{ fontSize: 12, color: 'var(--green)', display: 'flex', alignItems: 'center', gap: 6 }}>
          <IconCheck size={12} /> Already promoted from this Discovery. You can find more firms to attach.
        </div>
      )}
      <Link
        href={href}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
          padding: '10px 18px',
          borderRadius: 'var(--r-sm)',
          border: '1px solid var(--accent)',
          background: 'var(--accent)',
          color: '#000',
          fontSize: 13,
          fontWeight: 600,
          textDecoration: 'none',
          alignSelf: 'flex-start',
        }}
      >
        Find candidate firms →
      </Link>
      <p style={{ fontSize: 11, color: 'var(--text-faint)', margin: 0, lineHeight: 1.6 }}>
        Opens the Prospecting flow with this article&apos;s URL pre-loaded. Runs Jina → Claude → Tavily →
        Claude (≈30–60 s). Pick the keepers and click &ldquo;Promote to Opportunity&rdquo; — each becomes a
        Company in your Sheet plus a Company-level Opportunity attached to this Discovery. Apollo
        imports of contacts at those companies will auto-attach.
      </p>
    </div>
  )
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{
      border: '1px solid var(--border)',
      borderRadius: 'var(--r-md)',
      background: 'var(--surface)',
      overflow: 'hidden',
    }}>
      <div style={{
        padding: '10px 14px',
        borderBottom: '1px solid var(--border-subtle)',
        background: 'var(--surface-2)',
      }}>
        <h3 style={{
          fontSize: 10,
          fontWeight: 600,
          textTransform: 'uppercase',
          letterSpacing: '0.1em',
          color: 'var(--text-faint)',
          margin: 0,
        }}>
          {title}
        </h3>
      </div>
      <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {children}
      </div>
    </div>
  )
}

function Tag({ children, tone = 'default' }: { children: React.ReactNode; tone?: 'default' | 'blue' }) {
  const styles = {
    default: { color: 'var(--text-muted)', background: 'transparent', border: '1px solid var(--border)' },
    blue:    { color: 'var(--blue)', background: 'var(--blue-dim)', border: '1px solid rgba(92,142,212,0.2)' },
  }
  return (
    <span style={{
      fontSize: 11,
      padding: '2px 8px',
      borderRadius: 'var(--r-xs)',
      ...styles[tone],
    }}>
      {children}
    </span>
  )
}

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
      <span style={{ color: 'var(--text-faint)', flexShrink: 0 }}>{label}</span>
      <span style={{
        color: 'var(--text)',
        textAlign: 'right',
        fontFamily: 'SF Mono, ui-monospace, monospace',
        fontVariantNumeric: 'tabular-nums',
      }}>
        {value}
      </span>
    </div>
  )
}

function ScoreBar({ label, value, weight }: { label: string; value: number | null; weight: number }) {
  const pct = value ?? 0
  const color =
    pct >= 70 ? 'var(--green)' :
    pct >= 50 ? 'var(--yellow)' :
                'var(--red)'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }}>
        <span style={{ color: 'var(--text-muted)' }}>
          {label}
          <span style={{ color: 'var(--text-faint)', marginLeft: 6 }}>({weight}%)</span>
        </span>
        <span style={{
          fontFamily: 'SF Mono, ui-monospace, monospace',
          fontVariantNumeric: 'tabular-nums',
          color: 'var(--text)',
        }}>
          {value ?? '—'}
        </span>
      </div>
      <div style={{ height: 3, background: 'var(--surface-2)', borderRadius: 999, overflow: 'hidden' }}>
        <div style={{
          height: '100%',
          width: `${pct}%`,
          background: color,
          transition: 'width 0.25s ease',
        }} />
      </div>
    </div>
  )
}

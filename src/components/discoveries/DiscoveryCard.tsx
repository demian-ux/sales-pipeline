'use client'

import { useState } from 'react'
import Link from 'next/link'
import { format } from 'date-fns'
import { ScoreBlock, StatusBadge, Pill } from '@/components/ui/primitives'
import { Icon } from '@/components/ui/icons'
import { discoveryTier, TIER_META } from '@/lib/discoveries/tiers'
import FitTierBadge from '@/components/discoveries/FitTierBadge'
import LandsOn from './LandsOn'
import { SIGNAL_TYPE_LABELS } from '@/lib/discoveries/signal-type'
import type { Discovery, DiscoverySector } from '@/lib/types'

interface DiscoveryCardProps {
  discovery: Discovery
  // Triage wiring (optional — the card renders read-only without it)
  selected?: boolean
  onToggleSelect?: () => void
  onStatusChange?: (id: string, status: 'saved' | 'archived' | 'active') => Promise<void> | void
  // Bench wiring (2026-07-28): hold / edit re-arm date + reason / release.
  // Sends a PATCH-shaped partial; optional — the card renders without it.
  onWorkChange?: (id: string, patch: { work_status?: string; work_reason?: string | null; re_arm_at?: string | null }) => Promise<void> | void
  // On-demand excavation: resolve the actual developer/designer-of-record.
  // Optional — the card renders without the Resolve affordance when absent.
  onExcavate?: (id: string) => Promise<void> | void
  isNew?: boolean
}

// Work-status chips for worked material surfaced on the board (held/rejected/
// drafted). already_engaged has its own "Existing account" badge below.
const WORK_STATUS_META: Record<string, { label: string; fg: string; bg: string; border: string }> = {
  held:     { label: '❙❙ Held',    fg: 'var(--accent)',     bg: 'var(--accent-dim)', border: 'rgba(200,169,110,0.3)' },
  rejected: { label: '✕ Rejected', fg: 'var(--red)',        bg: 'transparent',       border: 'var(--border)' },
  drafted:  { label: '✎ Drafted',  fg: 'var(--green)',      bg: 'var(--green-dim)',  border: 'rgba(76,175,134,0.3)' },
  // Reviewed and kept for a future hook — on the board, but not new (2026-07-14).
  benched:  { label: '◷ Benched',  fg: 'var(--ink-3)',      bg: 'transparent',       border: 'var(--border)' },
}

// A held row whose re-arm date has arrived is back on the board — say so, loudly
// enough that it doesn't read as an ordinary hold nobody needs to look at.
const REARMED_META = { label: '↻ Re-armed', fg: 'var(--accent)', bg: 'var(--accent-dim)', border: 'rgba(200,169,110,0.45)' }

const PRINCIPAL_ROLE_LABELS: Record<string, string> = {
  developer: 'Developer',
  designer:  'Designer',
  operator:  'Operator',
}

const SECTOR_LABELS: Record<DiscoverySector, string> = {
  hospitality:          'Hospitality',
  aviation_hospitality: 'Aviation / Lounges',
  luxury_residential:   'Luxury Residential',
  mixed_use:            'Mixed-Use',
  airports:             'Airport infra',
  office:               'Office',
  transport:            'Transport',
  cultural:             'Cultural / Civic',
  retail:               'Retail',
  other:                'Other',
}

const OPPORTUNITY_TYPE_LABELS: Record<string, string> = {
  service: 'Service',
  tender:  'Tender / RFP',
  trend:   'Strategic Trend',
}

// Shown on the card only for an actionable buyer (a real person/role to reach);
// 'none_identified' is left to the why-line so the card stays uncluttered.
const VIZ_BUYER_LABELS: Record<string, string> = {
  developer_marketing: 'Dev marketing',
  developer_principal: 'Principal',
  architect:           'Architect',
  broker:              'Broker',
}

// Upstream-signal labels (2026-07-10).
const BRIEFS_STATUS_LABELS: Record<string, string> = {
  unawarded:         'Briefs open',
  partially_awarded: 'Partly awarded',
  awarded:           'Awarded',
}

const WORK_CATEGORY_LABELS: Record<string, string> = {
  development:        'Development',
  architecture:       'Architecture',
  interior_design:    'Interior',
  hospitality_design: 'Hospitality',
  landscape:          'Landscape',
  experiential:       'Experiential',
}

const KEY_DATE_KIND_LABELS: Record<string, string> = {
  hearing: 'hearing', approval: 'decision', bid_due: 'bids due', presentation: 'presentation',
  sales_launch: 'sales launch', opening: 'opening', delivery: 'delivery', other: 'key date',
}

// "14 Jan 2027 · hearing · 45 days left". Days are whole calendar days (UTC).
function keyDateChip(iso: string, kind?: string | null): { label: string; days: number; past: boolean } {
  const [y, m, day] = iso.slice(0, 10).split('-').map(Number)
  const now = new Date()
  const days = Math.round((Date.UTC(y, m - 1, day) - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) / 86_400_000)
  const date = new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  const left = days < 0 ? `${-days}d ago` : days === 0 ? 'today' : days === 1 ? '1 day left' : `${days} days left`
  return { label: `${date} · ${KEY_DATE_KIND_LABELS[kind ?? 'other'] ?? 'key date'} · ${left}`, days, past: days < 0 }
}

export default function DiscoveryCard({
  discovery: d,
  selected,
  onToggleSelect,
  onStatusChange,
  onWorkChange,
  onExcavate,
  isNew,
}: DiscoveryCardProps) {
  const [busy, setBusy] = useState<string | null>(null)
  const [holdOpen, setHoldOpen] = useState(false)
  const [holdDate, setHoldDate] = useState(d.re_arm_at ?? '')
  const [holdReason, setHoldReason] = useState(d.work_reason ?? '')
  const tier = TIER_META[discoveryTier(d.discovery_score, d.signal_tier)]

  const isOpp = d.discovery_kind === 'opportunity_signal'
  const keyDate = d.key_date ? keyDateChip(d.key_date, d.key_date_kind) : null
  const targetFirms = d.suggested_target_firms ?? []
  const principal = d.verified_principal ?? null
  const reArmed =
    d.work_status === 'held' && !!d.re_arm_at && d.re_arm_at <= new Date().toISOString().slice(0, 10)
  const workBadge = reArmed
    ? REARMED_META
    : d.work_status
      ? WORK_STATUS_META[d.work_status]
      : undefined
  // Excavation is worth offering only on cards without a resolved principal yet
  // and above the weak floor (don't spend calls on disqualified/weak rows).
  const worthExcavating = !principal && d.fit_tier !== 'disqualified' && d.fit_tier !== 'weak'
  // On-demand firm-search for opp cards: hands off to the same prospecting flow
  // as launch cards, but seeds it with the beneficiary segment so the search
  // targets "the firms who'd win this", not the source org.
  const findFirmsHref = `/import/prospecting?url=${encodeURIComponent(d.source_url)}&discoveryId=${encodeURIComponent(d.id)}${d.beneficiary_segment ? `&segment=${encodeURIComponent(d.beneficiary_segment)}` : ''}`

  const rawDate = d.date_published || d.created_at
  let added: string | null = null
  if (rawDate) {
    const dt = new Date(rawDate)
    if (!Number.isNaN(dt.getTime())) added = format(dt, 'MMM d')
  }

  const types = (d.opportunity_type ?? [])
    .map((t) => OPPORTUNITY_TYPE_LABELS[t] ?? t)
    .join(' · ')

  async function setStatus(status: 'saved' | 'archived' | 'active') {
    if (!onStatusChange || busy) return
    setBusy(status)
    try {
      await onStatusChange(d.id, status)
    } finally {
      setBusy(null)
    }
  }

  const isHeld = d.work_status === 'held'

  async function saveHold() {
    if (!onWorkChange || busy) return
    setBusy('hold')
    try {
      await onWorkChange(d.id, {
        work_status: 'held',
        work_reason: holdReason.trim() || null,
        re_arm_at: holdDate || null,
      })
      setHoldOpen(false)
    } finally {
      setBusy(null)
    }
  }

  // Release = explicit re-arm now: back to unworked, date cleared.
  async function releaseHold() {
    if (!onWorkChange || busy) return
    setBusy('hold')
    try {
      await onWorkChange(d.id, { work_status: 'unworked', re_arm_at: null })
      setHoldOpen(false)
    } finally {
      setBusy(null)
    }
  }

  async function excavate() {
    if (!onExcavate || busy) return
    setBusy('excavate')
    try {
      await onExcavate(d.id)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      className="card card-hover"
      style={{
        padding: 20,
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        borderColor: selected ? 'var(--accent)' : undefined,
        opacity: d.status === 'archived' ? 0.55 : 1,
      }}
    >
      {/* Header — select + title + source / score */}
      <div className="between" style={{ alignItems: 'flex-start' }}>
        <div className="row" style={{ gap: 10, alignItems: 'flex-start', minWidth: 0, flex: 1 }}>
          {onToggleSelect && (
            <input
              type="checkbox"
              checked={!!selected}
              onChange={onToggleSelect}
              aria-label="Select discovery"
              style={{ marginTop: 3, accentColor: 'var(--accent)', cursor: 'pointer', flexShrink: 0 }}
            />
          )}
          <div className="col" style={{ gap: 4, minWidth: 0, flex: 1 }}>
            <Link
              href={`/discoveries/${d.id}`}
              className="ink"
              style={{
                fontSize: 14,
                fontWeight: 500,
                letterSpacing: '-0.012em',
                lineHeight: 1.35,
                textWrap: 'pretty',
              }}
            >
              {d.title}
            </Link>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap', marginTop: 6 }}>
              {isNew && (
                <span className="micro" style={{ color: 'var(--accent)' }}>NEW</span>
              )}
              <span className="micro" style={{ color: 'var(--ink-2)' }}>{d.source}</span>
              {added && <span className="ink-3" style={{ fontSize: 11 }}>· {added}</span>}
            </div>
          </div>
        </div>
        <ScoreBlock value={d.discovery_score} />
      </div>

      {/* Fit tier + signal tier + facets */}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {d.fit_tier && <FitTierBadge tier={d.fit_tier} score={isOpp ? d.opportunity_score : d.icp_fit_score} scoreLabel={isOpp ? 'Opportunity' : undefined} />}
        {/* Key date — the next public date a named party has to present,
            submit, be heard or launch: the date a mail would have to beat. */}
        {keyDate && (
          <span
            title={d.key_date_evidence ?? undefined}
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              color: keyDate.past ? 'var(--ink-3)' : keyDate.days <= 14 ? 'var(--red)' : 'var(--accent)',
              background: keyDate.past ? 'var(--surface-2)' : 'var(--accent-dim)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--r-xs)',
              padding: '2px 6px',
              whiteSpace: 'nowrap',
            }}
          >
            {keyDate.label}
          </span>
        )}
        {/* CRM firm badge. already_engaged = a live relationship (the firm
            replied, is in nurture or is a client) — the row sits in the
            existing-account view. A name without the flag is a firm we hold in
            the CRM and are not in conversation with: the row stays on the
            board, and this badge is the reason to look twice. */}
        {(d.already_engaged || d.engaged_company_name) && (
          <span
            title={
              d.already_engaged
                ? (d.engaged_company_name ? `Live relationship in your CRM: ${d.engaged_company_name}` : 'A firm on this work has a live relationship in your CRM')
                : `${d.engaged_company_name} is in your CRM, with no live conversation`
            }
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              color: 'var(--blue)',
              background: d.already_engaged ? 'var(--blue-dim)' : 'transparent',
              border: '1px solid rgba(92,142,212,0.25)',
              borderRadius: 'var(--r-xs)',
              padding: '2px 6px',
            }}
          >
            {d.already_engaged ? '◆ Existing account' : `◇ In CRM: ${d.engaged_company_name}`}
          </span>
        )}
        {workBadge && (
          <span
            title={d.work_reason ? `${workBadge.label.replace(/^\S+\s/, '')}: ${d.work_reason}` : undefined}
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              color: workBadge.fg,
              background: workBadge.bg,
              border: `1px solid ${workBadge.border}`,
              borderRadius: 'var(--r-xs)',
              padding: '2px 6px',
            }}
          >
            {workBadge.label}
          </span>
        )}
        {isOpp ? (
          <>
            {d.beneficiary_segment && <Pill tone="gold">{d.beneficiary_segment}</Pill>}
            {d.briefs_status && (
              <span
                title={`Briefs ${d.briefs_status.replace(/_/g, ' ')}`}
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: d.briefs_status === 'unawarded' ? 'var(--green)' : 'var(--ink-3)',
                  background: d.briefs_status === 'unawarded' ? 'var(--green-dim)' : 'var(--surface-2)',
                  border: `1px solid ${d.briefs_status === 'unawarded' ? 'rgba(76,175,134,0.3)' : 'var(--border)'}`,
                  borderRadius: 'var(--r-xs)',
                  padding: '2px 6px',
                }}
              >
                {BRIEFS_STATUS_LABELS[d.briefs_status] ?? d.briefs_status}
              </span>
            )}
            {(d.work_categories ?? []).slice(0, 4).map((c) => (
              <Pill key={c}>{WORK_CATEGORY_LABELS[c] ?? c}</Pill>
            ))}
          </>
        ) : (
          <>
            {d.signal_type && SIGNAL_TYPE_LABELS[d.signal_type] && (
              <Pill>{SIGNAL_TYPE_LABELS[d.signal_type]}</Pill>
            )}
            {d.incumbent_viz && (
              <span
                title={`Incumbent visualization vendor: ${d.incumbent_viz}`}
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: 'var(--accent)',
                  background: 'var(--accent-dim)',
                  border: '1px solid rgba(200,169,110,0.3)',
                  borderRadius: 'var(--r-xs)',
                  padding: '2px 6px',
                }}
              >
                ⚑ Incumbent
              </span>
            )}
            {d.viz_buyer_role && VIZ_BUYER_LABELS[d.viz_buyer_role] && (
              <Pill>{VIZ_BUYER_LABELS[d.viz_buyer_role]}</Pill>
            )}
          </>
        )}
        <StatusBadge tone={tier.tone}>{tier.label}</StatusBadge>
        {d.status === 'saved' && <Pill tone="gold">Saved</Pill>}
        {!isOpp && <Pill>{SECTOR_LABELS[d.sector] ?? d.sector}</Pill>}
        {d.region && <Pill>{d.region}</Pill>}
        {d.city && <Pill>{d.city}</Pill>}
      </div>

      {/* Why-fit / why-not — the dimension that moved the fit score most */}
      {d.fit_reason && (
        <div className="ink-3" style={{ fontSize: 11.5, lineHeight: 1.5, fontStyle: 'italic' }}>
          {d.fit_reason}
        </div>
      )}

      {/* The pool firms this signal gives a reason to write to. */}
      <LandsOn firms={d.lands_on} />

      {/* Verified principal — the card's HEADLINE prospect. A resolved
          developer/designer-of-record (with evidence) if excavation found one;
          otherwise a clear "unresolved" state. Suggested firms below are only
          unverified hints and never the headline. */}
      {principal ? (
        <div className="col" style={{ gap: 3 }}>
          <span className="micro" style={{ color: 'var(--ink-3)' }}>PRINCIPAL</span>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink-1)' }}>{principal.firm}</span>
            <Pill>{PRINCIPAL_ROLE_LABELS[principal.role] ?? principal.role}</Pill>
            <span
              title={principal.evidence_quote ?? undefined}
              style={{
                fontSize: 10.5, fontWeight: 600, color: 'var(--green)',
                background: 'var(--green-dim)', border: '1px solid rgba(76,175,134,0.3)',
                borderRadius: 'var(--r-xs)', padding: '2px 6px',
              }}
            >
              ✓ Verified{principal.verified_by === 'manual' ? ' (manual)' : ''}
            </span>
            {principal.evidence_url && (
              <a className="ink-3" href={principal.evidence_url} target="_blank" rel="noopener noreferrer"
                 style={{ fontSize: 11 }} title="Evidence source">
                <Icon name="external" size={10} /> evidence
              </a>
            )}
          </div>
        </div>
      ) : worthExcavating ? (
        <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span
            style={{
              fontSize: 10.5, fontWeight: 600, color: 'var(--ink-3)',
              background: 'var(--surface-2)', border: '1px dashed var(--border)',
              borderRadius: 'var(--r-xs)', padding: '2px 6px',
            }}
          >
            {d.excavation_status === 'attempted_unresolved'
              ? '⃠ Principal unresolved'
              : '⌕ Principal unresolved — needs excavation'}
          </span>
          {onExcavate && (
            <button className="btn btn-xs btn-ghost" onClick={excavate} disabled={!!busy}
                    title="Resolve the actual developer/designer-of-record from the article + web">
              {busy === 'excavate' ? 'Resolving…' : 'Resolve principal'}
            </button>
          )}
        </div>
      ) : null}

      {isOpp ? (
        <>
          {/* The upstream event */}
          {d.signal_event && (
            <div className="ink-2" style={{ fontSize: 12.5, lineHeight: 1.6, maxWidth: '64ch' }}>
              <span className="micro" style={{ color: 'var(--ink-3)' }}>SIGNAL · </span>
              {d.signal_event}
            </div>
          )}
          {/* What will be built/renovated, scale, timeframe */}
          {d.program_scope && (
            <div className="ink-3" style={{ fontSize: 11.5, lineHeight: 1.5, maxWidth: '64ch' }}>
              <span className="micro" style={{ color: 'var(--ink-3)' }}>SCOPE · </span>
              {d.program_scope}
            </div>
          )}
          {/* The hook, written to the target firm */}
          {d.outreach_angle && (
            <div
              className="accent"
              style={{ fontSize: 12, lineHeight: 1.6, maxWidth: '64ch', fontStyle: 'italic' }}
            >
              “{d.outreach_angle}”
            </div>
          )}
          {/* Example firms in the target category — illustrative, not the lead.
              The value lane matches the firm pool by work_categories ∩ geo. */}
          {targetFirms.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              <span className="micro" style={{ color: 'var(--ink-3)' }} title="Illustrative examples of firms in the target category — the value lane broadcasts to the whole matched category via the firm pool, not to one named firm">
                EXAMPLE FIRMS · CATEGORY
              </span>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                {targetFirms.slice(0, 5).map((f, i) => (
                  <span
                    key={`${f.firm}-${i}`}
                    title={f.why_fit ? `${f.why_fit}${f.geography ? ` · ${f.geography}` : ''}` : f.geography}
                    style={{
                      fontSize: 11,
                      padding: '2px 8px',
                      borderRadius: 'var(--r-xs)',
                      border: '1px solid var(--border)',
                      color: 'var(--ink-2)',
                      display: 'inline-flex',
                      gap: 5,
                      alignItems: 'center',
                    }}
                  >
                    {f.firm}
                    {f.in_crm && <span style={{ color: 'var(--blue)', fontSize: 9 }}>◆ CRM</span>}
                  </span>
                ))}
              </div>
            </div>
          )}
          {targetFirms.length === 0 && (
            <span className="micro" style={{ color: 'var(--ink-3)' }}>
              Category + geo set · firms matched from the value-lane pool
            </span>
          )}
        </>
      ) : (
        d.brief_summary && (
          <div className="ink-2" style={{ fontSize: 12.5, lineHeight: 1.6, maxWidth: '64ch' }}>
            {d.brief_summary}
          </div>
        )
      )}

      {/* Footer — type + actions */}
      <div className="between" style={{ marginTop: 4 }}>
        <span className="ink-3" style={{ fontSize: 11.5 }}>
          {isOpp ? (d.source_org ? `via ${d.source_org}` : 'Opportunity signal') : (types || '—')}
        </span>
        <div className="row" style={{ gap: 6 }}>
          {isOpp && (
            <Link className="btn btn-xs btn-ghost" href={findFirmsHref} title="Find the design/dev firms who'd win this work">
              Find firms
            </Link>
          )}
          {onWorkChange && (
            <button
              className="btn btn-xs btn-ghost"
              onClick={() => setHoldOpen((o) => !o)}
              disabled={!!busy}
              title={isHeld ? 'Edit the re-arm date / reason, or release back to the board' : 'Park this for later with a reason and an optional re-arm date'}
            >
              {isHeld ? 'Edit hold' : 'Hold'}
            </button>
          )}
          {onStatusChange && d.status !== 'saved' && (
            <button
              className="btn btn-xs btn-ghost"
              onClick={() => setStatus('saved')}
              disabled={!!busy}
              title="Keep this on the saved shortlist"
            >
              {busy === 'saved' ? '…' : 'Save'}
            </button>
          )}
          {onStatusChange && d.status !== 'archived' && (
            <button
              className="btn btn-xs btn-ghost"
              onClick={() => setStatus('archived')}
              disabled={!!busy}
              title="Archive — not relevant"
            >
              {busy === 'archived' ? '…' : 'Archive'}
            </button>
          )}
          <a
            className="btn btn-xs btn-ghost"
            href={d.source_url}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Icon name="external" size={11} /> Source
          </a>
          <Link className="btn btn-xs" href={`/discoveries/${d.id}`}>
            Open <Icon name="arrow" size={10} />
          </Link>
        </div>
      </div>

      {/* Inline hold editor — reason + re-arm date. The date is when the row
          returns to the default board on its own (auto-re-arm on GET). */}
      {holdOpen && onWorkChange && (
        <div
          className="col"
          style={{ gap: 8, borderTop: '1px solid var(--border)', paddingTop: 12 }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="micro" style={{ color: 'var(--ink-3)' }}>RE-ARM</span>
            <input
              type="date"
              className="input"
              value={holdDate}
              onChange={(e) => setHoldDate(e.target.value)}
              style={{ width: 150, colorScheme: 'dark' }}
            />
          </div>
          <input
            className="input"
            value={holdReason}
            onChange={(e) => setHoldReason(e.target.value)}
            placeholder="Why held — e.g. weak hook today, contact missing, cooldown"
          />
          <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
            {isHeld && (
              <button className="btn btn-xs btn-ghost" onClick={releaseHold} disabled={!!busy}
                      title="Back to the board now — clears the hold and the re-arm date">
                {busy === 'hold' ? '…' : 'Release now'}
              </button>
            )}
            <button className="btn btn-xs btn-ghost" onClick={() => setHoldOpen(false)} disabled={!!busy}>
              Cancel
            </button>
            <button className="btn btn-xs" onClick={saveHold} disabled={!!busy}>
              {busy === 'hold' ? '…' : isHeld ? 'Update hold' : 'Hold'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

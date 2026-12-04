// Firm Pool — read-only table of every researched firm + its outreach state.
// Views split the firms to contact from the ones already in the CRM, the
// unverified ones and the ones that do not fit (2026-11-27).
// The primary consumer of this data is the weekly skill run via the API
// (/api/firm-pool, /api/value-outreach); this page is just for eyeballing.

import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import type { FirmPool, FirmReason, ValueTouch } from '@/lib/types'
import { daysUntil, expireDueReasons, isClientFirm } from '@/lib/firm-pool/reasons'
import { relationshipLine } from '@/components/discoveries/LandsOn'
import { reviewQueue } from '@/lib/firm-pool/review'
import { loadReviewContext } from '@/lib/firm-pool/review-context'
import { selectAllPool } from '@/lib/firm-pool/query'
import { isCampaignFirm, LUXURY_HOMES_CAMPAIGN } from '@/lib/firm-pool/match'

export const dynamic = 'force-dynamic'

const STATUS_ORDER: Record<string, number> = { active: 0, candidate: 1, parked: 2, excluded: 3, converted: 4 }
const STATUS_TONE: Record<string, string> = {
  active: 'var(--green)', candidate: 'var(--accent)', parked: 'var(--ink-3)',
  excluded: 'var(--ink-3)', converted: 'var(--blue)',
}

const CATEGORY_LABEL: Record<string, string> = {
  development: 'Dev', architecture: 'Arch', interior_design: 'Interior',
  hospitality_design: 'Hospitality', landscape: 'Landscape', experiential: 'Experiential',
  new_dev_marketing: 'New-dev mktg',
}
const GEO_LABEL: Record<string, string> = {
  nyc: 'NYC', south_florida: 'S. Florida', california: 'California', seattle: 'Seattle',
  chicago: 'Chicago', dc: 'Washington DC', europe: 'Europe', middle_east: 'Middle East', other: 'Other',
}

// Which slice of the pool to show. The pool holds every researched firm, most
// of them excluded as not fitting, so the default is the firms to work.
// 'reasons' is not a slice of the pool by status: it is the firms that hold an
// open reason to write (firm_reasons), sorted by the date the mail has to beat.
// It renders its own table (ReasonsTable); `test` is filled in per request.
const VIEWS = {
  reasons:  { label: 'Con motivo',        test: () => false },
  // 'review' is the firm review queue, in working order (lib/firm-pool/review.ts).
  review:   { label: 'Para revisar',      test: () => false },
  work:     { label: 'To contact',        test: (f: FirmPool) => (f.pool_status === 'active' || f.pool_status === 'parked') && !isCampaignFirm(f) },
  homes:    { label: 'Luxury homes campaign', test: (f: FirmPool) => f.signal_ref === LUXURY_HOMES_CAMPAIGN && (f.pool_status === 'active' || f.pool_status === 'parked') },
  engaged:  { label: 'Already in the CRM', test: (f: FirmPool) => f.pool_status === 'excluded' && /engaged|warm/i.test(f.exclusion_reason ?? '') },
  pending:  { label: 'Not verified',      test: (f: FirmPool) => f.pool_status === 'candidate' },
  marginal: { label: 'Level C',           test: (f: FirmPool) => f.fit_level === 'C' && f.pool_status === 'excluded' && !/engaged|warm/i.test(f.exclusion_reason ?? '') },
  nofit:    { label: 'Does not fit',      test: (f: FirmPool) => f.fit_level === 'X' },
  all:      { label: 'Everything',        test: () => true },
} as const
type ViewKey = keyof typeof VIEWS

const LEVEL_ORDER: Record<string, number> = { A: 0, B: 1, C: 3, X: 4 }
const RELATIONSHIP_LABEL: Record<string, string> = {
  none: '—', new_lead: 'lead, not contacted', contacted: 'contacted', replied: 'replied', nurture: 'nurture',
  won: 'client', lost: 'lost', dormant: 'dormant', held: 'held',
}

export default async function FirmPoolPage({ searchParams }: { searchParams: Promise<{ view?: string; geo?: string }> }) {
  if (!isSupabaseAdminConfigured()) {
    return <Shell><p className="ink-3">Supabase is not configured.</p></Shell>
  }
  const sp = await searchParams
  const view: ViewKey = sp.view && sp.view in VIEWS ? (sp.view as ViewKey) : 'work'
  const geoFilter = sp.geo && sp.geo in GEO_LABEL ? sp.geo : ''

  const supabase = getSupabaseAdmin()
  // The pool is larger than one PostgREST page — page through it.
  // Close reasons past their date before reading them.
  await expireDueReasons(supabase)
  const [{ data: firmData, error }, { data: touchData }, { data: reasonData }] = await Promise.all([
    selectAllPool<FirmPool>(supabase, '*'),
    supabase.from('value_touches').select('firm_id, signal_ref, sent_at'),
    supabase
      .from('firm_reasons')
      .select('*')
      .eq('status', 'open')
      .order('key_date', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(1000),
  ])

  if (error) {
    return (
      <Shell>
        <p className="ink-3">
          {error.code === '42P01'
            ? 'The firm_pool table does not exist yet — apply supabase/migrations/2026-07-10_firm_pool.sql.'
            : `Error: ${error.message}`}
        </p>
      </Shell>
    )
  }

  const firms = firmData
  const touches = (touchData ?? []) as Pick<ValueTouch, 'firm_id' | 'signal_ref' | 'sent_at'>[]

  const touchStats = new Map<string, { count: number; lastSent: string | null }>()
  for (const t of touches) {
    const s = touchStats.get(t.firm_id) ?? { count: 0, lastSent: null }
    s.count++
    if (t.sent_at && (!s.lastSent || t.sent_at > s.lastSent)) s.lastSent = t.sent_at
    touchStats.set(t.firm_id, s)
  }

  // Open reasons per firm (already in date order: nearest date first, undated last).
  const openReasons = (reasonData ?? []) as FirmReason[]
  const reasonsByFirm = new Map<string, FirmReason[]>()
  for (const r of openReasons) reasonsByFirm.set(r.firm_id, [...(reasonsByFirm.get(r.firm_id) ?? []), r])
  // The review queue needs the lead interactions (Sheets), so it is only
  // computed when that view is open; the tab shows no count elsewhere.
  let queue: FirmPool[] | null = null
  let lastTouch = new Map<string, string>()
  let touchesComplete = true
  if (view === 'review') {
    const candidates = firms.filter((f) => f.pool_status === 'active' || f.pool_status === 'parked')
    // Same loader as GET /api/firm-pool/review-queue: last touch, reasons just
    // used, mail waiting to go out, and the relationship as the sheet has it now.
    const loaded = await loadReviewContext(supabase, candidates)
    lastTouch = loaded.touches.byFirm
    touchesComplete = loaded.touches.complete
    queue = reviewQueue(candidates, loaded.ctx, { fitLevels: ['A', 'B'] })
  }
  const queueIds = new Set((queue ?? []).map((f) => f.firm_id))
  const inViewTest = (v: ViewKey) =>
    v === 'reasons' ? (f: FirmPool) => reasonsByFirm.has(f.firm_id)
    : v === 'review' ? (f: FirmPool) => queueIds.has(f.firm_id)
    : VIEWS[v].test

  // The queue keeps its own working order; every other view is a filter.
  const inView = view === 'review' ? queue ?? [] : firms.filter(inViewTest(view))
  const shown = geoFilter ? inView.filter((f) => f.geo === geoFilter) : inView
  const sorted = [...shown].sort(
    (a, b) =>
      (STATUS_ORDER[a.pool_status] ?? 9) - (STATUS_ORDER[b.pool_status] ?? 9) ||
      (LEVEL_ORDER[a.fit_level ?? ''] ?? 2) - (LEVEL_ORDER[b.fit_level ?? ''] ?? 2) ||
      a.name.localeCompare(b.name),
  )
  const geoCounts = inView.reduce<Record<string, number>>((m, f) => { const k = f.geo ?? 'none'; m[k] = (m[k] ?? 0) + 1; return m }, {})
  const href = (v: ViewKey, g: string) => `/firm-pool?view=${v}${g ? `&geo=${g}` : ''}`
  const tab = (active: boolean): React.CSSProperties => ({
    fontSize: 12, padding: '4px 10px', borderRadius: 'var(--r-xs)', textDecoration: 'none',
    border: '1px solid var(--border)', color: active ? 'var(--ink-1)' : 'var(--ink-2)',
    background: active ? 'var(--surface-2)' : 'transparent', fontWeight: active ? 600 : 400,
  })

  return (
    <Shell>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
        {(Object.keys(VIEWS) as ViewKey[]).map((v) => (
          <a key={v} href={href(v, '')} style={tab(v === view)}>
            {VIEWS[v].label}{' '}
            <span className="ink-3">{v === 'review' ? (queue ? queue.length : '') : firms.filter(inViewTest(v)).length}</span>
          </a>
        ))}
      </div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 16 }}>
        <a href={href(view, '')} style={tab(!geoFilter)}>All geos <span className="ink-3">{inView.length}</span></a>
        {Object.entries(geoCounts).filter(([g]) => g in GEO_LABEL).sort((a, b) => b[1] - a[1]).map(([g, n]) => (
          <a key={g} href={href(view, g)} style={tab(g === geoFilter)}>{GEO_LABEL[g]} <span className="ink-3">{n}</span></a>
        ))}
      </div>

      {view === 'reasons' ? (
        <ReasonsTable firms={shown} reasonsByFirm={reasonsByFirm} />
      ) : view === 'review' ? (
        <ReviewTable firms={shown} lastTouch={lastTouch} touchesComplete={touchesComplete} />
      ) : sorted.length === 0 ? (
        <p className="ink-3">No firms in this view.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--ink-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                <th style={{ padding: '6px 8px' }}>Lvl</th>
                <th style={{ padding: '6px 8px' }}>Firm</th>
                <th style={{ padding: '6px 8px' }}>Based in</th>
                <th style={{ padding: '6px 8px' }}>Categories</th>
                <th style={{ padding: '6px 8px' }}>Status</th>
                <th style={{ padding: '6px 8px' }}>CRM</th>
                <th style={{ padding: '6px 8px' }}>Touches</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((f) => {
                const st = touchStats.get(f.firm_id)
                const where = [f.hq_city, f.hq_state].filter(Boolean).join(', ')
                const why = f.pool_status === 'excluded' ? f.exclusion_reason : f.fit_reason
                return (
                  <tr key={f.firm_id} style={{ borderTop: '1px solid var(--border)', verticalAlign: 'top' }}>
                    <td style={{ padding: '7px 8px', fontWeight: 600, color: f.fit_level === 'A' ? 'var(--green)' : 'var(--ink-2)' }}>{f.fit_level ?? '·'}</td>
                    <td style={{ padding: '7px 8px', maxWidth: 420 }}>
                      {f.domain ? (
                        <a href={`https://${f.domain}`} target="_blank" rel="noreferrer" style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{f.name}</a>
                      ) : (
                        <span style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{f.name}</span>
                      )}
                      {f.work_types && <div className="ink-2" style={{ fontSize: 12 }}>{f.work_types}</div>}
                      {f.recent_project && <div className="ink-3" style={{ fontSize: 11.5 }}>{f.recent_project}</div>}
                      {why && <div className="ink-3" style={{ fontSize: 11.5 }}>{why}</div>}
                      {f.visualization && <div className="ink-3" style={{ fontSize: 11.5 }}>Viz: {f.visualization}</div>}
                      <LastReview f={f} />
                    </td>
                    <td style={{ padding: '7px 8px', color: 'var(--ink-2)' }}>
                      {where || '—'}
                      <div className="ink-3" style={{ fontSize: 11 }}>
                        {f.geo ? GEO_LABEL[f.geo] ?? f.geo : 'no geo'}
                        {f.verification_status && f.verification_status !== 'verified' ? ` · ${f.verification_status.replace(/_/g, ' ')}` : ''}
                      </div>
                    </td>
                    <td style={{ padding: '7px 8px' }}>
                      <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                        {(f.categories ?? []).map((c) => (
                          <span key={c} style={{ fontSize: 10.5, padding: '1px 6px', border: '1px solid var(--border)', borderRadius: 'var(--r-xs)', color: 'var(--ink-2)' }}>
                            {CATEGORY_LABEL[c] ?? c}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td style={{ padding: '7px 8px' }}>
                      <span style={{ color: STATUS_TONE[f.pool_status] ?? 'var(--ink-2)', fontWeight: 600, fontSize: 12 }}>{f.pool_status}</span>
                    </td>
                    <td style={{ padding: '7px 8px', color: 'var(--ink-2)', fontSize: 12 }}>
                      {RELATIONSHIP_LABEL[f.crm_relationship ?? 'none'] ?? f.crm_relationship}
                      {f.crm_leads ? <span className="ink-3"> · {f.crm_leads}</span> : null}
                    </td>
                    <td style={{ padding: '7px 8px', color: 'var(--ink-2)' }}>
                      {st?.count ?? 0}
                      {st?.lastSent ? <div className="ink-3" style={{ fontSize: 11 }}>{st.lastSent.slice(0, 10)}</div> : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Shell>
  )
}

const KEY_DATE_LABEL: Record<string, string> = {
  hearing: 'audiencia', approval: 'aprobación', bid_due: 'cierre de licitación', presentation: 'presentación',
  sales_launch: 'salida a ventas', opening: 'apertura', delivery: 'entrega', other: 'fecha',
}
const REASON_KIND_LABEL: Record<string, string> = { signal: 'noticia', firm_review: 'revisión de la firma', manual: 'cargado a mano' }

const esDate = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${y}`
}

function daysLeftLabel(iso: string): { text: string; tone: string } {
  const n = daysUntil(iso)
  if (n < 0) return { text: `venció hace ${-n} ${n === -1 ? 'día' : 'días'}`, tone: 'var(--ink-3)' }
  if (n === 0) return { text: 'es hoy', tone: 'var(--red, #d46a6a)' }
  return { text: `${n === 1 ? 'queda 1 día' : `quedan ${n} días`}`, tone: n <= 7 ? 'var(--red, #d46a6a)' : n <= 21 ? 'var(--accent)' : 'var(--ink-2)' }
}

// "Con motivo": the firms that hold an open reason to write, the one with the
// nearest date first; firms whose reasons carry no date go last.
function ReasonsTable({ firms, reasonsByFirm }: { firms: FirmPool[]; reasonsByFirm: Map<string, FirmReason[]> }) {
  const rows = firms
    .map((f) => {
      const reasons = reasonsByFirm.get(f.firm_id) ?? []
      const next = reasons.find((r) => r.key_date)?.key_date ?? null
      return { f, reasons, next }
    })
    .sort((a, b) => (a.next ?? '9999').localeCompare(b.next ?? '9999') || a.f.name.localeCompare(b.f.name))

  if (rows.length === 0) {
    return (
      <p className="ink-3" style={{ fontSize: 13 }}>
        Ninguna firma tiene un motivo abierto. Los motivos aparecen cuando una noticia nombra a una firma del pool, cuando una revisión de firma encuentra uno, o cuando se cargan a mano.
      </p>
    )
  }

  const th: React.CSSProperties = { padding: '6px 8px' }
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr style={{ textAlign: 'left', color: 'var(--ink-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            <th style={th}>Nivel</th>
            <th style={th}>Firma</th>
            <th style={th}>Motivo para escribir</th>
            <th style={th}>Fecha</th>
            <th style={th}>Dónde es el proyecto</th>
            <th style={th}>Relación</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ f, reasons }) =>
            reasons.map((r, i) => {
              const left = r.key_date ? daysLeftLabel(r.key_date) : null
              const where = [f.hq_city, f.hq_state].filter(Boolean).join(', ')
              return (
                <tr key={r.reason_id} style={{ borderTop: i === 0 ? '1px solid var(--border)' : 'none', verticalAlign: 'top' }}>
                  <td style={{ padding: '7px 8px', fontWeight: 600, color: f.fit_level === 'A' ? 'var(--green)' : 'var(--ink-2)' }}>{i === 0 ? f.fit_level ?? '·' : ''}</td>
                  <td style={{ padding: '7px 8px', maxWidth: 240 }}>
                    {i === 0 && (
                      <>
                        {f.domain ? (
                          <a href={`https://${f.domain}`} target="_blank" rel="noreferrer" style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{f.name}</a>
                        ) : (
                          <span style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{f.name}</span>
                        )}
                        <div className="ink-3" style={{ fontSize: 11.5 }}>{where || (f.geo ? GEO_LABEL[f.geo] ?? f.geo : 'sin ubicación')}</div>
                      </>
                    )}
                  </td>
                  <td style={{ padding: '7px 8px', maxWidth: 460 }}>
                    <div style={{ color: 'var(--ink-1)' }}>{r.reason}</div>
                    <div className="ink-3" style={{ fontSize: 11.5 }}>
                      {REASON_KIND_LABEL[r.kind] ?? r.kind}
                      {r.project_name ? ` · ${r.project_name}` : ''}
                      {r.discovery_id ? <> · <a href={`/discoveries/${r.discovery_id}`} style={{ color: 'var(--ink-2)' }}>ver la señal</a></> : null}
                      {r.source_url && /^https?:/.test(r.source_url) ? <> · <a href={r.source_url} target="_blank" rel="noreferrer" style={{ color: 'var(--ink-2)' }}>fuente</a></> : null}
                    </div>
                  </td>
                  <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>
                    {r.key_date && left ? (
                      <>
                        <div style={{ color: 'var(--ink-1)' }}>{esDate(r.key_date)}</div>
                        <div style={{ fontSize: 11.5, color: left.tone }}>{KEY_DATE_LABEL[r.key_date_kind ?? 'other'] ?? 'fecha'} · {left.text}</div>
                      </>
                    ) : (
                      <span className="ink-3">sin fecha</span>
                    )}
                  </td>
                  <td style={{ padding: '7px 8px', color: 'var(--ink-2)' }}>{r.project_city || '—'}</td>
                  <td style={{ padding: '7px 8px', color: 'var(--ink-2)', fontSize: 12 }}>
                    {i === 0 && (
                      <>
                        {isClientFirm(f) && f.crm_relationship !== 'won' ? 'cuenta activa · ' : ''}
                        {relationshipLine(f.crm_relationship, f.crm_leads)}
                      </>
                    )}
                  </td>
                </tr>
              )
            }),
          )}
        </tbody>
      </table>
    </div>
  )
}

const VERDICT_LABEL: Record<string, string> = {
  write_now: 'escribir ahora', write_no_date: 'escribir, sin fecha', wait: 'esperar',
}

// The last firm review: when, what it concluded, what to watch for and when
// the firm comes back to the queue. Nothing when the firm was never reviewed.
function LastReview({ f }: { f: FirmPool }) {
  if (!f.last_reviewed_at) return null
  return (
    <div style={{ fontSize: 11.5, marginTop: 3, color: 'var(--ink-2)' }}>
      <span className="ink-3">Revisada {esDate(f.last_reviewed_at)}</span>
      {f.review_verdict ? <> · <strong style={{ fontWeight: 600 }}>{VERDICT_LABEL[f.review_verdict] ?? f.review_verdict}</strong></> : null}
      {f.review_note ? <> · {f.review_note}</> : null}
      {f.watch_for ? <div className="ink-3">Qué mirar: {f.watch_for}</div> : null}
      {f.next_review_at ? <div className="ink-3">Vuelve a la cola el {esDate(f.next_review_at)}</div> : null}
    </div>
  )
}

// "Para revisar": the review queue, in the order a run should take it.
function ReviewTable({ firms, lastTouch, touchesComplete }: { firms: FirmPool[]; lastTouch: Map<string, string>; touchesComplete: boolean }) {
  if (firms.length === 0) {
    return <p className="ink-3" style={{ fontSize: 13 }}>No hay firmas para revisar ahora: todas tienen un motivo abierto, un contacto reciente o una fecha de vuelta que todavía no llegó.</p>
  }
  const th: React.CSSProperties = { padding: '6px 8px' }
  return (
    <>
      <p className="ink-3" style={{ fontSize: 12.5, marginBottom: 10, maxWidth: 860 }}>
        Firmas de nivel A y B sin motivo abierto y sin contacto en los últimos 21 días, en el orden en que conviene revisarlas: primero nivel A, primero las que ya tienen personas cargadas y nunca recibieron un mail, primero las que hace más tiempo no se revisan.
        {!touchesComplete && ' No se pudieron leer las interacciones de la planilla: el filtro de 21 días se calculó solo con los envíos del pool.'}
      </p>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--ink-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              <th style={th}>#</th>
              <th style={th}>Nivel</th>
              <th style={th}>Firma</th>
              <th style={th}>Dónde está</th>
              <th style={th}>Relación</th>
              <th style={th}>Última revisión</th>
              <th style={th}>Último contacto</th>
            </tr>
          </thead>
          <tbody>
            {firms.map((f, i) => {
              const where = [f.hq_city, f.hq_state].filter(Boolean).join(', ')
              const touched = lastTouch.get(f.firm_id)
              return (
                <tr key={f.firm_id} style={{ borderTop: '1px solid var(--border)', verticalAlign: 'top' }}>
                  <td style={{ padding: '7px 8px' }} className="ink-3">{i + 1}</td>
                  <td style={{ padding: '7px 8px', fontWeight: 600, color: f.fit_level === 'A' ? 'var(--green)' : 'var(--ink-2)' }}>{f.fit_level ?? '·'}</td>
                  <td style={{ padding: '7px 8px', maxWidth: 440 }}>
                    {f.domain ? (
                      <a href={`https://${f.domain}`} target="_blank" rel="noreferrer" style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{f.name}</a>
                    ) : (
                      <span style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{f.name}</span>
                    )}
                    {f.work_types && <div className="ink-2" style={{ fontSize: 12 }}>{f.work_types}</div>}
                    {f.recent_project && <div className="ink-3" style={{ fontSize: 11.5 }}>{f.recent_project}</div>}
                    {f.visualization && <div className="ink-3" style={{ fontSize: 11.5 }}>Imágenes: {f.visualization}</div>}
                  </td>
                  <td style={{ padding: '7px 8px', color: 'var(--ink-2)' }}>
                    {where || '—'}
                    <div className="ink-3" style={{ fontSize: 11 }}>{f.geo ? GEO_LABEL[f.geo] ?? f.geo : 'sin geo'}</div>
                  </td>
                  <td style={{ padding: '7px 8px', color: 'var(--ink-2)', fontSize: 12 }}>{relationshipLine(f.crm_relationship, f.crm_leads)}</td>
                  <td style={{ padding: '7px 8px', color: 'var(--ink-2)', fontSize: 12, maxWidth: 300 }}>
                    {f.last_reviewed_at ? <LastReview f={f} /> : <span className="ink-3">nunca</span>}
                  </td>
                  <td style={{ padding: '7px 8px', color: 'var(--ink-2)', fontSize: 12, whiteSpace: 'nowrap' }}>
                    {touched ? esDate(touched) : <span className="ink-3">sin contacto</span>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ padding: '28px 32px', maxWidth: 1280, margin: '0 auto' }}>
      <div style={{ marginBottom: 6 }}>
        <h1 style={{ fontSize: 20, fontWeight: 600, color: 'var(--ink-1)' }}>Firm Pool</h1>
        <p className="ink-3" style={{ fontSize: 12.5, marginTop: 2 }}>
          Every firm that has been researched, with where it is based, how well it fits and its relationship with oaki. Signals are matched to the firms to contact by category across the focus geos; the weekly run consumes it via the API.
        </p>
      </div>
      {children}
    </div>
  )
}

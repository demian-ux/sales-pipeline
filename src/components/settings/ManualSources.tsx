// Sources read by hand (2026-11-30): board agendas, procurement portals and
// lists that are PDFs or portals, not feeds. The run reads them about once a
// week and stamps each reading with POST /api/sources/{id}/checked; this panel
// shows when each was last read and whether it is due. Read-only.

import { getSupabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase'
import { manualSourceState, readAgoLabel, type ManualSourceRow } from '@/lib/discoveries/manual-sources'

export default async function ManualSources() {
  if (!isSupabaseAdminConfigured()) return null
  const { data, error } = await getSupabaseAdmin()
    .from('sources')
    .select('id, name, url, active, source_type, discovery_kind, check_every_days, last_checked_at, last_checked_note, last_found')
    .eq('source_type', 'manual')
    .order('name', { ascending: true })

  const rows = (data ?? []) as ManualSourceRow[]
  const th: React.CSSProperties = { padding: '6px 8px' }

  return (
    <section style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink-1)' }}>Fuentes que se leen a mano</h2>
      <p className="ink-3" style={{ fontSize: 12.5, marginTop: 2, marginBottom: 12, maxWidth: 760 }}>
        Agendas de juntas, portales de licitaciones y listas que son PDF o portales, no feeds. No se leen solas: la corrida las lee cada tanto y deja anotado qué encontró.
      </p>
      {error ? (
        <p className="ink-3" style={{ fontSize: 13 }}>
          {error.code === '42703'
            ? 'Faltan columnas en la tabla sources — aplicar supabase/migrations/2026-11-30d_manual_sources.sql.'
            : `Error: ${error.message}`}
        </p>
      ) : rows.length === 0 ? (
        <p className="ink-3" style={{ fontSize: 13 }}>Todavía no hay fuentes de este tipo cargadas.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--ink-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                <th style={th}>Fuente</th>
                <th style={th}>Última lectura</th>
                <th style={th}>Qué se encontró</th>
                <th style={th}>Cada cuánto</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => {
                const state = manualSourceState(s)
                const due = state.due && s.active !== false
                return (
                  <tr key={s.id} style={{ borderTop: '1px solid var(--border)', verticalAlign: 'top', opacity: s.active === false ? 0.55 : 1 }}>
                    <td style={{ padding: '7px 8px', maxWidth: 360 }}>
                      <a href={s.url} target="_blank" rel="noreferrer" style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{s.name}</a>
                      {s.active === false && <span className="ink-3" style={{ fontSize: 11.5 }}> · desactivada</span>}
                    </td>
                    <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>
                      <span style={{ color: due ? 'var(--accent)' : 'var(--ink-2)', fontWeight: due ? 600 : 400 }}>{readAgoLabel(state)}</span>
                      {due && <div className="ink-3" style={{ fontSize: 11.5 }}>toca leerla</div>}
                    </td>
                    <td style={{ padding: '7px 8px', color: 'var(--ink-2)', maxWidth: 420 }}>
                      {s.last_checked_at ? (
                        <>
                          {s.last_found === null || s.last_found === undefined ? '' : `${s.last_found} ${s.last_found === 1 ? 'señal' : 'señales'}`}
                          {s.last_checked_note ? <div className="ink-3" style={{ fontSize: 11.5 }}>{s.last_checked_note}</div> : null}
                        </>
                      ) : (
                        <span className="ink-3">—</span>
                      )}
                    </td>
                    <td style={{ padding: '7px 8px', color: 'var(--ink-2)', whiteSpace: 'nowrap' }}>
                      cada {state.check_every_days} {state.check_every_days === 1 ? 'día' : 'días'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

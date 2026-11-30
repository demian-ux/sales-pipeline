// "Cae sobre" — the pool firms a discovery gives a reason to write to
// (firm_reasons rows created from it). Shown on the board card and on the
// discovery page; the copy is plain Spanish, like the firm-pool views.

import Link from 'next/link'
import type { CrmRelationship, LandsOnFirm } from '@/lib/types'

const people = (n?: number | null) => (n ? `${n} ${n === 1 ? 'persona' : 'personas'}` : 'sin personas cargadas')

// What the relationship means for the mail, in plain words.
export function relationshipLine(rel: CrmRelationship | null | undefined, leads?: number | null): string {
  switch (rel) {
    case 'new_lead':  return `${people(leads)}, nunca escrito`
    case 'contacted': return `ya escrito · ${people(leads)}`
    case 'replied':   return 'respondió'
    case 'nurture':   return 'en seguimiento'
    case 'won':       return 'cliente'
    case 'lost':      return 'perdido'
    case 'dormant':   return 'dormido'
    case 'held':      return 'en espera'
    default:          return people(leads)
  }
}

const shortDate = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${y.slice(2)}`
}

export default function LandsOn({ firms, detailed = false }: { firms?: LandsOnFirm[] | null; detailed?: boolean }) {
  if (!firms || firms.length === 0) return null
  return (
    <div style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--ink-2)' }}>
      <span className="ink-3" style={{ fontSize: 10.5, textTransform: 'uppercase', letterSpacing: '0.06em', marginRight: 6 }}>
        Cae sobre
      </span>
      {firms.map((f, i) => (
        <span key={f.reason_id}>
          {i > 0 && <span className="ink-3"> · </span>}
          <Link href="/firm-pool?view=reasons" style={{ color: 'var(--ink-1)', fontWeight: 500 }}>{f.name}</Link>
          {f.fit_level && <span className="ink-3"> {f.fit_level}</span>}
          <span className="ink-3">
            {' '}({f.is_client && f.crm_relationship !== 'won' ? 'cuenta activa · ' : ''}{relationshipLine(f.crm_relationship, f.crm_leads)}
            {detailed && (f.last_touch_at ? ` · último contacto ${shortDate(f.last_touch_at)}` : ' · sin contacto registrado')}
            {f.reason_status !== 'open' && ` · motivo ${f.reason_status === 'used' ? 'usado' : f.reason_status === 'expired' ? 'vencido' : 'descartado'}`})
          </span>
        </span>
      ))}
    </div>
  )
}

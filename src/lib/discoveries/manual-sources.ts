// Sources that are read by hand (2026-11-30).
//
// Board agendas, procurement portals and a foreclosure list are PDFs and
// portals, not feeds. No reader is built for them: the run reads them about
// once a week, and these helpers let that reading leave a trace — when it was
// last read, what the reader saw, and whether it is due again.
//
// Pure, so /api/research/last-run, /settings and the tests share one rule.

export const DEFAULT_CHECK_EVERY_DAYS = 7

export interface ManualSourceRow {
  id: string
  name: string
  url: string
  active?: boolean | null
  source_type?: string | null
  discovery_kind?: string | null
  check_every_days?: number | null
  last_checked_at?: string | null
  last_checked_note?: string | null
  last_found?: number | null
}

export interface ManualSourceState {
  check_every_days: number
  // whole days since the last reading; null = never read
  days_since_checked: number | null
  due: boolean
}

export function manualSourceState(s: Pick<ManualSourceRow, 'check_every_days' | 'last_checked_at'>, now: Date = new Date()): ManualSourceState {
  const every = s.check_every_days && s.check_every_days > 0 ? s.check_every_days : DEFAULT_CHECK_EVERY_DAYS
  if (!s.last_checked_at) return { check_every_days: every, days_since_checked: null, due: true }
  const checked = new Date(s.last_checked_at)
  if (Number.isNaN(checked.getTime())) return { check_every_days: every, days_since_checked: null, due: true }
  const days = Math.max(0, Math.floor((now.getTime() - checked.getTime()) / 86_400_000))
  return { check_every_days: every, days_since_checked: days, due: days >= every }
}

/** "leída hace 3 días" — the line /settings shows for a source read by hand. */
export function readAgoLabel(state: ManualSourceState): string {
  const n = state.days_since_checked
  if (n === null) return 'nunca leída'
  if (n === 0) return 'leída hoy'
  return n === 1 ? 'leída hace 1 día' : `leída hace ${n} días`
}

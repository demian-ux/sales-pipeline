// The key date (2026-11-30): the next public date on which a party named in an
// article has to present, submit, be heard, or launch. It is what makes a
// signal worth a mail — and the date the mail has to beat.
//
// The analyzers extract it (KEY_DATE_PROMPT is shared by both); cleanKeyDate()
// then decides in CODE whether the extraction stands, so a prompt edit cannot
// loosen the rule. The rule is strict on purpose — first-round research had
// 2025 dates read as 2026:
//
//   • null when the article gives none; never inferred, never the publication
//     date, never a date already past when the article ran;
//   • a specific calendar day, with the sentence it came from — and that
//     sentence has to state the day of the month ("completion is targeted for
//     March 2027" came back as 2027-03-01 in the 2026-12-01 backfill);
//   • the YEAR must be written in that sentence, or be unambiguous from the
//     article's own date (the first occurrence of that day after publication,
//     no more than ~11 months out). Otherwise null.

import type { KeyDateKind, SignalType } from '@/lib/types'

export const KEY_DATE_KINDS_LIST: readonly KeyDateKind[] = [
  'hearing', 'approval', 'bid_due', 'presentation', 'sales_launch', 'opening', 'delivery', 'other',
]

export const APPROVAL_STAGES = ['first_hearing', 'deferred', 'approved', 'unknown'] as const
export type ApprovalStage = (typeof APPROVAL_STAGES)[number]

export const KEY_DATE_PROMPT = `━━━ KEY DATE — the date a mail would have to beat ━━━
key_date is the NEXT PUBLIC DATE on which a party named in the article has to present, submit, be heard, or launch: a board or commission hearing, a vote, a bid or proposal deadline, a design presentation, a sales launch, an opening, a delivery.
- Return it as YYYY-MM-DD ONLY when the article states a specific calendar day. "Early 2027", "next spring", "in March" or "later this year" are NOT dates → null.
- NEVER infer a date, never compute one from a duration ("within 90 days"), and NEVER use the article's publication date.
- It must be a date still ahead when the article was published. A date that already happened (the meeting was "on Tuesday", the project "opened in May") is not a key date → null.
- The YEAR: use the year the article writes. If the sentence gives no year, use the first occurrence of that day after the article's publication date — and if you cannot tell when the article was published, return null rather than guess a year.
- The date must belong to the project or event the article is ABOUT (the one in the title). Ignore dates that belong to other projects mentioned in passing, to related-article teasers, newsletters or webinars for readers, to a lease, a sale closing or a lottery, or to anything a named party does not have to present, submit, be heard on or launch.
- If the article gives several such dates, return the EARLIEST one still ahead.
- key_date_kind: hearing (a board, commission or council hears or votes on it) | approval (a decision is due) | bid_due (bids, proposals or qualifications are due) | presentation (a design presentation, e.g. competition finalists) | sales_launch | opening | delivery | other.
- key_date_evidence: the exact sentence from the article that states the date, copied verbatim.
- When there is no such date, all three are null. Most articles have none; null is the expected answer.`

export const KEY_DATE_JSON = `  "key_date": "YYYY-MM-DD — the next public date a named party has to present, submit, be heard or launch; null if the article states no specific day",
  "key_date_kind": "hearing|approval|bid_due|presentation|sales_launch|opening|delivery|other, or null",
  "key_date_evidence": "the exact sentence stating that date, or null",`

export interface KeyDate {
  key_date: string | null
  key_date_kind: KeyDateKind | null
  key_date_evidence: string | null
}

const NO_DATE: KeyDate = { key_date: null, key_date_kind: null, key_date_evidence: null }
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/

function parseDay(s: string): number | null {
  const m = ISO_DAY.exec(s)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = Date.UTC(y, mo - 1, d)
  const back = new Date(t)
  // Reject 2027-02-31 and the like.
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null
  return t
}

// How far ahead a date with NO written year may be and still be "unambiguous
// from the article's date": the next occurrence of that day.
const NO_YEAR_WINDOW_DAYS = 335

/**
 * Decide whether an analyzer's key date stands. `publishedAt` is the article's
 * publication date (ISO string) when known.
 */
export function cleanKeyDate(
  raw: { key_date?: unknown; key_date_kind?: unknown; key_date_evidence?: unknown } | null | undefined,
  publishedAt?: string | null,
): KeyDate {
  if (!raw || typeof raw.key_date !== 'string') return NO_DATE
  const day = raw.key_date.trim().slice(0, 10)
  const t = parseDay(day)
  if (t === null) return NO_DATE

  const evidence = typeof raw.key_date_evidence === 'string' ? raw.key_date_evidence.trim() : ''
  // No sentence to point at = an inferred date.
  if (evidence.length < 8) return NO_DATE

  // The sentence must state the day itself: a month with no day is not a date.
  const dayOfMonth = String(Number(day.slice(8, 10)))
  if (!evidence.includes(day) && !new RegExp(`(^|[^0-9])0?${dayOfMonth}(st|nd|rd|th)?([^0-9]|$)`).test(evidence)) return NO_DATE

  const pub = publishedAt ? new Date(publishedAt) : null
  const pubDay = pub && !Number.isNaN(pub.getTime())
    ? Date.UTC(pub.getUTCFullYear(), pub.getUTCMonth(), pub.getUTCDate())
    : null

  // Never the publication date, never a date already past when the article ran.
  if (pubDay !== null && t <= pubDay) return NO_DATE

  const yearWritten = evidence.includes(day.slice(0, 4))
  if (!yearWritten) {
    // The year was supplied by the model: accept only the next occurrence of
    // that day after publication — and only when we know the publication date.
    if (pubDay === null) return NO_DATE
    if (t - pubDay > NO_YEAR_WINDOW_DAYS * 86_400_000) return NO_DATE
  }

  const kind = KEY_DATE_KINDS_LIST.includes(raw.key_date_kind as KeyDateKind) ? (raw.key_date_kind as KeyDateKind) : 'other'
  return { key_date: day, key_date_kind: kind, key_date_evidence: evidence.slice(0, 500) }
}

/** approval_stage is only meaningful on an approval_filing; null elsewhere. */
export function cleanApprovalStage(raw: unknown, signalType: SignalType | string | null | undefined): ApprovalStage | null {
  if (signalType !== 'approval_filing') return null
  return (APPROVAL_STAGES as readonly string[]).includes(raw as string) ? (raw as ApprovalStage) : 'unknown'
}

// ── Who a signal's reason is created for ────────────────────────────────────

// Signal types whose SUBJECT is a firm, not a project. The project may be
// anywhere and of any tenure; what matters is where the firm is.
export const FIRM_SUBJECT_SIGNAL_TYPES: ReadonlySet<string> = new Set(['commission_won', 'competition_shortlist'])

interface ReasonFirmInput {
  signal_type?: string | null
  named_firms?: readonly { firm?: string | null; role?: string | null }[] | null
  developer?: string | null
  architect?: string | null
  // The firms the event is ABOUT, as the analyzer lists them.
  subject_firms?: readonly string[] | null
}

const DESIGN_ROLES = new Set(['architect', 'interior_designer', 'landscape'])

/**
 * Which firm names get a reason for this discovery:
 *   commission_won         the winning firm
 *   competition_shortlist  each finalist — only those based in a focus geo
 *   sales_team_change      the firm coming in
 *   board_deferral         the developer and the architect of record
 *   anything else          every firm the article names (+ developer, architect)
 */
export function reasonFirmNames(input: ReasonFirmInput): { names: string[]; focusGeoOnly: boolean } {
  const named = (input.named_firms ?? []).filter((f) => !!f.firm)
  const subjects = (input.subject_firms ?? []).filter((s) => !!s && s.trim().length > 1)
  const designers = named.filter((f) => DESIGN_ROLES.has(f.role ?? '')).map((f) => f.firm as string)
  const uniq = (xs: (string | null | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x && x.trim().length > 1).map((x) => x.trim()))]

  switch (input.signal_type) {
    case 'commission_won':
      return { names: uniq(subjects.length ? subjects : designers.length ? designers : [input.architect]), focusGeoOnly: false }
    case 'competition_shortlist':
      return { names: uniq(subjects.length ? subjects : designers), focusGeoOnly: true }
    case 'sales_team_change':
      // named_firms never lists brokerages, so the incoming firm only arrives
      // through subject_firms. No subject → no reason, rather than the developer.
      return { names: uniq(subjects), focusGeoOnly: false }
    case 'board_deferral':
      return {
        names: uniq([input.developer, input.architect, ...named.filter((f) => f.role === 'developer' || f.role === 'architect').map((f) => f.firm)]),
        focusGeoOnly: false,
      }
    default:
      return { names: uniq([...named.map((f) => f.firm), input.developer, input.architect]), focusGeoOnly: false }
  }
}

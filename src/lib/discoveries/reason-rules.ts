// When a discovery does NOT give a firm a reason to write (2026-12-01).
//
// On its first day, ingestion created seven reasons and five were dismissed by
// hand:
//   • a Dezeen roundup of thirteen Miami art-week installations became a reason
//     on SOM — a roundup names twenty firms and is about none of them;
//   • a portfolio page for a museum opened in 2023 was classified
//     commission_won and became a reason on Studio Gang, from an analysis that
//     said of itself "the article is thin — classified from the title";
//   • MAISON 171 created reasons on the developer and the sales agency although
//     the launch imagery is public and credited.
//
// A reason is a claim that there is something to write about NOW. These rules
// are the cases where the article cannot support that claim. The discovery is
// still saved — only the reason is withheld. Kept in code, not in the prompt,
// so a prompt edit cannot loosen them. Pure.

// More named firms than one project plausibly has (developer, architect,
// interiors, landscape, operator, a JV partner) reads as a roundup.
export const MAX_FIRMS_FOR_A_REASON = 6
// A selection or award older than this is no longer news.
export const SELECTION_FRESH_DAYS = 90
// Below this much text the analyzers are told to judge from the title alone.
export const THIN_CONTENT_CHARS = 150

export interface ReasonGateInput {
  // null / undefined on the upstream lane, which has no signal_type
  signal_type?: string | null
  // how many firms the article names as attached to the work
  named_firm_count: number
  // the analyzer said it classified from the title, or the text was too short
  thin: boolean
  incumbent_viz?: string | null
  project_stage?: string | null
}

/**
 * An article that is about no firm in particular: an event with no type, or a
 * roundup. Why, or null. Such a row gets no reason AND no key date — the date
 * of an art week is not a date any named firm has to meet.
 */
export function aboutNoOne(input: Pick<ReasonGateInput, 'signal_type' | 'named_firm_count'>): string | null {
  const type = input.signal_type ?? null
  if (type === 'other') return 'signal type "other": no event a mail could be about'
  // A shortlist names every finalist — that is the event, not a roundup.
  if (type !== 'competition_shortlist' && input.named_firm_count > MAX_FIRMS_FOR_A_REASON) {
    return `names ${input.named_firm_count} firms: a roundup`
  }
  return null
}

/** Why this discovery gives no firm a reason to write, or null when it may. */
export function reasonBlock(input: ReasonGateInput): string | null {
  const type = input.signal_type ?? null
  const noOne = aboutNoOne(input)
  if (noOne) return noOne
  if (input.thin) return 'thin article: classified from the title'
  // Launched with imagery. A change of sales team is the exception: its premise
  // is a building already selling, and the incoming team is the one to write to.
  if (type !== 'sales_team_change') {
    if (input.incumbent_viz && input.incumbent_viz.trim()) return `imagery already credited to ${input.incumbent_viz.trim()}`
    if (type === 'sales_launch' || input.project_stage === 'sales_launch') return 'sales already launched'
  }
  return null
}

// A firm's own project page or portfolio entry — a description of work, not
// news of a selection.
const PORTFOLIO_PATH = /\/(projects?|portfolio|our-work|work|works|case-stud(?:y|ies)|projekte?|projets?|proyectos?)(\/|$)/i

export function isPortfolioUrl(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    return PORTFOLIO_PATH.test(new URL(url).pathname)
  } catch {
    return PORTFOLIO_PATH.test(url)
  }
}

export interface SelectionInput {
  signal_type?: string | null
  // the sentence that states the selection, the award or the shortlist
  selection_evidence?: string | null
  // the article's publication date (ISO), when known
  published_at?: string | null
  url?: string | null
}

const SELECTION_TYPES = new Set(['commission_won', 'competition_shortlist'])

/**
 * commission_won and competition_shortlist claim that a firm was JUST chosen.
 * Returns why that claim does not stand, or null when it does (and for every
 * other signal type). A page with no news date, a project or portfolio URL, a
 * story older than 90 days, or an analysis that cannot quote the sentence
 * stating the selection is not one — the processor then stores the row as
 * `other`.
 */
export function selectionBlock(input: SelectionInput, now: Date = new Date()): string | null {
  if (!SELECTION_TYPES.has(input.signal_type ?? '')) return null
  if (isPortfolioUrl(input.url)) return 'a project or portfolio page, not news of a selection'
  const published = input.published_at ? new Date(input.published_at) : null
  if (!published || Number.isNaN(published.getTime())) return 'no news date'
  if (now.getTime() - published.getTime() > SELECTION_FRESH_DAYS * 86_400_000) return `published more than ${SELECTION_FRESH_DAYS} days ago`
  if (!input.selection_evidence || input.selection_evidence.trim().length < 12) return 'no sentence stating the selection'
  return null
}

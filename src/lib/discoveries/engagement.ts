// Engagement is decided by the RELATIONSHIP with a firm, not by its presence in
// the roster (2026-11-30).
//
// Until now any article naming a firm that fuzzy-matched a row in Companies was
// stored work_status='already_engaged' and left the default board. That held
// while "in Companies" meant "we are talking to them". It stopped holding on
// 26–28 Nov, when the pool work loaded people for hundreds of firms that have
// never been written to: a signal about a firm we hold three contacts for and
// have never mailed is the best case in the system, and it was the one hidden.
//
// The vocabulary is firm_pool.crm_relationship, derived from the pipeline stage
// of the leads at the firm:
//
//   no match, none, new_lead          → on the board, plain
//   contacted, held, lost, dormant    → on the board, with the firm badge
//   replied, nurture, won             → already_engaged (a live relationship)
//
// Pure — no I/O — so ingestion, the backfills and the tests share it. The roster
// is loaded once per run by roster-match.loadRelationshipRoster().

import type { CrmRelationship } from '@/lib/types'

// Strip legal suffixes / punctuation so "Oak Row Equities LLC" matches
// "Oak Row Equities".
export function normalizeEntity(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.,()]/g, ' ')
    .replace(/\b(llc|inc|ltd|llp|corp|corporation|company|co|group|partners|holdings)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function entityMatches(a: string, b: string): boolean {
  const na = normalizeEntity(a)
  const nb = normalizeEntity(b)
  if (!na || !nb) return false
  if (na === nb) return true
  // Containment counts when the contained name is distinctive enough.
  return (na.length >= 5 && nb.includes(na)) || (nb.length >= 5 && na.includes(nb))
}

// Best first: what the relationship with the firm amounts to. Same ranking the
// pool snapshot uses (scripts/sync-pool-research.ts).
const STAGE_RANK: readonly [string, CrmRelationship][] = [
  ['Won', 'won'], ['Negotiation', 'replied'], ['Proposal Sent', 'replied'], ['Discovery', 'replied'], ['Replied', 'replied'],
  ['Nurture', 'nurture'], ['Contacted', 'contacted'], ['New Lead', 'new_lead'], ['Held', 'held'], ['Dormant', 'dormant'], ['Lost', 'lost'],
]

/** The firm-level relationship, from the pipeline stages of its leads. */
export function relationshipFromStages(stages: readonly (string | null | undefined)[]): CrmRelationship {
  return STAGE_RANK.find(([stage]) => stages.includes(stage))?.[1] ?? 'none'
}

// A live relationship: the firm answered, is being nurtured, or is a client.
// Only these take a signal off the default board.
export const ENGAGED_RELATIONSHIPS: ReadonlySet<CrmRelationship> = new Set<CrmRelationship>(['replied', 'nurture', 'won'])

export function isEngagedRelationship(r: CrmRelationship | null | undefined): boolean {
  return !!r && ENGAGED_RELATIONSHIPS.has(r)
}

// Which match to report when an article names several roster firms: a live
// relationship first (it decides the verdict), then the firm we know best.
const RELATIONSHIP_RANK: Record<CrmRelationship, number> = {
  won: 0, replied: 1, nurture: 2, contacted: 3, new_lead: 4, held: 5, dormant: 6, lost: 7, none: 8,
}

export interface RosterFirm {
  company_id: string
  company_name: string
  relationship: CrmRelationship
  lead_count: number
}

export interface EngagementMatch {
  entity: string
  company_id: string
  company_name: string
  relationship: CrmRelationship
  lead_count: number
  // true only for replied / nurture / won.
  engaged: boolean
}

/**
 * Match the entities attached to a piece of work against the roster and return
 * the strongest relationship found, or null when no firm matches.
 */
export function matchEngagement(
  entities: readonly (string | null | undefined)[],
  roster: readonly RosterFirm[],
): EngagementMatch | null {
  const names = entities.filter((e): e is string => !!e && e.trim().length > 1)
  if (names.length === 0) return null
  let best: EngagementMatch | null = null
  for (const firm of roster) {
    if (!firm.company_name) continue
    const entity = names.find((e) => entityMatches(e, firm.company_name))
    if (!entity) continue
    if (!best || RELATIONSHIP_RANK[firm.relationship] < RELATIONSHIP_RANK[best.relationship]) {
      best = {
        entity,
        company_id: firm.company_id,
        company_name: firm.company_name,
        relationship: firm.relationship,
        lead_count: firm.lead_count,
        engaged: isEngagedRelationship(firm.relationship),
      }
    }
  }
  return best
}

/**
 * The columns ingestion writes for a CRM cross-reference. A soft match keeps
 * engaged_company_id / name (the card shows the firm badge and the history)
 * without the already_engaged flag; gate-0 keeps the precedence it had: a live
 * relationship wins over it, anything else is rejected by it.
 */
export function engagementColumns(match: EngagementMatch | null, gate0: string | null): {
  already_engaged: boolean
  engaged_company_id: string | null
  engaged_company_name: string | null
  work_status: 'already_engaged' | 'rejected' | 'unworked'
  work_reason: string | null
} {
  const engaged = !!match?.engaged
  return {
    already_engaged: engaged,
    engaged_company_id: match?.company_id || null,
    engaged_company_name: match?.company_name ?? null,
    work_status: engaged ? 'already_engaged' : gate0 ? 'rejected' : 'unworked',
    work_reason: !engaged && gate0 ? `ingestion gate-0: ${gate0}` : null,
  }
}

// ── Which entities decide engagement, per lane ──────────────────────────────

interface EngagementRowLike {
  discovery_kind?: string | null
  main_actors?: string[] | null
  developer?: string | null
  architect?: string | null
  government_body?: string | null
  source_org?: string | null
  named_firms?: { firm?: string | null }[] | null
  verified_principal?: { firm?: string | null } | null
}

/**
 * The firms ATTACHED to the work. On the upstream lane that is the source org
 * and the firms the article names — never suggested_target_firms, which are
 * illustrative examples the model proposes: one example firm that happened to
 * be in Companies used to hide the whole signal.
 */
export function engagementEntities(row: EngagementRowLike): string[] {
  const out: (string | null | undefined)[] =
    row.discovery_kind === 'opportunity_signal'
      ? [row.source_org, ...(row.named_firms ?? []).map((f) => f.firm)]
      : [...(row.main_actors ?? []), row.developer, row.architect, row.government_body]
  out.push(row.verified_principal?.firm)
  return out.filter((e): e is string => !!e && e.trim().length > 1)
}

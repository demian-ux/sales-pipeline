// Event-type gate. The analyzer (lib/prompts/discoveries/analyze.ts) extracts a
// `signal_type`; this module decides which types are off-scope. DROP types are a
// resale, a financing, a completed/opened building, a policy change, a corporate
// PR push, a market roundup, or pure infrastructure — none of which have a future
// imagery window (a project still to be sold or leased from renders). They are
// analyzed (so the decision is auditable) then routed to status='archived' in the
// processor and hard-disqualified in icp.ts. Kept in code, not the prompt, so a
// prompt edit can't silently move the gate. See project_oaki_discovery_icp_scope.

import type { ProjectStage, SignalType, Tenure } from '@/lib/types'

export const DROP_SIGNAL_TYPES: ReadonlySet<SignalType> = new Set<SignalType>([
  'transaction',
  'financing',
  'completion',
  'policy',
  'government_program',
  'corporate_pr',
  'market_roundup',
  'infrastructure',
])

// `other` and any unknown/null value are treated as KEEP — over-include rather
// than silently drop a fuzzy event, matching the pipeline's existing
// "default to watchlist when uncertain" posture.
export function isDropSignalType(signalType: SignalType | string | null | undefined): boolean {
  return !!signalType && DROP_SIGNAL_TYPES.has(signalType as SignalType)
}

// The one financing story that is not off-scope (Demi, 2026-12-22: "que
// cuente"): a loan for a project with units FOR SALE that has not started
// selling. The imagery is still ahead — 146 Biscayne (a $77.5M pre-development
// loan, 354 branded condos, county approvals pending) was archived for being a
// loan. Deliberately narrow: for_sale / mixed tenure AND a stage before sales
// and before construction. A construction loan on a building already going up,
// a hotel with nothing for sale, a rental and a loan on an existing building
// stay DROP.
export const PRE_SALE_STAGES: ReadonlySet<ProjectStage> = new Set<ProjectStage>([
  'pre_entitlement',
  'pre_application',
  'application_pending',
  'entitled',
  'entitled_no_design',
  'design_in_hand',
])

export interface EventGateInput {
  signal_type: SignalType | string | null | undefined
  tenure?: Tenure | string | null
  project_stage?: ProjectStage | string | null
}

export function isPreSaleFinancing(input: EventGateInput): boolean {
  return (
    input.signal_type === 'financing' &&
    (input.tenure === 'for_sale' || input.tenure === 'mixed') &&
    PRE_SALE_STAGES.has(input.project_stage as ProjectStage)
  )
}

// The event-type gate as the processor and the ICP axis apply it: a DROP type,
// except the pre-sale financing above.
export function isDropEvent(input: EventGateInput): boolean {
  return isDropSignalType(input.signal_type) && !isPreSaleFinancing(input)
}

// Short labels for the board card + filter. Only the KEEP types and a couple of
// recoverable DROP types need a human label; the rest render via fallback.
export const SIGNAL_TYPE_LABELS: Record<SignalType, string> = {
  new_development:     'New development',
  approval_filing:     'Approval / filing',
  groundbreaking:      'Groundbreaking',
  sales_launch:        'Sales launch',
  branded_partnership: 'Branded partnership',
  redesign:            'Redesign',
  capital_event:       'Capital event',
  commission_won:      'Commission won',
  competition_shortlist: 'Competition shortlist',
  sales_team_change:   'Sales team change',
  board_deferral:      'Board deferral',
  transaction:         'Transaction',
  financing:           'Financing',
  completion:          'Completion',
  policy:              'Policy',
  government_program:  'Government program',
  corporate_pr:        'Corporate PR',
  market_roundup:      'Market roundup',
  infrastructure:      'Infrastructure',
  other:               'Other',
}

// KEEP types, in board-presentation order — used to build the signal_type filter.
export const KEEP_SIGNAL_TYPES: readonly SignalType[] = [
  'new_development',
  'approval_filing',
  'groundbreaking',
  'sales_launch',
  'branded_partnership',
  'redesign',
  'capital_event',
  // Added 2026-11-30 — the events that put a date on a firm.
  'commission_won',
  'competition_shortlist',
  'sales_team_change',
  'board_deferral',
]

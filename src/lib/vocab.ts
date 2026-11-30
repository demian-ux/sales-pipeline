// Canonical field vocabularies shared by API routes and exposed via GET
// /api/meta so API clients don't have to guess valid values.

import type {
  PipelineStage,
  LeadStatus,
  RelationshipTemperature,
  LinkedInConnectionStatus,
  LinkedInDMStatus,
  LinkedInWarmth,
  InteractionChannel,
  InteractionDirection,
  WorkStatus,
  WorkCategory,
  Geo,
  BriefsStatus,
  PoolStatus,
  FitLevel,
  VerificationStatus,
  CrmRelationship,
  ReplyStatus,
  FirmReasonKind,
  FirmReasonStatus,
  KeyDateKind,
} from './types'

export const PIPELINE_STAGES = ['New Lead', 'Contacted', 'Replied', 'Discovery', 'Proposal Sent', 'Negotiation', 'Won', 'Lost', 'Nurture', 'Dormant', 'Held'] as const satisfies readonly PipelineStage[]
export const LEAD_STATUSES = ['Active', 'Inactive', 'Archived', 'Do Not Contact'] as const satisfies readonly LeadStatus[]
// Statuses that take a lead out of every outreach surface (queues, attention
// cards, stakeholder prioritization, company rosters).
export const RETIRED_LEAD_STATUSES: readonly LeadStatus[] = ['Archived', 'Do Not Contact']
export function isRetiredLead(l: { lead_status?: LeadStatus }): boolean {
  return !!l.lead_status && RETIRED_LEAD_STATUSES.includes(l.lead_status)
}
export const TEMPERATURES = ['Hot', 'Warm', 'Cool', 'Cold'] as const satisfies readonly RelationshipTemperature[]
export const LINKEDIN_CONNECTION_STATUSES = ['Not Connected', 'Connection Ready', 'Connection Sent', 'Connected', 'Unknown'] as const satisfies readonly LinkedInConnectionStatus[]
export const LINKEDIN_DM_STATUSES = ['Not Started', 'DM Ready', 'DM Sent', 'Replied', 'Not Interested', 'Unknown'] as const satisfies readonly LinkedInDMStatus[]
export const LINKEDIN_WARMTHS = ['Passive', 'Aware', 'Connected', 'Warm', 'Engaged', 'Active'] as const satisfies readonly LinkedInWarmth[]
export const INTERACTION_CHANNELS = ['Email', 'LinkedIn', 'Phone', 'Meeting', 'Other'] as const satisfies readonly InteractionChannel[]
export const INTERACTION_DIRECTIONS = ['Inbound', 'Outbound'] as const satisfies readonly InteractionDirection[]

// External-agent friendly interaction types → canonical Sheets channel.
export const INTERACTION_TYPE_TO_CHANNEL: Record<string, InteractionChannel> = {
  call: 'Phone',
  email: 'Email',
  linkedin_dm: 'LinkedIn',
  meeting: 'Meeting',
  letter: 'Other',
}

export const DRAFT_CHANNELS = ['letter', 'email', 'linkedin_dm'] as const
export const DRAFT_STATUSES = ['draft', 'approved', 'sent'] as const

// Discovery work-tracking (2026-07-06). `work_status` is the "did a run act on
// this row" signal; `discovery_status` is the board bucket. Published via
// /api/meta so runs can validate a value before PATCHing (a silent enum drift
// is the worst failure mode for the write-back automation).
export const WORK_STATUSES = ['unworked', 'benched', 'drafted', 'held', 'rejected', 'already_engaged', 'value-batch-consumed'] as const satisfies readonly WorkStatus[]
export const DISCOVERY_BOARD_STATUSES = ['active', 'saved', 'archived'] as const

// Upstream-signal vocabularies (2026-07-10). Published via /api/meta so the
// weekly value-lane run can validate a value before matching/ranking on it.
// WORK_CATEGORIES is the firm-pool join key; the join spans every focus firm
// geo (lib/discoveries/target-geo.ts) and a signal's own geo only orders it.
export const WORK_CATEGORIES = ['development', 'architecture', 'interior_design', 'hospitality_design', 'landscape', 'experiential', 'new_dev_marketing'] as const satisfies readonly WorkCategory[]
export const GEOS = ['nyc', 'south_florida', 'california', 'seattle', 'chicago', 'dc', 'europe', 'middle_east', 'other'] as const satisfies readonly Geo[]
export const BRIEFS_STATUSES = ['unawarded', 'partially_awarded', 'awarded'] as const satisfies readonly BriefsStatus[]

// Firm-pool + value-outreach vocabularies (2026-07-10). Firm categories reuse
// WORK_CATEGORIES (above) so the value-outreach match (category ∩ geo) is exact.
export const POOL_STATUSES = ['active', 'parked', 'candidate', 'excluded', 'converted'] as const satisfies readonly PoolStatus[]
// Firm research vocabularies (2026-11-26e). See FirmPool in lib/types.ts.
export const FIT_LEVELS = ['A', 'B', 'C', 'X'] as const satisfies readonly FitLevel[]
export const VERIFICATION_STATUSES = ['verified', 'unopened', 'no_site', 'discarded_by_name', 'unverified'] as const satisfies readonly VerificationStatus[]
export const CRM_RELATIONSHIPS = ['none', 'new_lead', 'contacted', 'replied', 'nurture', 'won', 'lost', 'dormant', 'held'] as const satisfies readonly CrmRelationship[]
// Reasons to write (2026-11-30). See FirmReason in lib/types.ts.
export const FIRM_REASON_KINDS = ['signal', 'firm_review', 'manual'] as const satisfies readonly FirmReasonKind[]
export const FIRM_REASON_STATUSES = ['open', 'used', 'expired', 'dismissed'] as const satisfies readonly FirmReasonStatus[]
export const KEY_DATE_KINDS = ['hearing', 'approval', 'bid_due', 'presentation', 'sales_launch', 'opening', 'delivery', 'other'] as const satisfies readonly KeyDateKind[]
export const REPLY_STATUSES = ['none', 'replied', 'call', 'brief'] as const satisfies readonly ReplyStatus[]

// Collapse runs of whitespace and trim — names arrive from CSV exports with
// double spaces ("Andrew  Delgado") and stray newlines.
export function cleanName(s?: string): string {
  return (s ?? '').replace(/\s+/g, ' ').trim()
}

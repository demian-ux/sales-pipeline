import { NextResponse } from 'next/server'
import {
  PIPELINE_STAGES,
  LEAD_STATUSES,
  TEMPERATURES,
  LINKEDIN_CONNECTION_STATUSES,
  LINKEDIN_DM_STATUSES,
  LINKEDIN_WARMTHS,
  INTERACTION_CHANNELS,
  INTERACTION_DIRECTIONS,
  INTERACTION_TYPE_TO_CHANNEL,
  DRAFT_CHANNELS,
  DRAFT_STATUSES,
  WORK_STATUSES,
  DISCOVERY_BOARD_STATUSES,
  WORK_CATEGORIES,
  GEOS,
  BRIEFS_STATUSES,
  POOL_STATUSES,
  REPLY_STATUSES,
  FIT_LEVELS,
  VERIFICATION_STATUSES,
  CRM_RELATIONSHIPS,
  FIRM_REASON_KINDS,
  FIRM_REASON_STATUSES,
  KEY_DATE_KINDS,
} from '@/lib/vocab'
import { FOCUS_FIRM_GEOS, HAND_PICKED_FIRM_GEOS, PROJECT_REGIONS } from '@/lib/discoveries/target-geo'

// GET /api/meta — field vocabularies so API clients don't guess valid values.
export async function GET() {
  return NextResponse.json({
    pipeline_stage: PIPELINE_STAGES,
    lead_status: LEAD_STATUSES,
    relationship_temperature: TEMPERATURES,
    linkedin_connection_status: LINKEDIN_CONNECTION_STATUSES,
    linkedin_dm_status: LINKEDIN_DM_STATUSES,
    linkedin_warmth: LINKEDIN_WARMTHS,
    interaction_channel: INTERACTION_CHANNELS,
    interaction_direction: INTERACTION_DIRECTIONS,
    interaction_type_aliases: INTERACTION_TYPE_TO_CHANNEL,
    draft_channel: DRAFT_CHANNELS,
    draft_status: DRAFT_STATUSES,
    discovery_work_status: WORK_STATUSES,
    discovery_status: DISCOVERY_BOARD_STATUSES,
    // Discovery kinds + the accepted query aliases (2026-07-10). The pre-award
    // upstream lane is STORED as 'opportunity_signal'; the API also accepts
    // 'upstream_signal' as an alias on ?discovery_kind= (GET) and ?mode= (ingest).
    discovery_kind: ['project_launch', 'opportunity_signal', 'offering_plan', 'permit_filing'],
    discovery_kind_aliases: { upstream_signal: 'opportunity_signal' },
    // Upstream-signal vocabularies (2026-07-10). work_category + geo are the
    // firm-pool join keys the weekly value-lane run matches on.
    // `work_categories` (fixpack 2026-08-04) is the canonical name the runs
    // validate against before PATCHing; `upstream_work_category` is kept as the
    // legacy alias — same array.
    work_categories: WORK_CATEGORIES,
    upstream_work_category: WORK_CATEGORIES,
    upstream_geo: GEOS,
    // Firm geography (2026-11-26): the geos a signal's firm join spans, in
    // working order. Scope is decided by where the firm is, not the project.
    // chicago + dc hold hand-picked firms only.
    focus_firm_geos: FOCUS_FIRM_GEOS,
    hand_picked_firm_geos: HAND_PICKED_FIRM_GEOS,
    project_regions: PROJECT_REGIONS,
    upstream_briefs_status: BRIEFS_STATUSES,
    // Firm-pool + value-outreach vocabularies (2026-07-10). firm categories
    // reuse upstream_work_category so the value-outreach match is exact.
    firm_pool_status: POOL_STATUSES,
    // Firm research vocabularies (2026-11-26e). fit_level X = researched, does not fit.
    firm_fit_level: FIT_LEVELS,
    firm_verification_status: VERIFICATION_STATUSES,
    firm_crm_relationship: CRM_RELATIONSHIPS,
    // Reasons to write (2026-11-30): /api/firm-reasons.
    firm_reason_kind: FIRM_REASON_KINDS,
    firm_reason_status: FIRM_REASON_STATUSES,
    key_date_kind: KEY_DATE_KINDS,
    value_touch_reply_status: REPLY_STATUSES,
  })
}

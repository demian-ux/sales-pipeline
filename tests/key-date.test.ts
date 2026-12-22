// Key dates and the firm-subject signal types (2026-11-30).
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { cleanKeyDate, cleanApprovalStage, reasonFirmNames } from '../src/lib/discoveries/key-date'
import { isDropEvent, isDropSignalType, isPreSaleFinancing, KEEP_SIGNAL_TYPES, SIGNAL_TYPE_LABELS } from '../src/lib/discoveries/signal-type'
import { computeIcpFit, type IcpFitInput } from '../src/lib/discoveries/icp'
import { gate0Reason } from '../src/lib/discoveries/gate0'

const PUB = '2026-11-30T09:00:00Z'

test('a hearing date with the year written is stored with its sentence', () => {
  const r = cleanKeyDate(
    { key_date: '2027-01-14', key_date_kind: 'hearing', key_date_evidence: 'The board will hear the item on January 14, 2027.' },
    PUB,
  )
  assert.deepEqual(r, { key_date: '2027-01-14', key_date_kind: 'hearing', key_date_evidence: 'The board will hear the item on January 14, 2027.' })
})

test('no date, no sentence, or a malformed date → all null', () => {
  const none = { key_date: null, key_date_kind: null, key_date_evidence: null }
  assert.deepEqual(cleanKeyDate(null, PUB), none)
  assert.deepEqual(cleanKeyDate({ key_date: null }, PUB), none)
  assert.deepEqual(cleanKeyDate({ key_date: '2027-01-14', key_date_evidence: '' }, PUB), none, 'no evidence = inferred')
  assert.deepEqual(cleanKeyDate({ key_date: 'early 2027', key_date_evidence: 'Sales start in early 2027.' }, PUB), none)
  assert.deepEqual(cleanKeyDate({ key_date: '2027-02-31', key_date_evidence: 'due February 31, 2027' }, PUB), none)
})

test('never the publication date, never a date already past', () => {
  const none = { key_date: null, key_date_kind: null, key_date_evidence: null }
  assert.deepEqual(cleanKeyDate({ key_date: '2026-11-30', key_date_evidence: 'Published November 30, 2026.' }, PUB), none)
  assert.deepEqual(cleanKeyDate({ key_date: '2026-11-17', key_date_evidence: 'The commission met on November 17, 2026.' }, PUB), none)
})

test('a year the article did not write is accepted only as the next occurrence', () => {
  // "on January 14" in a 30-Nov-2026 article → 14 Jan 2027 is unambiguous.
  const ok = cleanKeyDate({ key_date: '2027-01-14', key_date_kind: 'hearing', key_date_evidence: 'The board will hear the item on January 14.' }, PUB)
  assert.equal(ok.key_date, '2027-01-14')
  // The 2025-read-as-2026 class of error: a year nobody wrote, more than a year out.
  const far = cleanKeyDate({ key_date: '2028-01-14', key_date_kind: 'hearing', key_date_evidence: 'The board will hear the item on January 14.' }, PUB)
  assert.equal(far.key_date, null)
  // No publication date and no written year: cannot be resolved.
  const blind = cleanKeyDate({ key_date: '2027-01-14', key_date_evidence: 'The board will hear the item on January 14.' }, null)
  assert.equal(blind.key_date, null)
  // No publication date but the year IS written: stands.
  const written = cleanKeyDate({ key_date: '2027-01-14', key_date_evidence: 'Bids are due January 14, 2027.' }, null)
  assert.equal(written.key_date, '2027-01-14')
})

test('an unknown kind degrades to other', () => {
  const r = cleanKeyDate({ key_date: '2027-03-02', key_date_kind: 'vote', key_date_evidence: 'A vote is set for March 2, 2027.' }, PUB)
  assert.equal(r.key_date_kind, 'other')
})

test('approval_stage exists only on approval filings', () => {
  assert.equal(cleanApprovalStage('approved', 'approval_filing'), 'approved')
  assert.equal(cleanApprovalStage('nonsense', 'approval_filing'), 'unknown')
  assert.equal(cleanApprovalStage(null, 'approval_filing'), 'unknown')
  assert.equal(cleanApprovalStage('approved', 'new_development'), null)
})

test('the four new signal types are KEEP, labelled and on the board filter', () => {
  for (const t of ['commission_won', 'competition_shortlist', 'sales_team_change', 'board_deferral'] as const) {
    assert.equal(isDropSignalType(t), false, t)
    assert.ok(KEEP_SIGNAL_TYPES.includes(t), t)
    assert.ok(SIGNAL_TYPE_LABELS[t], t)
  }
  // The brokerage story with no building is still dropped.
  assert.equal(isDropSignalType('corporate_pr'), true)
})

test('a loan for a for-sale project that is not selling yet is not dropped', () => {
  // 146 Biscayne: pre-development loan, condos for sale, approvals pending.
  const biscayne = { signal_type: 'financing', tenure: 'for_sale', project_stage: 'application_pending' }
  assert.equal(isPreSaleFinancing(biscayne), true)
  assert.equal(isDropEvent(biscayne), false)
  assert.equal(isDropEvent({ signal_type: 'financing', tenure: 'mixed', project_stage: 'design_in_hand' }), false)
  // Still dropped: a rental, a hotel with nothing for sale, a refinancing, a
  // building already selling, going up or finished.
  assert.equal(isDropEvent({ signal_type: 'financing', tenure: 'rental', project_stage: 'design_in_hand' }), true)
  assert.equal(isDropEvent({ signal_type: 'financing', tenure: 'unknown', project_stage: 'entitled' }), true)
  for (const stage of ['financing_only', 'sales_launch', 'under_construction', 'built_stabilized']) {
    assert.equal(isDropEvent({ signal_type: 'financing', tenure: 'for_sale', project_stage: stage }), true, stage)
  }
  // The other off-scope events are untouched, whatever the project looks like.
  assert.equal(isDropEvent({ signal_type: 'transaction', tenure: 'for_sale', project_stage: 'entitled' }), true)
  assert.equal(isDropEvent({ signal_type: 'new_development', tenure: 'rental', project_stage: 'financing_only' }), false)
})

const NAMED = [
  { firm: 'Related Companies', role: 'developer' },
  { firm: 'X Architects', role: 'architect' },
  { firm: 'Studio Y', role: 'interior_designer' },
]

test('who gets the reason, by signal type', () => {
  assert.deepEqual(
    reasonFirmNames({ signal_type: 'commission_won', named_firms: NAMED, developer: 'Related Companies', architect: 'X Architects', subject_firms: ['X Architects'] }),
    { names: ['X Architects'], focusGeoOnly: false },
  )
  // No subject listed: the designers the article names, never the developer.
  assert.deepEqual(reasonFirmNames({ signal_type: 'commission_won', named_firms: NAMED, developer: 'Related Companies' }).names, ['X Architects', 'Studio Y'])

  const shortlist = reasonFirmNames({ signal_type: 'competition_shortlist', named_firms: NAMED, subject_firms: ['X Architects', 'Studio Y', 'Z Lisboa'] })
  assert.deepEqual(shortlist, { names: ['X Architects', 'Studio Y', 'Z Lisboa'], focusGeoOnly: true })

  assert.deepEqual(reasonFirmNames({ signal_type: 'sales_team_change', named_firms: NAMED, developer: 'Related Companies', subject_firms: ['Corcoran Sunshine'] }).names, ['Corcoran Sunshine'])
  assert.deepEqual(reasonFirmNames({ signal_type: 'sales_team_change', named_firms: NAMED, developer: 'Related Companies' }).names, [], 'no incoming firm named → no reason')

  assert.deepEqual(reasonFirmNames({ signal_type: 'board_deferral', named_firms: NAMED, developer: 'Related Companies', architect: 'X Architects' }).names, ['Related Companies', 'X Architects'])

  assert.deepEqual(reasonFirmNames({ signal_type: 'new_development', named_firms: NAMED, developer: 'Related Companies', architect: 'X Architects' }).names, ['Related Companies', 'X Architects', 'Studio Y'])
})

test('commission_won: a NY firm designing a Nashville hotel passes gate-0 and is not disqualified', () => {
  assert.equal(
    gate0Reason({ title: 'X Architects selected to design Y hotel in Nashville', region: 'US Other', country: 'United States', named_firm_geos: ['nyc'] }),
    null,
  )
  // …and a commission abroad passes on the firm's geography, not the project's.
  assert.equal(
    gate0Reason({ title: 'X Architects selected to design a resort in Portugal', region: 'Europe', country: 'Portugal', named_firm_geos: ['nyc'] }),
    null,
  )
  const base: IcpFitInput = {
    signal_type: 'commission_won', tenure: 'owner_occupied', has_for_sale_residential: false, project_stage: 'pre_entitlement',
    deployment_horizon: null, sector_fit: 'low', viz_buyer_role: 'architect', est_scale_vs_floor: 'unknown', incumbent_viz: null,
    region: 'US Other', country: 'United States', named_firm_geos: ['nyc'],
  }
  assert.notEqual(computeIcpFit(base).fit_tier, 'disqualified')
  // The same project as an ordinary launch IS disqualified — the carve-out is narrow.
  assert.equal(computeIcpFit({ ...base, signal_type: 'new_development' }).fit_tier, 'disqualified')
})

// ── 2026-12-01: what the first backfill pass got wrong ───────────────────────

test('a month with no day is not a date, whatever day the model picks', () => {
  const none = { key_date: null, key_date_kind: null, key_date_evidence: null }
  assert.deepEqual(
    cleanKeyDate({ key_date: '2027-03-01', key_date_kind: 'delivery', key_date_evidence: 'Completion is targeted for March 2027, according to the press release.' }, PUB),
    none,
  )
  // the day stated in any of its usual forms stands
  for (const evidence of ['The board is scheduled to hear the application on Dec. 8.', 'Hearing set for the 8th of December.', 'Deadline: 08 December 2026, 2pm']) {
    assert.equal(cleanKeyDate({ key_date: '2026-12-08', key_date_kind: 'hearing', key_date_evidence: evidence }, PUB).key_date, '2026-12-08', evidence)
  }
  // "18" does not state the 8th
  assert.deepEqual(cleanKeyDate({ key_date: '2026-12-08', key_date_kind: 'hearing', key_date_evidence: 'The board meets on Dec. 18 to hear it.' }, PUB), none)
})

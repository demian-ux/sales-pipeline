// Engagement by relationship (2026-11-30): a signal is hidden only when a firm
// attached to the work has a LIVE relationship — never because the firm merely
// sits in Companies, and never because of an example firm.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  relationshipFromStages,
  matchEngagement,
  engagementColumns,
  engagementEntities,
  type RosterFirm,
} from '../src/lib/discoveries/engagement'

const firm = (name: string, stages: string[]): RosterFirm => ({
  company_id: `co_${name.toLowerCase().replace(/\W+/g, '_')}`,
  company_name: name,
  relationship: relationshipFromStages(stages),
  lead_count: stages.length,
})

const ROSTER: RosterFirm[] = [
  firm('Rockwell Group', ['New Lead', 'New Lead', 'New Lead']),
  firm('Related Companies', ['Contacted', 'New Lead']),
  firm('Arquitectonica', ['Replied', 'New Lead']),
  firm('Meyer Davis', ['Nurture']),
  firm('Fort Partners', ['Won']),
  firm('Empty Shell Studio', []),
  firm('Naftali Group', ['Held']),
]

test('relationship is the best stage among the leads', () => {
  assert.equal(relationshipFromStages([]), 'none')
  assert.equal(relationshipFromStages(['New Lead', 'New Lead']), 'new_lead')
  assert.equal(relationshipFromStages(['New Lead', 'Contacted']), 'contacted')
  assert.equal(relationshipFromStages(['Contacted', 'Proposal Sent']), 'replied')
  assert.equal(relationshipFromStages(['Lost', 'Dormant']), 'dormant')
  assert.equal(relationshipFromStages(['Replied', 'Won']), 'won')
})

test('a firm whose leads are all New Lead lands unworked, with the firm badge', () => {
  const crm = matchEngagement(engagementEntities({ developer: 'Some Developer', architect: 'Rockwell Group' }), ROSTER)
  const cols = engagementColumns(crm, null)
  assert.equal(cols.work_status, 'unworked')
  assert.equal(cols.already_engaged, false)
  assert.equal(cols.engaged_company_name, 'Rockwell Group')
  assert.equal(cols.work_reason, null)
})

test('contacted / held keep the row on the board, badged', () => {
  for (const name of ['Related Companies', 'Naftali Group']) {
    const cols = engagementColumns(matchEngagement([name], ROSTER), null)
    assert.equal(cols.work_status, 'unworked', name)
    assert.equal(cols.already_engaged, false, name)
    assert.equal(cols.engaged_company_name, name)
  }
})

test('replied / nurture / won hide the row as already_engaged', () => {
  for (const name of ['Arquitectonica', 'Meyer Davis', 'Fort Partners']) {
    const cols = engagementColumns(matchEngagement([name], ROSTER), null)
    assert.equal(cols.work_status, 'already_engaged', name)
    assert.equal(cols.already_engaged, true, name)
  }
})

test('a live relationship wins over a merely-held firm named in the same article', () => {
  const crm = matchEngagement(['Rockwell Group', 'Related Companies', 'Meyer Davis'], ROSTER)
  assert.equal(crm?.company_name, 'Meyer Davis')
  assert.equal(crm?.engaged, true)
})

test('gate-0 keeps its precedence: it rejects unless the relationship is live', () => {
  const soft = engagementColumns(matchEngagement(['Rockwell Group'], ROSTER), 'off-geo: Lisbon')
  assert.equal(soft.work_status, 'rejected')
  assert.equal(soft.work_reason, 'ingestion gate-0: off-geo: Lisbon')
  assert.equal(soft.engaged_company_name, 'Rockwell Group')

  const live = engagementColumns(matchEngagement(['Fort Partners'], ROSTER), 'off-geo: Lisbon')
  assert.equal(live.work_status, 'already_engaged')
  assert.equal(live.work_reason, null)

  assert.equal(engagementColumns(null, 'off-geo: Lisbon').work_status, 'rejected')
  assert.equal(engagementColumns(null, null).work_status, 'unworked')
})

test('upstream lane: an example firm never decides engagement', () => {
  // Fort Partners (a client) is only an illustrative example here.
  const row = {
    discovery_kind: 'opportunity_signal',
    source_org: 'City of Nashville',
    named_firms: [{ firm: 'Rockwell Group' }],
    suggested_target_firms: [{ firm: 'Fort Partners' }, { firm: 'Arquitectonica' }],
  }
  const entities = engagementEntities(row)
  assert.deepEqual(entities, ['City of Nashville', 'Rockwell Group'])
  const cols = engagementColumns(matchEngagement(entities, ROSTER), null)
  assert.equal(cols.work_status, 'unworked')
  assert.equal(cols.engaged_company_name, 'Rockwell Group')
})

test('upstream lane: a named firm with a live relationship still hides the row', () => {
  const entities = engagementEntities({ discovery_kind: 'opportunity_signal', source_org: 'Port Authority', named_firms: [{ firm: 'Arquitectonica' }] })
  assert.equal(engagementColumns(matchEngagement(entities, ROSTER), null).work_status, 'already_engaged')
})

test('launch lane reads the actors, not source_org / named_firms', () => {
  const entities = engagementEntities({
    main_actors: ['Related Companies'], developer: 'Related Companies', architect: null, government_body: 'NYC DOB',
    verified_principal: { firm: 'Fort Partners' },
  })
  assert.deepEqual(entities, ['Related Companies', 'Related Companies', 'NYC DOB', 'Fort Partners'])
})

test('no roster match → null, plain unworked row', () => {
  assert.equal(matchEngagement(['Nobody Architects'], ROSTER), null)
  const cols = engagementColumns(null, null)
  assert.equal(cols.engaged_company_name, null)
  assert.equal(cols.already_engaged, false)
})

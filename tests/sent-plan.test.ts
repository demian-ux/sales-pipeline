// The lead learns about the send (2026-12-01): what a batch of Gmail Sent means
// for the Leads sheet and the Interactions log.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseAddresses, planSentSync, sentDay, type SentMessage } from '../src/lib/gmail/sent-plan'
import { firmRelationships, firmsByLead, relationshipChanges } from '../src/lib/firm-pool/relationship'
import type { Interaction, Lead } from '../src/lib/types'

const at = (iso: string) => Date.parse(iso)
const lead = (id: string, email: string, over: Partial<Lead> = {}): Lead =>
  ({ lead_id: id, company_id: `co_${id}`, full_name: id, email, pipeline_stage: 'New Lead', lead_status: 'Active', ...over }) as Lead
const msg = (id: string, to: string[], iso: string, thread = `t_${id}`): SentMessage =>
  ({ message_id: id, thread_id: thread, sent_ms: at(iso), subject: `subject ${id}`, recipients: to })
const logged = (leadId: string, over: Partial<Interaction>): Interaction =>
  ({ interaction_id: 'x', lead_id: leadId, company_id: '', channel: 'Email', direction: 'Outbound', created_at: '', ...over }) as Interaction

test('addresses come out of To / Cc / Bcc headers, lowercased and once each', () => {
  assert.deepEqual(
    parseAddresses('Craig Wood <Craig.Wood@Cape.com>, "Nelson, Julie" <julie@bksk.com>', 'craig.wood@cape.com', undefined),
    ['craig.wood@cape.com', 'julie@bksk.com'],
  )
  assert.deepEqual(parseAddresses('', null), [])
})

test('the day a mail was sent is the day on the sender’s calendar', () => {
  // 01:30 UTC on the 19th is 22:30 on the 18th in Buenos Aires.
  assert.equal(sentDay(at('2026-11-19T01:30:00Z')), '2026-11-18')
  assert.equal(sentDay(at('2026-11-18T15:00:00Z')), '2026-11-18')
})

test('a cadence to a New Lead: three interactions, Contacted, last touch = last mail', () => {
  const plan = planSentSync(
    [
      msg('m1', ['craig@cape.com'], '2026-11-04T15:00:00Z'),
      msg('m3', ['craig@cape.com'], '2026-11-18T15:00:00Z'),
      msg('m2', ['craig@cape.com'], '2026-11-11T15:00:00Z'),
      msg('m9', ['someone@else.com'], '2026-11-12T15:00:00Z'),
    ],
    [lead('craig', 'Craig@Cape.com')],
    [],
  )
  assert.equal(plan.interactions.length, 3)
  assert.deepEqual(plan.interactions.map((i) => i.sent_at), ['2026-11-04', '2026-11-11', '2026-11-18'])
  assert.ok(plan.interactions.every((i) => i.channel === 'Email' && i.direction === 'Outbound' && i.gmail_message_id))
  assert.deepEqual(plan.leadChanges.map((c) => [c.lead_id, c.mails, c.updates]), [
    ['craig', 3, { pipeline_stage: 'Contacted', last_touch_date: '2026-11-18' }],
  ])
  assert.equal(plan.leadChanges[0].prior_stage, 'New Lead')
  assert.deepEqual(
    { ...plan.stats },
    { messages: 4, messages_to_leads: 3, leads_matched: 1, interactions_new: 3, already_logged: 0, stage_advanced: 1, touch_dates_moved: 1, advanced_from_log: 0 },
  )
})

test('a mail already logged is not logged twice', () => {
  const leads = [lead('a', 'a@x.com', { pipeline_stage: 'Contacted', last_touch_date: '2026-11-18' })]
  const messages = [msg('m1', ['a@x.com'], '2026-11-18T15:00:00Z', 't1'), msg('m2', ['a@x.com'], '2026-11-18T16:00:00Z', 't1')]

  // by Gmail message id (a row this pass wrote before)
  let plan = planSentSync(messages, leads, [logged('a', { gmail_message_id: 'm1', gmail_thread_id: 't1', sent_at: '2026-11-18' })])
  assert.deepEqual(plan.interactions.map((i) => i.gmail_message_id), ['m2'], 'a second mail in the thread that day is its own row')

  // by lead + day + thread (a log-send row: thread, no message id)
  plan = planSentSync([messages[0]], leads, [logged('a', { gmail_thread_id: 't1', sent_at: '2026-11-18' })])
  assert.equal(plan.interactions.length, 0)
  assert.equal(plan.stats.already_logged, 1)

  // by lead + day (a row a person typed: no ids at all)
  plan = planSentSync([messages[0]], leads, [logged('a', { sent_at: '2026-11-18' })])
  assert.equal(plan.interactions.length, 0)

  // a different thread the same day is a different mail
  plan = planSentSync([messages[0]], leads, [logged('a', { gmail_thread_id: 'other', sent_at: '2026-11-18' })])
  assert.equal(plan.interactions.length, 1)

  // an INBOUND row never hides an outbound mail
  plan = planSentSync([messages[0]], leads, [logged('a', { direction: 'Inbound', gmail_thread_id: 't1', sent_at: '2026-11-18' })])
  assert.equal(plan.interactions.length, 1)

  assert.equal(plan.leadChanges.length, 0, 'already Contacted, touch date already there: nothing to write on the lead')
})

test('only New Lead advances; a stage set by a person or a reply is never overridden', () => {
  const stages = ['Replied', 'Held', 'Nurture', 'Dormant', 'Lost', 'Won', 'Contacted'] as const
  const leads = stages.map((s, i) => lead(`l${i}`, `l${i}@x.com`, { pipeline_stage: s }))
  const plan = planSentSync(leads.map((l, i) => msg(`m${i}`, [l.email as string], '2026-11-20T15:00:00Z')), leads, [])
  assert.equal(plan.stats.stage_advanced, 0)
  assert.ok(plan.leadChanges.every((c) => c.updates.pipeline_stage === undefined && c.updates.last_touch_date === '2026-11-20'))
})

test('last_touch_date only moves forward', () => {
  const plan = planSentSync(
    [msg('m1', ['a@x.com'], '2026-10-01T15:00:00Z')],
    [lead('a', 'a@x.com', { pipeline_stage: 'Contacted', last_touch_date: '2026-11-25' })],
    [],
  )
  assert.equal(plan.interactions.length, 1, 'the old mail is still logged')
  assert.equal(plan.leadChanges.length, 0, 'but the touch date does not go back')
})

test('one mail to two leads logs one interaction on each', () => {
  const plan = planSentSync([msg('m1', ['a@x.com', 'b@x.com'], '2026-11-20T15:00:00Z')], [lead('a', 'a@x.com'), lead('b', 'b@x.com')], [])
  assert.deepEqual(plan.interactions.map((i) => i.lead_id).sort(), ['a', 'b'])
  assert.equal(plan.stats.messages_to_leads, 1)
})

test('a New Lead with a mail someone already logged is advanced too', () => {
  const plan = planSentSync([], [lead('a', 'a@x.com'), lead('b', 'b@x.com')], [logged('a', { sent_at: '2026-09-03' }), logged('b', { direction: 'Inbound', sent_at: '2026-09-03' })])
  assert.deepEqual(plan.leadChanges.map((c) => [c.lead_id, c.updates]), [['a', { pipeline_stage: 'Contacted', last_touch_date: '2026-09-03' }]])
  assert.equal(plan.stats.advanced_from_log, 1)
})

test('a mail to a Do Not Contact lead is logged and reported', () => {
  const plan = planSentSync([msg('m1', ['a@x.com'], '2026-11-20T15:00:00Z')], [lead('a', 'a@x.com', { lead_status: 'Do Not Contact' })], [])
  assert.equal(plan.interactions.length, 1)
  assert.deepEqual(plan.do_not_contact, [{ lead_id: 'a', full_name: 'a', last_sent: '2026-11-20' }])
})

// ── the firm's relationship follows its leads ───────────────────────────────

const firms = [
  { firm_id: 'f-cape', name: 'Cape Advisors', linked_company_id: 'co_cape', crm_relationship: 'new_lead', crm_leads: 1 },
  { firm_id: 'f-bksk', name: 'BKSK Architects', linked_company_id: null, crm_relationship: 'none', crm_leads: 0 },
  { firm_id: 'f-empty', name: 'Nobody Loaded', linked_company_id: null, crm_relationship: 'none', crm_leads: 0 },
]

test('a lead belongs to a firm by its linked company, or by the same name', () => {
  const leads = [
    { lead_id: 'l1', company_id: 'co_cape', company_name: 'Cape Advisors Inc', pipeline_stage: 'Contacted' },
    { lead_id: 'l2', company_id: 'co_other', company_name: 'BKSK Architects LLP', pipeline_stage: 'New Lead' },
    { lead_id: 'l3', company_id: 'co_x', company_name: 'Somebody Else', pipeline_stage: 'Won' },
  ]
  assert.deepEqual([...firmsByLead(firms, leads)], [['l1', ['f-cape']], ['l2', ['f-bksk']]])
  const rel = firmRelationships(firms, leads)
  assert.deepEqual(rel.get('f-cape'), { relationship: 'contacted', leads: 1 })
  assert.deepEqual(rel.get('f-bksk'), { relationship: 'new_lead', leads: 1 })
  assert.deepEqual(rel.get('f-empty'), { relationship: 'none', leads: 0 })
})

test('only the firms whose snapshot is stale are rewritten', () => {
  const leads = [{ lead_id: 'l1', company_id: 'co_cape', company_name: 'Cape Advisors', pipeline_stage: 'Contacted' }]
  assert.deepEqual(relationshipChanges(firms, leads), [
    { firm_id: 'f-cape', name: 'Cape Advisors', from: 'new_lead', to: 'contacted', leads_from: 1, leads_to: 1 },
  ])
})

test('two pool rows linked to the same CRM company both see its leads', () => {
  // The pool holds duplicates and loose links; "last link wins" left one of them reading "none".
  const twins = [
    { firm_id: 'f1', name: '!melk', linked_company_id: 'co_melk' },
    { firm_id: 'f2', name: '!melk landscape architecture & urban design', linked_company_id: 'co_melk' },
  ]
  const leads = [{ lead_id: 'l1', company_id: 'co_melk', company_name: '!melk landscape architecture & urban design', pipeline_stage: 'Held' }]
  const rel = firmRelationships(twins, leads)
  assert.deepEqual(rel.get('f1'), { relationship: 'held', leads: 1 })
  assert.deepEqual(rel.get('f2'), { relationship: 'held', leads: 1 }, 'matched by link and by name: counted once')
  assert.deepEqual(firmsByLead(twins, leads).get('l1'), ['f1', 'f2'])
})

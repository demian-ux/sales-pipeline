// Firm review queue (2026-11-30): which pool firms a run analyses next.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { reviewQueue, reviewBlock, defaultNextReview, type ReviewQueueContext } from '../src/lib/firm-pool/review'
import type { FirmPool } from '../src/lib/types'

const TODAY = '2026-11-30'
type F = Pick<FirmPool, 'firm_id' | 'name' | 'pool_status' | 'signal_ref' | 'fit_level' | 'crm_relationship' | 'categories' | 'geo' | 'last_reviewed_at' | 'next_review_at'>
const firm = (id: string, over: Partial<F> = {}): F => ({
  firm_id: id, name: id, pool_status: 'active', signal_ref: null, fit_level: 'A', crm_relationship: 'none',
  categories: ['architecture'], geo: 'nyc', last_reviewed_at: null, next_review_at: null, ...over,
})
const ctx = (over: Partial<ReviewQueueContext> = {}): ReviewQueueContext => ({
  today: TODAY, openReasonFirmIds: new Set(), lastTouch: new Map(), ...over,
})

test('A firms with people loaded come first, then A without, then B', () => {
  const firms = [
    firm('b-loaded', { fit_level: 'B', crm_relationship: 'new_lead' }),
    firm('a-empty'),
    firm('a-loaded', { crm_relationship: 'new_lead' }),
    firm('a-contacted', { crm_relationship: 'contacted' }),
    firm('b-empty', { fit_level: 'B' }),
  ]
  assert.deepEqual(reviewQueue(firms, ctx()).map((f) => f.firm_id), ['a-loaded', 'a-empty', 'a-contacted', 'b-loaded', 'b-empty'])
})

test('never-reviewed firms go before reviewed ones; then the oldest review first', () => {
  const firms = [
    firm('reviewed-oct', { last_reviewed_at: '2026-10-01' }),
    firm('never'),
    firm('reviewed-aug', { last_reviewed_at: '2026-08-15' }),
  ]
  assert.deepEqual(reviewQueue(firms, ctx()).map((f) => f.firm_id), ['never', 'reviewed-aug', 'reviewed-oct'])
})

test('a firm reviewed today does not come back until its next_review_at', () => {
  const f = firm('waiting', { last_reviewed_at: TODAY, next_review_at: defaultNextReview(TODAY) })
  assert.equal(defaultNextReview(TODAY), '2027-02-13')
  assert.equal(reviewQueue([f], ctx()).length, 0)
  assert.equal(reviewBlock(f, ctx()), 'comes back 2027-02-13')
  assert.equal(reviewQueue([f], ctx({ today: '2027-02-12' })).length, 0)
  assert.equal(reviewQueue([f], ctx({ today: '2027-02-13' })).length, 1)
})

test('out of the queue: wrong status, campaign firm, open reason, recent touch', () => {
  assert.equal(reviewBlock(firm('x', { pool_status: 'excluded' }), ctx()), 'pool status excluded')
  assert.equal(reviewBlock(firm('x', { pool_status: 'candidate' }), ctx()), 'pool status candidate')
  assert.equal(reviewBlock(firm('x', { signal_ref: 'campaign:luxury-homes' }), ctx()), 'campaign firm')
  assert.equal(reviewBlock(firm('x'), ctx({ openReasonFirmIds: new Set(['x']) })), 'has an open reason')
  // 21 days: touched 20 days ago is still quiet time; 21 days ago is not.
  assert.equal(reviewBlock(firm('x'), ctx({ lastTouch: new Map([['x', '2026-11-10T15:00:00Z']]) })), 'touched 2026-11-10')
  assert.equal(reviewBlock(firm('x'), ctx({ lastTouch: new Map([['x', '2026-11-09T15:00:00Z']]) })), null)
  assert.equal(reviewBlock(firm('x', { pool_status: 'parked' }), ctx()), null)
})

test('filters: fit level, category and geo', () => {
  const firms = [
    firm('a-nyc-arch'),
    firm('b-sf-hosp', { fit_level: 'B', geo: 'california', categories: ['hospitality_design'] }),
    firm('c-nyc', { fit_level: 'C' }),
    firm('no-level', { fit_level: null }),
  ]
  assert.deepEqual(reviewQueue(firms, ctx(), { fitLevels: ['A', 'B'] }).map((f) => f.firm_id), ['a-nyc-arch', 'b-sf-hosp'])
  assert.deepEqual(reviewQueue(firms, ctx(), { fitLevels: ['A'] }).map((f) => f.firm_id), ['a-nyc-arch'])
  assert.deepEqual(reviewQueue(firms, ctx(), { fitLevels: ['A', 'B'], category: 'hospitality_design' }).map((f) => f.firm_id), ['b-sf-hosp'])
  assert.deepEqual(reviewQueue(firms, ctx(), { fitLevels: ['A', 'B'], geo: 'nyc' }).map((f) => f.firm_id), ['a-nyc-arch'])
})

// ── 2026-12-01: a firm with a mail already in the pipe is not reviewed ───────

test('a firm whose reason was used in the last 21 days stays out', () => {
  const firms = [firm('used-today'), firm('used-long-ago'), firm('free')]
  const c = ctx({ reasonUsedAt: new Map([['used-today', '2026-11-30T14:00:00Z'], ['used-long-ago', '2026-10-01T14:00:00Z']]) })
  assert.deepEqual(reviewQueue(firms, c).map((f) => f.firm_id).sort(), ['free', 'used-long-ago'])
  assert.equal(reviewBlock(firms[0], c), 'reason used 2026-11-30')
})

test('a firm with a draft waiting to go out stays out', () => {
  // BKSK came up for review while a first mail to Julie Nelson sat scheduled for 3-Dec.
  const firms = [firm('bksk'), firm('free')]
  const c = ctx({ mailInPipe: new Map([['bksk', 'draft to Julie Nelson, saved 2026-11-30']]) })
  assert.deepEqual(reviewQueue(firms, c).map((f) => f.firm_id), ['free'])
  assert.equal(reviewBlock(firms[0], c), 'mail in the pipe: draft to Julie Nelson, saved 2026-11-30')
})

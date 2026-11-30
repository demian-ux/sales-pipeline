// Reasons to write (2026-11-30): which pool firms a signal lands on, and when a
// reason stops being one.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { matchPoolFirm, reasonTargets, defaultExpiry, daysUntil, isClientFirm, reasonRow, type PoolFirmRef } from '../src/lib/firm-pool/reasons'

const POOL: PoolFirmRef[] = [
  { firm_id: 'f1', name: 'Rockwell Group', pool_status: 'active', geo: 'nyc' },
  { firm_id: 'f2', name: 'Rockwell Group Europe', pool_status: 'active', geo: 'europe' },
  { firm_id: 'f3', name: 'Meyer Davis', pool_status: 'excluded', exclusion_reason: 'engaged CRM account', geo: 'nyc' },
  { firm_id: 'f4', name: 'Generic Builders', pool_status: 'excluded', exclusion_reason: 'does not fit: builder only', geo: 'south_florida' },
  { firm_id: 'f5', name: 'Arquitectonica', pool_status: 'parked', geo: 'south_florida' },
  { firm_id: 'f6', name: 'Studio Lisboa', pool_status: 'active', geo: 'other' },
]

test('an exact name wins over a longer pool name that contains it', () => {
  assert.equal(matchPoolFirm('Rockwell Group', POOL)?.firm_id, 'f1')
  assert.equal(matchPoolFirm('Rockwell Group Europe', POOL)?.firm_id, 'f2')
  assert.equal(matchPoolFirm('Rockwell Group LLC', POOL)?.firm_id, 'f1')
})

test('containment resolves to the most specific pool name, and to nothing when unknown', () => {
  assert.equal(matchPoolFirm('Arquitectonica Interiors', POOL)?.firm_id, 'f5')
  assert.equal(matchPoolFirm('Nobody & Sons', POOL), null)
  assert.equal(matchPoolFirm('', POOL), null)
})

test('a discovery naming two pool firms lands on both, once each', () => {
  const targets = reasonTargets(['Rockwell Group', 'Arquitectonica', 'Rockwell Group', null, 'Unknown Studio'], POOL)
  assert.deepEqual(targets.map((t) => t.firm.firm_id), ['f1', 'f5'])
})

test('a firm excluded for not fitting gets no reason; a client does', () => {
  const targets = reasonTargets(['Generic Builders', 'Meyer Davis'], POOL)
  assert.deepEqual(targets.map((t) => t.firm.firm_id), ['f3'])
  assert.equal(isClientFirm(POOL[2]), true)
  assert.equal(isClientFirm(POOL[3]), false)
  assert.equal(isClientFirm({ pool_status: 'active', crm_relationship: 'won' }), true)
})

test('focusGeoOnly keeps only finalists based in a focus geo', () => {
  const targets = reasonTargets(['Rockwell Group', 'Studio Lisboa', 'Rockwell Group Europe'], POOL, { focusGeoOnly: true })
  assert.deepEqual(targets.map((t) => t.firm.firm_id), ['f1'])
})

test('a reason expires on its key date, else 45 days after it was created', () => {
  assert.equal(defaultExpiry('2027-01-14'), '2027-01-14')
  assert.equal(defaultExpiry(null, new Date('2026-11-30T12:00:00Z')), '2027-01-14')
  assert.equal(defaultExpiry(undefined, new Date('2026-12-01T00:00:00Z')), '2027-01-15')
})

test('days left are whole days from today', () => {
  const today = new Date('2026-11-30T18:30:00Z')
  assert.equal(daysUntil('2026-11-30', today), 0)
  assert.equal(daysUntil('2027-01-14', today), 45)
  assert.equal(daysUntil('2026-11-25', today), -5)
})

test('a row without a date carries no date kind; with a date it defaults to other', () => {
  const undated = reasonRow('f1', { kind: 'manual', reason: '  New hotel commission  ', created_by: 'run', key_date_kind: 'hearing' })
  assert.equal(undated.key_date, null)
  assert.equal(undated.key_date_kind, null)
  assert.equal(undated.reason, 'New hotel commission')
  assert.equal(undated.status, 'open')
  const dated = reasonRow('f1', { kind: 'signal', reason: 'x', created_by: 'ingest', key_date: '2027-02-01', discovery_id: 'd1' })
  assert.equal(dated.key_date_kind, 'other')
  assert.equal(dated.expires_at, '2027-02-01')
  assert.equal(dated.discovery_id, 'd1')
})

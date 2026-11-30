// Sources read by hand (2026-11-30): when one is due for a reading.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { manualSourceState, readAgoLabel, DEFAULT_CHECK_EVERY_DAYS } from '../src/lib/discoveries/manual-sources'

const NOW = new Date('2026-11-30T15:00:00Z')

test('a source never read is due', () => {
  const s = manualSourceState({ check_every_days: 7, last_checked_at: null }, NOW)
  assert.deepEqual(s, { check_every_days: 7, days_since_checked: null, due: true })
  assert.equal(readAgoLabel(s), 'nunca leída')
})

test('due once check_every_days have passed', () => {
  const fresh = manualSourceState({ check_every_days: 7, last_checked_at: '2026-11-27T10:00:00Z' }, NOW)
  assert.equal(fresh.days_since_checked, 3)
  assert.equal(fresh.due, false)
  assert.equal(readAgoLabel(fresh), 'leída hace 3 días')
  const due = manualSourceState({ check_every_days: 7, last_checked_at: '2026-11-23T10:00:00Z' }, NOW)
  assert.equal(due.days_since_checked, 7)
  assert.equal(due.due, true)
})

test('no interval set → weekly', () => {
  const s = manualSourceState({ check_every_days: null, last_checked_at: '2026-11-29T16:00:00Z' }, NOW)
  assert.equal(s.check_every_days, DEFAULT_CHECK_EVERY_DAYS)
  assert.equal(s.days_since_checked, 0)
  assert.equal(readAgoLabel(s), 'leída hoy')
  assert.equal(readAgoLabel(manualSourceState({ last_checked_at: '2026-11-29T10:00:00Z' }, NOW)), 'leída hace 1 día')
})

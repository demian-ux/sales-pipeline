// When a discovery gives no firm a reason to write (2026-12-01). The cases are
// the reasons ingestion created on its first day and a person had to dismiss.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { aboutNoOne, isPortfolioUrl, reasonBlock, selectionBlock } from '../src/lib/discoveries/reason-rules'

const NOW = new Date('2026-12-01T12:00:00Z')
const ok = { signal_type: 'approval_filing', named_firm_count: 2, thin: false, incumbent_viz: null, project_stage: 'application_pending' }

test('a normal filing naming a developer and an architect still gives a reason', () => {
  assert.equal(reasonBlock(ok), null)
})

test('a Dezeen roundup of thirteen installations: no reason, and no key date', () => {
  // signal_type "other", SOM among many names, key_date 5-Dec
  assert.match(reasonBlock({ ...ok, signal_type: 'other', named_firm_count: 9 }) ?? '', /other/)
  assert.match(aboutNoOne({ signal_type: 'other', named_firm_count: 9 }) ?? '', /other/)
  // even typed as a real event, more than six firms is a roundup
  assert.match(reasonBlock({ ...ok, signal_type: 'new_development', named_firm_count: 7 }) ?? '', /roundup/)
  assert.equal(reasonBlock({ ...ok, named_firm_count: 6 }), null, 'six firms is still one project')
})

test('a shortlist names every finalist: that is the event, not a roundup', () => {
  assert.equal(reasonBlock({ ...ok, signal_type: 'competition_shortlist', named_firm_count: 8 }), null)
  assert.equal(aboutNoOne({ signal_type: 'competition_shortlist', named_firm_count: 8 }), null)
})

test('the upstream lane has no signal_type: only the roundup and thin rules apply', () => {
  assert.equal(reasonBlock({ named_firm_count: 3, thin: false }), null)
  assert.match(reasonBlock({ named_firm_count: 3, thin: true }) ?? '', /thin/)
  assert.match(reasonBlock({ named_firm_count: 12, thin: false }) ?? '', /roundup/)
})

test('an analysis that says it read only the title is saved without a reason', () => {
  assert.match(reasonBlock({ ...ok, thin: true }) ?? '', /thin/)
})

test('launched with imagery: a credited visualizer or sales already open', () => {
  assert.match(reasonBlock({ ...ok, signal_type: 'branded_partnership', incumbent_viz: 'Recent Spaces' }) ?? '', /Recent Spaces/)
  assert.match(reasonBlock({ ...ok, signal_type: 'sales_launch' }) ?? '', /sales/)
  assert.match(reasonBlock({ ...ok, project_stage: 'sales_launch' }) ?? '', /sales/)
  assert.equal(reasonBlock({ ...ok, incumbent_viz: '  ' }), null)
})

test('a change of sales team is about a building already selling: it keeps its reason', () => {
  assert.equal(reasonBlock({ ...ok, signal_type: 'sales_team_change', project_stage: 'sales_launch', incumbent_viz: 'DBOX' }), null)
})

// ── commission_won / competition_shortlist must be news of a selection ──────

const selection = {
  signal_type: 'commission_won',
  selection_evidence: 'Studio Gang has been selected to design the museum’s new wing, the board announced Monday.',
  published_at: '2026-11-20T10:00:00Z',
  url: 'https://www.archpaper.com/2026/11/studio-gang-selected-museum-wing/',
}

test('a dated article that states the selection stands', () => {
  assert.equal(selectionBlock(selection, NOW), null)
})

test('a portfolio page for a museum opened in 2023 is not a commission won', () => {
  // the real row: swiss-architects.com/ca/projects/view/arkansas-museum-of-fine-arts, no news date
  const block = selectionBlock({ ...selection, url: 'https://swiss-architects.com/ca/projects/view/arkansas-museum-of-fine-arts', published_at: null }, NOW)
  assert.match(block ?? '', /portfolio/)
  assert.ok(isPortfolioUrl('https://studiogang.com/project/arkansas-museum-of-fine-arts'))
  assert.ok(isPortfolioUrl('https://www.som.com/projects/'))
  assert.ok(!isPortfolioUrl('https://www.dezeen.com/2026/11/30/13-design-installations-miami-art-week-2026/'))
  assert.ok(!isPortfolioUrl('https://therealdeal.com/new-york/2026/12/01/yellowstone-reveals-plan/'))
})

test('no news date, old news, or no sentence stating the selection: not one either', () => {
  assert.match(selectionBlock({ ...selection, published_at: null }, NOW) ?? '', /no news date/)
  assert.match(selectionBlock({ ...selection, published_at: '2026-08-01T10:00:00Z' }, NOW) ?? '', /90 days/)
  assert.match(selectionBlock({ ...selection, selection_evidence: null }, NOW) ?? '', /sentence/)
  assert.match(selectionBlock({ ...selection, signal_type: 'competition_shortlist', selection_evidence: '' }, NOW) ?? '', /sentence/)
})

test('every other signal type is left alone', () => {
  assert.equal(selectionBlock({ signal_type: 'approval_filing', url: 'https://x.com/projects/a', published_at: null }, NOW), null)
  assert.equal(selectionBlock({ signal_type: null }, NOW), null)
})

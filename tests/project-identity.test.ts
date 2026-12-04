// One project, several discoveries (2026-12-01): the address of the site as a
// second identity, and the verdict that travels with the project. The cases are
// the rows the first v6.8 run tripped on.
//
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { makeAddressKey, makeProjectKey, sameProject } from '../src/lib/discoveries/project-key'
import { carriedReason, isDuplicateRejection } from '../src/lib/discoveries/verdict-carry'

test('the three Hazelton rows share an address, whatever they are called', () => {
  // ab1a63ee — the project is NAMED by its address
  const a = makeAddressKey({ names: ['419 NE 19th Street', 'Developers Secure Approval for 55-Story Miami Waterfront Multifamily Tower'] })
  // 7d272ab4 — hand-loaded, no project name, the title starts with the address
  const b = makeAddressKey({ names: [null, '419 NE 19th Street, Edgewater (SB Development + Hazelton Capital)'] })
  // e987d1e6 — named "Hazelton Tower"; the address is only in the summary
  const c = makeAddressKey({
    names: ['Hazelton Tower', 'Developer Joint Venture Secured Approval from the City of Miami for a Planned Multifamily Residential Tower'],
    texts: ['SB Development and Hazelton Capital Group have secured approval for Hazelton Tower, a 55-story, 285-unit high-rise. The site at 419 NE 19th St. was acquired by the JV in 2022.'],
  })
  assert.equal(a, '419 ne 19 st')
  assert.equal(b, a)
  assert.equal(c, a)
  // ...while their name keys never met
  assert.notEqual(makeProjectKey('419 NE 19th Street', 'Miami'), makeProjectKey('Hazelton Tower', 'Miami'))
})

test('MAISON 171 under four spellings is one address', () => {
  const summary = 'ELIE SAAB has announced MAISON171, its first branded residential development in the United States, at 171 East 86th Street on Manhattan’s Upper East Side.'
  const keys = [
    makeAddressKey({ names: ['Maison171', 'Maison171’s Exterior Progresses at 171 East 86th Street on Manhattan’s Upper East Side'], texts: ['Work continues at 171 E. 86th St.'] }),
    makeAddressKey({ names: ['MAISON 171 by ELIE SAAB'], texts: [summary] }),
    makeAddressKey({ names: ['MAISON171 by ELIE SAAB'], texts: [summary] }),
    makeAddressKey({ names: ['171 East 86th Street'] }),
  ]
  assert.deepEqual(keys, ['171 e 86 st', '171 e 86 st', '171 e 86 st', '171 e 86 st'])
})

test('street types, directions and ordinals normalize; a name that is not an address gives nothing', () => {
  assert.equal(makeAddressKey({ names: ['541 Lexington Avenue (Maxwell Hotel Conversion)'] }), '541 lexington ave')
  assert.equal(makeAddressKey({ names: ['541 Lexington Ave.'] }), '541 lexington ave')
  assert.equal(makeAddressKey({ names: ['123 KENT AVENUE'] }), '123 kent ave', 'DOB filings arrive in capitals')
  assert.equal(makeAddressKey({ names: ['80 West Broadway'] }), '80 w broadway')
  assert.equal(makeAddressKey({ names: ['2 Fifth Avenue'] }), '2 5 ave')
  assert.equal(makeAddressKey({ names: ['2 5th Ave'] }), '2 5 ave')
  assert.equal(makeAddressKey({ names: ['100 St. Marks Place'] }), '100 st marks pl', '"St" before the street type is Saint')
  assert.equal(makeAddressKey({ names: ['Hazelton Tower', 'One High Line', null, ''] }), null)
})

test('a quantity is not an address', () => {
  assert.equal(makeAddressKey({ names: ['Yellowstone Plans 195 Apartments at Former Maxwell Hotel in Midtown East'] }), null)
  assert.equal(makeAddressKey({ texts: ['The tower will hold 285 units on a quiet street, with 100 parking spaces at street level.'] }), null)
  assert.equal(makeAddressKey({ texts: ['The 55-story tower rises at the corner of Biscayne Boulevard.'] }), null)
  // a title is only read from its first word; prose only after "at"
  assert.equal(makeAddressKey({ names: ['Tower Approved Near 400 Biscayne Boulevard'] }), null)
  assert.equal(makeAddressKey({ texts: ['Filed for 541 Lexington Avenue.'] }), null)
  assert.equal(makeAddressKey({ texts: ['The conversion at 541 Lexington Avenue keeps 314 hotel rooms.'] }), '541 lexington ave')
})

test('the same address is the same project unless the two rows are plainly elsewhere', () => {
  const miami = { city: 'Miami', region: 'Miami', developer: 'SB Development / Hazelton Capital Group' }
  assert.ok(sameProject(miami, { city: 'Miami', region: 'Miami', developer: null }))
  assert.ok(sameProject(miami, { city: null, region: null, developer: null }), 'a hand-loaded row does not say where it is')
  assert.ok(sameProject(miami, { city: 'Edgewater', region: 'Miami', developer: null }), 'a neighbourhood inside the same metro')
  assert.ok(
    sameProject(miami, { city: 'Edgewater', region: 'US Other', developer: 'SB Development and Hazelton Capital Group (joint venture)' }),
    'misfiled under another region, but the developer is the same',
  )
  assert.ok(!sameProject({ city: 'Miami', region: 'Miami' }, { city: 'New York', region: 'New York' }))
  assert.ok(!sameProject({ city: 'Austin', region: 'US Other' }, { city: 'Denver', region: 'US Other' }), '100 Main St exists in every city')
  assert.ok(sameProject({ city: 'Austin', region: 'US Other' }, { city: 'Austin', region: 'US Other' }))
})

test('a row rejected as a duplicate does not reject the row it points to', () => {
  assert.ok(isDuplicateRejection('rejected', '1-dic-2026 (run 2): duplicate of ab1a63ee (419 NE 19th St); developer mail scheduled 3-dic.'))
  assert.ok(isDuplicateRejection('rejected', 'MAISON 171 duplicate: imagery done (Recent Spaces).'))
  assert.ok(isDuplicateRejection('rejected', 'same project as ab1a63ee: drafted'))
  assert.ok(!isDuplicateRejection('rejected', 'MAISON 171: renderings by Recent Spaces, BHS DM leading sales.'))
  assert.ok(!isDuplicateRejection('drafted', 'duplicate wording in a drafted note changes nothing'))
})

test('a carried verdict says where it came from', () => {
  assert.equal(
    carriedReason({ id: 'ab1a63ee-1f35-4fc9-b219-b570a705f7be', work_status: 'drafted', work_reason: 'Joseph Stern (SB Development) first touch drafted for 3-dic.' }),
    'same project as ab1a63ee: Joseph Stern (SB Development) first touch drafted for 3-dic.',
  )
  assert.equal(carriedReason({ id: 'ab1a63ee-1f35', work_status: 'rejected', work_reason: null }), 'same project as ab1a63ee: rejected')
})

// Project identity, shared by ingestion, the manual load and the backfills.
//
// Two keys, because a development is written about under two kinds of name:
//
//   project_key  normalize(project_name) + '|' + normalize(city). Only built
//                when the analyzer named a real development — without a named
//                project we don't risk collapsing distinct deals from the same
//                developer/city.
//
//   address_key  the street address of the site, normalized ("419 ne 19 st").
//                Added 2026-12-01: one Miami tower came in as "419 NE 19th
//                Street", as "Hazelton Tower" and as a hand-loaded row with no
//                project name, and MAISON 171 came in under four spellings. The
//                names never matched; the address was the same every time. Two
//                rows with the same address are the same project when they are
//                in the same place or share a developer (sameProject below).
//
// Pure.

import { entityMatches } from './engagement'

export function makeProjectKey(projectName: string | null, city: string | null | undefined): string | null {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const name = projectName ? norm(projectName) : ''
  if (name.length < 3) return null
  const c = city ? norm(city) : ''
  return c ? `${name}|${c}` : name
}

// ── Address ─────────────────────────────────────────────────────────────────

const DIRECTIONS: Record<string, string> = {
  north: 'n', south: 's', east: 'e', west: 'w',
  northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
}
const SUFFIXES: Record<string, string> = {
  street: 'st', st: 'st', avenue: 'ave', ave: 'ave', av: 'ave', boulevard: 'blvd', blvd: 'blvd',
  road: 'rd', rd: 'rd', drive: 'dr', dr: 'dr', place: 'pl', pl: 'pl', lane: 'ln', ln: 'ln',
  court: 'ct', ct: 'ct', terrace: 'ter', ter: 'ter', parkway: 'pkwy', pkwy: 'pkwy',
  highway: 'hwy', hwy: 'hwy', way: 'way', square: 'sq', sq: 'sq', plaza: 'plz', broadway: 'broadway',
}
const ORDINAL_WORDS: Record<string, string> = {
  first: '1', second: '2', third: '3', fourth: '4', fifth: '5', sixth: '6',
  seventh: '7', eighth: '8', ninth: '9', tenth: '10', eleventh: '11', twelfth: '12',
}

const SUFFIX_ALT = 'Street|St|Avenue|Ave|Av|Boulevard|Blvd|Road|Rd|Drive|Dr|Place|Pl|Lane|Ln|Court|Ct|Terrace|Ter|Parkway|Pkwy|Highway|Hwy|Way|Square|Sq|Plaza|Broadway'
// "419 NE 19th St" · "171 East 86th Street" · "80 West Broadway" · "1 Broadway" ·
// "43-27 56th Street" (Queens house numbers carry a hyphen, and it is kept).
// The words between the number and the street type must start with a capital or
// a digit, which is what keeps "195 apartments on a quiet street" out.
// At least one word has to stand between the number and the street type —
// otherwise "100 St. Marks Place" reads as the address "100 St" — except for a
// street that is its own name ("1 Broadway").
const ADDRESS_BODY = String.raw`(\d{1,5}(?:-\d{1,5})?)\s+((?:[A-Z0-9][A-Za-z0-9'’]*\.?\s+){1,4}?(?:${SUFFIX_ALT})|Broadway)\b`
// A name that IS an address: anchored at the start, any case ("123 KENT AVENUE").
const ADDRESS_AT_START = new RegExp(String.raw`^\s*` + ADDRESS_BODY, 'i')
// An address inside prose: only after "at" ("the site at 419 NE 19th St."), the
// one construction that reliably introduces a site and not a quantity.
const ADDRESS_AFTER_AT = new RegExp(String.raw`\b[Aa]t\s+` + ADDRESS_BODY)

function normalizeAddress(number: string, rest: string): string {
  const tokens = rest
    .toLowerCase()
    .replace(/[.'’]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((t, i, all) => {
      const ordinal = /^(\d+)(?:st|nd|rd|th)$/.exec(t)
      if (ordinal) return ordinal[1]
      if (ORDINAL_WORDS[t]) return ORDINAL_WORDS[t]
      // The last token is the street type; "St" anywhere else is "Saint".
      if (i === all.length - 1) return SUFFIXES[t] ?? t
      return DIRECTIONS[t] ?? t
    })
  return [number, ...tokens].join(' ')
}

/**
 * The normalized street address a project is known by, or null.
 *   name  a project name or a title — counts only when it STARTS with an address
 *   text  prose (a summary) — counts only an address introduced by "at"
 * The first source that yields one wins.
 */
export function makeAddressKey(sources: { names?: (string | null | undefined)[]; texts?: (string | null | undefined)[] }): string | null {
  for (const name of sources.names ?? []) {
    const m = name ? ADDRESS_AT_START.exec(name) : null
    if (m) return normalizeAddress(m[1], m[2])
  }
  for (const text of sources.texts ?? []) {
    const m = text ? ADDRESS_AFTER_AT.exec(text) : null
    if (m) return normalizeAddress(m[1], m[2])
  }
  return null
}

// ── Same project? ───────────────────────────────────────────────────────────

export interface ProjectPlace {
  city?: string | null
  region?: string | null
  developer?: string | null
}

// Regions that are one market: two neighbourhood names inside them ("Miami" and
// "Edgewater", "New York" and "Brooklyn") are the same place for an address.
const METRO_REGIONS = new Set(['New York', 'Miami', 'Seattle'])

const normPlace = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()

function developersMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const parts = (s: string) => s.replace(/\([^)]*\)/g, ' ').split(/\s*(?:\/|,|&|\+|\band\b)\s*/i).map((p) => p.trim()).filter((p) => p.length > 2)
  return parts(a).some((x) => parts(b).some((y) => entityMatches(x, y)))
}

/**
 * Two rows that share an address_key are the same project unless there is
 * positive evidence they are in different places: both say where they are, the
 * places differ, and no developer is common to both. A row that does not say
 * where it is (a hand-loaded one) matches on the address alone.
 */
export function sameProject(a: ProjectPlace, b: ProjectPlace): boolean {
  if (developersMatch(a.developer, b.developer)) return true
  const ca = normPlace(a.city)
  const cb = normPlace(b.city)
  if (ca && cb && ca === cb) return true
  if (!a.region || !b.region) return !ca || !cb
  if (a.region !== b.region) return false
  return METRO_REGIONS.has(a.region) || !ca || !cb
}

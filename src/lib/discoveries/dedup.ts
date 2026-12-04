// Project-level dedup + reject-resurrection guard (2026-07-14).
//
// Two failure modes this closes, both observed in the 14 Jul feed:
//
//   1. The same development arriving via several outlets surfaced several times
//      (Park Hyatt London ×4, Wolseley NYC ×3, National Gallery ×3), and the same
//      story could live as BOTH an active launch and an active signal (Anantara
//      Miami). The old check was scoped to one kind and to non-archived rows.
//
//   2. A project we already REJECTED came back as a fresh active item at a high
//      score (BAI Capital's ALMA — EB-5 student housing mislabeled luxury —
//      rejected in May, re-ingested in July; the trap burned two runs). A verdict
//      is a judgment about the PROJECT, not about the article that carried it, so
//      it has to outlive the article.
//
// The rule: a verdict of `rejected` / `already_engaged` on a project is inherited
// by every later article about that project, regardless of status or kind. A
// prior row that was merely archived as off-type (a DROP) carries no verdict —
// that's a judgment about the article — so a genuine later launch signal for the
// same project is still allowed through.
//
// 2026-12-01: "the same project" is now decided by the name key OR the address
// of the site. Names drift between outlets ("419 NE 19th Street" / "Hazelton
// Tower", "MAISON 171" / "Maison171 by ELIE SAAB"); the address did not.

import type { SupabaseClient } from '@supabase/supabase-js'
import { sameProject, type ProjectPlace } from './project-key'

export interface PriorDiscovery {
  id: string
  status: string
  work_status: string | null
  discovery_kind: string | null
  title: string | null
}

// What identifies a project when looking for a row we already hold: its name
// key and/or the address of its site (project-key.ts), plus where it is and who
// builds it — an address alone is not unique across cities.
export interface ProjectIdentity extends ProjectPlace {
  project_key: string | null
  address_key?: string | null
}

// A verdict on the project itself. Any later article about it inherits this
// instead of landing on the board as new material.
const INHERITED_VERDICTS = ['rejected', 'already_engaged']

const PRIOR_COLUMNS = 'id, status, work_status, discovery_kind, title'

type PriorRow = PriorDiscovery & ProjectPlace

/** project_key variants: the full 'name|city' key and the bare 'name' key. */
function keyVariants(projectKey: string): string[] {
  const keys = [projectKey]
  const bare = projectKey.split('|')[0]
  if (bare && bare !== projectKey) keys.push(bare)
  return keys
}

/**
 * Every existing discovery for this project — across every board status and
 * BOTH discovery kinds — matched by name key or by site address. An address
 * match also needs the two rows to be in the same place or to share a developer
 * (sameProject). Never throws: a failed or pre-migration lookup (no address_key
 * column yet, 42703) just finds fewer rows.
 */
export async function findProjectRows(
  supabase: SupabaseClient,
  identity: ProjectIdentity,
  opts: { excludeId?: string } = {},
): Promise<PriorDiscovery[]> {
  const found = new Map<string, PriorDiscovery>()

  if (identity.project_key) {
    const { data } = await supabase
      .from('discoveries')
      .select(PRIOR_COLUMNS)
      .in('project_key', keyVariants(identity.project_key))
      .limit(20)
    for (const r of (data ?? []) as PriorDiscovery[]) found.set(r.id, r)
  }

  if (identity.address_key) {
    const { data } = await supabase
      .from('discoveries')
      .select(`${PRIOR_COLUMNS}, city, region, developer`)
      .eq('address_key', identity.address_key)
      .limit(20)
    for (const r of (data ?? []) as PriorRow[]) {
      if (found.has(r.id) || !sameProject(identity, r)) continue
      found.set(r.id, { id: r.id, status: r.status, work_status: r.work_status, discovery_kind: r.discovery_kind, title: r.title })
    }
  }

  if (opts.excludeId) found.delete(opts.excludeId)
  return [...found.values()]
}

/**
 * Find an existing discovery for this project. Prefers a row carrying an
 * inherited verdict, so the caller sees the rejection rather than an incidental
 * duplicate. Accepts a bare project_key for the callers that have nothing else.
 */
export async function findPriorDiscovery(
  supabase: SupabaseClient,
  identity: string | ProjectIdentity,
): Promise<PriorDiscovery | null> {
  const rows = await findProjectRows(supabase, typeof identity === 'string' ? { project_key: identity } : identity)
  if (rows.length === 0) return null
  const verdicted = rows.find((r) => INHERITED_VERDICTS.includes(r.work_status ?? ''))
  if (verdicted) return verdicted
  return rows.find((r) => r.status !== 'archived') ?? null
}

/** Does this prior row carry a verdict a new article must inherit? */
export function hasInheritedVerdict(prior: PriorDiscovery): boolean {
  return INHERITED_VERDICTS.includes(prior.work_status ?? '')
}

/**
 * Record a later article about a project we already hold as a note on the
 * existing row, rather than dropping it on the floor. Best-effort: provenance is
 * never a reason to fail an ingest, and the column may predate the migration.
 */
export async function noteDuplicateUrl(
  supabase: SupabaseClient,
  id: string,
  url: string,
): Promise<void> {
  try {
    const { data, error: readErr } = await supabase
      .from('discoveries')
      .select('duplicate_urls')
      .eq('id', id)
      .maybeSingle()
    if (readErr || !data) return

    const existing: string[] = data.duplicate_urls ?? []
    if (existing.includes(url) || existing.length >= 20) return

    const { error } = await supabase
      .from('discoveries')
      .update({ duplicate_urls: [...existing, url] })
      .eq('id', id)
    if (error && error.code !== '42703') {
      console.warn('[dedup] noteDuplicateUrl warning:', error.message)
    }
  } catch (err) {
    console.warn('[dedup] noteDuplicateUrl failed:', err instanceof Error ? err.message : err)
  }
}

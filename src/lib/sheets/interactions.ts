import type { Interaction } from '../types'
import { mockInteractions } from '../mock-data'
import { USE_MOCK, readTab, appendRowByMap, appendRowsByMap, rowsToObjects, withFallback, deleteRowsAt } from './client'
import { sessionCache } from './cache'

const TAB = 'Interactions'

export const INTERACTION_COLUMNS = [
  'interaction_id', 'lead_id', 'company_id', 'channel', 'direction',
  'subject', 'body_summary', 'gmail_thread_id', 'gmail_message_id',
  'linkedin_manual_status', 'sent_at', 'created_at',
] as const

function interactionToMap(i: Interaction): Record<string, string> {
  const map: Record<string, string> = {}
  for (const col of INTERACTION_COLUMNS) {
    map[col] = String(i[col as keyof Interaction] ?? '')
  }
  return map
}

export async function getInteractions(): Promise<Interaction[]> {
  if (USE_MOCK) return [...mockInteractions, ...sessionCache.interactions]
  const rows = await withFallback(() => readTab(TAB), [] as string[][])
  return rowsToObjects<Interaction>(rows)
}

export async function getInteractionsForLead(leadId: string): Promise<Interaction[]> {
  const interactions = await getInteractions()
  return interactions.filter((i) => i.lead_id === leadId)
}

export async function saveInteraction(interaction: Interaction): Promise<void> {
  if (USE_MOCK) {
    sessionCache.interactions.unshift(interaction)
    return
  }
  await appendRowByMap(TAB, interactionToMap(interaction), INTERACTION_COLUMNS)
}

// Write-path read: THROWS on a failed read. getInteractions() degrades to []
// instead, which would make every mail look unlogged and switch the duplicate
// guard off without anyone noticing.
export async function readInteractionsSnapshot(): Promise<Interaction[]> {
  if (USE_MOCK) return getInteractions()
  return rowsToObjects<Interaction>(await readTab(TAB, { fresh: true }))
}

// Appends N interactions in ONE Sheets call per 500 rows.
export async function saveInteractions(interactions: Interaction[]): Promise<void> {
  if (interactions.length === 0) return
  if (USE_MOCK) {
    sessionCache.interactions.unshift(...[...interactions].reverse())
    return
  }
  for (let i = 0; i < interactions.length; i += 500) {
    await appendRowsByMap(TAB, interactions.slice(i, i + 500).map(interactionToMap), INTERACTION_COLUMNS)
  }
}

export async function deleteInteraction(interactionId: string): Promise<boolean> {
  if (USE_MOCK) {
    const before = sessionCache.interactions.length
    sessionCache.interactions = sessionCache.interactions.filter((i) => i.interaction_id !== interactionId)
    return sessionCache.interactions.length < before
  }
  const rows = await readTab(TAB, { fresh: true })
  const rowIndex = rows.findIndex((r) => r[0] === interactionId)
  if (rowIndex < 1) return false
  await deleteRowsAt(TAB, [rowIndex])
  return true
}

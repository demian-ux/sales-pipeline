// Discovery work-status transitions (2026-07-06). Keeps the "a run acted on
// this row" signal current so the next run judges only what's new. See the
// WorkStatus type and GET /api/discoveries (default board hides worked rows).

import { getSupabaseAdmin } from '@/lib/supabase'
import { carryVerdict } from './verdict-carry'

// Mark a discovery `drafted` when outreach copy is generated for it — but only
// from `unworked` or `benched`, so a hand-set held / rejected / already_engaged
// state is never downgraded. A benched row IS draftable: bench means "reviewed,
// kept, available" — drafting it is exactly what the bench is for (2026-07-14).
// Best-effort: a failure here must never fail the draft generation, so errors
// are swallowed with a warning.
export async function markDiscoveryDrafted(discoveryId: string): Promise<void> {
  try {
    const now = new Date().toISOString()
    const { data, error } = await getSupabaseAdmin()
      .from('discoveries')
      .update({ work_status: 'drafted', worked_at: now, reviewed_at: now })
      .eq('id', discoveryId)
      .in('work_status', ['unworked', 'benched'])
      .select()
    // The other rows of the same project are drafted with it (verdict-carry.ts).
    if (!error && data?.[0]) await carryVerdict(getSupabaseAdmin(), data[0])
    // 42703 = column not yet added (migration not applied). Don't warn loudly —
    // it's expected until 2026-07-06_cold_supply_fixes.sql runs.
    if (error && error.code !== '42703') {
      console.warn('[work-status] markDiscoveryDrafted warning:', error.message)
    }
  } catch (err) {
    console.warn('[work-status] markDiscoveryDrafted failed:', err instanceof Error ? err.message : err)
  }
}

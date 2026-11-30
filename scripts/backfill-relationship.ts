// Re-decide the already_engaged verdicts ingestion wrote under the old "is the
// firm in Companies" rule (2026-11-30). Same function the API mode runs:
//   POST /api/discoveries/backfill { "mode": "relationship" }
//
//   npx tsx --env-file=.env.local scripts/backfill-relationship.ts [--days=120] [--apply]
//
// Dry run unless --apply. With --apply the ids flipped off already_engaged are
// written to the path given by --out=<file> (if any) so the apply can be undone.

import { writeFileSync } from 'fs'
import { backfillRelationship } from '@/lib/discoveries/backfill'

async function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const days = parseInt(args.find((a) => a.startsWith('--days='))?.split('=')[1] ?? '120', 10)
  const out = args.find((a) => a.startsWith('--out='))?.split('=')[1]

  const r = await backfillRelationship(days, !apply)
  const { samples, changed_ids, ...summary } = r
  console.log(JSON.stringify(summary, null, 2))
  console.log(`\nsamples (${samples.length} of ${r.returning_to_board} returning to the board):`)
  for (const s of samples) console.log(`  ${s.kind.padEnd(18)} ${String(s.relationship).padEnd(10)} ${(s.firm ?? '—').slice(0, 28).padEnd(28)} ${s.title}`)
  if (out) {
    writeFileSync(out, JSON.stringify(changed_ids, null, 2))
    console.log(`\n${changed_ids.length} changed ids written to ${out}`)
  }
}

main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1) })

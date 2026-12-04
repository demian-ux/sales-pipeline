// Tell the leads about mail that already left through Gmail (2026-12-01).
// Same function the daily cron and POST /api/gmail/sync-sent run.
//
//   npx tsx --env-file=.env.local scripts/sync-sent-mail.ts [--since=2026-01-01] [--apply] [--out=<file>]
//
// Dry run unless --apply. --out writes every lead and firm change with the
// value it held before, plus the Interaction ids written, so an apply can be
// undone.

import { writeFileSync } from 'fs'
import { syncSentMail } from '@/lib/gmail/sent-sync'

async function main() {
  const args = process.argv.slice(2)
  const arg = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1]
  const apply = args.includes('--apply')

  const r = await syncSentMail({ since: arg('since') ?? null, dryRun: !apply })
  console.log(JSON.stringify({ dry_run: r.dry_run, since: r.since, ...r.stats, warnings: r.warnings }, null, 2))

  const tally = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => { m[x] = (m[x] ?? 0) + 1; return m }, {})
  console.log('\nlead stage changes:', JSON.stringify(tally(r.lead_changes.filter((c) => c.updates.pipeline_stage).map((c) => `${c.prior_stage} → ${c.updates.pipeline_stage}`))))
  console.log('firm relationship changes:', JSON.stringify(tally(r.firm_changes.map((c) => `${c.from ?? 'null'} → ${c.to}`))))
  console.log(`\nsample (${Math.min(15, r.lead_changes.length)} of ${r.lead_changes.length} leads):`)
  for (const c of r.lead_changes.slice(0, 15)) {
    console.log(`  ${c.full_name.slice(0, 26).padEnd(26)} ${String(c.mails).padStart(2)} mail(s), last ${c.last_sent}  ${c.prior_stage} → ${c.updates.pipeline_stage ?? '(stage kept)'}`)
  }
  if (r.do_not_contact.length) console.log('\nsent to Do Not Contact leads:', r.do_not_contact.map((d) => `${d.full_name} (${d.last_sent})`).join(', '))

  const out = arg('out')
  if (out) {
    writeFileSync(out, JSON.stringify({ since: r.since, applied: !r.dry_run, lead_changes: r.lead_changes, firm_changes: r.firm_changes, interaction_ids: r.interaction_ids }, null, 2))
    console.log(`\nchanges written to ${out}`)
  }
  if (r.dry_run) console.log('\nDry run. Re-run with --apply to write.')
}

main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1) })

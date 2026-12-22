// Key-date extraction for rows that were analysed before the analyzers learned
// to read dates (the one-off pass of 2026-12-01, POST /api/discoveries/backfill
// { "mode": "key_dates" }). Same rule and same wording as the analyzers
// (KEY_DATE_PROMPT); the caller validates the answer with cleanKeyDate().

import { z } from 'zod'
import { ai, MODEL, THINKING_HEADROOM, requireAnthropic } from '@/lib/ai/client'
import { parseJson, extractText } from '@/lib/ai/parse'
import { withTimeout } from '@/lib/ai/timeout'
import { KEY_DATE_PROMPT, KEY_DATE_JSON } from '@/lib/discoveries/key-date'

export interface KeyDateExtraction {
  key_date: string | null
  key_date_kind: string | null
  key_date_evidence: string | null
  approval_stage: string | null
}

const SYSTEM = `You read one news article about a building project or a design commission and extract two facts. Return ONLY valid JSON. No prose, no markdown.

${KEY_DATE_PROMPT}

━━━ APPROVAL_STAGE ━━━
Only when the article is about a planning, zoning, landmarks or design-review decision on a named project; otherwise null.
  first_hearing — the project is going to, or just had, its first hearing; nothing decided
  deferred      — heard and continued, tabled, or sent back
  approved      — the board, commission or council APPROVED it
  unknown       — the article does not say which`

const Schema = z.object({
  key_date: z.string().nullable().catch(null),
  key_date_kind: z.string().nullable().catch(null),
  key_date_evidence: z.string().nullable().catch(null),
  approval_stage: z.string().nullable().catch(null),
})

// Throws on any failure — the caller counts it and moves on; nothing is written.
export async function extractKeyDate(title: string, content: string, publishedAt?: string | null): Promise<KeyDateExtraction> {
  requireAnthropic()
  const response = await withTimeout(
    ai.messages.create({
      model: MODEL,
      max_tokens: 400 + THINKING_HEADROOM,
      system: SYSTEM,
      messages: [
        {
          role: 'user',
          content: `Title: ${title}
Published: ${publishedAt ? publishedAt.slice(0, 10) : 'unknown'}
Content:
${content.slice(0, 5000)}

Return this exact JSON structure:
{
${KEY_DATE_JSON}
  "approval_stage": "first_hearing|deferred|approved|unknown, or null"
}`,
        },
      ],
    }),
    undefined,
    'extractKeyDate',
  )
  return parseJson(extractText(response.content), Schema) as KeyDateExtraction
}

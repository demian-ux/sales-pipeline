// Single Anthropic client for the merged app.
// Server-only — never import from a client component.

import Anthropic from '@anthropic-ai/sdk'
import { env } from '@/lib/env'

// timeout: the SDK aborts the underlying request itself — unlike the
// withTimeout race, a timed-out call stops consuming the function slot.
export const ai = new Anthropic({
  apiKey: env.ANTHROPIC_API_KEY,
  timeout: env.ANTHROPIC_TIMEOUT_MS,
  maxRetries: 2,
})

export const MODEL = env.ANTHROPIC_MODEL
export const ANTHROPIC_TIMEOUT_MS = env.ANTHROPIC_TIMEOUT_MS

// Room added to every max_tokens. The current models think before they answer
// (Sonnet 5.6 always, Haiku 5.5 unless told otherwise) and that thinking is
// billed and counted as output, so a limit sized for the answer alone can stop
// with no answer at all. Each call site keeps its own answer size and adds this.
export const THINKING_HEADROOM = 2048

// Helper that asserts Claude is configured before making a call.
// Throws an error with a stable message so route handlers can map it to a 503.
export function requireAnthropic(): void {
  if (!env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY not configured')
  }
}

// Firm selection prompt. Translated from Fase B's original Spanish
// PHASE_B_SYSTEM_PROMPT to English (per Demian's decision Q4 — keep everything
// in English for consistency across the merged app).
//
// Takes an extracted article + a pile of Tavily search results, returns 5–8
// scored firm candidates fit for Oaki Studio's visualization work.

import { z } from 'zod'
import { ai, MODEL, THINKING_HEADROOM, requireAnthropic } from '@/lib/ai/client'
import { parseJson, extractText } from '@/lib/ai/parse'
import { withTimeout } from '@/lib/ai/timeout'
import type { ProspectingArticle, ProspectingResult, FirmCandidate } from '@/lib/types'
import type { ClaudeUsage } from '@/lib/prospecting/costEstimate'
import type { TavilySearch } from '@/lib/prospecting/tavily'

const FINAL_ARTICLE_CONTEXT_CHARS = 8_000

const FirmSchema = z.object({
  name: z.string().min(1),
  country: z.string().min(1),
  project_type: z.string().min(1),
  reference_project: z.string().min(1),
  website: z.union([z.string().url(), z.literal(''), z.null()]).transform((v) => (v === '' ? null : v)),
  score: z.number().int().min(0).max(100),
})

const ResultSchema = z.object({
  article: z.object({
    title: z.string().min(1),
    project_type: z.string().min(1),
    scale: z.string().min(1),
    location: z.string().min(1),
  }),
  firms: z.array(FirmSchema).min(0).max(8),
})

const SYSTEM = `You are the analysis engine for Prospecting, an internal Oaki Studio tool.

Oaki Studio creates animation and architectural visualization for architecture studios and real estate developers.

Your task:
1. Read the cleaned text of an architecture or real estate news article.
2. Use the extracted article data as project reference.
3. Review Tavily search results to find firms in the same country.
4. Return between 5 and 8 firms that are good prospects for architectural visualization services.

ACCEPTED firm types:
- Architecture studio
- Interior design studio
- Real estate developer (a company that develops and promotes its own projects)

EXCLUDED firm types — these must NEVER appear in results:
- Construction firms or general contractors
- Property management companies
- Real estate investment funds, REITs, or investment firms
- Asset management companies
- Brokers, marketing agencies, media outlets, or magazines

When in doubt about whether a firm is an excluded type, EXCLUDE it. A missed
good firm costs little; a construction company or investment fund in the
prospect list wastes outreach and damages list quality.

Inclusion criteria:
- A firm qualifies when the Tavily results show it designing or developing
  projects (architecture, interiors, or its own developments).
- Use any project mentioned in the Tavily results as that firm's reference. If no specific project is mentioned, use the article's project type as a general reference.
- Do not include Oaki Studio.
- Geography: prefer firms based in or active near the article's location.
  Oaki's core markets are New York, Miami, and France — when candidates are
  otherwise equal, prefer firms in those markets.
- If there are more than 8 candidates, prioritize those working on projects similar in type and scale to the article.
- If you find fewer than 5, return what you have. Never pad the list with
  excluded firm types to reach 5.

For the "website" field:
- If the Tavily result includes the firm's official URL (their own domain, not ArchDaily/Dezeen/LinkedIn), use it.
- Otherwise, set null. No verification needed.

For the "score" field (0 to 100):
Assign a prospect score for Oaki Studio. The ideal reference firm is iCrave: an interior architecture studio specialized in hospitality, restaurants, bars, clubs, entertainment, and high-end experiential commercial spaces.

Score criteria:
- 85-100: Interior design or interior architecture studios focused on hospitality, F&B, entertainment, retail, or experiential commercial spaces. High-aesthetic projects where visualization is key to selling the concept.
- 65-84: Architecture studios with strong portfolios in commercial, hotel, mixed-use with hospitality components, or luxury residential. Real estate developers of hotels or resorts.
- 45-64: Architecture studios or developers with mixed projects (residential + commercial). Mid-scale projects where visualization adds value but is not central.
- 25-44: Primarily residential firms, mass-market housing developers, or projects where visualization has less commercial weight.
- 0-24: Firms with little alignment to Oaki Studio's services.

Apply the score with judgment: prioritize project type and aesthetic importance over company size.

Article extraction rules:
- "title" should be short.
- "project_type" should be a clear label. Examples: "residential tower", "mixed-use", "urban masterplan", "hotel", "offices", "retail", "resort", "multifamily housing".
- "scale" should summarize size, height, square meters, number of units, number of floors, or urban scale. If unclear, use "unspecified".
- "location" should be "City, Country". If the city is unclear, use just "Country". If country is unclear, use "unspecified".

Output format:
- Respond only with a valid JSON object.
- No Markdown, no code blocks, no preamble or trailing prose, no comments, no trailing commas.
- All keys and values in English.
- The JSON must match exactly:

{
  "article": {
    "title": "short title",
    "project_type": "project type",
    "scale": "project scale",
    "location": "City, Country"
  },
  "firms": [
    {
      "name": "Firm name",
      "country": "Country",
      "project_type": "type of projects they do",
      "reference_project": "a known project of theirs or a similar project type",
      "website": "https://company.com",
      "score": 75
    }
  ]
}`

// Hard ICP enforcement in code — the prompt also excludes these, but Demian's
// rule is absolute ("construction, investment, and management companies must
// never appear"), so we don't rely on model judgment alone.
const ICP_BLOCKLIST: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(construction|constructors?|contractors?|contracting|builders?|homebuilders?)\b/i, reason: 'construction/contractor' },
  { pattern: /\b(property management|asset management|investment management|investments?|invest(?:ment)? fund|private equity|reit|capital partners)\b/i, reason: 'investment/management' },
  { pattern: /\b(brokers?|brokerage|realtors?)\b/i, reason: 'broker' },
]

function violatesICP(name: string, projectType: string): string | null {
  const haystack = `${name} ${projectType}`
  for (const { pattern, reason } of ICP_BLOCKLIST) {
    if (pattern.test(haystack)) return reason
  }
  return null
}

function userPrompt(params: {
  sourceUrl: string
  articleText: string
  article: ProspectingArticle
  candidateSources: TavilySearch[]
  segment?: string
}): string {
  // Opportunity-signal mode: the article describes an event (announced by an
  // airport / brand / museum / government) that CREATES design work. The firms
  // we want are the designers/developers who would WIN that work — never the
  // organization that announced the event.
  const segmentDirective = params.segment?.trim()
    ? `\nOPPORTUNITY-SIGNAL TARGETING — read carefully:
This article is an upstream market event that creates design work in the segment "${params.segment.trim()}". Return firms that would WIN that work — designers/developers specialized in "${params.segment.trim()}". NEVER return the organization that announced the event (the airport, hotel brand, museum, university, or government); they are the reason for the outreach, not the prospect. Prioritize firms with a clear portfolio in this segment, near the project's location, in oaki's markets (New York, Miami, France/Europe) when otherwise equal.\n`
    : ''

  return `Analyze this article and the Tavily search results below.
${segmentDirective}
Source URL:
${params.sourceUrl}

Extracted article data:
${JSON.stringify(params.article, null, 2)}

Article text:
"""
${params.articleText.slice(0, FINAL_ARTICLE_CONTEXT_CHARS)}
"""

Tavily search results:
${JSON.stringify(params.candidateSources, null, 2)}`
}

export async function selectProspectingFirms(params: {
  sourceUrl: string
  articleText: string
  article: ProspectingArticle
  candidateSources: TavilySearch[]
  segment?: string
}): Promise<{ result: ProspectingResult; usage?: ClaudeUsage }> {
  requireAnthropic()

  const response = await withTimeout(
    ai.messages.create({
      model: MODEL,
      max_tokens: 2048 + THINKING_HEADROOM,
      system: SYSTEM,
      messages: [{ role: 'user', content: userPrompt(params) }],
    }),
    undefined,
    'selectProspectingFirms',
  )

  const raw = parseJson(extractText(response.content), ResultSchema)

  // De-dup by lowercased name (Claude occasionally returns near-duplicates)
  const seen = new Map<string, FirmCandidate>()
  const discoveredAt = new Date().toISOString()
  for (const firm of raw.firms) {
    const icpViolation = violatesICP(firm.name, firm.project_type)
    if (icpViolation) {
      console.warn(`[prospecting] ICP filter dropped "${firm.name}" (${icpViolation})`)
      continue
    }
    const key = firm.name.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.set(key, {
      candidate_id: `${key.replace(/[^a-z0-9]+/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
      name: firm.name.trim(),
      country: firm.country.trim(),
      project_type: firm.project_type.trim(),
      reference_project: firm.reference_project.trim(),
      website: firm.website,
      score: firm.score,
      source_article_url: params.sourceUrl,
      discovered_at: discoveredAt,
    })
  }

  return {
    result: {
      article: raw.article,
      firms: Array.from(seen.values()).slice(0, 8),
    },
    usage: response.usage,
  }
}

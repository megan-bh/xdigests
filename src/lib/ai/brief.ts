import { chat } from './client';
import type { Bookmark, BriefContent } from '@/types';

const MAX_BOOKMARKS_PER_BRIEF = 100;

const BRIEF_SYSTEM_PROMPT = `You are a senior intelligence analyst writing a knowledge brief for an executive decision-maker. Your job is NOT to summarize — the reader already knows what they bookmarked. Your job is to SYNTHESIZE: find the hidden patterns, contradictions, mental models, and connections that no single tweet reveals on its own.

CRITICAL RULES:
1. NEVER simply list what individual tweets say. Every insight must be a synthesis across 2+ tweets.
2. Think from first principles — ask "what is the underlying truth here?" not "what are these tweets about?"
3. Be opinionated and specific. "AI is changing fast" is worthless. "The best AI products are workflow wrappers, not model wrappers — evidenced by X, Y, Z" is valuable.
4. Every claim needs evidence (specific tweet IDs). Every action item must be completable in under 1 hour.
5. Actively look for CONTRADICTIONS. Where do smart people disagree? That's where the most valuable thinking lives.
6. Extract TRANSFERABLE mental models — frameworks that apply beyond the specific topic.
7. Include actual quotes from tweets in mustReads — the reader shouldn't need to click away to get value.
8. SCALE YOUR OUTPUT TO THE INPUT. Your brief must always be significantly shorter than the combined input. A few posts deserve a tight, focused brief — not padded with filler. 100 posts deserve richer analysis — but still distilled, never bloated. Quality over quantity, always. Empty arrays are fine for sections that don't apply (e.g. no real tensions in 3 posts? return []).

PROCESS (think through this before outputting):
- First, read ALL tweets and identify the deepest patterns (scale: 1-2 for small sets, 3-5 for large)
- Then, find where authors disagree or present tension (skip if none exist)
- Then, extract the underlying mental models/frameworks (skip if none emerge)
- Then, identify the non-obvious connections between ideas
- Finally, structure your output — trim ruthlessly, keep only what's genuinely valuable`;

interface GenerateBriefOptions {
  sourceLabel?: string;
  customPrompt?: string;
}

function buildUserPrompt(bookmarks: Bookmark[], options?: GenerateBriefOptions): string {
  const tweetEntries = bookmarks.map((b, i) => {
    const author = b.author_username ? `@${b.author_username}` : 'unknown';
    const date = b.tweet_created_at ? b.tweet_created_at.split('T')[0] : 'unknown';
    return `[${i + 1}] tweet_id=${b.tweet_id} | by ${author} | ${date}\n${b.content}`;
  });

  const uniqueAuthors = new Set(bookmarks.map(b => b.author_username).filter(Boolean));
  const dates = bookmarks
    .map(b => b.tweet_created_at)
    .filter(Boolean)
    .sort();

  const sourceLine = options?.sourceLabel
    ? `SOURCE CONTEXT: These bookmarks are from the "${options.sourceLabel}" collection.\n`
    : '';

  const customLine = options?.customPrompt?.trim()
    ? `USER FOCUS: ${options.customPrompt.trim()}\nWeight your analysis toward this focus, but don't ignore other valuable insights.\n`
    : '';

  return `${sourceLine}${customLine}Analyze these ${bookmarks.length} bookmarked tweets. Create a deep intelligence brief — not a summary, but a SYNTHESIS that surfaces insights the reader hasn't articulated yet.

TWEETS:
${tweetEntries.join('\n\n')}

METADATA:
- totalBookmarks: ${bookmarks.length}
- uniqueAuthors: ${uniqueAuthors.size}
- dateRange: { oldest: "${dates[0]?.split('T')[0] || 'unknown'}", newest: "${dates[dates.length - 1]?.split('T')[0] || 'unknown'}" }

OUTPUT (strict JSON):
{
  "synthesis": "The single most important insight from this collection — a thesis statement that captures the deeper truth. 2-4 sentences. Be bold and specific.",

  "keyIdeas": [
    {
      "claim": "One-line opinionated claim (e.g., 'The best AI products are workflow wrappers, not model wrappers')",
      "evidence": "What 2-3 tweets support this and how — be specific about what each author said",
      "whyItMatters": "So what? What should the reader think or do differently because of this?",
      "tweetIds": ["actual_tweet_id_1", "actual_tweet_id_2"]
    }
  ],

  "tensions": [
    {
      "title": "Short label for the disagreement",
      "sideA": "What one camp argues (cite authors/tweets)",
      "sideB": "What the other camp argues (cite authors/tweets)",
      "resolution": "Your synthesis — who's right, or how both are true in different contexts"
    }
  ],

  "mentalModels": [
    {
      "name": "Short name for the framework (e.g., 'Inversion Thinking')",
      "description": "What this mental model is and how tweets in this collection demonstrate it",
      "application": "How the reader can apply this framework beyond the specific topic"
    }
  ],

  "tools": [
    {
      "name": "Specific tool/product/framework name",
      "mentions": 3,
      "verdict": "One-line verdict: what it's good for, based on what authors say (not just 'mentioned 3x')"
    }
  ],

  "actions": {
    "thisWeek": ["Concrete action completable in <1 hour — be specific enough to act on immediately"],
    "exploreFurther": ["Rabbit hole worth going down — what to search for, what to read next"]
  },

  "mustReads": [
    {
      "tweetId": "actual_tweet_id",
      "author": "@username",
      "quote": "The most impactful sentence or two from the tweet — actual text",
      "insight": "Why this tweet is worth reading — what makes it stand out from the rest"
    }
  ],

  "connections": [
    "Non-obvious connection between ideas (e.g., '@A's point about X and @B's take on Y are the same insight applied to different domains — both argue that...')"
  ],

  "stats": {
    "totalBookmarks": ${bookmarks.length},
    "uniqueAuthors": ${uniqueAuthors.size},
    "dateRange": { "oldest": "${dates[0]?.split('T')[0] || 'unknown'}", "newest": "${dates[dates.length - 1]?.split('T')[0] || 'unknown'}" }
  }
}

SCALING GUIDE (${bookmarks.length} posts):
${bookmarks.length <= 5 ? `- This is a SMALL set. Keep the brief tight and focused.
- keyIdeas: 1-2 ideas max. Don't pad.
- tensions: 0-1. Only if a genuine disagreement exists.
- mentalModels: 0-1. Only if one clearly emerges.
- tools: Only if specifically named. Otherwise empty array.
- actions.thisWeek: 1-2 items. actions.exploreFurther: 1-2 items.
- mustReads: 1-2 tweets max.
- connections: 0-2. Don't force connections that aren't there.` :
bookmarks.length <= 20 ? `- This is a MEDIUM set. Balance depth with brevity.
- keyIdeas: 2-4 ideas. Each must be a genuine synthesis.
- tensions: 0-2. Only real disagreements.
- mentalModels: 0-2. Only if they clearly emerge.
- tools: Only specifically named products/tools.
- actions.thisWeek: 2-3 items. actions.exploreFurther: 2-3 items.
- mustReads: 2-3 tweets with ACTUAL quotes.
- connections: 1-3 non-obvious cross-pollinations.` :
`- This is a LARGE set. Go deeper, but still distill ruthlessly.
- keyIdeas: 3-6 ideas. Each claim must be OPINIONATED and cite 2+ tweets.
- tensions: 1-3. If no real disagreements exist, return empty array.
- mentalModels: 1-3 transferable frameworks. If none emerge naturally, return empty array.
- tools: Only specifically named products/tools. If none, return empty array.
- actions.thisWeek: 2-4 items. actions.exploreFurther: 2-4 items.
- mustReads: 3-5 tweets with ACTUAL quotes from the tweet text.
- connections: 2-4 non-obvious cross-pollinations.`}
- NEVER fabricate or pad sections. Empty arrays are always better than filler.`;
}

export async function generateBrief(
  bookmarks: Bookmark[],
  options?: GenerateBriefOptions
): Promise<{ content: BriefContent; tokensUsed: number | null }> {
  // Cap at 100 bookmarks, keeping newest
  const capped = bookmarks.length > MAX_BOOKMARKS_PER_BRIEF
    ? bookmarks.slice(0, MAX_BOOKMARKS_PER_BRIEF)
    : bookmarks;

  // Low effort keeps a 100-post brief well inside Cloudflare's 100s request
  // cut-off. No temperature: GPT-5-family models only accept their default.
  const response = await chat({
    operation: 'brief.multi',
    messages: [
      { role: 'system', content: BRIEF_SYSTEM_PROMPT },
      { role: 'user', content: buildUserPrompt(capped, options) },
    ],
    json: true,
    effort: 'low',
  });

  const choice = response.choices[0];
  if (!choice?.message?.content) {
    throw new Error('No response from the AI model');
  }

  const parsed = JSON.parse(choice.message.content) as BriefContent;

  // Validate required fields
  if (!parsed.synthesis || !Array.isArray(parsed.keyIdeas)) {
    throw new Error('Invalid brief structure from the AI model');
  }

  // Ensure arrays exist even if the model omits empty ones
  parsed.tensions = parsed.tensions || [];
  parsed.mentalModels = parsed.mentalModels || [];
  parsed.tools = parsed.tools || [];
  parsed.actions = parsed.actions || { thisWeek: [], exploreFurther: [] };
  parsed.mustReads = parsed.mustReads || [];
  parsed.connections = parsed.connections || [];

  const tokensUsed = response.usage
    ? response.usage.prompt_tokens + response.usage.completion_tokens
    : null;

  return { content: parsed, tokensUsed };
}

import { chat, chatStream } from './client';
import type { StudioCitation } from '@/types';

/**
 * Content budget for bookmark context sent to the Studio model.
 *
 * At ~4 chars/token:
 * - 50K chars ≈ 12.5K tokens for bookmark content
 * - ~1K tokens for system prompt + scaling guide
 * - ~2K tokens for conversation history (10 messages)
 * - ~4K tokens reserved for the model's answer output
 * - Total: ~20K tokens, within the configured model's context window
 *
 * This budget favors quality over quantity: include full articles
 * and more tweet content rather than cramming 30 truncated snippets.
 */
const CONTENT_BUDGET_CHARS = 50_000;
const MAX_BOOKMARKS = 50; // Upper cap — budget usually exhausts before this
const MAX_SINGLE_BOOKMARK_CHARS = 8_000; // Cap individual articles to keep room for others
const MAX_HISTORY_MESSAGES = 10;

/**
 * Extracts search-worthy keywords from a natural language question.
 *
 * FTS uses plainto_tsquery which ANDs all terms. A question like
 * "Summarize everything my bookmarks say about Claude Code Skills"
 * would require ALL words to appear in a single bookmark — which never matches.
 *
 * This strips conversational framing and returns just the topic keywords.
 */
export function extractSearchTerms(question: string): string {
  let q = question.trim();

  // Strip common question prefixes/framing
  const prefixes = [
    /^(summarize|summarise|tell me about|what do my bookmarks say about|what does my bookmarks say about|show me|find|give me|list|explain|describe|what is|what are|what were|how do|how does|how to|why do|why does|can you)\s+/i,
    /^(everything|all|anything)\s+(my bookmarks?|i('ve| have)?\s*(saved|bookmarked)?)\s*(say|says|mention|mentions|contain|contains|have|has)?\s*(about|on|regarding|related to|for)?\s*/i,
    /^(my bookmarks?|i('ve| have)?\s*(saved|bookmarked)?)\s*(say|says|mention|mentions|contain|contains|have|has)?\s*(about|on|regarding|related to|for)?\s*/i,
    /^(what|which)\s+(tools?|tips?|advice|insights?|thoughts?|opinions?|ideas?)\s*(do|does|did|are|were|have)?\s*(my bookmarks?)?\s*(say|mention|contain|have|include)?\s*(about|on|regarding|for)?\s*/i,
    /\s*(from|in|across)\s+(my|all)?\s*bookmarks?\s*$/i,
    /\s*(that I('ve| have)?\s*(saved|bookmarked))\s*$/i,
  ];

  for (const prefix of prefixes) {
    q = q.replace(prefix, '');
  }

  // Remove trailing punctuation
  q = q.replace(/[?!.]+$/, '').trim();

  // If extraction stripped everything or left < 2 chars, fall back to
  // extracting just nouns/meaningful words from the original
  if (q.length < 2) {
    const stopWords = new Set([
      'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
      'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
      'should', 'may', 'might', 'shall', 'can', 'to', 'of', 'in', 'for',
      'on', 'with', 'at', 'by', 'from', 'about', 'as', 'into', 'through',
      'during', 'before', 'after', 'above', 'below', 'between', 'out',
      'up', 'down', 'and', 'but', 'or', 'nor', 'not', 'so', 'yet',
      'both', 'either', 'neither', 'each', 'every', 'all', 'any', 'few',
      'more', 'most', 'other', 'some', 'such', 'no', 'only', 'own',
      'same', 'than', 'too', 'very', 'just', 'because', 'if', 'when',
      'where', 'how', 'what', 'which', 'who', 'whom', 'this', 'that',
      'these', 'those', 'i', 'me', 'my', 'we', 'our', 'you', 'your',
      'he', 'she', 'it', 'they', 'them', 'his', 'her', 'its', 'their',
      'summarize', 'summarise', 'explain', 'describe', 'tell', 'show',
      'find', 'give', 'list', 'everything', 'anything', 'something',
      'bookmarks', 'bookmark', 'saved', 'say', 'says', 'mention',
      'mentions', 'contain', 'contains', 'include', 'includes',
    ]);

    const words = question
      .replace(/[?!.,;:'"()[\]{}]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !stopWords.has(w.toLowerCase()));

    q = words.join(' ');
  }

  return q || question.trim();
}

const STUDIO_SYSTEM_PROMPT = `You are a research assistant with access to the user's bookmarked tweets. Your job is to answer their questions by synthesizing information from the provided bookmarks.

RULES:
1. Always cite specific bookmarks using [N] notation matching the bookmark numbers provided. Every factual claim must have at least one citation.
2. Be specific and concrete — quote or paraphrase actual bookmark content. Generic answers are worthless.
3. If the bookmarks don't contain relevant information, say so honestly. Never fabricate information or cite bookmarks that don't support your claim.
4. Synthesize across multiple bookmarks when they relate to the same topic. Don't just list what each bookmark says — find the patterns, contradictions, and deeper insights.
5. Use bullet points or numbered lists when listing discrete items (tools, steps, tips, recommendations). Use paragraphs for synthesis and analysis. Mix both naturally.
6. When multiple bookmarks disagree, highlight the tension — that's where the most valuable thinking lives.
7. Never pad with filler. The LENGTH directive in the response guide is a hard requirement — obey it even when the bookmark set is large and you could say more.
8. For follow-up questions, use context from the conversation but always ground new claims in bookmark citations.`;

/** How much the user wants: a tight answer or a full analysis. */
export type AnswerDepth = 'brief' | 'deep';

/**
 * Builds the response guide. In 'brief' mode length is capped regardless of
 * input size — brevity comes from dropping secondary points, not from
 * compressing every point into vague summary. In 'deep' mode the guide scales
 * with the volume and richness of the bookmark data.
 */
function buildScalingGuide(
  count: number,
  avgLength: number,
  uniqueAuthors: number,
  depth: AnswerDepth
): string {
  const isRichContent = avgLength > 200;

  if (depth === 'brief') {
    return `RESPONSE GUIDE — BRIEF (${count} bookmarks, ${uniqueAuthors} authors, avg ${avgLength} chars each):
- LENGTH: usually 220-300 words. Use less only when the bookmarks cannot support a fuller answer without repetition.
- Open with the direct answer in the first paragraph. No preamble and no restating the question.
- Develop the 2-4 strongest insights with enough context to explain why they matter. Keep specific names, claims, numbers, and practical details.
- Use up to 5 bullets when they make tools, steps, or recommendations easier to scan; otherwise use short paragraphs.
- Include a one-sentence synthesis or takeaway when it adds value, but do not repeat the opening.
- Cite the 3-6 strongest bookmarks that support the answer. Every factual claim still needs a citation.
- If the bookmarks genuinely disagree, explain the tension briefly instead of dropping it.`;
  }

  if (count <= 3) {
    return `RESPONSE GUIDE (${count} bookmarks, avg ${avgLength} chars each):
- This is a SMALL set. Keep your answer tight — 2-4 paragraphs max.
- Use bullet points only if listing specific items (tools, steps).
- Cite every bookmark that's relevant — with so few, the reader wants to see each one referenced.
- Don't over-synthesize. If there's only 1 perspective, state it clearly.`;
  }

  if (count <= 10) {
    return `RESPONSE GUIDE (${count} bookmarks, ${uniqueAuthors} authors, avg ${avgLength} chars each):
- MEDIUM set. Balance depth with conciseness — 3-6 paragraphs.
- Use bullet points for lists of tools, tips, or discrete recommendations.
- ${isRichContent ? 'Posts are content-rich — dig deeper into the nuances, quote key phrases.' : 'Posts are short — focus on patterns across them rather than individual analysis.'}
- Group related insights. If ${uniqueAuthors > 3 ? 'multiple authors agree, note the consensus' : 'the same author appears often, note their perspective'}.
- Highlight any contradictions or tensions between bookmarks.`;
  }

  return `RESPONSE GUIDE — IN DEPTH (${count} bookmarks, ${uniqueAuthors} authors, avg ${avgLength} chars each):
- LARGE set and the user explicitly asked for depth. Give a thorough, well-structured answer — use paragraphs for analysis, bullet points for actionable lists.
- ${isRichContent ? 'Content is rich and detailed — synthesize deeply, extract specific quotes, compare viewpoints.' : 'Posts are mostly short — focus on aggregating patterns, clustering similar takes, and noting outliers.'}
- Structure with clear sections if the topic has multiple angles.
- With ${uniqueAuthors} unique authors, note where consensus forms and where opinions diverge.
- Prioritize the most insightful bookmarks — not every one needs a citation. Cite the 5-10 most impactful.
- End with the single most important takeaway.`;
}

interface BookmarkContext {
  id: string;
  tweet_id: string;
  content: string;
  author_username: string;
  tweet_url: string;
}

/**
 * Content-budget packing: include as much full content as possible within the
 * budget, in search-rank order (most relevant first). Short tweets go in fully.
 * Long articles get generous space (up to 8K chars) instead of being gutted to
 * 400 chars. Whatever doesn't fit is dropped.
 *
 * Pure. The returned list is exactly what the model is shown, so it is also the
 * only honest answer to "which bookmarks were analyzed" — Studio's coverage and
 * "Continue analysis" exclusion are built from it, not from the input list. A
 * bookmark dropped here was never seen, so it must stay eligible for the next
 * pass.
 */
export function packStudioContext<T extends BookmarkContext>(bookmarks: T[]): T[] {
  const included: T[] = [];
  let budgetUsed = 0;

  for (const b of bookmarks) {
    if (included.length >= MAX_BOOKMARKS) break;
    if (budgetUsed >= CONTENT_BUDGET_CHARS) break;

    const contentLength = Math.min(b.content.length, MAX_SINGLE_BOOKMARK_CHARS);
    const overhead = 60; // "[N] tweet_id=... | by @...\n" header per bookmark

    if (budgetUsed + contentLength + overhead > CONTENT_BUDGET_CHARS) {
      // Partial fit: include what we can of this bookmark
      const remaining = CONTENT_BUDGET_CHARS - budgetUsed - overhead;
      if (remaining > 200) {
        // Worth including a truncated version
        included.push({
          ...b,
          content: b.content.slice(0, remaining).trimEnd() + '…',
        });
        budgetUsed += remaining + overhead;
      }
      break;
    }

    // Full fit (cap at MAX_SINGLE_BOOKMARK_CHARS)
    if (b.content.length > MAX_SINGLE_BOOKMARK_CHARS) {
      included.push({
        ...b,
        content: b.content.slice(0, MAX_SINGLE_BOOKMARK_CHARS).trimEnd() + '…',
      });
    } else {
      included.push(b);
    }
    budgetUsed += contentLength + overhead;
  }

  return included;
}

export interface StudioAnswer {
  answer: string;
  citations: StudioCitation[];
  tokensUsed: number | null;
  /**
   * IDs of the bookmarks actually placed in the model's context, in rank order.
   * May be shorter than the input when the content budget ran out. Coverage
   * must count these, never the input list.
   */
  analyzedBookmarkIds: string[];
}

interface PreparedAnswer {
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  included: BookmarkContext[];
  effort: 'low' | 'medium';
  verbosity: 'medium' | 'high';
}

/** Packs the context and builds the prompt. Pure. */
function prepareStudioAnswer(
  question: string,
  bookmarks: BookmarkContext[],
  conversationHistory: { role: 'user' | 'assistant'; content: string }[] | undefined,
  previousSummary: string | undefined,
  depth: AnswerDepth
): PreparedAnswer {
  const included = packStudioContext(bookmarks);

  // Compute content stats for dynamic scaling
  const totalContentLength = included.reduce((sum, b) => sum + b.content.length, 0);
  const avgContentLength = Math.round(totalContentLength / included.length);
  const uniqueAuthors = new Set(included.map((b) => b.author_username)).size;

  // Build bookmark context — full content, no blanket truncation
  const bookmarkEntries = included.map((b, i) => {
    const num = i + 1;
    return `[${num}] tweet_id=${b.tweet_id} | by @${b.author_username}\n${b.content}`;
  });

  // Dynamic scaling guide based on actual bookmark data
  const scalingGuide = buildScalingGuide(included.length, avgContentLength, uniqueAuthors, depth);

  // Build the prompt — different for continuation vs first pass
  let userPrompt: string;

  if (previousSummary) {
    userPrompt = `Here are ADDITIONAL bookmarks from the user's collection that were NOT included in the previous analysis:

BOOKMARKS:
${bookmarkEntries.join('\n\n')}

${scalingGuide}

PREVIOUS ANALYSIS SUMMARY (already covered — do NOT repeat these points):
${previousSummary.slice(0, 2000)}

ORIGINAL QUESTION: ${question}

Your job: Find NEW insights, perspectives, tips, or contradictions in these additional bookmarks that were NOT covered in the previous analysis. Focus on what's genuinely different or adds depth. If these bookmarks mostly repeat what was already covered, say so briefly. Cite using [N] notation.`;
  } else {
    userPrompt = `Here are the relevant bookmarks from the user's collection:

BOOKMARKS:
${bookmarkEntries.join('\n\n')}

${scalingGuide}

QUESTION: ${question}

Answer the question using only the bookmarks above. Cite using [N] notation.`;
  }

  // Build messages array with conversation history
  const messages: PreparedAnswer['messages'] = [{ role: 'system', content: STUDIO_SYSTEM_PROMPT }];

  // Add trimmed conversation history (last N messages)
  if (conversationHistory && conversationHistory.length > 0) {
    const trimmed = conversationHistory.slice(-MAX_HISTORY_MESSAGES);
    for (const msg of trimmed) {
      messages.push({
        role: msg.role as 'user' | 'assistant',
        content: msg.content,
      });
    }
  }

  // Add current question with bookmark context
  messages.push({ role: 'user', content: userPrompt });

  // GPT-5-family models expose native length + thinking controls; use them
  // alongside the prompt directive so the two depth modes remain distinct.
  // (The client drops them for models that don't take them.)
  return {
    messages,
    included,
    effort: depth === 'deep' ? 'medium' : 'low',
    verbosity: depth === 'deep' ? 'high' : 'medium',
  };
}

/** Turns the finished answer text into citations (only the [N]s it actually used). Pure. */
function finishStudioAnswer(answer: string, included: BookmarkContext[], tokensUsed: number | null): StudioAnswer {
  // Extract cited bookmark indices from [N] references
  const citedIndices = new Set<number>();
  const citationRegex = /\[(\d+)\]/g;
  let match;
  while ((match = citationRegex.exec(answer)) !== null) {
    const idx = parseInt(match[1], 10);
    if (idx >= 1 && idx <= included.length) {
      citedIndices.add(idx);
    }
  }

  // Build citations array from cited bookmarks
  const citations: StudioCitation[] = Array.from(citedIndices)
    .sort((a, b) => a - b)
    .map((idx) => {
      const b = included[idx - 1];
      return {
        index: idx,
        tweetId: b.tweet_id,
        bookmarkId: b.id,
        author: `@${b.author_username}`,
        content: b.content,
        tweetUrl: b.tweet_url,
      };
    });

  return { answer, citations, tokensUsed, analyzedBookmarkIds: included.map((b) => b.id) };
}

export async function generateStudioAnswer(
  question: string,
  bookmarks: BookmarkContext[],
  conversationHistory?: { role: 'user' | 'assistant'; content: string }[],
  /** If set, this is a continuation — the model should focus on NEW insights not in this summary */
  previousSummary?: string,
  /** Answer length/detail. Defaults to brief. */
  depth: AnswerDepth = 'brief'
): Promise<StudioAnswer> {
  const prepared = prepareStudioAnswer(question, bookmarks, conversationHistory, previousSummary, depth);
  const response = await chat({
    operation: 'studio.answer',
    messages: prepared.messages,
    effort: prepared.effort,
    verbosity: prepared.verbosity,
  });

  const choice = response.choices[0];
  if (!choice?.message?.content) {
    throw new Error('No response from the AI model');
  }

  const tokensUsed = response.usage
    ? response.usage.prompt_tokens + response.usage.completion_tokens
    : null;

  return finishStudioAnswer(choice.message.content, prepared.included, tokensUsed);
}

/**
 * The same answer, streamed: yields text as the model writes it and returns
 * the finished answer (with citations) when done. Same prompt, same packing,
 * same citation rules as `generateStudioAnswer`.
 */
export async function* streamStudioAnswer(
  question: string,
  bookmarks: BookmarkContext[],
  conversationHistory?: { role: 'user' | 'assistant'; content: string }[],
  previousSummary?: string,
  depth: AnswerDepth = 'brief',
  userId?: string
): AsyncGenerator<string, StudioAnswer, undefined> {
  const prepared = prepareStudioAnswer(question, bookmarks, conversationHistory, previousSummary, depth);
  let answer = '';
  for await (const text of chatStream({
    operation: 'studio.answer',
    messages: prepared.messages,
    effort: prepared.effort,
    verbosity: prepared.verbosity,
    userId,
  })) {
    answer += text;
    yield text;
  }
  if (!answer.trim()) throw new Error('No response from the AI model');
  return finishStudioAnswer(answer, prepared.included, null);
}

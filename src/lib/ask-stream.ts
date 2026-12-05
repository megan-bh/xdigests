import type { StudioCitation, StudioCoverage } from '@/types';

/**
 * Client-side reader for POST /api/studio/ask with `stream: true`.
 *
 * The route answers in one of two shapes: NDJSON (`application/x-ndjson`)
 * when it streams an answer, or plain JSON for everything decided before the
 * model runs — refusals (quota, rate limit, validation) and "nothing in your
 * bookmarks matches". This reads both and hands back one result.
 */

export interface AskResult {
  answer: string;
  citations: StudioCitation[];
  coverage?: StudioCoverage;
  conversationId: string | null;
}

/** A failed ask, with what the screen needs to say about it. */
export class AskError extends Error {
  constructor(
    message: string,
    /** An upgrade would lift the refusal (the monthly question allowance on Free). */
    readonly upgrade = false,
    /** The monthly question allowance is used up — asking again won't help until it resets. */
    readonly quota = false
  ) {
    super(message);
    this.name = 'AskError';
  }
}

const STOPPED = 'The answer stopped partway. Please try again.';
const FAILED = 'Couldn’t get an answer. Please try again.';

function toResult(data: Record<string, unknown>): AskResult {
  return {
    answer: typeof data.answer === 'string' ? data.answer : '',
    citations: Array.isArray(data.citations) ? (data.citations as StudioCitation[]) : [],
    coverage: (data.coverage as StudioCoverage | undefined) ?? undefined,
    conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
  };
}

/**
 * Reads the response to the end. `onDelta` receives answer text as it
 * arrives (never for a JSON response). Resolves with the final answer;
 * rejects with an AskError carrying a sentence fit to show the reader.
 */
export async function readAskResponse(res: Response, onDelta: (text: string) => void): Promise<AskResult> {
  const type = res.headers.get('content-type') ?? '';

  if (!type.includes('application/x-ndjson') || !res.body) {
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !data) {
      const message = typeof data?.error === 'string' ? data.error : FAILED;
      throw new AskError(message, data?.upgrade === true, data?.code === 'studio_quota');
    }
    return toResult(data);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let result: AskResult | null = null;

  const handle = (line: string) => {
    if (!line.trim()) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      return; // a malformed line is skipped, not fatal
    }
    if (event.type === 'delta' && typeof event.text === 'string') onDelta(event.text);
    else if (event.type === 'done') result = toResult(event);
    else if (event.type === 'error') throw new AskError(typeof event.error === 'string' ? event.error : STOPPED);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        handle(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
    }
    handle(buffered + decoder.decode());
  } catch (err) {
    void reader.cancel().catch(() => {});
    if (err instanceof AskError) throw err;
    throw new AskError(STOPPED);
  }

  if (!result) throw new AskError(STOPPED);
  return result;
}

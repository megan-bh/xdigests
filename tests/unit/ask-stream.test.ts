import { describe, expect, it } from 'vitest';
import { AskError, readAskResponse } from '@/lib/ask-stream';

/** An NDJSON response delivered in the given raw chunks (lines may split across chunks). */
function ndjson(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const citation = {
  index: 1,
  tweetId: 't1',
  bookmarkId: 'b1',
  author: '@a',
  content: 'post',
  tweetUrl: 'https://x.com/a/status/t1',
};

describe('readAskResponse', () => {
  it('streams deltas in order and resolves with the final answer', async () => {
    const done = { type: 'done', answer: 'Hello world [1]', citations: [citation], conversationId: 'c1' };
    const lines = [
      JSON.stringify({ type: 'delta', text: 'Hello' }),
      JSON.stringify({ type: 'delta', text: ' world [1]' }),
      JSON.stringify(done),
    ].join('\n') + '\n';
    // Split mid-line to prove buffering across chunks.
    const res = ndjson([lines.slice(0, 17), lines.slice(17, 50), lines.slice(50)]);
    const deltas: string[] = [];
    const result = await readAskResponse(res, (t) => deltas.push(t));
    expect(deltas).toEqual(['Hello', ' world [1]']);
    expect(result).toEqual({ answer: 'Hello world [1]', citations: [citation], coverage: undefined, conversationId: 'c1' });
  });

  it('accepts a final line without a trailing newline', async () => {
    const res = ndjson([JSON.stringify({ type: 'done', answer: 'A', citations: [], conversationId: null })]);
    await expect(readAskResponse(res, () => {})).resolves.toMatchObject({ answer: 'A', conversationId: null });
  });

  it('rejects with the server sentence when the stream reports an error', async () => {
    const res = ndjson([
      JSON.stringify({ type: 'delta', text: 'Part' }) + '\n',
      JSON.stringify({ type: 'error', error: 'The answer stopped partway. Please try again.' }) + '\n',
    ]);
    await expect(readAskResponse(res, () => {})).rejects.toThrow('The answer stopped partway. Please try again.');
  });

  it('rejects when the stream ends without a final answer', async () => {
    const res = ndjson([JSON.stringify({ type: 'delta', text: 'Part' }) + '\n']);
    await expect(readAskResponse(res, () => {})).rejects.toBeInstanceOf(AskError);
  });

  it('reads a plain JSON answer (nothing matched) without calling onDelta', async () => {
    const deltas: string[] = [];
    const result = await readAskResponse(
      json({ answer: 'I couldn’t find any bookmarks relevant to your question.', citations: [], conversationId: 'c2' }),
      (t) => deltas.push(t)
    );
    expect(deltas).toEqual([]);
    expect(result.conversationId).toBe('c2');
    expect(result.citations).toEqual([]);
  });

  it('turns a quota refusal into an AskError that knows it is the quota, and whether to upgrade', async () => {
    const err = await readAskResponse(
      json({ error: 'You’ve used this month’s questions.', code: 'studio_quota', upgrade: true }, 429),
      () => {}
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AskError);
    expect(err.message).toBe('You’ve used this month’s questions.');
    expect(err.quota).toBe(true);
    expect(err.upgrade).toBe(true);
  });

  it('a rate-limit refusal is retryable, not the quota', async () => {
    const err = await readAskResponse(json({ error: 'Please wait a few minutes.' }, 429), () => {}).catch((e) => e);
    expect(err.quota).toBe(false);
    expect(err.upgrade).toBe(false);
  });

  it('an HTML error page still yields a readable sentence', async () => {
    const res = new Response('<html>502</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
    await expect(readAskResponse(res, () => {})).rejects.toThrow('Couldn’t get an answer. Please try again.');
  });
});

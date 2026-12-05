import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The embedding layer is the semantic arm of hybrid search. Two properties
 * matter more than anything else here:
 *
 *  1. vectors must stay attached to the right bookmark — a silent misalignment
 *     would make every search subtly wrong with nothing visibly broken
 *  2. a failure must degrade retrieval, never break it
 */

const createMock = vi.fn();

vi.mock('@/lib/ai/client', () => ({
  getAIClient: () => ({ embeddings: { create: createMock } }),
  embedModel: () => 'text-embedding-3-small',
}));

import {
  alignVectors,
  buildEmbeddingText,
  embedBookmarks,
  embedQuery,
  toVectorLiteral,
  EMBEDDING_DIMENSIONS,
} from '@/lib/ai/embeddings';

/** An embedding response in the API's shape, deliberately shuffled. */
function response(entries: Array<{ index: number; value: number }>) {
  return {
    data: entries.map((e) => ({
      index: e.index,
      embedding: new Array(EMBEDDING_DIMENSIONS).fill(e.value),
    })),
  };
}

beforeEach(() => {
  createMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildEmbeddingText', () => {
  it('prefixes the author so source signal is part of the vector', () => {
    expect(buildEmbeddingText('rust is fast', 'alice')).toBe('@alice: rust is fast');
  });

  it('omits the prefix when there is no author', () => {
    expect(buildEmbeddingText('rust is fast', null)).toBe('rust is fast');
  });

  it('truncates oversized input rather than letting the API reject it', () => {
    const text = buildEmbeddingText('x'.repeat(20_000), 'bob');
    expect(text.length).toBeLessThanOrEqual(8000);
  });

  it('tolerates empty content', () => {
    expect(buildEmbeddingText('', 'bob')).toBe('@bob: ');
  });
});

describe('alignVectors', () => {
  const vec = (v: number) => [v];

  it('maps by index, reading a missing index as 0', () => {
    expect(alignVectors(2, [{ index: 1, embedding: vec(2) }, { index: 0, embedding: vec(1) }])).toEqual([[1], [2]]);
    expect(alignVectors(2, [{ index: 1, embedding: vec(2) }, { embedding: vec(1) }])).toEqual([[1], [2]]);
    expect(alignVectors(1, [{ index: null, embedding: vec(1) }])).toEqual([[1]]);
  });

  it('refuses a duplicate or missing slot', () => {
    expect(() => alignVectors(2, [{ embedding: vec(1) }, { embedding: vec(2) }])).toThrow(/index 0 twice/);
    expect(() => alignVectors(2, [{ index: 0, embedding: vec(1) }, { embedding: vec(2) }])).toThrow(/index 0 twice/);
    expect(() => alignVectors(2, [{ embedding: vec(1) }])).toThrow(/omitted index 1/);
    expect(() => alignVectors(1, [])).toThrow(/omitted index 0/);
  });
});

describe('toVectorLiteral', () => {
  it('formats for pgvector', () => {
    expect(toVectorLiteral([0.1, 0.2, 0.3])).toBe('[0.1,0.2,0.3]');
  });
});

describe('embedBookmarks', () => {
  it('requests the pinned model and dimensions', async () => {
    createMock.mockResolvedValue(response([{ index: 0, value: 0.5 }]));

    await embedBookmarks([{ id: 'a', content: 'hello', author_username: 'alice' }]);

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'text-embedding-3-small',
        dimensions: EMBEDDING_DIMENSIONS,
        input: ['@alice: hello'],
      })
    );
  });

  /**
   * The API does not promise to return items in request order. If this ever
   * regresses, every bookmark gets someone else's vector and search silently
   * returns nonsense — nothing throws.
   */
  it('maps vectors back by index, not by response position', async () => {
    createMock.mockResolvedValue({
      data: [
        { index: 2, embedding: new Array(EMBEDDING_DIMENSIONS).fill(0.3) },
        { index: 0, embedding: new Array(EMBEDDING_DIMENSIONS).fill(0.1) },
        { index: 1, embedding: new Array(EMBEDDING_DIMENSIONS).fill(0.2) },
      ],
    });

    const { vectors } = await embedBookmarks([
      { id: 'first', content: 'one' },
      { id: 'second', content: 'two' },
      { id: 'third', content: 'three' },
    ]);

    expect(vectors.get('first')![0]).toBeCloseTo(0.1);
    expect(vectors.get('second')![0]).toBeCloseTo(0.2);
    expect(vectors.get('third')![0]).toBeCloseTo(0.3);
  });

  /**
   * Google's OpenAI-compatible endpoint (captured on prod, Nov 2026): protobuf JSON leaves out
   * a field equal to its default, so the first item has no `index` at all.
   * Reading that as missing made every batch "omit index 0", so nothing ever
   * embedded and every search query lost its vector.
   */
  it('reads a missing index as 0, the way protobuf-JSON endpoints send the first item', async () => {
    const fill = (v: number) => new Array(EMBEDDING_DIMENSIONS).fill(v);
    createMock.mockResolvedValue({
      object: 'list',
      model: 'text-embedding-3-small',
      data: [
        { object: 'embedding', index: 2, embedding: fill(0.3) },
        { object: 'embedding', embedding: fill(0.1) },
        { object: 'embedding', index: 1, embedding: fill(0.2) },
      ],
    });

    const { vectors, failed } = await embedBookmarks([
      { id: 'first', content: 'one' },
      { id: 'second', content: 'two' },
      { id: 'third', content: 'three' },
    ]);

    expect(failed).toBe(0);
    expect(vectors.get('first')![0]).toBeCloseTo(0.1);
    expect(vectors.get('second')![0]).toBeCloseTo(0.2);
    expect(vectors.get('third')![0]).toBeCloseTo(0.3);
  });

  it('refuses an ambiguous reply without retrying it', async () => {
    vi.useFakeTimers();
    // Two items claim slot 0, so neither can be trusted.
    createMock.mockResolvedValue({
      data: [
        { object: 'embedding', embedding: new Array(EMBEDDING_DIMENSIONS).fill(0.1) },
        { object: 'embedding', embedding: new Array(EMBEDDING_DIMENSIONS).fill(0.2) },
      ],
    });

    const promise = embedBookmarks([
      { id: 'a', content: 'one' },
      { id: 'b', content: 'two' },
    ]);
    await vi.runAllTimersAsync();
    const { vectors, failed } = await promise;
    vi.useRealTimers();

    expect(vectors.size).toBe(0);
    expect(failed).toBe(2);
    // The same request gets the same reply shape back, so it isn't sent again.
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('batches at 100 inputs per call', async () => {
    createMock.mockImplementation(({ input }: { input: string[] }) =>
      Promise.resolve(response(input.map((_, i) => ({ index: i, value: 0.5 }))))
    );

    const inputs = Array.from({ length: 250 }, (_, i) => ({ id: `b${i}`, content: `c${i}` }));
    const { vectors, failed } = await embedBookmarks(inputs);

    expect(createMock).toHaveBeenCalledTimes(3);
    expect(vectors.size).toBe(250);
    expect(failed).toBe(0);
  });

  /**
   * One bad batch must not discard the batches that already succeeded — the
   * skipped rows keep a NULL embedding and the next pass picks them up.
   */
  it('keeps successful batches when one batch fails', async () => {
    // Inputs c100..c149 (the whole second batch) are rejected by content, not
    // by call count: a rejected batch is retried one input at a time, so only
    // genuinely bad inputs stay failed.
    createMock.mockImplementation(({ input }: { input: string[] }) => {
      if (input.some((t) => Number(t.slice(1)) >= 100)) {
        return Promise.reject(Object.assign(new Error('boom'), { status: 400 }));
      }
      return Promise.resolve(response(input.map((_, i) => ({ index: i, value: 0.5 }))));
    });

    const inputs = Array.from({ length: 150 }, (_, i) => ({ id: `b${i}`, content: `c${i}` }));
    const { vectors, failed } = await embedBookmarks(inputs);

    expect(vectors.size).toBe(100);
    expect(failed).toBe(50);
  });

  it('retries transient failures and succeeds', async () => {
    vi.useFakeTimers();
    let call = 0;
    createMock.mockImplementation(({ input }: { input: string[] }) => {
      call++;
      if (call === 1) return Promise.reject(Object.assign(new Error('rate limited'), { status: 429 }));
      return Promise.resolve(response(input.map((_, i) => ({ index: i, value: 0.5 }))));
    });

    const promise = embedBookmarks([{ id: 'a', content: 'hello' }]);
    await vi.runAllTimersAsync();
    const { vectors, failed } = await promise;

    expect(call).toBe(2);
    expect(vectors.size).toBe(1);
    expect(failed).toBe(0);
    vi.useRealTimers();
  });

  it('does not retry a 400 — the request is malformed, not unlucky', async () => {
    createMock.mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }));

    const { vectors, failed } = await embedBookmarks([{ id: 'a', content: 'hello' }]);

    // The row is sent exactly once. The only other call is the one-word
    // canary that decides whether the refusal is about the row or the account.
    const inputs = createMock.mock.calls.map(([args]) => (args as { input: string[] }).input);
    expect(inputs.filter((i) => i.some((t) => t.includes('hello')))).toHaveLength(1);
    expect(inputs.filter((i) => !i.some((t) => t.includes('hello')))).toEqual([['ok']]);
    expect(vectors.size).toBe(0);
    expect(failed).toBe(1);
  });
});

describe('embedQuery', () => {
  it('returns a vector for a normal query', async () => {
    createMock.mockResolvedValue(response([{ index: 0, value: 0.7 }]));
    const vec = await embedQuery('llm evals');
    expect(vec).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it('returns a vector when the lone item has no index (protobuf JSON leaves out index 0)', async () => {
    createMock.mockResolvedValue({
      data: [{ object: 'embedding', embedding: new Array(EMBEDDING_DIMENSIONS).fill(0.7) }],
    });
    expect(await embedQuery('llm evals')).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  /**
   * Null is the contract with hybrid_search_bookmarks, which treats a NULL
   * embedding as "full-text only". Throwing here would take search down
   * whenever the embedding API hiccups.
   */
  it('returns null instead of throwing when the API fails', async () => {
    createMock.mockRejectedValue(Object.assign(new Error('down'), { status: 400 }));
    expect(await embedQuery('llm evals')).toBeNull();
  });

  it('returns null for an empty query without calling the API', async () => {
    expect(await embedQuery('   ')).toBeNull();
    expect(createMock).not.toHaveBeenCalled();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The four operational counters must exist, be callable, never throw, and
 * emit one JSON line each on stdout (Railway is the only log backend).
 */
describe('metrics — stdout counters', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports the four counters as functions', async () => {
    const mod = await import('@/lib/metrics');
    expect(typeof mod.recordCategorizationBacklog).toBe('function');
    expect(typeof mod.recordLlmSpend).toBe('function');
    expect(typeof mod.recordRouteLatency).toBe('function');
    expect(typeof mod.recordExternalApiError).toBe('function');
  });

  it('recordCategorizationBacklog does not throw and emits a JSON log line', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { recordCategorizationBacklog } = await import('@/lib/metrics');

    expect(() => recordCategorizationBacklog('user-123', 42)).not.toThrow();
    expect(spy).toHaveBeenCalledOnce();
    const [line] = spy.mock.calls[0];
    const parsed = JSON.parse(String(line));
    expect(parsed.evt).toBe('categorization_backlog');
    expect(parsed.userId).toBe('user-123');
    expect(parsed.pending).toBe(42);
  });

  it('recordLlmSpend does not throw with or without tokens', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { recordLlmSpend } = await import('@/lib/metrics');

    expect(() => recordLlmSpend('user-1', 'categorize.cluster', 1234)).not.toThrow();
    expect(() => recordLlmSpend('user-2', 'search.rank')).not.toThrow();
    expect(() => recordLlmSpend('user-3', 'embeddings.batch', undefined)).not.toThrow();

    const events = spy.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(events.every((e) => e.evt === 'llm_spend')).toBe(true);
    expect(events[0].tokens).toBe(1234);
    expect(events[1].tokens).toBeNull();
  });

  it('recordRouteLatency does not throw', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { recordRouteLatency } = await import('@/lib/metrics');

    expect(() => recordRouteLatency('/api/sync', 'POST', 200, 512)).not.toThrow();
    const parsed = JSON.parse(String(spy.mock.calls[0][0]));
    expect(parsed).toMatchObject({
      evt: 'route_latency',
      route: '/api/sync',
      method: 'POST',
      status: 200,
      ms: 512,
    });
  });

  it('recordExternalApiError handles Error and non-Error values', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { recordExternalApiError } = await import('@/lib/metrics');

    expect(() =>
      recordExternalApiError('categorize.cluster', new Error('boom'))
    ).not.toThrow();
    expect(() =>
      recordExternalApiError('upsert', 'string error')
    ).not.toThrow();
    expect(() =>
      recordExternalApiError('get_bookmarks', { status: 503, message: 'unavailable' })
    ).not.toThrow();

    const events = spy.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(events.every((e) => e.evt === 'external_api_error')).toBe(true);
    expect(events[0].message).toBe('boom');
    expect(events[1].message).toBe('string error');
    expect(events[2].status).toBe(503);
  });
});

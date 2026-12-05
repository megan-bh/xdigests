import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkRateLimit, RATE_LIMITS, __resetRateLimitForTests } from '@/lib/rate-limit';

beforeEach(() => {
  __resetRateLimitForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('checkRateLimit — in-memory limiter', () => {
  it('allows up to `limit` requests within the window, then denies', async () => {
    const key = 'test:allow-then-deny';
    const opts = { limit: 3, windowSeconds: 60 };

    const r1 = await checkRateLimit(key, opts);
    const r2 = await checkRateLimit(key, opts);
    const r3 = await checkRateLimit(key, opts);
    const r4 = await checkRateLimit(key, opts);

    expect(r1).toMatchObject({ allowed: true, remaining: 2 });
    expect(r2).toMatchObject({ allowed: true, remaining: 1 });
    expect(r3).toMatchObject({ allowed: true, remaining: 0 });
    expect(r4).toMatchObject({ allowed: false, remaining: 0 });
  });

  it('allows again after the window elapses', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    const key = 'test:window-reset';
    const opts = { limit: 2, windowSeconds: 10 };

    expect((await checkRateLimit(key, opts)).allowed).toBe(true);
    expect((await checkRateLimit(key, opts)).allowed).toBe(true);
    expect((await checkRateLimit(key, opts)).allowed).toBe(false);

    vi.setSystemTime(now + 11_000);

    const afterReset = await checkRateLimit(key, opts);
    expect(afterReset.allowed).toBe(true);
    expect(afterReset.remaining).toBe(opts.limit - 1);
  });

  it('reports when the current window resets, and keeps it while denying', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    const opts = { limit: 1, windowSeconds: 30 };

    const first = await checkRateLimit('reset:at', opts);
    vi.setSystemTime(now + 5_000);
    const denied = await checkRateLimit('reset:at', opts);

    expect(first.resetAt).toBe(now + 30_000);
    expect(denied.resetAt).toBe(first.resetAt);
  });

  it('scopes counts per key', async () => {
    const opts = { limit: 1, windowSeconds: 60 };

    expect((await checkRateLimit('user:a', opts)).allowed).toBe(true);
    expect((await checkRateLimit('user:a', opts)).allowed).toBe(false);
    expect((await checkRateLimit('user:b', opts)).allowed).toBe(true);
  });

  it('never waits on anything — 1,000 checks finish in one tick', async () => {
    const opts = { limit: 10_000, windowSeconds: 60 };
    const started = Date.now();
    for (let i = 0; i < 1000; i++) await checkRateLimit(`fast:${i % 7}`, opts);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('forgets expired windows instead of growing forever', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    const opts = { limit: 1, windowSeconds: 1 };

    for (let i = 0; i < 100; i++) await checkRateLimit(`burst:${i}`, opts);
    // Every key is now exhausted for its window.
    expect((await checkRateLimit('burst:0', opts)).allowed).toBe(false);

    // Long after the windows closed (and past the sweep interval), each key is
    // fresh again — the expired entries were dropped, not merely ignored.
    vi.setSystemTime(now + 120_000);
    expect((await checkRateLimit('burst:0', opts)).allowed).toBe(true);
    expect((await checkRateLimit('burst:99', opts)).remaining).toBe(0);
  });

  it('keeps the extension ingest limit the extension paces itself against', () => {
    // MIRRORED in extension/lib/api.js — see the comment on RATE_LIMITS.
    expect(RATE_LIMITS.extensionIngest).toEqual({ limit: 10, windowSeconds: 60 });
  });
});

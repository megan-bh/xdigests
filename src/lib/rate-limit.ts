/**
 * In-memory fixed-window rate limiter.
 *
 * The app runs as ONE always-on Node process (Railway, single replica), so a
 * Map in this process sees every request — no Redis, no network hop, nothing
 * to go down. Counts reset on deploy, which only ever loosens a limit for one
 * window.
 *
 * If you ever run more than one replica, each replica enforces its own limits
 * (N replicas ≈ N× the limit). That is the only thing this trades away.
 */

interface RateLimitOptions {
  /** Max requests allowed in the window */
  limit: number;
  /** Window size in seconds */
  windowSeconds: number;
}

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

interface Window {
  count: number;
  resetAt: number;
}

const windows = new Map<string, Window>();

/** Expired windows are dropped at most once a minute, so the Map can't grow without bound. */
const SWEEP_EVERY_MS = 60_000;
let lastSweep = 0;

function sweep(now: number): void {
  if (now - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = now;
  for (const [key, w] of windows) {
    if (now >= w.resetAt) windows.delete(key);
  }
}

/**
 * Check rate limit for a given key (e.g., `analyze:${userId}`).
 *
 * Async only to keep the call sites' `await` from the Redis era; it never
 * waits on anything.
 */
export async function checkRateLimit(
  key: string,
  options: RateLimitOptions
): Promise<RateLimitResult> {
  const now = Date.now();
  sweep(now);

  const current = windows.get(key);
  if (!current || now >= current.resetAt) {
    const resetAt = now + options.windowSeconds * 1000;
    windows.set(key, { count: 1, resetAt });
    return { allowed: true, remaining: options.limit - 1, resetAt };
  }

  if (current.count >= options.limit) {
    return { allowed: false, remaining: 0, resetAt: current.resetAt };
  }

  current.count++;
  return { allowed: true, remaining: options.limit - current.count, resetAt: current.resetAt };
}

/**
 * Rate limit configurations for different endpoints.
 */
export const RATE_LIMITS = {
  /** AI analysis - expensive LLM calls */
  analyze: { limit: 5, windowSeconds: 300 },       // 5 per 5 min
  /** Semantic search - triggers embeddings */
  search: { limit: 30, windowSeconds: 60 },          // 30 per min
  /** Export - data download */
  export: { limit: 10, windowSeconds: 60 },           // 10 per min
  /** OG metadata fetch - SSRF risk */
  og: { limit: 20, windowSeconds: 60 },               // 20 per min
  /** Bulk operations */
  bulk: { limit: 5, windowSeconds: 60 },              // 5 per min
  /** Account deletion */
  account: { limit: 2, windowSeconds: 3600 },         // 2 per hour
  /** Checkout */
  checkout: { limit: 5, windowSeconds: 300 },         // 5 per 5 min
  /** Studio Q&A - search + LLM generation per question */
  studio: { limit: 20, windowSeconds: 300 },           // 20 per 5 min
  /**
   * Contact form — the only unauthenticated write path in the app, so this is
   * the spam throttle. Generous enough that a person who sends a message,
   * spots a typo and resends is never blocked.
   */
  contact: { limit: 3, windowSeconds: 600 },           // 3 per 10 min
  /**
   * Extension bookmark ingest.
   * MIRRORED in extension/lib/api.js (SERVER_LIMIT_REQUESTS /
   * SERVER_LIMIT_WINDOW_MS), which paces its batch uploads to stay under this.
   * Changing these numbers without changing those makes Deep Import trip 429s.
   */
  extensionIngest: { limit: 10, windowSeconds: 60 },   // 10 per min
} as const;

// Exported for tests only.
export function __resetRateLimitForTests(): void {
  windows.clear();
  lastSweep = 0;
}

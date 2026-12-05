import { categorizeUncategorized } from '@/lib/ai/categorize';
import { embedPendingBookmarks } from '@/lib/ai/embeddings';
import { logError } from '@/lib/error-logger';
import { aiRowBudget } from '@/lib/jobs/ai-allowance';

/**
 * In-process background jobs: categorize + embed.
 *
 * The app is one always-on Node process, so "enqueue" just starts the work in
 * the background of this process. The HTTP request that enqueues never waits
 * for it, and there is no queue service, callback URL, signature, or proxy
 * time-out in between to fail or duplicate it.
 *
 * The database is the queue. categorize works on `category IS NULL`, embed on
 * `embedding IS NULL`, so a run killed by a deploy loses nothing: the next
 * enqueue, the header pill's self-heal (GET /api/sync/categorize), or the
 * scheduler's backlog sweep (src/lib/scheduler.ts) picks the rows up again.
 *
 * At most one run per user + job is in flight. An enqueue that arrives while
 * one is running marks it dirty, and it runs once more after it finishes, so
 * rows written mid-run are never stranded and N tabs finishing an import at
 * once cost one run plus at most one follow-up.
 *
 * Enqueueing never throws into the caller. Failures are logged here, once.
 */

export type JobName = 'categorize' | 'embed';
/** `capped`: the plan's AI allowance limited this run (src/lib/jobs/ai-allowance.ts). */
export type CategorizeResult = { processed: number; errors: number; capped?: boolean };
type EmbedResult = { embedded: number; failed: number; retryable: number; capped?: boolean };

/** Rows one run covers when the AI allowance caps it; uncapped runs use each job's own default. */
const CAPPED_RUN_MAX = 1000;

/**
 * Every run first asks how many rows the user's plan still allows AI work on
 * (`aiRowBudget`). A library that fits its plan runs exactly as before; past
 * the allowance the run covers at most what is left of it, and a run with
 * nothing left does no AI work at all and counts as stalled, so the sweep and
 * the header pill back off instead of re-asking every few minutes.
 */
const WORK: Record<JobName, (userId: string) => Promise<CategorizeResult | EmbedResult>> = {
  categorize: async (userId) => {
    const budget = await aiRowBudget(userId, 'categorize');
    if (budget === Infinity) return categorizeUncategorized(userId);
    if (budget <= 0) return { processed: 0, errors: 0, capped: true };
    return { ...(await categorizeUncategorized(userId, Math.min(budget, CAPPED_RUN_MAX))), capped: true };
  },
  embed: async (userId) => {
    const budget = await aiRowBudget(userId, 'embed');
    if (budget === Infinity) return embedPendingBookmarks(userId);
    if (budget <= 0) return { embedded: 0, failed: 0, retryable: 0, capped: true };
    return { ...(await embedPendingBookmarks(userId, Math.min(budget, CAPPED_RUN_MAX))), capped: true };
  },
};

const running = new Map<string, Promise<unknown>>();
const dirty = new Set<string>();
/** Finish time of each user+job's last run that made no progress (an outage, a stuck row). */
const stalledAt = new Map<string, number>();

const keyOf = (job: JobName, userId: string) => `${job}:${userId}`;

/**
 * Did nothing and either failed something or hit the plan's AI allowance —
 * retrying right away would end the same way.
 */
function isStalled(job: JobName, result: CategorizeResult | EmbedResult): boolean {
  if (job === 'categorize') {
    const r = result as CategorizeResult;
    return r.processed === 0 && (r.errors > 0 || !!r.capped);
  }
  const r = result as EmbedResult;
  return r.embedded === 0 && (r.failed > 0 || !!r.capped);
}

function start(job: JobName, userId: string): Promise<unknown> {
  const key = keyOf(job, userId);
  const startedAt = Date.now();
  const run = (async () => {
    try {
      return await WORK[job](userId);
    } finally {
      running.delete(key);
    }
  })();
  running.set(key, run);

  run.then(
    (result) => {
      try {
        const stalled = isStalled(job, result as CategorizeResult | EmbedResult);
        if (stalled) stalledAt.set(key, Date.now());
        else stalledAt.delete(key);
        console.log(
          JSON.stringify({ evt: 'job_done', ts: new Date().toISOString(), job, userId, ms: Date.now() - startedAt, ...(result as object) })
        );
        // A stalled run is not re-run on the spot; the sweep retries it later.
        if (dirty.delete(key) && !stalled) enqueue(job, userId);
      } catch {
        // Never let bookkeeping turn into an unhandled rejection.
      }
    },
    (err: unknown) => {
      dirty.delete(key);
      stalledAt.set(key, Date.now());
      void logError('jobs', `${job} job failed: ${err instanceof Error ? err.message : String(err)}`, {
        userId,
        metadata: { job, ms: Date.now() - startedAt, stack: err instanceof Error ? err.stack : undefined },
      });
    }
  );
  return run;
}

function enqueue(job: JobName, userId: string): void {
  try {
    const key = keyOf(job, userId);
    if (running.has(key)) {
      dirty.add(key);
      return;
    }
    void start(job, userId);
  } catch (err) {
    console.error(`[jobs] could not start ${job} for ${userId}:`, err);
  }
}

/** Fire-and-forget categorization of the user's uncategorized bookmarks. */
export function enqueueCategorize(userId: string): void {
  enqueue('categorize', userId);
}

/** Fire-and-forget embedding of the user's un-embedded bookmarks. */
export function enqueueEmbed(userId: string): void {
  enqueue('embed', userId);
}

/**
 * Run categorization and await the result, joining a run already in flight
 * instead of starting a duplicate LLM pass. Used by POST /api/sync/categorize,
 * which must know when the work is done so it can invalidate the sidebar cache
 * from its own request context. Rejects when the run fails.
 */
export function runCategorizationNow(userId: string): Promise<CategorizeResult> {
  const inFlight = running.get(keyOf('categorize', userId));
  return (inFlight ?? start('categorize', userId)) as Promise<CategorizeResult>;
}

/**
 * How long a user+job whose last run stalled is left alone by the automatic
 * kicks — the scheduler's backlog sweep and the header pill's poll.
 */
export const STALL_BACKOFF_MS = 60 * 60 * 1000;

/**
 * For the automatic kicks (the scheduler's backlog sweep, the header pill's
 * poll): false while a run is in flight, or when the last run stalled less
 * than `backoffMs` ago (so an outage or a row that never categorizes costs
 * one attempt per backoff window, not one per sweep or poll).
 */
export function shouldSweep(job: JobName, userId: string, backoffMs: number, now = Date.now()): boolean {
  const key = keyOf(job, userId);
  if (running.has(key)) return false;
  const stalled = stalledAt.get(key);
  return stalled === undefined || now - stalled >= backoffMs;
}

/** Test-only: forget all in-memory job state. */
export function __resetJobsForTests(): void {
  running.clear();
  dirty.clear();
  stalledAt.clear();
}

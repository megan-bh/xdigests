import { MAX_EMBEDDING_ATTEMPTS } from '@/lib/ai/embeddings';
import { areaConfigured } from '@/lib/env';
import { logError } from '@/lib/error-logger';
import { enqueueCategorize, enqueueEmbed, shouldSweep, STALL_BACKOFF_MS, type JobName } from '@/lib/jobs/queue';
import { createAdminClient } from '@/lib/supabase/server';

/**
 * The in-process scheduler: two timers in the one always-on Node container.
 * Started once from src/instrumentation.ts (production server only — never
 * during `next build`, in `next dev`, on the Edge runtime, or in tests).
 *
 *  - keep-alive, every 6 h: one trivial query, so an idle week never lets
 *    Supabase pause the project.
 *  - backlog sweep, every 10 min: finds users with bookmarks still waiting to
 *    be categorized or embedded (an import killed by a deploy, a provider
 *    outage, the re-embed after a model switch) and kicks the in-process jobs
 *    for them.
 *
 * There is deliberately no scheduled X sync: automatic sync was removed on
 * purpose (migration 20260801000000_remove_auto_sync.sql), and the Terms say
 * no scheduled sync is included. Syncs are user-initiated only.
 *
 * Every tick is guarded (a tick still running turns the next one into a
 * no-op), capped (bounded queries and job kicks per tick), and catches
 * everything. First runs are jittered so a deploy's overlapping containers
 * don't fire together.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const KEEP_ALIVE_EVERY_MS = 6 * HOUR;
const SWEEP_EVERY_MS = 10 * MINUTE;
/** Users whose job is started per job type per sweep. */
export const SWEEP_MAX_USERS = 10;
/** Backlog lookups per job type per sweep (users in back-off still cost one). */
const SWEEP_MAX_LOOKUPS = 50;
/** A user whose last run made no progress is retried at most this often. */
const SWEEP_BACKOFF_MS = STALL_BACKOFF_MS;
const QUERY_TIMEOUT_MS = 15_000;

/**
 * Wraps a task so it can never overlap itself or throw: while a run is in
 * progress further calls return at once, and any error is logged and swallowed.
 */
export function guarded(name: string, task: () => Promise<unknown>): () => Promise<void> {
  let busy = false;
  return async () => {
    if (busy) {
      console.log(JSON.stringify({ evt: 'scheduler_skip', ts: new Date().toISOString(), task: name, reason: 'previous run still in progress' }));
      return;
    }
    busy = true;
    const startedAt = Date.now();
    try {
      await task();
    } catch (err) {
      await logError('scheduler', `${name} failed: ${err instanceof Error ? err.message : String(err)}`, {
        metadata: { task: name, ms: Date.now() - startedAt, stack: err instanceof Error ? err.stack : undefined },
      }).catch(() => {});
    } finally {
      busy = false;
    }
  };
}

/** A trivial read. PostgREST traffic is what counts as "activity" for Supabase. */
export async function keepAlive(): Promise<void> {
  const { error } = await createAdminClient()
    .from('profiles')
    .select('id')
    .limit(1)
    .abortSignal(AbortSignal.timeout(QUERY_TIMEOUT_MS));
  if (error) throw new Error(`keep-alive query failed: ${error.message}`);
}

/**
 * The first user id after `after` (in id order) with work pending for `job`.
 * One indexed `LIMIT 1` lookup per call — a loose index scan, so finding the
 * next user never reads another user's rows into the app.
 */
async function nextUserWithBacklog(job: JobName, after: string | null): Promise<string | null> {
  let query = createAdminClient().from('bookmarks').select('user_id');
  query =
    job === 'categorize'
      ? query.is('category', null)
      : query.is('embedding', null).lt('embedding_attempts', MAX_EMBEDDING_ATTEMPTS);
  if (after) query = query.gt('user_id', after);
  const { data, error } = await query
    .order('user_id')
    .limit(1)
    .abortSignal(AbortSignal.timeout(QUERY_TIMEOUT_MS));
  if (error) throw new Error(`${job} backlog lookup failed: ${error.message}`);
  return (data?.[0] as { user_id: string } | undefined)?.user_id ?? null;
}

/** Where each job's walk over users stopped, so successive sweeps take turns. */
const cursors: Record<JobName, string | null> = { categorize: null, embed: null };

async function sweepJob(job: JobName): Promise<number> {
  const enqueue = job === 'categorize' ? enqueueCategorize : enqueueEmbed;
  const seen = new Set<string>();
  let cursor = cursors[job];
  let wrapped = cursor === null;
  let kicked = 0;

  for (let lookups = 0; lookups < SWEEP_MAX_LOOKUPS && kicked < SWEEP_MAX_USERS; lookups++) {
    const userId = await nextUserWithBacklog(job, cursor);
    if (!userId) {
      if (wrapped) break; // walked every user with a backlog
      wrapped = true;
      cursor = null;
      continue;
    }
    if (seen.has(userId)) break; // came back round to where this sweep started
    seen.add(userId);
    cursor = userId;
    if (shouldSweep(job, userId, SWEEP_BACKOFF_MS)) {
      enqueue(userId);
      kicked++;
    }
  }

  cursors[job] = cursor;
  return kicked;
}

let warnedNoAI = false;

export async function sweepBacklog(): Promise<void> {
  if (!areaConfigured('ai')) {
    if (!warnedNoAI) console.error('[scheduler] backlog sweep idle: AI_API_KEY is not set');
    warnedNoAI = true;
    return;
  }
  const categorize = await sweepJob('categorize');
  const embed = await sweepJob('embed');
  if (categorize + embed > 0) {
    console.log(JSON.stringify({ evt: 'scheduler_sweep', ts: new Date().toISOString(), categorize, embed }));
  }
}

function every(name: string, intervalMs: number, task: () => Promise<unknown>): void {
  const tick = guarded(name, task);
  // 1–3 min after boot, then on the interval.
  const firstRunInMs = MINUTE + Math.floor(Math.random() * 2 * MINUTE);
  const first = setTimeout(() => {
    void tick();
    setInterval(() => void tick(), intervalMs).unref();
  }, firstRunInMs);
  first.unref();
}

const STARTED = Symbol.for('xdigests.scheduler.started');

/** Idempotent: a second call (hot reload, a re-run of register()) does nothing. */
export function startScheduler(): void {
  const g = globalThis as typeof globalThis & { [STARTED]?: boolean };
  if (g[STARTED]) return;
  g[STARTED] = true;

  every('keep-alive', KEEP_ALIVE_EVERY_MS, keepAlive);
  every('backlog-sweep', SWEEP_EVERY_MS, sweepBacklog);
  console.log(JSON.stringify({ evt: 'scheduler_started', ts: new Date().toISOString(), tasks: ['keep-alive/6h', 'backlog-sweep/10m'] }));
}

/** Test-only. */
export function __resetSchedulerForTests(): void {
  cursors.categorize = null;
  cursors.embed = null;
  warnedNoAI = false;
  delete (globalThis as typeof globalThis & { [STARTED]?: boolean })[STARTED];
}

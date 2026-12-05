/**
 * The X-API import lifecycle, made explicit.
 *
 * There is no `import_status` column. A user's position in the import
 * lifecycle is persisted across four `profiles` columns, and every sync run
 * re-derives it:
 *
 *   last_sync_at          null  → the user has never completed a slice
 *   sync_resume_token     set   → a backfill paused mid-library (time budget)
 *   sync_resume_token_at  age   → tokens older than RESUME_TOKEN_MAX_AGE_MS are dead
 *   backfill_complete     false → the initial import has not finished yet
 *
 * This module is the only place that turns those columns into a phase, and the
 * only place that decides what they become after a run. `runBookmarkSync`
 * calls it on the way in and on the way out; keep the rules here so the
 * lifecycle can be read (and tested) in one screen.
 *
 * Transitions:
 *
 *   from                    event                                         to
 *   ──────────────────────  ────────────────────────────────────────────  ───────────
 *   first|restart|resume    run stops with a token in hand (time budget)  resume
 *   first|restart|resume    run ends with no token (end of library, or    incremental
 *                           the plan's import allowance filled)
 *   resume                  token ages out (> 1h) before the next run     restart
 *   resume                  run fails non-transiently (token dropped)     restart
 *   resume                  run fails transiently (429 / 5xx)             resume
 *   first|restart           run fails (no token to keep or drop)          unchanged
 *   incremental             any run                                       incremental
 *
 * The three backfill phases (first, resume, restart) share one contract: no
 * probe, no dedup set, no cooldown, no daily cap, page size 50 —
 * the user is still completing their initial import and must never be
 * stranded halfway through it. (One exception, decided in sync.ts, not here:
 * a Free `restart` into an empty library — a re-import after the user deleted
 * their library — waits out the cooldown.) `incremental` probes 1 post first, paginates
 * only to the previous run's boundary, and is the only phase the cooldown and
 * the daily cap apply to.
 */

/** A resume token older than this is assumed stale — X rejects aged-out cursors. */
export const RESUME_TOKEN_MAX_AGE_MS = 60 * 60 * 1000;

export type SyncPhase = 'first' | 'resume' | 'restart' | 'incremental';

/** The `profiles` columns that persist the import lifecycle. */
export interface ImportStateColumns {
  last_sync_at?: string | null;
  sync_resume_token?: string | null;
  sync_resume_token_at?: string | null;
  backfill_complete?: boolean | null;
}

export interface ResolvedSyncPhase {
  phase: SyncPhase;
  /** `first`, `resume` and `restart` all run under the backfill contract. */
  isBackfill: boolean;
  /**
   * The user has never completed a slice. Drives the client's first-import
   * notice. Independent of `phase`: a token without a `last_sync_at` (not
   * produced by any current write path) still resumes from the token.
   */
  isFirstSync: boolean;
  /** Where pagination resumes, or null to start at the newest bookmark. */
  resumeToken: string | null;
  /**
   * A stored token exists but aged out. The caller must clear it before
   * running, otherwise every later run would rediscover and discard it.
   */
  staleResumeToken: { ageMs: number } | null;
}

export function resolveSyncPhase(
  profile: ImportStateColumns,
  now: number = Date.now()
): ResolvedSyncPhase {
  const storedToken = profile.sync_resume_token ?? null;
  const tokenAgeMs = profile.sync_resume_token_at
    ? now - new Date(profile.sync_resume_token_at).getTime()
    : Infinity;
  const resumeToken = storedToken && tokenAgeMs < RESUME_TOKEN_MAX_AGE_MS ? storedToken : null;

  const isFirstSync = !profile.last_sync_at;
  // Missing column (pre-migration row) counts as "not complete": restarting an
  // import that already finished costs one re-paginate; going incremental on
  // one that didn't strands the older bookmarks forever.
  const backfillComplete = profile.backfill_complete ?? false;

  const phase: SyncPhase = resumeToken
    ? 'resume'
    : isFirstSync
      ? 'first'
      : !backfillComplete
        ? 'restart'
        : 'incremental';

  return {
    phase,
    isBackfill: phase !== 'incremental',
    isFirstSync,
    resumeToken,
    staleResumeToken: storedToken && !resumeToken ? { ageMs: tokenAgeMs } : null,
  };
}

/**
 * Whether a finished run leaves the backfill mid-library. Only a backfill that
 * stopped with a continuation token in hand — out of time or out of pages —
 * and *not* because it filled the plan's allowance can be resumed.
 */
export function isRunResumable(run: {
  isBackfill: boolean;
  hitCap: boolean;
  nextToken: string | undefined;
}): boolean {
  return run.isBackfill && !run.hitCap && !!run.nextToken;
}

/**
 * The lifecycle columns a successful run writes. The initial import is "done"
 * the moment a run finishes without a resume token pending — a fully-paginated
 * backfill, a cap hit, or any incremental run. Only a resumable backfill leaves
 * it false so the next run keeps importing.
 */
export function importStateAfterRun(
  run: { resumable: boolean; nextToken: string | undefined },
  now: number = Date.now()
): Required<Pick<ImportStateColumns, 'sync_resume_token' | 'sync_resume_token_at' | 'backfill_complete'>> {
  return {
    sync_resume_token: run.resumable ? (run.nextToken ?? null) : null,
    sync_resume_token_at: run.resumable ? new Date(now).toISOString() : null,
    backfill_complete: !run.resumable,
  };
}

/**
 * Whether a failed run must drop the resume token it started from. A transient
 * failure (rate limit, X outage) is worth resuming from. Any other failure will
 * repeat identically on the same cursor — and a resume waives the cooldown — so
 * keeping the token would trap the user in a retry loop. Dropping it moves the
 * user to `restart`, which re-imports cleanly from the top.
 */
export function shouldDropResumeTokenOnFailure(run: {
  resumeToken: string | null;
  transient: boolean;
}): boolean {
  return !!run.resumeToken && !run.transient;
}

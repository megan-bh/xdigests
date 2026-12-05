import { createAdminClient } from '@/lib/supabase/server';
import { revalidateTag } from 'next/cache';
import { XApiClient, XApiError, MAX_SAFE_PAGE_SIZE } from '@/lib/x-api/client';
import { ensureFreshTokens } from '@/lib/x-api/token-refresh';
import { transformBookmarksResponse, type BookmarkRecord } from '@/lib/x-api/transform';
import { logError } from '@/lib/error-logger';
import { enqueueCategorize, enqueueEmbed } from '@/lib/jobs/queue';
import { clearOpsFlag, raiseOpsFlag, X_CREDITS_FLAG } from '@/lib/ops-flags';
import {
  FAIR_USE_MONTHLY_POST_READS,
  LIBRARY_OVERFLOW_BUFFER,
  PLANS,
  getTierLimits,
  isPro,
  resolveTier,
  type PlanTier,
} from '@/lib/plans';
import { currentPeriodKey } from '@/lib/usage-period';
import {
  importStateAfterRun,
  isRunResumable,
  resolveSyncPhase,
  shouldDropResumeTokenOnFailure,
} from '@/lib/x-api/sync-phase';

/**
 * Refresh the sidebar loaders' cache after any write that touches the user's
 * library. `user-data:${userId}` is the shared tag every sidebar loader
 * (categories, entities, tags, top authors, bookmark months) attaches, so one
 * call revalidates all four. Best-effort: revalidation lives in RSC / route
 * handler contexts and can throw from unexpected callers — never let it kill a
 * sync that already wrote data.
 */
function invalidateUserData(userId: string): void {
  try {
    revalidateTag(`user-data:${userId}`, 'max');
  } catch (err) {
    // Non-fatal: sidebar TTL (10 min) is the fallback path.
    console.warn('[Sync] revalidateTag failed (non-fatal):', err);
  }
}

/**
 * Bookmark sync engine behind the one-click sync route.
 *
 * Cost model: X bills per post *returned* ($0.001 under owned reads), not per
 * request. Every design choice below optimises for posts read, not for wall
 * time or request count:
 *  - a 1-post probe short-circuits the common "nothing new" case
 *  - incremental pages are small, because a page that overshoots the boundary
 *    is billed for posts we already own
 *  - backfills use the largest page size we trust, because every post is new
 */

/**
 * How many bookmarks a completed backfill must reach before we conclude it
 * stopped at X's ceiling rather than at the genuine end of the library.
 *
 * There is no signal that distinguishes "your library is exactly this size"
 * from "the API stopped here", so this trades a narrow band of false positives
 * against missing the wall entirely. Kept close to the observed ~800 ceiling:
 * a user with 780 real bookmarks would be told, wrongly, that some are out of
 * reach — annoying but harmless — while setting it much lower would show that
 * message to a lot of people it isn't true for.
 */
const API_DEPTH_LIMIT_THRESHOLD = 790;

/**
 * Leaves headroom under the route's `maxDuration = 60` for the DB writes and
 * categorization that follow pagination. Raising this without raising
 * maxDuration reintroduces the silent-timeout failure it exists to prevent.
 */
const DEFAULT_TIME_BUDGET_MS = 40_000;

// 5, not 10: X bills per post returned, and the page holding the boundary
// overshoots by ~half a page of posts we already own. Smaller pages halve
// that waste; the extra HTTP requests are free.
const INCREMENTAL_PAGE_SIZE = 5;
const INCREMENTAL_MAX_PAGES = 10;
const BACKFILL_PAGE_SIZE = MAX_SAFE_PAGE_SIZE;
/** 40 × 50 = 2,000 posts: comfortably past the ~800 wall if X ever lifts it. */
const BACKFILL_MAX_PAGES = 40;

const DAILY_SYNC_CAP = 10;

/**
 * Completed incremental syncs per user today (UTC day), for DAILY_SYNC_CAP.
 *
 * Kept in this process's memory, like the rate limits (src/lib/rate-limit.ts):
 * the app is one always-on process, so it sees every sync. Nothing persisted
 * can answer "how many today" — `sync_jobs` rows are deleted the moment a run
 * ends (so counting completed rows always said 0), `profiles` keeps only the
 * last sync time, and `sync_usage` is per month. A deploy resets the count,
 * which only loosens the cap for the rest of that day; the persisted monthly
 * fair-use ceiling still binds every run.
 */
let syncCountDay = '';
const syncCountsToday = new Map<string, number>();

function completedSyncsToday(userId: string, now: Date = new Date()): number {
  const day = now.toISOString().slice(0, 10);
  if (day !== syncCountDay) {
    // A new day: yesterday's counts are worthless, and dropping them all at
    // once keeps the map from growing past one day's syncing users.
    syncCountDay = day;
    syncCountsToday.clear();
  }
  return syncCountsToday.get(userId) ?? 0;
}

function recordCompletedSync(userId: string): void {
  syncCountsToday.set(userId, completedSyncsToday(userId) + 1);
}

/** Test-only. */
export function __resetDailySyncCountsForTests(): void {
  syncCountDay = '';
  syncCountsToday.clear();
}

// LIBRARY_OVERFLOW_BUFFER (plans.ts): the hidden slack above libraryLimit that
// eviction trims back after each completed sync.
const STALE_JOB_MS = 10 * 60 * 1000;

export type SyncErrorCode =
  | 'profile_not_found'
  | 'no_x_account'
  | 'sync_in_progress'
  | 'cooldown'
  | 'daily_limit'
  | 'library_limit'   // account is at its stored-bookmark ceiling
  | 'fair_use_limit'
  | 'auth_expired'
  | 'credits_exhausted'
  | 'x_api_unavailable'
  | 'failed';

export interface SyncFailure {
  ok: false;
  code: SyncErrorCode;
  error: string;
  status: number;
  retryAfter?: number;
  upgrade?: boolean;
}

export interface SyncSuccess {
  ok: true;
  jobId: string | null;
  bookmarksSynced: number;
  bookmarksFetched: number;
  totalBookmarks: number;
  postsRead: number;
  isFirstSync: boolean;
  pagesFetched: number;
  earlyStop: boolean;
  probeSkip: boolean;
  /** More of the backfill remains; call again to continue. */
  resumable: boolean;
  /** User has bookmarks older than the API can reach — offer Deep Import. */
  depthLimitHit: boolean;
  categorized: number;
  categorizeErrors: number;
  /** Bookmarks given a vector this run; the rest stay full-text searchable. */
  embedded: number;
}

export type SyncResult = SyncSuccess | SyncFailure;

export interface RunSyncOptions {
  userId: string;
  timeBudgetMs?: number;
  /** Injected in tests so the engine can run without touching the network. */
  clientFactory?: (accessToken: string) => XApiClient;
}

function fail(code: SyncErrorCode, error: string, status: number, extra: Partial<SyncFailure> = {}): SyncFailure {
  return { ok: false, code, error, status, ...extra };
}

/**
 * Maps an X API failure onto a user-facing state. Billing and availability
 * problems are the platform's fault, not the user's, so they never surface as
 * a generic error — the user's bookmarks are safe either way.
 */
function classifyXApiError(err: unknown): SyncFailure {
  if (err instanceof XApiError) {
    if (err.status === 401) {
      return fail('auth_expired', 'Your X connection expired. Please reconnect your account.', 401);
    }
    if (err.status === 402 || err.status === 403) {
      return fail(
        'credits_exhausted',
        'Sync is temporarily unavailable. Your bookmarks are safe — we\'ll pick up where we left off shortly.',
        503
      );
    }
    if (err.status === 429 || err.status >= 500) {
      return fail(
        'x_api_unavailable',
        'X is rate-limiting or unavailable right now. Your bookmarks are safe — try again in a few minutes.',
        503
      );
    }
  }
  return fail('failed', 'Sync failed. Your existing bookmarks are unaffected.', 500);
}

export async function runBookmarkSync(options: RunSyncOptions): Promise<SyncResult> {
  const { userId, timeBudgetMs = DEFAULT_TIME_BUDGET_MS } = options;
  const admin = createAdminClient();
  const deadline = Date.now() + timeBudgetMs;

  const { data: profile, error: profileError } = await admin
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single();

  if (profileError || !profile) {
    return fail('profile_not_found', 'Profile not found. Please log out and log in again.', 404);
  }

  if (!profile.x_access_token_encrypted || !profile.x_user_id) {
    return fail('no_x_account', 'Please connect your X account first.', 400);
  }

  // --- Concurrency guard -----------------------------------------------
  const { data: runningSync } = await admin
    .from('sync_jobs')
    .select('id, started_at')
    .eq('user_id', userId)
    .eq('status', 'running')
    .limit(1)
    .maybeSingle();

  if (runningSync) {
    const jobAge = Date.now() - new Date(runningSync.started_at).getTime();
    if (jobAge > STALE_JOB_MS) {
      // The function almost certainly timed out before its catch block ran.
      // Delete rather than mark failed — the row has no operational use once
      // it is no longer holding the concurrency slot.
      await admin
        .from('sync_jobs')
        .delete()
        .eq('id', runningSync.id);
    } else {
      return fail('sync_in_progress', 'A sync is already in progress. Please wait for it to finish.', 409);
    }
  }

  // --- Plan + phase ------------------------------------------------------
  const { data: subscription } = await admin
    .from('subscriptions')
    .select('plan_tier, status')
    .eq('user_id', userId)
    .maybeSingle();

  const tier: PlanTier = resolveTier(subscription);
  const limits = getTierLimits(tier);
  const pro = isPro(tier);

  // Where this user is in the import lifecycle (first / resume / restart /
  // incremental). The states, transitions and the reasons behind them live in
  // sync-phase.ts — this function only acts on the answer.
  const { phase, isBackfill, isFirstSync, resumeToken, staleResumeToken } = resolveSyncPhase(profile);

  // A cursor X has already expired is worse than no cursor: resuming with it
  // fails deterministically, and because a resume waives the cooldown the user
  // would be stuck retrying it forever. Clear it; the run proceeds as a restart.
  if (staleResumeToken) {
    console.log(`[Sync] Discarding stale resume token for ${userId} (age ${Math.round(staleResumeToken.ageMs / 60000)}m)`);
    await admin
      .from('profiles')
      .update({ sync_resume_token: null, sync_resume_token_at: null })
      .eq('id', userId);
  }

  // --- Library ceiling -----------------------------------------------------
  // Checked before the cooldown so the message explains the real reason. The
  // buffer means this only refuses when eviction could not make room — i.e.
  // everything past the advertised limit is user-touched and protected — or
  // when a downgrade left the library far over the new plan's limit.
  const libraryCount = profile.bookmarks_count ?? 0;
  if (libraryCount >= limits.libraryLimit + LIBRARY_OVERFLOW_BUFFER) {
    return fail(
      'library_limit',
      pro
        ? `You've reached the ${limits.libraryLimit.toLocaleString('en-US')}-bookmark storage ceiling. Get in touch if you need more room.`
        // Not "full of saved and annotated bookmarks": a user who downgraded
        // can be over the new cap with nothing protected — eviction only runs
        // after a completed sync, which this refusal prevents. State the
        // numbers, which are true in both cases.
        : `Your library has ${libraryCount.toLocaleString('en-US')} bookmarks, more than the ${limits.libraryLimit.toLocaleString('en-US')} ${limits.name} keeps, so new bookmarks can't sync. Delete some to get under the limit, or upgrade to Pro for up to ${PLANS.pro_monthly.libraryLimit.toLocaleString('en-US')}.`,
      429,
      { upgrade: !pro }
    );
  }

  // --- Rate control ------------------------------------------------------
  // Any backfill (first, resumed, or restarted after an interruption) bypasses
  // these: the user is still completing their initial import, and stalling it
  // mid-way would strand them — Free's day-long cooldown would refuse a
  // restart outright.
  // Grace runs granted on upgrade (see the Dodo webhook). Someone who just
  // paid should not be told to wait 15 minutes because of a sync they ran on
  // their old plan a moment earlier.
  const graceSyncs = profile.post_upgrade_syncs ?? 0;
  const hasGrace = graceSyncs > 0;

  // The one backfill the cooldown does apply to: Free re-importing into a
  // library it just emptied. Deleting the library keeps last_sync_at and
  // clears backfill_complete (DELETE /api/bookmarks), which lands here as a
  // `restart` with nothing stored — not an interrupted import, which always
  // has the slices it already wrote. Without this, wipe → import was a free
  // way round the 20-hour cooldown, paid for in X reads. A genuine first
  // import has no last_sync_at and is never held.
  const freeReimportAfterWipe = !pro && phase === 'restart' && libraryCount === 0;

  if ((!isBackfill || freeReimportAfterWipe) && !hasGrace && profile.last_sync_at) {
    const elapsed = Date.now() - new Date(profile.last_sync_at).getTime();
    if (elapsed < limits.syncCooldownMs) {
      const remainingMs = limits.syncCooldownMs - elapsed;
      return fail('cooldown', cooldownMessage(remainingMs, pro), 429, {
        retryAfter: Math.ceil(remainingMs / 1000),
        // Free waits a day; Pro's 15 minutes is a real reason to upgrade.
        upgrade: !pro,
      });
    }
  }

  // Backfill slices are excluded for the same reason the cooldown is: a
  // multi-slice import would otherwise burn the daily allowance and strand the
  // user mid-import. Only completed incremental runs are counted (see
  // completedSyncsToday), so a refused or failed sync never uses one up.
  if (!isBackfill && completedSyncsToday(userId) >= DAILY_SYNC_CAP) {
    return fail(
      'daily_limit',
      "You've reached today's sync limit — X caps how much we can read per day. Come back tomorrow!",
      429
    );
  }

  // --- Usage ceilings ----------------------------------------------------
  const periodKey = currentPeriodKey();
  const { data: usage } = await admin
    .from('sync_usage')
    .select('posts_read')
    .eq('user_id', userId)
    .eq('period_start', periodKey)
    .maybeSingle();

  // The X-spend ceiling, on every plan and every phase (backfills included):
  // once an account has read FAIR_USE_MONTHLY_POST_READS posts this month, no
  // new run starts, however it re-imports (the last run can overshoot by its
  // own pages). No plan has a monthly new-bookmark quota any more — the
  // library limit, the cooldown and this are what bound a user.
  const postsReadThisPeriod = usage?.posts_read ?? 0;
  if (postsReadThisPeriod >= FAIR_USE_MONTHLY_POST_READS) {
    return fail(
      'fair_use_limit',
      "You've hit this month's fair-use sync ceiling. Syncing resumes next month — get in touch if you need more.",
      429
    );
  }

  // One ceiling bounds a run: room left in the library, including the hidden
  // overflow buffer that eviction trims back afterwards. A first import also
  // stops at the advertised limit itself — anything past it would only be
  // evicted again, after X had billed us for reading it.
  const headroom = limits.libraryLimit + LIBRARY_OVERFLOW_BUFFER - libraryCount;
  const maxNewBookmarks = isBackfill ? Math.min(limits.libraryLimit, headroom) : headroom;

  // --- Job record --------------------------------------------------------
  const { data: syncJob, error: jobError } = await admin
    .from('sync_jobs')
    .insert({
      user_id: userId,
      status: 'running',
      job_type: 'bookmarks_sync',
      started_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (jobError || !syncJob) {
    // 23505 = unique violation on idx_sync_jobs_one_running_per_user. The
    // SELECT guard above is not atomic, so two tabs' clicks can interleave;
    // the index is what actually prevents two concurrent syncs
    // paginating the same pages and racing on the resume token.
    if (jobError?.code === '23505') {
      return fail('sync_in_progress', 'A sync is already in progress. Please wait for it to finish.', 409);
    }
    console.error('[Sync] Failed to create sync job:', jobError);
    return fail('failed', 'Failed to start sync', 500);
  }

  const { count: existingBookmarkCount } = await admin
    .from('bookmarks')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId);

  let xClient: XApiClient | null = null;

  try {
    const accessToken = await ensureFreshTokens(admin, userId, profile);
    xClient = options.clientFactory
      ? options.clientFactory(accessToken)
      : new XApiClient({ accessToken });

    const lastSyncBoundary: string | null = profile.last_sync_cursor;
    let newestTweetId: string | null = null;
    let probeNextToken: string | undefined;
    let probeTweet: BookmarkRecord | null = null;

    console.log(
      `[Sync] user=${userId} tier=${tier} phase=${phase} ` +
      `existing=${existingBookmarkCount ?? 0} max=${maxNewBookmarks} boundary=${lastSyncBoundary ?? 'none'}`
    );

    // --- Probe: 1 post read to answer "is there anything new at all?" ---
    if (!isBackfill) {
      const probeResponse = await xClient.getBookmarks(profile.x_user_id, { maxResults: 1 });
      const latestTweet = probeResponse.data?.[0];

      if (!latestTweet) {
        return await finishEmpty(admin, userId, syncJob.id, xClient.postsRead, periodKey, {
          totalBookmarks: existingBookmarkCount ?? 0,
        });
      }

      newestTweetId = latestTweet.id;

      const isUnchanged = lastSyncBoundary
        ? latestTweet.id === lastSyncBoundary
        : await (async () => {
            const { data: match } = await admin
              .from('bookmarks')
              .select('id')
              .eq('user_id', userId)
              .eq('tweet_id', latestTweet.id)
              .maybeSingle();
            return !!match;
          })();

      if (isUnchanged) {
        console.log(`[Sync] Probe: nothing new (1 post read).`);
        return await finishEmpty(admin, userId, syncJob.id, xClient.postsRead, periodKey, {
          totalBookmarks: existingBookmarkCount ?? 0,
          cursor: newestTweetId,
        });
      }

      const probeTransformed = transformBookmarksResponse(probeResponse);
      probeTweet = probeTransformed[0] ?? null;
      probeNextToken = probeResponse.meta?.next_token;
    }

    // --- Dedup set (incremental only; a backfill has nothing to dedup against) ---
    const existingTweetIds = new Set<string>();
    if (!isBackfill) {
      // PostgREST caps every response at db-max-rows (1,000 on Supabase), so a
      // page can come back short without being the last one: "short page =
      // done" stopped at 1,000 and re-collected older bookmarks as new. Page by
      // what actually arrived, stop only on an empty page, and order the range
      // so pages are stable.
      const pageSize = 1000;
      let from = 0;
      for (;;) {
        const { data: rows } = await admin
          .from('bookmarks')
          .select('tweet_id')
          .eq('user_id', userId)
          .order('tweet_id', { ascending: true })
          .range(from, from + pageSize - 1);
        const got = rows?.length ?? 0;
        if (got === 0) break;
        rows!.forEach((r: { tweet_id: string }) => existingTweetIds.add(r.tweet_id));
        from += got;
      }
    }

    const pageSize = isBackfill ? BACKFILL_PAGE_SIZE : INCREMENTAL_PAGE_SIZE;
    const maxPages = isBackfill ? BACKFILL_MAX_PAGES : INCREMENTAL_MAX_PAGES;

    const collected: BookmarkRecord[] = [];
    let pagesProcessed = 0;
    let totalFromApi = 0;
    let earlyStop = false;
    let hitCap = false;
    let lastNextToken: string | undefined;
    let sawAnyPage = false;

    if (probeTweet && !existingTweetIds.has(probeTweet.tweet_id)) {
      collected.push(probeTweet);
    }

    // If the probe returned no continuation the user's whole library fits in
    // that single post — nothing left to paginate.
    const shouldPaginate = isBackfill || probeNextToken !== undefined;
    if (!shouldPaginate) earlyStop = true;

    if (shouldPaginate) {
      const startToken = resumeToken ?? probeNextToken;
      for await (const response of xClient.getAllBookmarks(profile.x_user_id, {
        maxResults: pageSize,
        maxPages,
        delayMs: 1000,
        startToken,
        deadline,
      })) {
        sawAnyPage = true;
        const bookmarks = transformBookmarksResponse(response);
        pagesProcessed++;
        lastNextToken = response.meta?.next_token;

        // Only page 1 of a run that started at the top of the library holds the
        // real newest bookmark. A resume starts mid-library, so adopting its
        // first item as the cursor would point the next incremental sync at a
        // tweet ~N pages deep — the probe would never match, and the boundary
        // search would never reach it either, so every later sync would
        // paginate at full cost forever.
        if (pagesProcessed === 1 && bookmarks.length > 0 && !newestTweetId && !startToken) {
          newestTweetId = bookmarks[0].tweet_id;
        }
        if (response.meta?.result_count) totalFromApi = response.meta.result_count;

        if (!isBackfill) {
          if (lastSyncBoundary) {
            const boundaryIdx = bookmarks.findIndex((b) => b.tweet_id === lastSyncBoundary);
            if (boundaryIdx >= 0) {
              collected.push(
                ...bookmarks.slice(0, boundaryIdx).filter((b) => !existingTweetIds.has(b.tweet_id))
              );
              earlyStop = true;
              break;
            }
            // The boundary tweet can vanish — the user unbookmarked it. Without
            // this, the search walks every remaining page looking for something
            // that no longer exists, paying for ~100 posts to collect nothing.
            if (bookmarks.length > 0 && bookmarks.every((b) => existingTweetIds.has(b.tweet_id))) {
              earlyStop = true;
              break;
            }
            collected.push(...bookmarks.filter((b) => !existingTweetIds.has(b.tweet_id)));
          } else {
            const fresh = bookmarks.filter((b) => !existingTweetIds.has(b.tweet_id));
            if (fresh.length === 0) {
              earlyStop = true;
              break;
            }
            collected.push(...fresh);
          }
        } else {
          collected.push(...bookmarks);
        }

        if (collected.length >= maxNewBookmarks) {
          collected.splice(maxNewBookmarks);
          hitCap = true;
          break;
        }

        await admin
          .from('sync_jobs')
          .update({ items_processed: collected.length, items_total: totalFromApi || null })
          .eq('id', syncJob.id);
      }
    }

    // --- Write -------------------------------------------------------------
    // Synthesize bookmarked_at from array order: X returns newest-bookmarked
    // first but never tells us when a bookmark was made. The RPC preserves the
    // original value for rows that already exist, so re-imports don't reshuffle.
    const syncTime = Date.now();
    collected.forEach((b, i) => {
      b.bookmarked_at = new Date(syncTime - i * 1000).toISOString();
    });

    let inserted = 0;
    const BATCH = 100;
    for (let i = 0; i < collected.length; i += BATCH) {
      const batch = collected.slice(i, i + BATCH);
      const { data: insertedCount, error: upsertError } = await admin.rpc('upsert_bookmarks', {
        p_user_id: userId,
        p_bookmarks: batch,
      });
      if (upsertError) {
        // Surface rather than silently continue — a partial import that reports
        // success is worse than a failed one the user can retry.
        throw new Error(`Bookmark upsert failed: ${upsertError.message}`);
      }
      inserted += insertedCount ?? 0;
    }

    // --- Rolling window: trim overflow back to the advertised limit --------
    const runResumable = isRunResumable({ isBackfill, hitCap, nextToken: lastNextToken });
    if (inserted > 0 && !runResumable && Number.isFinite(limits.libraryLimit)) {
      const { data: evicted, error: evictError } = await admin.rpc('evict_overflow_bookmarks', {
        p_user_id: userId,
        p_keep: limits.libraryLimit,
      });
      if (evictError) {
        // Non-fatal: the library temporarily sits over the advertised limit
        // and the next completed sync trims it.
        console.error('[Sync] Overflow eviction failed (non-fatal):', evictError.message);
      } else if ((evicted ?? 0) > 0) {
        console.log(`[Sync] Evicted ${evicted} oldest untouched bookmarks (keep=${limits.libraryLimit})`);
      }
    }

    const { count: totalBookmarks } = await admin
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId);

    // --- Backfill state: resume vs. wall ------------------------------------
    // Pagination that stops while a next_token is still in hand means we ran
    // out of time or hit our page ceiling — resumable. Pagination that runs out
    // of tokens deep into a library means we found X's ~800 ceiling.
    const paginationExhausted = sawAnyPage && !lastNextToken;
    const resumable = runResumable;
    const depthLimitHit =
      isBackfill && paginationExhausted && (totalBookmarks ?? 0) >= API_DEPTH_LIMIT_THRESHOLD;

    const postsRead = xClient.postsRead;

    if (inserted > 0 || postsRead > 0) {
      await admin.rpc('increment_sync_usage', {
        p_user_id: userId,
        p_period_start: periodKey,
        p_count: isBackfill ? 0 : inserted,
        p_posts_read: postsRead,
      });
      // Posts came back, so the PPU balance is live — lower the /ops beacon.
      await clearOpsFlag(X_CREDITS_FLAG);
    }

    // Categorize + embed run as in-process background jobs (src/lib/jobs/queue.ts),
    // started once per completed sync (not per slice); the runner de-dupes
    // per user. Counts returned to the client are the best effort of 0; the
    // UI already polls `/api/sync/categorize` for live backlog.
    const categorized = 0;
    const categorizeErrors = 0;
    const embedded = 0;
    if (inserted > 0 && !resumable) {
      // Fire-and-forget; never throws.
      enqueueCategorize(userId);
      enqueueEmbed(userId);
    }

    await Promise.all([
      admin
        .from('profiles')
        .update({
          last_sync_at: new Date().toISOString(),
          bookmarks_count: totalBookmarks ?? 0,
          last_sync_cursor: newestTweetId ?? profile.last_sync_cursor,
          // sync_resume_token / _at + backfill_complete: the lifecycle
          // transition out of this run (see importStateAfterRun).
          ...importStateAfterRun({ resumable, nextToken: lastNextToken }),
          // Spend one grace run, but not on a resumable slice: a multi-slice
          // backfill would otherwise burn the whole allowance finishing a
          // single import, which is exactly what it is meant to protect.
          // A probe short-circuit ("nothing new") returns earlier than this and
          // so costs nothing either — there is no reason to charge someone a
          // grace run for a sync that found no work.
          ...(hasGrace && !resumable ? { post_upgrade_syncs: graceSyncs - 1 } : {}),
          ...(depthLimitHit ? { api_depth_limit_hit: true } : {}),
        })
        .eq('id', userId),
      // Terminal state — delete the row rather than mark completed. The row
      // exists only to hold the concurrency slot and expose live progress;
      // once done, it is pure log noise. `profiles.last_sync_at` is the
      // durable "last completed" signal.
      admin
        .from('sync_jobs')
        .delete()
        .eq('id', syncJob.id),
    ]);

    if (!isBackfill) recordCompletedSync(userId);

    console.log(
      `[Sync] done user=${userId} inserted=${inserted} fetched=${collected.length} ` +
      `postsRead=${postsRead} pages=${pagesProcessed} resumable=${resumable} wall=${depthLimitHit}`
    );

    // Only invalidate sidebar caches when this run actually changed the
    // library — a "nothing new" incremental would evict the cache for no
    // reason. Categorization runs later in the background; the header pill
    // refreshes the sidebar once its backlog drains.
    if (inserted > 0) {
      invalidateUserData(userId);
    }

    return {
      ok: true,
      jobId: syncJob.id,
      bookmarksSynced: inserted,
      bookmarksFetched: collected.length,
      totalBookmarks: totalBookmarks ?? 0,
      postsRead,
      isFirstSync,
      pagesFetched: pagesProcessed,
      earlyStop,
      probeSkip: false,
      resumable,
      depthLimitHit,
      categorized,
      categorizeErrors,
      embedded,
    };
  } catch (err) {
    console.error('[Sync] error:', err);
    void logError('sync', err instanceof Error ? err.message : 'Sync failed', {
      userId,
      metadata: { stack: err instanceof Error ? err.stack : undefined },
    });

    // A transient failure (rate limit, X outage) is worth resuming from; any
    // other failure drops the token so the next run restarts cleanly (see
    // shouldDropResumeTokenOnFailure for why keeping it would trap the user).
    const transient = err instanceof XApiError && (err.status === 429 || err.status >= 500);
    if (shouldDropResumeTokenOnFailure({ resumeToken, transient })) {
      await admin
        .from('profiles')
        .update({ sync_resume_token: null, sync_resume_token_at: null })
        .eq('id', userId);
    }

    // Bill for what was already read before the failure — those posts cost
    // money whether or not we finished.
    const postsRead = xClient?.postsRead ?? 0;
    if (postsRead > 0) {
      await admin.rpc('increment_sync_usage', {
        p_user_id: userId,
        p_period_start: periodKey,
        p_count: 0,
        p_posts_read: postsRead,
      }).then(undefined, () => {});
    }

    // Terminal state — delete the row. Errors are already logged
    // by `logError` above; the DB row would only be log noise.
    await admin
      .from('sync_jobs')
      .delete()
      .eq('id', syncJob.id);

    const failure = classifyXApiError(err);
    // Depleted PPU credits fail every user's sync until someone tops up at
    // console.x.com — light the /ops beacon so it can't hide in log noise.
    if (failure.code === 'credits_exhausted') {
      await raiseOpsFlag(X_CREDITS_FLAG, { user_id: userId, posts_read_this_run: postsRead });
    }
    return failure;
  }
}

/**
 * Completes a sync that found nothing new, billing only the probe read. Only
 * incremental runs probe, so this always counts toward the daily cap.
 */
async function finishEmpty(
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
  jobId: string,
  postsRead: number,
  periodKey: string,
  opts: { totalBookmarks: number; cursor?: string | null }
): Promise<SyncSuccess> {
  await Promise.all([
    admin
      .from('profiles')
      .update({
        last_sync_at: new Date().toISOString(),
        ...(opts.cursor ? { last_sync_cursor: opts.cursor } : {}),
      })
      .eq('id', userId),
    // Terminal state — see runBookmarkSync's success branch for rationale.
    admin
      .from('sync_jobs')
      .delete()
      .eq('id', jobId),
  ]);
  recordCompletedSync(userId);

  if (postsRead > 0) {
    await admin.rpc('increment_sync_usage', {
      p_user_id: userId,
      p_period_start: periodKey,
      p_count: 0,
      p_posts_read: postsRead,
    });
    // Even a 1-post probe proves credits are back — lower the /ops beacon.
    await clearOpsFlag(X_CREDITS_FLAG);
  }

  return {
    ok: true,
    jobId,
    bookmarksSynced: 0,
    bookmarksFetched: 0,
    totalBookmarks: opts.totalBookmarks,
    postsRead,
    isFirstSync: false,
    pagesFetched: 0,
    earlyStop: true,
    probeSkip: true,
    resumable: false,
    depthLimitHit: false,
    categorized: 0,
    categorizeErrors: 0,
    embedded: 0,
  };
}

function cooldownMessage(remainingMs: number, pro: boolean): string {
  const minutes = Math.ceil(remainingMs / 60000);
  const hours = Math.ceil(minutes / 60);
  const wait = minutes < 60
    ? `${minutes} minute${minutes !== 1 ? 's' : ''}`
    : `${hours} hour${hours !== 1 ? 's' : ''}`;
  if (!pro) {
    const proMinutes = Math.round(PLANS.pro_monthly.syncCooldownMs / 60000);
    return `Free syncs once a day — you can sync again in ${wait}. Pro syncs every ${proMinutes} minutes.`;
  }
  // Naming X's own limit matters: without it the wait reads as an arbitrary
  // restriction we invented, rather than the rate limit we are pacing against.
  return (
    `Please wait ${wait} before syncing again. ` +
    `X rate-limits how often we can read your bookmarks, so syncs are spaced out.`
  );
}

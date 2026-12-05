import { NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/server';
import { createHash } from 'crypto';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { enqueueCategorize, enqueueEmbed } from '@/lib/jobs/queue';
import { getTierLimits, isPro, resolveTier } from '@/lib/plans';
import { recordRouteLatency } from '@/lib/metrics';
import { findTitleHealCandidates, resetForRecategorization } from '@/lib/title-heal';
import { z } from 'zod';

const bookmarkSchema = z.object({
  tweet_id: z.string().min(1),
  author_id: z.string().min(1),
  author_username: z.string().default(''),
  author_name: z.string().nullable(),
  author_avatar_url: z.string().nullable(),
  content: z.string(),
  tweet_url: z.string().min(1),
  tweet_created_at: z.string().nullable(),
  likes_count: z.number().int().min(0).default(0),
  retweets_count: z.number().int().min(0).default(0),
  replies_count: z.number().int().min(0).default(0),
  quotes_count: z.number().int().min(0).default(0),
  has_media: z.boolean().default(false),
  media_type: z.string().nullable().default(null),
  media_urls: z.array(z.object({
    type: z.string(),
    url: z.string(),
    preview_url: z.string().optional(),
  })).nullable().default(null),
  urls: z.array(z.object({
    url: z.string(),
    expanded_url: z.string(),
    display_url: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    image: z.string().optional(),
  })).nullable().default(null),
  conversation_id: z.string().nullable().default(null),
  in_reply_to_user_id: z.string().nullable().default(null),
  is_thread_start: z.boolean().default(false),
  bookmarked_at: z.string().optional(),
});

const ingestSchema = z.object({
  bookmarks: z.array(bookmarkSchema).min(1).max(100),
});

/**
 * Validate an extension API key and return the user_id.
 */
async function validateApiKey(authHeader: string | null): Promise<{ userId: string } | null> {
  if (!authHeader) return null;

  const key = authHeader.replace('Bearer ', '');
  if (!key.startsWith('ext_')) return null;

  const keyHash = createHash('sha256').update(key).digest('hex');
  const adminSupabase = createAdminClient();

  const { data: apiKey } = await adminSupabase
    .from('extension_api_keys')
    .select('user_id')
    .eq('key_hash', keyHash)
    .is('revoked_at', null)
    .single();

  if (!apiKey) return null;

  // Update last_used_at (fire-and-forget)
  void adminSupabase
    .from('extension_api_keys')
    .update({ last_used_at: new Date().toISOString() })
    .eq('key_hash', keyHash);

  return { userId: apiKey.user_id };
}

/**
 * POST /api/extension/ingest
 * Receive bookmarks from the Chrome extension.
 * Auth: Bearer ext_<api_key>
 */
export async function POST(request: Request) {
  const startedAt = Date.now();
  const response = await handleIngest(request);
  recordRouteLatency('/api/extension/ingest', 'POST', response.status, Date.now() - startedAt);
  return response;
}

async function handleIngest(request: Request): Promise<NextResponse> {
  // Validate API key
  const auth = await validateApiKey(request.headers.get('Authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Invalid or revoked API key' }, { status: 401 });
  }

  // Rate limit
  const rateCheck = await checkRateLimit(
    `ext-ingest:${auth.userId}`,
    RATE_LIMITS.extensionIngest
  );
  if (!rateCheck.allowed) {
    // Tell the extension exactly how long to wait. Without this header it backs
    // off for a full window, which needlessly stretches a large Deep Import.
    const retryAfterSeconds = Math.max(1, Math.ceil((rateCheck.resetAt - Date.now()) / 1000));
    return NextResponse.json(
      { error: 'Rate limited. Try again shortly.' },
      { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
    );
  }

  // Parse and validate payload
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = ingestSchema.safeParse(body);
  if (!parsed.success) {
    // Log first bookmark's keys and undefined fields for debugging
    const firstBookmark = (body as { bookmarks?: Record<string, unknown>[] } | null)?.bookmarks?.[0];
    if (firstBookmark) {
      const undefinedFields = Object.entries(firstBookmark)
        .filter(([, v]) => v === undefined)
        .map(([k]) => k);
      const missingFields = [
        'tweet_id', 'author_id', 'author_username', 'author_name',
        'author_avatar_url', 'content', 'tweet_url', 'tweet_created_at',
      ].filter(f => !(f in firstBookmark));
      console.error('[Extension Ingest] Validation failed. Undefined fields:', undefinedFields, 'Missing fields:', missingFields, 'Keys:', Object.keys(firstBookmark));
    }
    console.error('[Extension Ingest] Zod errors:', JSON.stringify(parsed.error.issues.slice(0, 3)));
    return NextResponse.json(
      { error: 'Invalid payload', details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const { bookmarks } = parsed.data;
  const adminSupabase = createAdminClient();

  // The extension is a Pro feature: it is the only way past X's ~800-bookmark
  // API wall. Gate here rather than at key creation so a Free user can still
  // connect the extension and be shown the upgrade prompt in place.
  const { data: subscription } = await adminSupabase
    .from('subscriptions')
    .select('plan_tier, status')
    .eq('user_id', auth.userId)
    .maybeSingle();

  const tier = resolveTier(subscription);

  // Free never reaches the upsert. The published extension keys on the 402
  // status alone (it pauses its upload queue until the plan is active and
  // opens `upgrade_url`), so the status and that field are a contract; the
  // message is what its popup shows.
  if (!isPro(tier)) {
    return NextResponse.json(
      {
        error: 'Importing with the Chrome extension is a Pro feature.',
        code: 'extension_requires_pro',
        upgrade_url: '/pricing',
      },
      { status: 402 }
    );
  }

  // Self-heal for link-title-blind imports: rows imported before the extension
  // learned to read article/card titles were classified from bare "https://t.co/x"
  // text and buried in "Other". When this batch delivers a title for a link-only
  // post whose stored urls have none, the original classification was made
  // without any real subject — clear it (after the upsert below) so the
  // categorization pass redoes it with the title in view. Link-only, because a
  // post with its own commentary was classified from that commentary and its
  // result is worth keeping. Checking the *stored* urls makes this one-shot:
  // once titles land, the condition never matches again. Hand filings are
  // never touched — eligibility is in src/lib/title-heal.ts.
  const titledIds = bookmarks
    .filter(
      (b) =>
        (b.urls ?? []).some((u) => u.title) &&
        b.content.replace(/https:\/\/t\.co\/\S+/g, '').trim() === ''
    )
    .map((b) => b.tweet_id);
  const healIds = await findTitleHealCandidates(adminSupabase, auth.userId, titledIds);

  // Same canonical merge the API sync uses, so a bookmark ends up identical
  // regardless of which importer delivered it. Notably this preserves
  // bookmarked_at and all user state on re-import.
  const { error: upsertError } = await adminSupabase.rpc('upsert_bookmarks', {
    p_user_id: auth.userId,
    p_bookmarks: bookmarks,
  });

  if (upsertError) {
    console.error('[Extension Ingest] Upsert error:', upsertError);
    return NextResponse.json({ error: 'Failed to save bookmarks' }, { status: 500 });
  }

  if (healIds.length > 0) {
    const { error: healError } = await resetForRecategorization(adminSupabase, auth.userId, healIds);
    if (healError) {
      // Non-fatal: the rows keep their old category; nothing is lost.
      console.error('[Extension Ingest] Title-heal reset failed (non-fatal):', healError.message);
    } else {
      console.log(`[Extension Ingest] Queued ${healIds.length} title-blind bookmarks for re-categorization`);
    }
  }

  // Only update count and run categorization on the final batch
  // to avoid N concurrent COUNT(*) queries and N AI calls
  const isFinalBatch = request.headers.get('X-Final-Batch') === 'true';

  if (isFinalBatch) {
    // The extension pipe enforces the same storage ceiling as the API path:
    // trim the oldest untouched bookmarks back to the plan limit, with the
    // same protected-eviction rules.
    const keep = getTierLimits(tier).libraryLimit;
    if (Number.isFinite(keep)) {
      const { error: evictError } = await adminSupabase.rpc('evict_overflow_bookmarks', {
        p_user_id: auth.userId,
        p_keep: keep,
      });
      if (evictError) {
        // Non-fatal: the next final batch trims it.
        console.error('[Extension Ingest] Eviction failed (non-fatal):', evictError.message);
      }
    }

    const { count } = await adminSupabase
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', auth.userId);

    await adminSupabase
      .from('profiles')
      .update({
        bookmarks_count: count || 0,
        last_sync_at: new Date().toISOString(),
        // The extension has now reached past X's API ceiling, so the
        // "we can't see your older bookmarks" prompt no longer applies.
        api_depth_limit_hit: false,
      })
      .eq('id', auth.userId);

    // Categorize + embed in the background of this process. The runner
    // de-dupes per user, so N tabs finishing at once cost one run, and a
    // deploy mid-run loses nothing — the rows stay pending for the next sweep.
    enqueueCategorize(auth.userId);
    enqueueEmbed(auth.userId);

    // Sidebar loaders (categories, entities, tags, top authors, bookmark
    // months) all share `user-data:${userId}`; a single call refreshes all of
    // them. The categorize job invalidates again once it finishes populating
    // tags / entities / categories.
    try {
      revalidateTag(`user-data:${auth.userId}`, 'max');
    } catch (err) {
      console.warn('[Extension Ingest] revalidateTag failed (non-fatal):', err);
    }
  } else {
    // Non-final batches: just update last_sync_at
    await adminSupabase
      .from('profiles')
      .update({ last_sync_at: new Date().toISOString() })
      .eq('id', auth.userId);
  }

  return NextResponse.json({
    success: true,
    received: bookmarks.length,
  });
}

/**
 * OPTIONS /api/extension/ingest
 * CORS preflight handler.
 */
export async function OPTIONS() {
  return new NextResponse(null, { status: 204 });
}

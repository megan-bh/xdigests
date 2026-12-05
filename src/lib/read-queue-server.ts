import { cookies } from 'next/headers';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import { BOOKMARK_COLUMNS } from '@/lib/bookmark-columns';
import { loadCategoryTree } from '@/lib/library-data';
import {
  DAILY_COUNT,
  MAX_QUEUE_IDS,
  dayKey,
  parseStoredQueue,
  queueSeed,
  selectReadQueue,
  type QueueCandidate,
  type StoredReadQueue,
} from '@/lib/read-queue';
import type { Bookmark } from '@/types';
import type { ReadItemState } from '@/lib/read-queue';

/**
 * Read — the I/O half: load candidates, store today's pick, hydrate it.
 * Selection itself is the pure `selectReadQueue` in `src/lib/read-queue.ts`.
 *
 * Storage is `profiles.read_queue` (migration 20261204000000_read_queue.sql),
 * written with the service role after the caller is authenticated.
 */

/** Cookie the app shell sets to the browser's IANA zone, so "today" is the reader's today. */
export const TZ_COOKIE = 'xd_tz';

export type { ReadItemState };

export interface ReadItem {
  bookmark: Bookmark;
  topicName: string | null;
  state: ReadItemState;
}

export interface TodayQueue {
  day: string;
  items: ReadItem[];
  /** Unread bookmarks outside today's queue — whether "five more" can give anything. */
  moreAvailable: number;
  /** Today's queue holds MAX_QUEUE_IDS: "five more" waits for tomorrow, whatever is unread. */
  dayFull: boolean;
  /** Bookmarks in the library at all (0 = nothing imported yet). */
  libraryTotal: number;
}

const CANDIDATE_COLUMNS = 'id, bookmarked_at, tweet_created_at, imported_at, user_category_id, is_read, is_archived';
/** Size of the seeded sample drawn from large libraries (plus the newest and oldest slices). */
const SAMPLE = 800;
const EDGE = 60;

type Supabase = Awaited<ReturnType<typeof createClient>>;

interface CandidateRow {
  id: string;
  bookmarked_at: string | null;
  tweet_created_at: string | null;
  imported_at: string | null;
  user_category_id: string | null;
  is_read: boolean | null;
  is_archived: boolean | null;
}

export async function readerDay(): Promise<string> {
  const store = await cookies();
  return dayKey(new Date(), store.get(TZ_COOKIE)?.value);
}

/** A uuid-shaped pivot derived from the seed, so the sample is random-ish but stable for the day. */
function pivotFor(seed: number): string {
  const hex = seed.toString(16).padStart(8, '0');
  return `${hex}-0000-4000-8000-000000000000`;
}

/**
 * Unread, unarchived candidates — bounded however big the library is: the
 * newest and oldest slices (so "recent" and "old" always have members) plus a
 * sample of up to SAMPLE rows starting at a seeded point in uuid order, which
 * is effectively random because ids are v4 uuids.
 */
async function loadCandidates(supabase: Supabase, userId: string, seed: number): Promise<QueueCandidate[]> {
  const base = () =>
    supabase
      .from('bookmarks')
      .select(CANDIDATE_COLUMNS)
      .eq('user_id', userId)
      .eq('is_read', false)
      .eq('is_archived', false);
  const pivot = pivotFor(seed);

  const [newest, oldest, after] = await Promise.all([
    base().order('bookmarked_at', { ascending: false, nullsFirst: false }).order('id').limit(EDGE),
    base().order('bookmarked_at', { ascending: true, nullsFirst: false }).order('id').limit(EDGE),
    base().gte('id', pivot).order('id').limit(SAMPLE),
  ]);
  for (const r of [newest, oldest, after]) {
    if (r.error) throw new Error(`read queue candidates: ${r.error.message}`);
  }
  let rows = [...(newest.data ?? []), ...(oldest.data ?? []), ...(after.data ?? [])] as CandidateRow[];
  const short = SAMPLE - (after.data?.length ?? 0);
  if (short > 0) {
    const before = await base().lt('id', pivot).order('id').limit(short);
    if (before.error) throw new Error(`read queue candidates: ${before.error.message}`);
    rows = rows.concat((before.data ?? []) as CandidateRow[]);
  }

  return rows.map((r) => ({
    id: r.id,
    savedAt: r.bookmarked_at ?? r.tweet_created_at ?? r.imported_at,
    topicId: r.user_category_id,
    isRead: !!r.is_read,
    isArchived: !!r.is_archived,
  }));
}

async function topicMaps() {
  // Topics only shape the spread and label the cards; a failed read must not
  // take Read down with it.
  const tree = await loadCategoryTree().catch(() => []);
  const sizes = new Map<string, number>();
  const names = new Map<string, string>();
  for (const root of tree) {
    sizes.set(root.id, root.bookmark_count);
    names.set(root.id, root.name);
  }
  return { sizes, names };
}

async function storeQueue(userId: string, queue: StoredReadQueue): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin.from('profiles').update({ read_queue: queue }).eq('id', userId);
  if (error) throw new Error(`read queue store: ${error.message}`);
}

async function loadStored(supabase: Supabase, userId: string): Promise<StoredReadQueue | null> {
  const { data } = await supabase.from('profiles').select('read_queue').eq('id', userId).maybeSingle();
  return parseStoredQueue((data as { read_queue?: unknown } | null)?.read_queue);
}

/**
 * Today's stored queue, creating it on the first visit of the day. Creation is
 * a conditional write (only if the stored day is not today), so two tabs
 * opening Read at midnight agree on one pick instead of the last writer
 * silently replacing what the first tab is showing.
 *
 * Only a non-empty pick is fixed for the day. An empty pick means nothing was
 * unread at that moment — typically Read opened before the first import — and
 * pinning it would answer "You've read everything you saved" all day after the
 * import lands, while Library says today's five are ready. So an empty pick is
 * never stored, and an empty stored queue for today is picked again.
 */
async function ensureToday(supabase: Supabase, userId: string, day: string): Promise<StoredReadQueue> {
  const stored = await loadStored(supabase, userId);
  const today = stored?.day === day ? stored : null;
  if (today && today.ids.length > 0) return today;

  const seed = queueSeed(userId, day);
  const [candidates, { sizes }] = await Promise.all([loadCandidates(supabase, userId, seed), topicMaps()]);
  // Re-picking over today's empty queue keeps today's notion of "yesterday".
  const prev = today ? today.prev : stored?.ids ?? [];
  const ids = selectReadQueue({ candidates, topicSizes: sizes, seed, avoid: prev });
  const fresh: StoredReadQueue = { day, ids, later: [], prev };
  if (ids.length === 0) return fresh;

  if (today) {
    // The pick is seeded by (user, day), so a concurrent re-pick computes the
    // same ids; a plain write cannot replace a different pick.
    await storeQueue(userId, fresh);
    return fresh;
  }

  const admin = createAdminClient();
  const { data: written, error } = await admin
    .from('profiles')
    .update({ read_queue: fresh })
    .eq('id', userId)
    .or(`read_queue.is.null,read_queue->>day.neq.${day}`)
    .select('id');
  if (error) throw new Error(`read queue store: ${error.message}`);
  if (written && written.length > 0) return fresh;
  // Someone else stored today's queue first — show theirs.
  return (await loadStored(supabase, userId)) ?? fresh;
}

async function hydrate(
  supabase: Supabase,
  userId: string,
  queue: StoredReadQueue
): Promise<ReadItem[]> {
  if (queue.ids.length === 0) return [];
  const [{ data, error }, { names }] = await Promise.all([
    supabase.from('bookmarks').select(BOOKMARK_COLUMNS).eq('user_id', userId).in('id', queue.ids),
    topicMaps(),
  ]);
  if (error) throw new Error(`read queue items: ${error.message}`);
  const byId = new Map((data ?? []).map((b) => [b.id, b as unknown as Bookmark]));
  const later = new Set(queue.later);
  const items: ReadItem[] = [];
  for (const id of queue.ids) {
    const bookmark = byId.get(id);
    // Deleted or archived since it was picked: it simply drops out of today.
    if (!bookmark || bookmark.is_archived) continue;
    items.push({
      bookmark,
      topicName: bookmark.user_category_id ? names.get(bookmark.user_category_id) ?? null : null,
      state: bookmark.is_read ? 'done' : later.has(id) ? 'later' : 'unread',
    });
  }
  return items;
}

async function counts(supabase: Supabase, userId: string, queueIds: string[]) {
  const [{ count: unread }, { count: total }] = await Promise.all([
    supabase
      .from('bookmarks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('is_read', false)
      .eq('is_archived', false),
    supabase.from('bookmarks').select('*', { count: 'exact', head: true }).eq('user_id', userId),
  ]);
  return { unread: unread ?? 0, total: total ?? 0, queueIds };
}

/** Today's queue for the signed-in reader, or null when signed out. */
export async function getTodayQueue(): Promise<TodayQueue | null> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const day = await readerDay();
  const queue = await ensureToday(supabase, user.id, day);
  const [items, c] = await Promise.all([hydrate(supabase, user.id, queue), counts(supabase, user.id, queue.ids)]);
  const unreadInQueue = items.filter((i) => i.state !== 'done').length;
  return {
    day,
    items,
    moreAvailable: Math.max(0, c.unread - unreadInQueue),
    dayFull: queue.ids.length >= MAX_QUEUE_IDS,
    libraryTotal: c.total,
  };
}

/**
 * Defers (or un-defers) a bookmark in today's queue. `bookmarkId` comes
 * straight from a server action, so only an id already in today's queue is
 * deferred. Anything else — a stale tab's id from yesterday, or an arbitrary
 * string up to the action body limit — is ignored rather than written into the
 * profile row with the service role on every call.
 */
export async function setLater(userId: string, bookmarkId: string, later: boolean): Promise<void> {
  const supabase = await createClient();
  const day = await readerDay();
  const queue = await ensureToday(supabase, userId, day);
  if (queue.later.includes(bookmarkId) === later) return;
  if (later && !queue.ids.includes(bookmarkId)) return;
  const next = later ? [...queue.later, bookmarkId] : queue.later.filter((id) => id !== bookmarkId);
  await storeQueue(userId, { ...queue, later: next });
}

/**
 * Appends five more picks to today's queue and returns them hydrated. The day
 * holds at most MAX_QUEUE_IDS: the last pull before the cap adds only what
 * fits, and a pull at the cap adds nothing and reports `dayFull`.
 */
export async function appendFive(
  userId: string
): Promise<{ items: ReadItem[]; moreAvailable: number; dayFull: boolean }> {
  const supabase = await createClient();
  const day = await readerDay();
  const queue = await ensureToday(supabase, userId, day);
  const room = MAX_QUEUE_IDS - queue.ids.length;
  if (room <= 0) return { items: [], moreAvailable: 0, dayFull: true };

  const round = Math.ceil(queue.ids.length / DAILY_COUNT);
  const seed = queueSeed(userId, day, round);
  const [candidates, { sizes }] = await Promise.all([loadCandidates(supabase, userId, seed), topicMaps()]);
  const ids = selectReadQueue({ candidates, topicSizes: sizes, seed, exclude: queue.ids, avoid: queue.prev }).slice(0, room);
  const next: StoredReadQueue = { ...queue, ids: [...queue.ids, ...ids] };
  if (ids.length > 0) await storeQueue(userId, next);

  const [all, c] = await Promise.all([hydrate(supabase, userId, next), counts(supabase, userId, next.ids)]);
  const added = new Set(ids);
  const unreadInQueue = all.filter((i) => i.state !== 'done').length;
  return {
    items: all.filter((i) => added.has(i.bookmark.id)),
    moreAvailable: Math.max(0, c.unread - unreadInQueue),
    dayFull: next.ids.length >= MAX_QUEUE_IDS,
  };
}

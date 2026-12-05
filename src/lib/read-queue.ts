/**
 * Read — "5 for today". The pure half: which bookmarks make today's queue.
 *
 * Inputs are plain rows; no I/O happens here (the loader and the stored queue
 * live in `src/lib/read-queue-server.ts`). Everything is deterministic for a
 * given seed, so the same library on the same day picks the same five no
 * matter what order the rows arrive in.
 *
 * What a good five looks like:
 *   1. something recent        — saved lately, still fresh in mind
 *   2. something old           — saved long ago and forgotten
 *   3-5. spread across the     — one each from the reader's biggest topics,
 *        biggest topics           rotated by the day's seed so it isn't the
 *                                 same three topics every morning
 * then filled from the rest of the unread pool if any slot is still empty.
 *
 * Only unread, unarchived bookmarks are eligible. "Recent" and "old" are
 * relative ranks, not absolute ages: an X API import synthesizes
 * `bookmarked_at` a second apart in bookmark order, so a whole library can be
 * "saved today" in wall-clock terms while its order is still meaningful.
 */

export const DAILY_COUNT = 5;

/**
 * Most ids one day's queue holds: the five plus nineteen rounds of "five more".
 * The queue is read back with `.in('id', ids)`, which travels in the request
 * URL — Supabase's gateway answers 400 past ~700 uuids, so an unbounded day
 * (about 140 pulls) broke Read until midnight. At the cap, "five more" says
 * "more tomorrow" instead.
 */
export const MAX_QUEUE_IDS = 100;

/** How many of the biggest topics are eligible for the topic slots on a given day. */
const TOPIC_POOL = 6;

export interface QueueCandidate {
  id: string;
  /** When it was saved: bookmarked_at, else tweet_created_at, else imported_at. */
  savedAt: string | null;
  /** Root topic (bookmarks.user_category_id); null when unsorted. */
  topicId: string | null;
  isRead: boolean;
  isArchived: boolean;
}

/** The stored queue (profiles.read_queue). */
export interface StoredReadQueue {
  day: string;
  ids: string[];
  later: string[];
  prev: string[];
}

export interface SelectOptions {
  candidates: readonly QueueCandidate[];
  /** Topic id → total bookmarks in it. Ranks "biggest topics". */
  topicSizes: ReadonlyMap<string, number>;
  seed: number;
  count?: number;
  /** Never pick these (already in today's queue). */
  exclude?: Iterable<string>;
  /** Prefer not to pick these (yesterday's picks) — dropped if it would leave fewer than `count`. */
  avoid?: Iterable<string>;
}

/** FNV-1a, 32-bit. Stable string → seed. */
export function hashSeed(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a tiny seeded PRNG returning floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seed for a person's queue on a day; `round` 0 is the first five, 1 the next five, … */
export function queueSeed(userId: string, day: string, round = 0): number {
  return hashSeed(`${userId}:${day}:${round}`);
}

/**
 * The reader's local calendar day as YYYY-MM-DD. An unknown or missing time
 * zone falls back to UTC rather than throwing.
 */
export function dayKey(now: Date, timeZone?: string | null): string {
  const format = (tz: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  if (timeZone) {
    try {
      return format(timeZone);
    } catch {
      // fall through to UTC
    }
  }
  return format('UTC');
}

/**
 * The stored queue, or null when `value` doesn't look like one (defensive: it
 * is a JSON column). Each list is clamped to MAX_QUEUE_IDS, so a queue stored
 * before the cap existed can't overflow a request URL either.
 */
export function parseStoredQueue(value: unknown): StoredReadQueue | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.day !== 'string' || !Array.isArray(v.ids)) return null;
  const strings = (x: unknown) =>
    (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []).slice(0, MAX_QUEUE_IDS);
  return { day: v.day, ids: strings(v.ids), later: strings(v.later), prev: strings(v.prev) };
}

function savedTime(c: QueueCandidate): number {
  const t = c.savedAt ? Date.parse(c.savedAt) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
}

/** Newest first; ties broken by id so the order never depends on input order. */
function byNewest(a: QueueCandidate, b: QueueCandidate): number {
  const d = savedTime(b) - savedTime(a);
  if (d !== 0) return d;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Picks up to `count` bookmark ids for the queue, in display order.
 * Returns fewer when the eligible pool is smaller; [] when it is empty.
 */
export function selectReadQueue({
  candidates,
  topicSizes,
  seed,
  count = DAILY_COUNT,
  exclude = [],
  avoid = [],
}: SelectOptions): string[] {
  const excluded = new Set(exclude);
  const seen = new Set<string>();
  let pool: QueueCandidate[] = [];
  for (const c of candidates) {
    if (c.isRead || c.isArchived || excluded.has(c.id) || seen.has(c.id)) continue;
    seen.add(c.id);
    pool.push(c);
  }

  // Yesterday's picks step aside only while there is enough left without them.
  const avoided = new Set(avoid);
  if (avoided.size > 0) {
    const fresh = pool.filter((c) => !avoided.has(c.id));
    if (fresh.length >= count) pool = fresh;
  }

  pool.sort(byNewest);
  if (pool.length <= count) return pool.map((c) => c.id);

  const rand = seededRandom(seed);
  const picked: QueueCandidate[] = [];
  const pickedIds = new Set<string>();
  const usedTopics = new Set<string | null>();

  const take = (c: QueueCandidate | undefined) => {
    if (!c || pickedIds.has(c.id)) return null;
    picked.push(c);
    pickedIds.add(c.id);
    usedTopics.add(c.topicId);
    return c;
  };

  /** A random unpicked member of `bucket`, preferring a topic not yet used. */
  const pickFrom = (bucket: QueueCandidate[]) => {
    const open = bucket.filter((c) => !pickedIds.has(c.id));
    if (open.length === 0) return null;
    const newTopic = open.filter((c) => !usedTopics.has(c.topicId));
    const from = newTopic.length > 0 ? newTopic : open;
    return take(from[Math.floor(rand() * from.length)]);
  };

  const n = pool.length;
  const recentSize = Math.max(count, Math.ceil(n * 0.15));
  const oldSize = Math.max(count, Math.ceil(n * 0.3));
  const recent = pickFrom(pool.slice(0, recentSize));
  const old = pickFrom(pool.slice(Math.max(0, n - oldSize)));

  // Topic slots: the biggest topics that still have something unread, the
  // day's seed choosing which of the top few get a slot.
  const byTopic = new Map<string, QueueCandidate[]>();
  for (const c of pool) {
    if (!c.topicId) continue;
    const list = byTopic.get(c.topicId);
    if (list) list.push(c);
    else byTopic.set(c.topicId, [c]);
  }
  const biggest = [...byTopic.keys()]
    .sort((a, b) => (topicSizes.get(b) ?? byTopic.get(b)!.length) - (topicSizes.get(a) ?? byTopic.get(a)!.length) || (a < b ? -1 : 1))
    .slice(0, TOPIC_POOL);
  const topicPicks: QueueCandidate[] = [];
  for (const topicId of shuffle(biggest, rand)) {
    if (picked.length >= count) break;
    if (usedTopics.has(topicId)) continue;
    const got = pickFrom(byTopic.get(topicId)!);
    if (got) topicPicks.push(got);
  }

  // Anything still open comes from the whole pool.
  const rest: QueueCandidate[] = [];
  while (picked.length < count) {
    const got = pickFrom(pool);
    if (!got) break;
    rest.push(got);
  }

  // Display order: lead with the fresh one, put the forgotten one third.
  const ordered = [recent, topicPicks[0], old, ...topicPicks.slice(1), ...rest].filter(
    (c): c is QueueCandidate => !!c
  );
  return ordered.slice(0, count).map((c) => c.id);
}

/** Where a card in today's queue stands: not reached yet / read / skipped for today. */
export type ReadItemState = 'unread' | 'done' | 'later';

/** The card on screen — the first item still waiting to be read (-1 when the queue is finished). */
export function currentIndex(items: ReadonlyArray<{ state: ReadItemState }>): number {
  return items.findIndex((i) => i.state === 'unread');
}

/** The finish screen's one line: "You read 4. 1 saved for later." */
export function finishLine(items: ReadonlyArray<{ state: ReadItemState }>): string {
  const done = items.filter((i) => i.state === 'done').length;
  const later = items.filter((i) => i.state === 'later').length;
  const parts = [done > 0 ? `You read ${done === items.length ? 'all ' : ''}${done}.` : 'Nothing read today — that’s fine.'];
  if (later > 0) parts.push(`${later} saved for later.`);
  return parts.join(' ');
}

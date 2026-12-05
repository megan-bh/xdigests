import { describe, expect, it } from 'vitest';
import {
  currentIndex,
  dayKey,
  finishLine,
  hashSeed,
  parseStoredQueue,
  queueSeed,
  selectReadQueue,
  type QueueCandidate,
} from '@/lib/read-queue';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-04T12:00:00Z');

/** n bookmarks, newest first (b0 saved now, b1 a day earlier, …), topics round-robin. */
function library(n: number, topics = ['t1', 't2', 't3', 't4']): QueueCandidate[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `b${String(i).padStart(3, '0')}`,
    savedAt: new Date(NOW - i * DAY).toISOString(),
    topicId: topics.length ? topics[i % topics.length] : null,
    isRead: false,
    isArchived: false,
  }));
}

function sizes(entries: Record<string, number>) {
  return new Map(Object.entries(entries));
}

const seed = queueSeed('user-1', '2026-12-04');

describe('selectReadQueue', () => {
  it('picks five, and the same five for the same day regardless of row order', () => {
    const lib = library(200);
    const a = selectReadQueue({ candidates: lib, topicSizes: sizes({ t1: 50, t2: 50, t3: 50, t4: 50 }), seed });
    const b = selectReadQueue({
      candidates: [...lib].reverse(),
      topicSizes: sizes({ t1: 50, t2: 50, t3: 50, t4: 50 }),
      seed,
    });
    expect(a).toHaveLength(5);
    expect(new Set(a).size).toBe(5);
    expect(b).toEqual(a);
  });

  it('changes from one day to the next', () => {
    const lib = library(200);
    const topicSizes = sizes({ t1: 50, t2: 50, t3: 50, t4: 50 });
    const today = selectReadQueue({ candidates: lib, topicSizes, seed: queueSeed('user-1', '2026-12-04') });
    const tomorrow = selectReadQueue({ candidates: lib, topicSizes, seed: queueSeed('user-1', '2026-12-05') });
    expect(tomorrow).not.toEqual(today);
  });

  it('never picks read or archived bookmarks', () => {
    const lib = library(40).map((c, i) => ({ ...c, isRead: i % 2 === 0, isArchived: i % 3 === 0 }));
    const picks = selectReadQueue({ candidates: lib, topicSizes: new Map(), seed });
    const byId = new Map(lib.map((c) => [c.id, c]));
    expect(picks).toHaveLength(5);
    for (const id of picks) {
      expect(byId.get(id)!.isRead).toBe(false);
      expect(byId.get(id)!.isArchived).toBe(false);
    }
  });

  it('returns everything unread when the library holds fewer than five', () => {
    const lib = library(3);
    expect(selectReadQueue({ candidates: lib, topicSizes: new Map(), seed }).sort()).toEqual(['b000', 'b001', 'b002']);

    const mostlyRead = library(8).map((c, i) => ({ ...c, isRead: i > 1 }));
    expect(selectReadQueue({ candidates: mostlyRead, topicSizes: new Map(), seed }).sort()).toEqual(['b000', 'b001']);
  });

  it('returns nothing for an empty or fully read library', () => {
    expect(selectReadQueue({ candidates: [], topicSizes: new Map(), seed })).toEqual([]);
    const allRead = library(10).map((c) => ({ ...c, isRead: true }));
    expect(selectReadQueue({ candidates: allRead, topicSizes: new Map(), seed })).toEqual([]);
  });

  it('mixes something recent and something old', () => {
    const lib = library(100);
    const picks = selectReadQueue({ candidates: lib, topicSizes: sizes({ t1: 25, t2: 25, t3: 25, t4: 25 }), seed });
    const rank = (id: string) => Number(id.slice(1)); // 0 = newest
    // The first pick is from the newest 15%; one pick is from the oldest 30%.
    expect(rank(picks[0])).toBeLessThan(15);
    expect(picks.some((id) => rank(id) >= 70)).toBe(true);
  });

  it('spreads across topics instead of drawing five from one', () => {
    const lib = library(120, ['big', 'mid', 'small', 'tiny']);
    const topicSizes = sizes({ big: 900, mid: 300, small: 40, tiny: 5 });
    const picks = selectReadQueue({ candidates: lib, topicSizes, seed });
    const topics = new Set(picks.map((id) => lib.find((c) => c.id === id)!.topicId));
    expect(topics.size).toBeGreaterThanOrEqual(4);
  });

  it('favours the biggest topics when there are many', () => {
    const topicNames = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const lib = library(400, topicNames);
    // t0..t5 are big; the other fourteen are tiny.
    const topicSizes = new Map(topicNames.map((t, i) => [t, i < 6 ? 500 - i : 3]));
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) {
      const picks = selectReadQueue({ candidates: lib, topicSizes, seed: queueSeed('u', day) });
      const bigTopicPicks = picks.filter((id) => {
        const t = lib.find((c) => c.id === id)!.topicId!;
        return topicSizes.get(t)! > 100;
      });
      // Two picks are reserved for recent/old; the topic slots go to big topics.
      expect(bigTopicPicks.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('respects exclude (today’s existing picks) for "five more"', () => {
    const lib = library(30);
    const first = selectReadQueue({ candidates: lib, topicSizes: new Map(), seed });
    const more = selectReadQueue({ candidates: lib, topicSizes: new Map(), seed: seed + 1, exclude: first });
    expect(more).toHaveLength(5);
    expect(more.filter((id) => first.includes(id))).toEqual([]);
  });

  it('avoids yesterday’s picks only while enough remain', () => {
    const lib = library(12);
    const yesterday = ['b000', 'b001', 'b002', 'b003', 'b004'];
    const picks = selectReadQueue({ candidates: lib, topicSizes: new Map(), seed, avoid: yesterday });
    expect(picks.filter((id) => yesterday.includes(id))).toEqual([]);

    const small = library(6);
    const relaxed = selectReadQueue({ candidates: small, topicSizes: new Map(), seed, avoid: yesterday });
    expect(relaxed).toHaveLength(5);
  });

  it('handles unsorted bookmarks and missing dates', () => {
    const lib = library(20, []).map((c, i) => ({ ...c, savedAt: i % 4 === 0 ? null : c.savedAt }));
    const picks = selectReadQueue({ candidates: lib, topicSizes: new Map(), seed });
    expect(picks).toHaveLength(5);
    expect(new Set(picks).size).toBe(5);
  });
});

describe('dayKey', () => {
  const instant = new Date('2026-12-04T23:30:00Z');

  it('is the reader’s local calendar day', () => {
    expect(dayKey(instant, 'UTC')).toBe('2026-12-04');
    expect(dayKey(instant, 'Asia/Kolkata')).toBe('2026-12-05');
    expect(dayKey(instant, 'America/Los_Angeles')).toBe('2026-12-04');
  });

  it('falls back to UTC for a missing or bogus zone', () => {
    expect(dayKey(instant)).toBe('2026-12-04');
    expect(dayKey(instant, 'Not/AZone')).toBe('2026-12-04');
  });
});

describe('seeds and stored queue', () => {
  it('seeds are stable and differ by user, day and round', () => {
    expect(hashSeed('abc')).toBe(hashSeed('abc'));
    expect(queueSeed('u', '2026-12-04')).not.toBe(queueSeed('v', '2026-12-04'));
    expect(queueSeed('u', '2026-12-04')).not.toBe(queueSeed('u', '2026-12-05'));
    expect(queueSeed('u', '2026-12-04', 0)).not.toBe(queueSeed('u', '2026-12-04', 1));
  });

  it('parses only well-formed stored queues', () => {
    expect(parseStoredQueue(null)).toBeNull();
    expect(parseStoredQueue({ ids: [] })).toBeNull();
    expect(parseStoredQueue({ day: '2026-12-04', ids: ['a', 3, 'b'] })).toEqual({
      day: '2026-12-04',
      ids: ['a', 'b'],
      later: [],
      prev: [],
    });
  });
});

describe('reading through the day', () => {
  const q = (...states: Array<'unread' | 'done' | 'later'>) => states.map((state) => ({ state }));

  it('shows the first card not yet read or skipped', () => {
    expect(currentIndex(q('done', 'later', 'unread', 'unread'))).toBe(2);
    expect(currentIndex(q('unread'))).toBe(0);
  });

  it('is finished when nothing is left unread', () => {
    expect(currentIndex(q('done', 'later', 'done'))).toBe(-1);
    expect(currentIndex([])).toBe(-1);
  });

  it('the finish line counts what was read and what was saved for later', () => {
    expect(finishLine(q('done', 'done', 'done', 'done', 'done'))).toBe('You read all 5.');
    expect(finishLine(q('done', 'done', 'done', 'done', 'later'))).toBe('You read 4. 1 saved for later.');
    expect(finishLine(q('later', 'later'))).toBe('Nothing read today — that’s fine. 2 saved for later.');
  });
});

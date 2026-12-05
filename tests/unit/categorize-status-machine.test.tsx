import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CategorizeStatus,
  categorizeTransition,
  initialCategorizeState,
  type CategorizeState,
} from '@/components/sync/categorize-status';
import { SYNC_SETTLED_EVENT, SYNC_STARTED_EVENT } from '@/components/sync/sync-button';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => router, // stable, as in Next.js — the poll effect depends on it
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/bookmarks',
}));
const revalidateBookmarkData = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/actions/bookmarks', () => ({ revalidateBookmarkData }));

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

function deferred() {
  let resolve: (r: Response) => void = () => {};
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Each poll answers with the next count in the script. */
function scriptBacklog(...counts: number[]) {
  vi.mocked(fetch).mockImplementation(async () => json({ uncategorized: counts.length ? counts.shift() : 0 }));
}

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const fire = (name: string) => act(async () => { window.dispatchEvent(new Event(name)); await vi.advanceTimersByTimeAsync(0); });

describe('categorizeTransition (pure)', () => {
  const watching = (syncActive: boolean): CategorizeState => ({ kind: 'watching', syncActive });
  const draining = (backlog: number, baseline: number, syncActive = false): CategorizeState =>
    ({ kind: 'draining', backlog, baseline, syncActive });
  const step = categorizeTransition;

  it('mount: a backlog starts draining, none stays dormant', () => {
    expect(initialCategorizeState(5)).toEqual(draining(5, 5));
    expect(initialCategorizeState(0)).toEqual({ kind: 'dormant' });
  });

  it('SYNC_STARTED wakes dormant and cuts a flash short; marks a polling state active', () => {
    expect(step({ kind: 'dormant' }, { type: 'SYNC_STARTED' })).toEqual({ state: watching(true), refresh: false });
    expect(step({ kind: 'flash' }, { type: 'SYNC_STARTED' }).state).toEqual(watching(true));
    expect(step(draining(4, 9), { type: 'SYNC_STARTED' }).state).toEqual(draining(4, 9, true));
  });

  it('SYNC_SETTLED clears syncActive and is a no-op when not polling', () => {
    expect(step(watching(true), { type: 'SYNC_SETTLED' }).state).toEqual(watching(false));
    expect(step(draining(4, 9, true), { type: 'SYNC_SETTLED' }).state).toEqual(draining(4, 9));
    const flash: CategorizeState = { kind: 'flash' };
    expect(step(flash, { type: 'SYNC_SETTLED' }).state).toBe(flash);
  });

  it('POLLED n>0 drains; the baseline is the peak of the burst', () => {
    expect(step(watching(true), { type: 'POLLED', uncategorized: 8 }).state).toEqual(draining(8, 8, true));
    expect(step(draining(3, 8), { type: 'POLLED', uncategorized: 2 }).state).toEqual(draining(2, 8));
    expect(step(draining(3, 8), { type: 'POLLED', uncategorized: 12 }).state).toEqual(draining(12, 12));
  });

  it('POLLED 0 while a sync is running keeps watching, with no refresh', () => {
    const w = watching(true);
    expect(step(w, { type: 'POLLED', uncategorized: 0 })).toEqual({ state: w, refresh: false });
    expect(step(draining(3, 8, true), { type: 'POLLED', uncategorized: 0 })).toEqual({ state: w, refresh: false });
  });

  it('POLLED 0 after the sync settled: flash if we watched work, dormant if not — refresh both', () => {
    expect(step(draining(3, 8), { type: 'POLLED', uncategorized: 0 })).toEqual({ state: { kind: 'flash' }, refresh: true });
    expect(step(watching(false), { type: 'POLLED', uncategorized: 0 })).toEqual({ state: { kind: 'dormant' }, refresh: true });
  });

  it('a late poll after polling stopped changes nothing', () => {
    const dormant: CategorizeState = { kind: 'dormant' };
    expect(step(dormant, { type: 'POLLED', uncategorized: 9 })).toEqual({ state: dormant, refresh: false });
  });

  it('FLASH_ELAPSED ends only the flash it was scheduled for', () => {
    const first: CategorizeState = { kind: 'flash' };
    const second: CategorizeState = { kind: 'flash' };
    expect(step(first, { type: 'FLASH_ELAPSED', flash: first }).state).toEqual({ kind: 'dormant' });
    expect(step(second, { type: 'FLASH_ELAPSED', flash: first }).state).toBe(second);
  });
});

describe('<CategorizeStatus>', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockReset();
    router.refresh.mockReset();
    revalidateBookmarkData.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drains, flashes, refreshes the sidebar once, then goes dormant', async () => {
    scriptBacklog(5, 0);
    render(<CategorizeStatus initial={5} />);
    await tick();
    expect(screen.getByText(/Categorizing · 5 left/)).toBeInTheDocument();

    await tick(3_000);
    expect(screen.getByText('Categorized')).toBeInTheDocument();
    expect(revalidateBookmarkData).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);

    await tick(4_000);
    expect(screen.queryByText('Categorized')).not.toBeInTheDocument();
    await tick(120_000);
    expect(fetch).toHaveBeenCalledTimes(2); // polling stopped
  });

  it('a new sync inside the flash shows progress, not "Categorized"', async () => {
    scriptBacklog(5, 0, 7);
    render(<CategorizeStatus initial={5} />);
    await tick();
    await tick(3_000);
    expect(screen.getByText('Categorized')).toBeInTheDocument();

    await fire(SYNC_STARTED_EVENT);

    expect(screen.getByText(/Categorizing · 7 left/)).toBeInTheDocument();
    expect(screen.queryByText('Categorized')).not.toBeInTheDocument();
  });

  it('a second flash is not cut short by the first one\'s timer', async () => {
    scriptBacklog(5, 0, 3, 0);
    render(<CategorizeStatus initial={5} />);
    await tick();
    await tick(3_000); // flash #1 at t=3s
    await fire(SYNC_STARTED_EVENT); // backlog 3
    await fire(SYNC_SETTLED_EVENT);
    await tick(3_000); // drains → flash #2 at t=6s

    await tick(1_500); // t=7.5s: past flash #1's 4s, inside flash #2's
    expect(screen.getByText('Categorized')).toBeInTheDocument();

    await tick(3_000); // t=10.5s
    expect(screen.queryByText('Categorized')).not.toBeInTheDocument();
  });

  it('a poll that lands after unmount neither refreshes nor revalidates', async () => {
    const pending = deferred();
    vi.mocked(fetch).mockImplementation(() => pending.promise);
    const { unmount } = render(<CategorizeStatus initial={5} />);
    await tick();
    unmount();

    await act(async () => {
      pending.resolve(json({ uncategorized: 0 }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(revalidateBookmarkData).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it('a sync with nothing to categorize refreshes once, with no flash', async () => {
    scriptBacklog(0, 0);
    render(<CategorizeStatus initial={0} />);
    await tick();
    expect(fetch).not.toHaveBeenCalled(); // dormant: zero polling load

    await fire(SYNC_STARTED_EVENT); // poll → 0 while the sync runs: keep watching
    expect(router.refresh).not.toHaveBeenCalled();
    await fire(SYNC_SETTLED_EVENT);
    await tick(60_000); // idle cadence → 0 with the sync settled

    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Categorized')).not.toBeInTheDocument();
  });
});

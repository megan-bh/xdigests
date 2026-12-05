import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncButton } from '@/components/sync/sync-button';

/**
 * Component-level regressions for the sync button's lifecycle. The pure
 * transitions are pinned in sync-machine.test.ts; these prove the component
 * actually wires them up (timer ownership, in-flight guard, link routing).
 */

const mocks = vi.hoisted(() => ({
  readExtensionStatus: vi.fn(),
  getExtensionStatus: vi.fn(),
  isExtensionPresent: vi.fn(),
  requestExtensionSync: vi.fn(),
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
}));

vi.mock('sonner', () => ({ toast: mocks.toast }));

vi.mock('@/lib/extension-bridge', () => ({
  readExtensionStatus: mocks.readExtensionStatus,
  getExtensionStatus: mocks.getExtensionStatus,
  isExtensionPresent: mocks.isExtensionPresent,
  requestExtensionSync: mocks.requestExtensionSync,
}));

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

describe('SyncButton lifecycle', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/bookmarks');
    Object.values(mocks.toast).forEach((fn) => fn.mockReset());
    mocks.push.mockReset();
    mocks.refresh.mockReset();
    mocks.requestExtensionSync.mockReset();
    mocks.readExtensionStatus.mockReset();
    mocks.isExtensionPresent.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps a retry running when the failed run\'s idle timer fires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let releaseRetry: (r: Response) => void = () => {};
    const fetchMock = vi
      .fn()
      // Run 1: a hard failure → settled(error), idle timer scheduled.
      .mockResolvedValueOnce(jsonResponse(500, { code: 'failed', error: 'boom' }))
      // Run 2 (the retry): held open so it is mid-flight when that timer fires.
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { releaseRetry = resolve; }))
      .mockResolvedValue(jsonResponse(200, { categorized: 0 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<SyncButton initial={{ lastSyncAt: null, libraryLimit: 500, isPremium: false }} />);

    fireEvent.click(screen.getByTitle('Sync bookmarks'));
    expect(await screen.findByTitle('Failed')).toBeInTheDocument();

    // Retry inside the 2.5s "Failed" window.
    fireEvent.click(screen.getByTitle('Failed'));
    expect(await screen.findByTitle('Importing bookmarks...')).toBeInTheDocument();

    // The first run's timer comes due while the retry is still in flight.
    await act(async () => { vi.advanceTimersByTime(3000); });

    expect(screen.getByTitle('Importing bookmarks...')).toBeDisabled();

    await act(async () => { releaseRetry(jsonResponse(200, { bookmarks_synced: 3, resumable: false })); });
    expect(await screen.findByTitle('Done!')).toBeInTheDocument();
    expect(mocks.toast.success).toHaveBeenCalledWith('Imported 3 bookmarks');
  });

  it('does not start a second run on a double click', async () => {
    let release: (r: Response) => void = () => {};
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
      .mockResolvedValue(jsonResponse(200, { categorized: 0 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<SyncButton initial={{ lastSyncAt: null, libraryLimit: 500, isPremium: false }} />);
    const button = screen.getByTitle('Sync bookmarks');
    fireEvent.click(button);
    fireEvent.click(button);

    await act(async () => { release(jsonResponse(200, { bookmarks_synced: 0, resumable: false })); });
    await screen.findByTitle('Done!');
    const syncCalls = fetchMock.mock.calls.filter(([url]) => url === '/api/sync');
    expect(syncCalls).toHaveLength(1);
  });

  it('falls back to X API sync when a Pro user\'s extension is unresponsive, never to re-pairing', async () => {
    mocks.isExtensionPresent.mockReturnValue(true);
    mocks.readExtensionStatus.mockResolvedValue({ kind: 'error', message: 'Extension context invalidated.' });
    const fetchMock = vi.fn(async (url: string) =>
      url === '/api/sync'
        ? jsonResponse(200, { bookmarks_synced: 2, resumable: false })
        : jsonResponse(200, { categorized: 0 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<SyncButton initial={{ lastSyncAt: null, libraryLimit: 10_000, isPremium: true }} />);

    const button = await screen.findByTitle(
      'Sync bookmarks — extension not responding, reload the page to use it', {}, { timeout: 5000 },
    );
    fireEvent.click(button);

    await screen.findByTitle('Done!');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/sync')).toHaveLength(1);
    expect(mocks.requestExtensionSync).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('waits for the probe instead of misrouting a click made while it runs', async () => {
    mocks.isExtensionPresent.mockReturnValue(true);
    let answer: (v: unknown) => void = () => {};
    const unpaired = { kind: 'ok', status: { pending: 0, connected: false, syncing: false, totalSynced: 0, lastSyncAt: null, paused: null } };
    mocks.readExtensionStatus
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }))
      .mockResolvedValue(unpaired);
    const fetchMock = vi.fn(async (url: string) =>
      url === '/api/sync'
        ? jsonResponse(200, { bookmarks_synced: 0, resumable: false })
        : jsonResponse(200, { categorized: 0 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<SyncButton initial={{ lastSyncAt: null, libraryLimit: 10_000, isPremium: true }} />);

    // Click while the probe is still waiting on the extension: nothing runs yet.
    fireEvent.click(screen.getByTitle('Sync bookmarks'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.requestExtensionSync).not.toHaveBeenCalled();

    // The probe answers "installed, not paired" — the queued click now runs
    // once, through the X API, without sending the user off to pair.
    await act(async () => { answer(unpaired); });
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([url]) => url === '/api/sync')).toHaveLength(1));
    expect(mocks.requestExtensionSync).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });
});

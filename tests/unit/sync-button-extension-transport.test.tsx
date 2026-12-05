import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * SyncButton driven through the REAL extension bridge. The extension itself is
 * simulated at the window-CustomEvent level, exactly as extension/
 * webapp-bridge.js talks to the page. Nothing in src/lib/extension-bridge is
 * mocked, so these cases exercise the actual reply handling end to end:
 * including the `{ error }` reply webapp-bridge.js sends when its service
 * worker is unreachable (an orphaned content script after an update).
 */

const mocks = vi.hoisted(() => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
  push: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }) }));
vi.mock('sonner', () => ({ toast: mocks.toast }));

const COMPONENT = process.env.SYNC_BUTTON_UNDER_TEST ?? '@/components/sync/sync-button';
const { SyncButton } = await import(/* @vite-ignore */ COMPONENT);

type Reply = Record<string, unknown>;
let statusReply: () => Reply;
let listeners: Array<[string, EventListener]> = [];

function fakeExtension() {
  document.documentElement.setAttribute('data-xba-extension', 'true');
  const on = (type: string, fn: EventListener) => {
    window.addEventListener(type, fn);
    listeners.push([type, fn]);
  };
  on('xba-status-request', () => {
    window.dispatchEvent(new CustomEvent('xba-status-response', { detail: statusReply() }));
  });
  // The sync reply only lands when a run finishes; these runs never finish.
  on('xba-sync-request', () => {});
}

const status = (over: Reply = {}): Reply => ({
  pending: 0, connected: true, syncing: false, totalSynced: 100, lastSyncAt: null, paused: null, ...over,
});

const renderPro = () =>
  render(<SyncButton initial={{ lastSyncAt: null, libraryLimit: 10_000, isPremium: true }} />);

describe('SyncButton × real bridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.values(mocks.toast).forEach((fn) => fn.mockReset());
    mocks.push.mockReset();
    mocks.refresh.mockReset();
    window.history.replaceState({}, '', '/bookmarks');
    fakeExtension();
  });

  afterEach(() => {
    listeners.forEach(([t, fn]) => window.removeEventListener(t, fn));
    listeners = [];
    document.documentElement.removeAttribute('data-xba-extension');
    vi.useRealTimers();
  });

  it('an orphaned extension falls back to X API sync instead of sending a paired user to re-pair', async () => {
    statusReply = () => ({ error: 'Extension context invalidated.' });
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url === '/api/sync' ? { bookmarks_synced: 0, resumable: false } : { categorized: 0 }),
    }) as Response);
    vi.stubGlobal('fetch', fetchMock);

    renderPro();
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); }); // probe: 3 attempts

    fireEvent.click(screen.getByTitle('Sync bookmarks — extension not responding, reload the page to use it'));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });

    expect(mocks.push).not.toHaveBeenCalledWith('/extension/connect');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/sync')).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it('never reports success when the polling deadline passes mid-import', async () => {
    let total = 100;
    statusReply = () => status({ syncing: true, totalSynced: (total += 3) });

    renderPro();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    fireEvent.click(screen.getByTitle('Sync bookmarks (via extension)'));

    // Past the 15-minute polling ceiling, extension still importing.
    await act(async () => { await vi.advanceTimersByTimeAsync(16 * 60 * 1000); });

    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.info).toHaveBeenCalledWith('Your import is still running in the extension.', expect.anything());
  });

  it('an extension that dies mid-import is reported as lost contact, not as success', async () => {
    let calls = 0;
    // Probe and pre-flight answer normally; the first poll shows the import
    // running; after that every reply is the orphaned-bridge { error }.
    statusReply = () => {
      calls++;
      if (calls <= 2) return status();
      if (calls === 3) return status({ syncing: true, totalSynced: 120 });
      return { error: 'Extension context invalidated.' };
    };

    renderPro();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    fireEvent.click(screen.getByTitle('Sync bookmarks (via extension)'));
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60 * 1000); });

    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith('Lost contact with the extension. Open it to check on the import.');
  });
});

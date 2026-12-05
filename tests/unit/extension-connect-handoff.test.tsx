import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ExtensionConnectPage from '@/app/extension/connect/page';

/**
 * The `handoff` state of /extension/connect. The extension finishes it by
 * taking the key from the URL hash and closing this tab. When it doesn't (it
 * rejects the hash, or it isn't listening), the page used to spin on
 * "Finishing in the extension" forever.
 */

const { waitForExtension, storeExtensionKey } = vi.hoisted(() => ({
  waitForExtension: vi.fn(),
  storeExtensionKey: vi.fn(),
}));

vi.mock('@/lib/extension-bridge', () => ({
  CHROME_STORE_URL: 'https://chromewebstore.google.com/detail/test-extension',
  waitForExtension,
  storeExtensionKey,
}));

/** Mirrors HANDOFF_TIMEOUT_MS in the page. */
const HANDOFF_TIMEOUT_MS = 15_000;

function mockKeyMint(key: string) {
  vi.mocked(fetch)
    .mockResolvedValueOnce(new Response('{}', { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ key }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
}

describe('extension-initiated handoff', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState({}, '', '/extension/connect?source=extension');
  });

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState({}, '', '/');
  });

  it('gives up with a retry, and strips the key from the URL, when the extension never takes it', async () => {
    waitForExtension.mockResolvedValue(false);
    mockKeyMint('ext_unclaimed_key');

    render(<ExtensionConnectPage />);
    expect(await screen.findByRole('heading', { name: 'Finishing in the extension' })).toBeVisible();
    expect(window.location.hash).toBe('#key=ext_unclaimed_key');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HANDOFF_TIMEOUT_MS + 100);
    });

    expect(screen.getByRole('heading', { name: 'Connection needs another try' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(/did not pick up the connection/i);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?source=extension');
  });

  it('reports connected when the bridge already confirmed storage and only the tab close failed', async () => {
    waitForExtension.mockResolvedValue(true);
    storeExtensionKey.mockResolvedValue(true);
    mockKeyMint('ext_stored_key');

    render(<ExtensionConnectPage />);
    expect(await screen.findByRole('heading', { name: 'Finishing in the extension' })).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HANDOFF_TIMEOUT_MS + 100);
    });

    expect(screen.getByRole('heading', { name: 'Extension connected' })).toBeVisible();
  });

  it('keeps waiting while the handoff is still within its window', async () => {
    waitForExtension.mockResolvedValue(false);
    mockKeyMint('ext_pending_key');

    render(<ExtensionConnectPage />);
    expect(await screen.findByRole('heading', { name: 'Finishing in the extension' })).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HANDOFF_TIMEOUT_MS - 1000);
    });

    expect(screen.getByRole('heading', { name: 'Finishing in the extension' })).toBeVisible();
    expect(window.location.hash).toBe('#key=ext_pending_key');
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getExtensionStatus,
  isExtensionPresent,
  requestExtensionSync,
  storeExtensionKey,
  waitForExtension,
} from '@/lib/extension-bridge';

/**
 * The bridge talks to a SHIPPED extension build over DOM CustomEvents. A user
 * can be running a months-old version, so the event names and the "no answer"
 * path are a compatibility contract, not an internal detail.
 *
 * These tests stand in for the extension: they listen for the request event and
 * reply on the response event, exactly as `extension/webapp-bridge.js` does.
 */

/** Minimal fake of the extension's content script. */
function fakeExtension(
  requestEvent: string,
  responseEvent: string,
  detail: unknown,
  delayMs = 0
) {
  const handler = () => {
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent(responseEvent, { detail }));
    }, delayMs);
  };
  window.addEventListener(requestEvent, handler);
  return () => window.removeEventListener(requestEvent, handler);
}

beforeEach(() => {
  document.documentElement.removeAttribute('data-xba-extension');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isExtensionPresent', () => {
  it('is false when the extension has not flagged the document', () => {
    expect(isExtensionPresent()).toBe(false);
  });

  it('is true once the content script sets the flag', () => {
    document.documentElement.setAttribute('data-xba-extension', 'true');
    expect(isExtensionPresent()).toBe(true);
  });

  it('treats any value other than "true" as absent', () => {
    document.documentElement.setAttribute('data-xba-extension', 'false');
    expect(isExtensionPresent()).toBe(false);
  });
});

describe('waitForExtension', () => {
  it('detects a bridge that appears after the page starts checking', async () => {
    const waiting = waitForExtension(200, 10);
    setTimeout(() => {
      document.documentElement.setAttribute('data-xba-extension', 'true');
    }, 25);

    await expect(waiting).resolves.toBe(true);
  });

  it('returns false when Chrome never injects the bridge', async () => {
    await expect(waitForExtension(20, 5)).resolves.toBe(false);
  });
});

describe('storeExtensionKey', () => {
  it('passes the key to the bridge and requires an explicit success reply', async () => {
    let receivedKey = '';
    const handler = (event: Event) => {
      receivedKey = (event as CustomEvent).detail?.key ?? '';
      window.dispatchEvent(new CustomEvent('xba-key-stored', {
        detail: { success: true },
      }));
    };
    window.addEventListener('xba-set-key', handler);

    await expect(storeExtensionKey('ext_test_key', 100)).resolves.toBe(true);
    expect(receivedKey).toBe('ext_test_key');
    window.removeEventListener('xba-set-key', handler);
  });

  it('does not claim a connection when no extension acknowledges the key', async () => {
    await expect(storeExtensionKey('ext_test_key', 20)).resolves.toBe(false);
  });
});

describe('getExtensionStatus', () => {
  it('resolves with the payload the extension replies with', async () => {
    const status = {
      pending: 3,
      connected: true,
      syncing: true,
      totalSynced: 4036,
      lastSyncAt: 1_754_000_000_000,
      paused: null,
    };
    const stop = fakeExtension('xba-status-request', 'xba-status-response', status);

    await expect(getExtensionStatus(500)).resolves.toEqual(status);
    stop();
  });

  it('resolves null when nothing answers, rather than hanging', async () => {
    // No listener registered — this is the "extension not installed" case, and
    // it must not leave the caller awaiting forever.
    await expect(getExtensionStatus(20)).resolves.toBeNull();
  });

  it('does not leak a listener after a timeout', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    await getExtensionStatus(20);

    expect(addSpy).toHaveBeenCalledWith('xba-status-response', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('xba-status-response', expect.any(Function));
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('does not leak a listener after a reply', async () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const stop = fakeExtension('xba-status-request', 'xba-status-response', { connected: true });

    await getExtensionStatus(500);

    expect(removeSpy).toHaveBeenCalledWith('xba-status-response', expect.any(Function));
    removeSpy.mockRestore();
    stop();
  });

  it('ignores a late reply that arrives after the timeout', async () => {
    const stop = fakeExtension('xba-status-request', 'xba-status-response', { connected: true }, 60);

    // Times out first; the late reply must not resolve anything or throw.
    await expect(getExtensionStatus(10)).resolves.toBeNull();
    await new Promise((r) => setTimeout(r, 80));
    stop();
  });
});

describe('requestExtensionSync', () => {
  it('surfaces an immediate refusal from the extension', async () => {
    const stop = fakeExtension('xba-sync-request', 'xba-sync-response', {
      error: 'Sync already in progress',
    });

    await expect(requestExtensionSync(500)).resolves.toEqual({
      error: 'Sync already in progress',
    });
    stop();
  });

  it('resolves null when the run outlives the wait', async () => {
    // A long Deep Import, or a service worker torn down mid-run, means the
    // response may never arrive. Callers poll status instead of trusting this.
    await expect(requestExtensionSync(20)).resolves.toBeNull();
  });
});

import { describe, expect, it } from 'vitest';

// @ts-expect-error — plain JS extension module, no types
import { PAUSE_REASONS, autoFlushAllowed, planRecovery, isOrphanedRunTab } from '../../extension/lib/run-state.js';

/**
 * The Deep Import lifecycle's pure decisions (extension/lib/run-state.js).
 * One case per row of the transition table in that file's doc comment. The
 * behaviour they drive is proven end to end in tests/e2e/extension.spec.ts.
 */

const NOW = 1_800_000_000_000;

describe('autoFlushAllowed: may the 30s alarm flush under this pause?', () => {
  it('flushes when nothing is paused', () => {
    expect(autoFlushAllowed(null, NOW)).toBe(true);
    expect(autoFlushAllowed(undefined, NOW)).toBe(true);
    expect(autoFlushAllowed({}, NOW)).toBe(true);
  });

  it('holds a rate limit until retryAt, then resumes on its own', () => {
    expect(autoFlushAllowed({ reason: 'rate_limited', retryAt: NOW + 1 }, NOW)).toBe(false);
    expect(autoFlushAllowed({ reason: 'rate_limited', retryAt: NOW }, NOW)).toBe(true);
    expect(autoFlushAllowed({ reason: 'rate_limited', retryAt: NOW - 5000 }, NOW)).toBe(true);
  });

  it('never resumes a rate limit with no usable retryAt (would hot-loop)', () => {
    expect(autoFlushAllowed({ reason: 'rate_limited' }, NOW)).toBe(false);
  });

  it('retries a transient error on the next tick, as before it was a visible pause', () => {
    expect(autoFlushAllowed({ reason: 'error' }, NOW)).toBe(true);
  });

  it.each(['needs_upgrade', 'needs_reconnect', 'no_api_key'])(
    'waits indefinitely on %s: only the user or a new key can fix it',
    (reason) => {
      expect(autoFlushAllowed({ reason }, NOW)).toBe(false);
      expect(autoFlushAllowed({ reason, retryAt: NOW - 1 }, NOW)).toBe(false);
    }
  );

  it('waits on interrupted: an automatic flush would end a half-fetched import in "done"', () => {
    expect(autoFlushAllowed({ reason: 'interrupted' }, NOW)).toBe(false);
  });

  it('does not guess at a reason it does not know', () => {
    expect(autoFlushAllowed({ reason: 'from_a_future_build' }, NOW)).toBe(false);
  });

  it('has a policy for every declared reason', () => {
    for (const reason of PAUSE_REASONS) {
      expect(typeof autoFlushAllowed({ reason, retryAt: NOW }, NOW)).toBe('boolean');
    }
  });

  it('keeps the three reasons the web app acts on', () => {
    // src/components/sync/sync-machine.ts KNOWN_PAUSES reads these by name.
    expect(PAUSE_REASONS).toEqual(expect.arrayContaining(['needs_upgrade', 'rate_limited', 'needs_reconnect']));
  });
});

describe('planRecovery: what a fresh worker does with a dead one\'s leftovers', () => {
  it('does nothing when storage shows no work in flight', () => {
    expect(planRecovery({})).toEqual({ kind: 'none' });
    expect(planRecovery({ syncProgress: { status: 'done' } })).toEqual({ kind: 'none' });
    expect(planRecovery({ syncProgress: { status: 'paused' } })).toEqual({ kind: 'none' });
    expect(planRecovery({ syncProgress: { status: 'failed' } })).toEqual({ kind: 'none' });
  });

  it('marks a run killed mid page-fetch interrupted, never done, and targets its tab', () => {
    expect(planRecovery({ syncProgress: { status: 'syncing' }, syncRun: { id: 'r', tabId: 42 } })).toEqual({
      kind: 'interrupted',
      reason: 'interrupted',
      tabId: 42,
    });
  });

  it('still marks a pre-record (older build) syncing interrupted, with no tab to close', () => {
    expect(planRecovery({ syncProgress: { status: 'syncing' } })).toEqual({
      kind: 'interrupted',
      reason: 'interrupted',
      tabId: null,
    });
  });

  it('turns an upload killed mid-flight into a retryable pause (the lease kept the tail)', () => {
    expect(planRecovery({ syncProgress: { status: 'flushing' } })).toEqual({
      kind: 'upload_interrupted',
      reason: 'error',
      tabId: null,
    });
  });

  it('tidies a run record left after a terminal status without inventing a pause', () => {
    expect(planRecovery({ syncProgress: { status: 'done' }, syncRun: { id: 'r', tabId: 7 } })).toEqual({
      kind: 'stale_run_record',
      reason: null,
      tabId: 7,
    });
  });

  it('ignores a malformed tab id', () => {
    expect(planRecovery({ syncProgress: { status: 'syncing' }, syncRun: { tabId: '42' } })).toMatchObject({
      tabId: null,
    });
  });
});

describe('isOrphanedRunTab: only ever close the tab the run opened', () => {
  it('closes a background x.com bookmarks tab', () => {
    expect(isOrphanedRunTab({ url: 'https://x.com/i/bookmarks', active: false })).toBe(true);
    expect(isOrphanedRunTab({ pendingUrl: 'https://x.com/i/bookmarks', active: false })).toBe(true);
    expect(isOrphanedRunTab({ url: 'https://twitter.com/i/bookmarks', active: false })).toBe(true);
  });

  it('leaves a tab the user is looking at', () => {
    expect(isOrphanedRunTab({ url: 'https://x.com/i/bookmarks', active: true })).toBe(false);
  });

  it('leaves anything else, since tab ids are reused after a browser restart', () => {
    expect(isOrphanedRunTab({ url: 'https://x.com/home', active: false })).toBe(false);
    expect(isOrphanedRunTab({ url: 'https://example.com/i/bookmarks', active: false })).toBe(false);
    expect(isOrphanedRunTab({ url: 'chrome://newtab', active: false })).toBe(false);
    expect(isOrphanedRunTab({ active: false })).toBe(false);
    expect(isOrphanedRunTab(null)).toBe(false);
  });
});

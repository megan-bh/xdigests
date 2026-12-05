import { describe, expect, it } from 'vitest';
import {
  SYNC_IDLE,
  classifyExtensionRun,
  isWorking,
  linkFromRead,
  syncButtonReducer,
  type ExtensionRunObservation,
  type SyncButtonEvent,
  type SyncButtonState,
} from '@/components/sync/sync-machine';
import { readStatusReply } from '@/lib/extension-bridge';

const run = (events: SyncButtonEvent[], from: SyncButtonState = SYNC_IDLE) =>
  events.reduce(syncButtonReducer, from);

describe('syncButtonReducer', () => {
  it('walks idle → syncing → categorizing → settled → idle', () => {
    const syncing = run([{ type: 'start', progress: 10, label: 'Connecting to X...' }]);
    expect(syncing).toMatchObject({ kind: 'syncing', progress: 10, firstImport: false });

    const categorizing = run([{ type: 'categorize', progress: 92, label: 'Categorizing...' }], syncing);
    expect(categorizing).toMatchObject({ kind: 'categorizing', progress: 92 });

    const settled = run([{ type: 'settle', outcome: 'success' }], categorizing);
    expect(settled).toEqual({ kind: 'settled', outcome: 'success' });

    expect(run([{ type: 'reset' }], settled)).toEqual(SYNC_IDLE);
  });

  it('ignores a late reset once a retry has started — the old timer cannot end the new run', () => {
    // The regression: settle('error') scheduled an unconditional "go idle" 2.5s
    // later. A user retrying inside that window had the new import's progress
    // bar vanish and the button re-enable mid-run.
    const retrying = run([
      { type: 'start', progress: 10, label: 'Connecting to X...' },
      { type: 'settle', outcome: 'error' },
      { type: 'start', progress: 10, label: 'Connecting to X...' },
      { type: 'reset' },
    ]);
    expect(retrying.kind).toBe('syncing');
    expect(isWorking(retrying)).toBe(true);
  });

  it('settles a soft refusal straight to idle, with no success/error icon', () => {
    const s = run([
      { type: 'start', progress: 10, label: 'x' },
      { type: 'settle', outcome: 'idle' },
    ]);
    expect(s).toEqual(SYNC_IDLE);
  });

  it('latches the first-import notice for the run and resets it for the next one', () => {
    const s = run([
      { type: 'start', progress: 10, label: 'x' },
      { type: 'first_import' },
      { type: 'progress', progress: 30, label: 'Imported 50 bookmarks...' },
    ]);
    expect(s).toMatchObject({ kind: 'syncing', firstImport: true, noticeDismissed: false, progress: 30 });

    const dismissed = run([{ type: 'dismiss_notice' }], s);
    expect(dismissed).toMatchObject({ firstImport: true, noticeDismissed: true });

    const next = run([{ type: 'settle', outcome: 'success' }, { type: 'start', progress: 10, label: 'x' }], dismissed);
    expect(next).toMatchObject({ kind: 'syncing', firstImport: false, noticeDismissed: false });
  });

  it('refuses events that make no sense in the current state', () => {
    // Progress / notice events outside a run are dropped, not turned into a run.
    expect(run([{ type: 'progress', progress: 50, label: 'x' }])).toEqual(SYNC_IDLE);
    expect(run([{ type: 'first_import' }])).toEqual(SYNC_IDLE);
    expect(run([{ type: 'settle', outcome: 'success' }])).toEqual(SYNC_IDLE);
    expect(run([{ type: 'categorize', progress: 92, label: 'x' }])).toEqual(SYNC_IDLE);
    // A second start mid-run does not reset the run's progress.
    const mid = run([{ type: 'start', progress: 10, label: 'a' }, { type: 'progress', progress: 60, label: 'b' }]);
    expect(run([{ type: 'start', progress: 10, label: 'c' }], mid)).toBe(mid);
  });
});

describe('linkFromRead', () => {
  const status = { pending: 0, connected: true, syncing: false, totalSynced: 0, lastSyncAt: null, paused: null };

  it('maps each status read to exactly one link state', () => {
    expect(linkFromRead({ kind: 'ok', status })).toBe('connected');
    expect(linkFromRead({ kind: 'ok', status: { ...status, connected: false } })).toBe('disconnected');
    expect(linkFromRead({ kind: 'error', message: 'Extension context invalidated.' })).toBe('unresponsive');
    expect(linkFromRead({ kind: 'no_reply' })).toBe('absent');
  });
});

describe('readStatusReply', () => {
  it('reads an { error } reply as an error, never as a disconnected status', () => {
    // The regression: { error } was passed through typed as ExtensionStatus,
    // so `connected` read as falsy (re-pair a paired user) and `syncing` as
    // falsy (end a running import's poll with a false "success").
    expect(readStatusReply({ error: 'Extension context invalidated.' })).toEqual({
      kind: 'error',
      message: 'Extension context invalidated.',
    });
    expect(readStatusReply({ error: true })).toEqual({ kind: 'error', message: 'Extension error' });
  });

  it('treats silence as no_reply and junk as an error', () => {
    expect(readStatusReply(null)).toEqual({ kind: 'no_reply' });
    expect(readStatusReply(undefined)).toEqual({ kind: 'no_reply' });
    expect(readStatusReply('nope').kind).toBe('error');
  });

  it('coerces an older or partial status rather than rejecting it', () => {
    const r = readStatusReply({ connected: 1, syncing: 0, totalSynced: 7, apiUrl: 'https://xdigests.com' });
    expect(r).toEqual({
      kind: 'ok',
      status: {
        pending: 0,
        connected: true,
        syncing: false,
        totalSynced: 7,
        lastSyncAt: null,
        paused: null,
        apiUrl: 'https://xdigests.com',
      },
    });
  });
});

describe('classifyExtensionRun', () => {
  const base: ExtensionRunObservation = {
    sawSyncing: true,
    stillSyncing: false,
    imported: 0,
    paused: null,
    refusal: null,
    timedOut: false,
    lostContact: false,
  };

  it('reports a finished run by what it imported', () => {
    expect(classifyExtensionRun({ ...base, imported: 42 })).toEqual({ kind: 'imported', count: 42 });
    expect(classifyExtensionRun(base)).toEqual({ kind: 'caught_up' });
  });

  it('never reports success when the polling deadline passed mid-import', () => {
    // The regression: hitting the 15-minute polling ceiling while the extension
    // was still syncing fell through to "Imported N" / "You're all caught up".
    expect(classifyExtensionRun({ ...base, stillSyncing: true, timedOut: true, imported: 900 })).toEqual({
      kind: 'still_running',
      imported: 900,
    });
  });

  it('distinguishes lost contact from completion', () => {
    expect(classifyExtensionRun({ ...base, lostContact: true, imported: 5 })).toEqual({
      kind: 'lost_contact',
      imported: 5,
    });
  });

  it('gives a known pause priority over everything else', () => {
    expect(
      classifyExtensionRun({ ...base, paused: { reason: 'needs_upgrade' }, refusal: 'x', imported: 3 })
    ).toEqual({ kind: 'paused', reason: 'needs_upgrade', imported: 3 });
    expect(classifyExtensionRun({ ...base, paused: { reason: 'rate_limited', retryAt: 1 } }).kind).toBe('paused');
    // A revoked key must never read as a finished import.
    expect(classifyExtensionRun({ ...base, paused: { reason: 'needs_reconnect' }, imported: 4 })).toEqual({
      kind: 'paused',
      reason: 'needs_reconnect',
      imported: 4,
    });
  });

  it('gives every pause reason the extension can report its own outcome — never "imported"', () => {
    for (const reason of ['interrupted', 'error', 'no_api_key', 'needs_reconnect', 'needs_upgrade', 'rate_limited']) {
      expect(classifyExtensionRun({ ...base, paused: { reason }, imported: 7 })).toEqual({
        kind: 'paused',
        reason,
        imported: 7,
      });
    }
  });

  it('falls through an unrecognised pause reason to the next rule', () => {
    expect(classifyExtensionRun({ ...base, paused: { reason: 'something_new' }, imported: 2 })).toEqual({
      kind: 'imported',
      count: 2,
    });
  });

  it('separates "already running" from other refusals', () => {
    expect(classifyExtensionRun({ ...base, refusal: 'Sync already in progress' })).toEqual({ kind: 'already_running' });
    expect(classifyExtensionRun({ ...base, refusal: 'No API key' })).toEqual({ kind: 'refused', message: 'No API key' });
  });

  it('reports a run that never started', () => {
    expect(classifyExtensionRun({ ...base, sawSyncing: false })).toEqual({ kind: 'never_started' });
  });
});

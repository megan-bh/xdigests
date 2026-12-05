import type { ExtensionPause, ExtensionStatusRead } from '@/lib/extension-bridge';

/**
 * The header sync button's three state machines, as pure functions.
 *
 * SyncButton (sync-button.tsx) owns the side effects — fetches, polling,
 * toasts, router calls. Everything that decides *which state comes next*
 * lives here, so the rules can be read in one place and tested without a DOM.
 *
 * 1. `syncButtonReducer`  — the button's own lifecycle
 * 2. `ExtensionLink`      — whether a Pro sync can go through the extension
 * 3. `classifyExtensionRun` — what an observed extension import amounted to
 */

// ---------------------------------------------------------------------------
// 1. Button lifecycle
// ---------------------------------------------------------------------------
//
//   idle ──start──▶ syncing ──categorize──▶ categorizing
//    ▲                │  ▲                      │
//    │                │  └──── start (retry) ───┼──────┐
//    │              settle                    settle   │
//    │                ▼                         ▼      │
//    └─────reset──── settled(success | error) ─────────┘
//
// `settle` with outcome 'idle' goes straight back to idle (a soft refusal such
// as a cooldown is "not now", not a failure worth an icon).
//
// `reset` is fired by a timer ~2.5s after settling. It only ever acts on
// `settled`: a user who retries straight after an error starts a new run, and
// the old run's timer must not knock that run back to idle mid-import. (It
// used to — the timer called setStatus('idle') unconditionally.)

interface WorkingFields {
  progress: number;
  label: string;
  /** The server reported is_first_sync on this run; latched for the whole run. */
  firstImport: boolean;
  noticeDismissed: boolean;
}

export type SyncButtonState =
  | { kind: 'idle' }
  | ({ kind: 'syncing' } & WorkingFields)
  | ({ kind: 'categorizing' } & WorkingFields)
  | { kind: 'settled'; outcome: 'success' | 'error' };

export type SyncButtonEvent =
  | { type: 'start'; progress: number; label: string }
  | { type: 'progress'; progress: number; label: string }
  | { type: 'first_import' }
  | { type: 'dismiss_notice' }
  | { type: 'categorize'; progress: number; label: string }
  | { type: 'settle'; outcome: 'success' | 'error' | 'idle' }
  | { type: 'reset' };

export const SYNC_IDLE: SyncButtonState = { kind: 'idle' };

export function isWorking(
  state: SyncButtonState
): state is Extract<SyncButtonState, { kind: 'syncing' | 'categorizing' }> {
  return state.kind === 'syncing' || state.kind === 'categorizing';
}

export function syncButtonReducer(state: SyncButtonState, event: SyncButtonEvent): SyncButtonState {
  switch (event.type) {
    case 'start':
      // A run already in flight keeps its state; the component's in-flight
      // guard is what stops a second run, this just refuses to clobber.
      if (isWorking(state)) return state;
      return {
        kind: 'syncing',
        progress: event.progress,
        label: event.label,
        firstImport: false,
        noticeDismissed: false,
      };

    case 'progress':
      return isWorking(state) ? { ...state, progress: event.progress, label: event.label } : state;

    case 'first_import':
      return isWorking(state) ? { ...state, firstImport: true } : state;

    case 'dismiss_notice':
      return isWorking(state) ? { ...state, noticeDismissed: true } : state;

    case 'categorize':
      return state.kind === 'syncing'
        ? { ...state, kind: 'categorizing', progress: event.progress, label: event.label }
        : state;

    case 'settle':
      if (!isWorking(state)) return state;
      return event.outcome === 'idle' ? SYNC_IDLE : { kind: 'settled', outcome: event.outcome };

    case 'reset':
      return state.kind === 'settled' ? SYNC_IDLE : state;
  }
}

// ---------------------------------------------------------------------------
// 2. Extension link (Pro only)
// ---------------------------------------------------------------------------
//
//   probing ──answered, key stored──▶ connected
//      │    ──answered, no key──────▶ disconnected   → pair at /extension/connect
//      │    ──bridge errored────────▶ unresponsive   → X API sync; reload to use it
//      └────no answer (3 tries)─────▶ absent         → X API sync
//
// Only `connected` routes a sync through the extension; every other link
// syncs through the X API, so a Pro user never has to install anything to see
// their bookmarks.
//
// Any later status read re-derives the link the same way (`linkFromRead`).
//
// Replaces `{ present, connected }` + `extensionProbed`, which could represent
// "connected but not present", recorded "probed" separately from the result,
// and had no way to say "installed but not answering" — that case was read as
// not-connected, so a paired user got sent to pair again and a fresh key was
// minted for nothing. Free users never probe and sit at `absent`.

export type ExtensionLink = 'probing' | 'absent' | 'unresponsive' | 'disconnected' | 'connected';

export function linkFromRead(read: ExtensionStatusRead): ExtensionLink {
  switch (read.kind) {
    case 'ok':
      return read.status.connected ? 'connected' : 'disconnected';
    case 'error':
      return 'unresponsive';
    case 'no_reply':
      return 'absent';
  }
}

// ---------------------------------------------------------------------------
// 3. Extension import outcome
// ---------------------------------------------------------------------------
//
// A Deep Import is observed by polling, not awaited (an MV3 service worker can
// be torn down mid-run and never reply). The poll loop gathers observations;
// this decides what they add up to. Order matters and mirrors priority:
// a pause beats everything, an explicit refusal beats silence, and "the
// deadline passed while it was still going" must never read as success.

export interface ExtensionRunObservation {
  /** Any poll reported syncing=true. */
  sawSyncing: boolean;
  /** The most recent successful poll reported syncing=true. */
  stillSyncing: boolean;
  /** Bookmarks added this run (diff of the cumulative counter). */
  imported: number;
  paused: ExtensionPause | null;
  /** Immediate `{ error }` reply to the sync request. */
  refusal: string | null;
  /** The poll loop hit its overall deadline rather than seeing an end state. */
  timedOut: boolean;
  /** No successful poll for long enough that the extension is unreachable. */
  lostContact: boolean;
}

/**
 * Every reason the extension's single `syncPaused` value can carry
 * (extension/lib/run-state.js). A pause always ends the poll loop, so each
 * one needs its own outcome — an unrecognised one used to fall through to
 * "Imported N" / "You're all caught up".
 *   needs_upgrade    plan doesn't include the extension — Free (indefinite)
 *   rate_limited     server limit; resumes on its own at retryAt
 *   needs_reconnect  the server rejected the key (revoked)
 *   no_api_key       never paired / disconnected
 *   interrupted      the worker died mid-run; a new sync picks it up
 *   error            an upload hiccup; the extension retries on its own
 */
export type ExtensionPauseReason =
  | 'needs_upgrade'
  | 'rate_limited'
  | 'needs_reconnect'
  | 'no_api_key'
  | 'interrupted'
  | 'error';
const KNOWN_PAUSES = new Set<string>([
  'needs_upgrade',
  'rate_limited',
  'needs_reconnect',
  'no_api_key',
  'interrupted',
  'error',
]);

export type ExtensionRunOutcome =
  | { kind: 'paused'; reason: ExtensionPauseReason; imported: number }
  | { kind: 'already_running' }
  | { kind: 'refused'; message: string }
  | { kind: 'never_started' }
  | { kind: 'lost_contact'; imported: number }
  | { kind: 'still_running'; imported: number }
  | { kind: 'imported'; count: number }
  | { kind: 'caught_up' };

export function classifyExtensionRun(o: ExtensionRunObservation): ExtensionRunOutcome {
  if (o.paused?.reason && KNOWN_PAUSES.has(o.paused.reason)) {
    return { kind: 'paused', reason: o.paused.reason as ExtensionPauseReason, imported: o.imported };
  }
  if (o.refusal) {
    return /already in progress/i.test(o.refusal)
      ? { kind: 'already_running' }
      : { kind: 'refused', message: o.refusal };
  }
  if (!o.sawSyncing && o.imported === 0) return { kind: 'never_started' };
  if (o.lostContact) return { kind: 'lost_contact', imported: o.imported };
  if (o.timedOut && o.stillSyncing) return { kind: 'still_running', imported: o.imported };
  return o.imported > 0 ? { kind: 'imported', count: o.imported } : { kind: 'caught_up' };
}

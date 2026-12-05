/**
 * Client-side wrapper around the Chrome extension's page bridge.
 *
 * `extension/webapp-bridge.js` is a content script the extension registers on
 * this origin. It speaks DOM CustomEvents — the page dispatches a request event,
 * the bridge relays it to the service worker, and the reply comes back as a
 * response event. This module is the only place that protocol is spelled out.
 *
 * The event names and payload shapes are a contract with a *shipped* extension
 * build, not an internal interface: a user can be running an old version for
 * weeks. Treat every field as optional, never assume the bridge is there, and
 * change these names only alongside an extension release.
 */

/** Set on <html> by the bridge at document_start when the extension is loaded. */
const EXTENSION_FLAG_ATTR = 'data-xba-extension';

/**
 * Public Chrome Web Store listing.
 *
 * Keep this bare. Browsing the store while signed in decorates the URL with
 * `?authuser=`/`hl=`/`pli=`, and `authuser` in particular is an index into
 * *your* signed-in profiles — pasted into shared UI it sends other people to
 * whichever account happens to sit at that index, or to an error page.
 */
export const CHROME_STORE_URL =
  'https://chromewebstore.google.com/detail/xdigests-%E2%80%94-deep-import-fo/bifgeihehgppbkgbbdcnondikplceejk';

/** Why the extension stopped uploading early. Absent when running normally. */
export interface ExtensionPause {
  /**
   * 'needs_upgrade' / 'needs_reconnect' (indefinite — the key was revoked; a
   * new key clears it) or 'rate_limited' (clears itself at retryAt).
   */
  reason?: string;
  retryAt?: number;
  upgradeUrl?: string;
}

export interface ExtensionStatus {
  /** Bookmarks captured locally but not yet uploaded. */
  pending: number;
  /** An API key has been stored — i.e. the user completed the connect step. */
  connected: boolean;
  /** True while fetching pages OR while a paced upload is still draining. */
  syncing: boolean;
  /** Cumulative across all time, NOT per run. Diff against a baseline. */
  totalSynced: number;
  /** The service worker stores an ISO string; older fixtures use epoch ms. */
  lastSyncAt: string | number | null;
  paused: ExtensionPause | null;
  /** Origin the stored key belongs to. */
  apiUrl?: string;
}

/**
 * The three distinct answers a status probe can produce. A bare
 * `ExtensionStatus | null` conflated the last two, and worse, passed an
 * `{ error }` reply through *typed as a status*: `connected` read as false
 * (sending a paired user to re-pair) and `syncing` as false (ending a running
 * import's poll with a false "success").
 *
 *  - `ok`       the extension answered with its state
 *  - `error`    the page bridge answered but the service worker did not —
 *               typically a content script orphaned by an extension update,
 *               which a page reload fixes
 *  - `no_reply` nothing answered: not installed, or not registered yet
 */
export type ExtensionStatusRead =
  | { kind: 'ok'; status: ExtensionStatus }
  | { kind: 'error'; message: string }
  | { kind: 'no_reply' };

/**
 * Classifies a raw bridge reply. Lenient on purpose: published extension
 * builds can lag the repo, so fields are coerced rather than validated — only
 * an explicit `{ error }` (or a non-object) counts as a failure.
 */
export function readStatusReply(reply: unknown): ExtensionStatusRead {
  if (reply === null || reply === undefined) return { kind: 'no_reply' };
  if (typeof reply !== 'object') return { kind: 'error', message: 'Malformed extension reply' };
  const r = reply as Record<string, unknown>;
  if (typeof r.error === 'string' || r.error) {
    return { kind: 'error', message: typeof r.error === 'string' ? r.error : 'Extension error' };
  }
  return {
    kind: 'ok',
    status: {
      pending: typeof r.pending === 'number' ? r.pending : 0,
      connected: !!r.connected,
      syncing: !!r.syncing,
      totalSynced: typeof r.totalSynced === 'number' ? r.totalSynced : 0,
      lastSyncAt: (r.lastSyncAt as string | number | null | undefined) ?? null,
      paused: (r.paused as ExtensionPause | null | undefined) ?? null,
      ...(typeof r.apiUrl === 'string' ? { apiUrl: r.apiUrl } : {}),
    },
  };
}

export interface ExtensionSyncResult {
  error?: string;
  received?: number;
}

interface ExtensionKeyStoredResult {
  success?: boolean;
}

/**
 * Cheap synchronous presence check. False also means "the bridge hasn't
 * registered yet", which is why callers retry rather than deciding on one read.
 */
export function isExtensionPresent(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.getAttribute(EXTENSION_FLAG_ATTR) === 'true';
}

/**
 * Polls for the bridge, resolving true as soon as it appears.
 *
 * Production builds inject the bridge statically. Retrying still matters on
 * the first load after an install, and keeps compatibility with older builds
 * that registered it dynamically after their popup opened.
 */
export function waitForExtension(timeoutMs = 2000, intervalMs = 100): Promise<boolean> {
  if (isExtensionPresent()) return Promise.resolve(true);
  if (typeof window === 'undefined') return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (isExtensionPresent()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        resolve(false);
      }
    }, intervalMs);
  });
}

/**
 * One request event, one response event, or null on timeout.
 *
 * The protocol carries no correlation id, so a second in-flight request of the
 * same type would resolve against the first one's reply. Callers must keep one
 * outstanding request per event type — which is why nothing here is concurrent.
 */
function bridgeRequest<T>(
  requestEvent: string,
  responseEvent: string,
  timeoutMs: number,
  detail?: unknown
): Promise<T | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);

  return new Promise<T | null>((resolve) => {
    let settled = false;

    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener(responseEvent, onResponse);
      clearTimeout(timer);
      resolve(value);
    };

    const onResponse = (event: Event) => {
      finish(((event as CustomEvent).detail ?? null) as T | null);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    window.addEventListener(responseEvent, onResponse);
    window.dispatchEvent(new CustomEvent(requestEvent, { detail }));
  });
}

/**
 * Store a freshly issued key and wait for the extension's acknowledgement.
 * Server-side key creation alone is never proof that an extension received it.
 */
export async function storeExtensionKey(key: string, timeoutMs = 4000): Promise<boolean> {
  const result = await bridgeRequest<ExtensionKeyStoredResult>(
    'xba-set-key',
    'xba-key-stored',
    timeoutMs,
    { key }
  );
  return result?.success === true;
}

/** Status probe that keeps "errored" and "silent" apart. See `ExtensionStatusRead`. */
export async function readExtensionStatus(timeoutMs = 4000): Promise<ExtensionStatusRead> {
  const reply = await bridgeRequest<unknown>('xba-status-request', 'xba-status-response', timeoutMs);
  return readStatusReply(reply);
}

/**
 * Current extension state, or null if the extension isn't there, didn't
 * answer, or answered with an error. Use `readExtensionStatus` when the caller
 * must tell those apart.
 */
export async function getExtensionStatus(timeoutMs = 4000): Promise<ExtensionStatus | null> {
  const read = await readExtensionStatus(timeoutMs);
  return read.kind === 'ok' ? read.status : null;
}

/**
 * Kicks off a full extension import.
 *
 * The reply lands only when the whole run finishes, which for a large library is
 * minutes away — and an MV3 service worker can be torn down and restarted in
 * between, in which case it never lands at all. So this is a fire-and-observe
 * signal: it is useful for catching an *immediate* refusal (`{ error }`), and
 * completion should be judged by polling `getExtensionStatus()` instead of by
 * awaiting this.
 */
export function requestExtensionSync(timeoutMs: number): Promise<ExtensionSyncResult | null> {
  return bridgeRequest<ExtensionSyncResult>('xba-sync-request', 'xba-sync-response', timeoutMs);
}

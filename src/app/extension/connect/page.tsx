'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Check, Chrome, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  CHROME_STORE_URL,
  storeExtensionKey,
  waitForExtension,
} from '@/lib/extension-bridge';
import { X_API_RECENT_LIMIT } from '@/lib/plans';

type SetupStatus =
  | 'checking'
  | 'needs_install'
  | 'connecting'
  | 'connected'
  | 'handoff'
  | 'error';

/**
 * How long `handoff` waits for the extension to take the key from the URL
 * hash and close this tab. The service worker does that on the hash change
 * itself, so a healthy handoff ends in well under a second. Once this passes,
 * the extension has refused the hash or isn't listening (wrong server, an
 * old or disabled build), and this tab would otherwise spin forever.
 */
const HANDOFF_TIMEOUT_MS = 15_000;

/**
 * One deterministic setup flow for both entry points:
 * - webapp: install first, then mint and hand over a key only when the bridge is
 *   present;
 * - extension popup: `?source=extension` proves the extension initiated the
 *   flow, and the URL hash is also written for backwards compatibility.
 *
 * "Connected" is rendered only after the extension acknowledges storage.
 */
export default function ExtensionConnectPage() {
  const [status, setStatus] = useState<SetupStatus>('checking');
  const [error, setError] = useState('');
  // From /api/sync/usage. null = unknown, so neutral copy shows. Free can pair
  // the extension (ingest is what's gated), but must be told imports need Pro.
  const [isPro, setIsPro] = useState<boolean | null>(null);
  const started = useRef(false);
  const storeOpened = useRef(false);
  const handoffTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (handoffTimer.current) clearTimeout(handoffTimer.current);
  }, []);

  // Chrome does not inject a new content script into a tab that was already
  // open when the extension was installed. Reload when the buyer returns from
  // the store so the bridge can join this page. A cancelled install simply
  // returns to the same install state.
  useEffect(() => {
    const checkAfterStore = () => {
      if (document.visibilityState !== 'visible' || !storeOpened.current) return;
      storeOpened.current = false;
      window.location.reload();
    };
    document.addEventListener('visibilitychange', checkAfterStore);
    return () => document.removeEventListener('visibilitychange', checkAfterStore);
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    async function connect() {
      const sourceIsExtension = new URLSearchParams(window.location.search).get('source') === 'extension';
      const returnPath = sourceIsExtension
        ? '/extension/connect?source=extension'
        : '/extension/connect';

      try {
        const usageRes = await fetch('/api/sync/usage');
        if (usageRes.status === 401) {
          window.location.href = `/login?redirect=${encodeURIComponent(returnPath)}`;
          return;
        }
        if (!usageRes.ok) throw new Error('We could not check your account.');
        const usage = await usageRes.json().catch(() => ({}));
        if (typeof usage.is_pro === 'boolean') setIsPro(usage.is_pro);

        const bridgeAvailable = await waitForExtension(2500);

        // A normal web visit cannot connect anything when no extension is
        // listening. Stop before key creation and lead with installation.
        if (!bridgeAvailable && !sourceIsExtension) {
          setStatus('needs_install');
          return;
        }

        setStatus('connecting');
        const keyRes = await fetch('/api/extension/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Chrome Extension (auto)', autoRevoke: true }),
        });

        if (!keyRes.ok) {
          const data = await keyRes.json().catch(() => ({}));
          throw new Error(data.error || 'We could not create the extension connection.');
        }

        const { key } = await keyRes.json();
        if (typeof key !== 'string' || !key.startsWith('ext_')) {
          throw new Error('The server returned an invalid extension key.');
        }

        const stored = bridgeAvailable ? await storeExtensionKey(key) : false;

        if (sourceIsExtension) {
          // Current builds handle this in the service worker, so the signal
          // survives Chrome closing the popup. Older builds understand the
          // same hash from their popup listener.
          setStatus('handoff');
          window.location.hash = `key=${encodeURIComponent(key)}`;

          // Success closes this tab, so the timer only fires when nothing
          // took the hash. If the bridge already confirmed storage, the
          // extension IS connected, and only the tab-close step failed.
          handoffTimer.current = setTimeout(() => {
            handoffTimer.current = null;
            // Don't leave a live key sitting in the address bar and history.
            window.history.replaceState(null, '', window.location.pathname + window.location.search);
            if (stored) {
              setStatus('connected');
              return;
            }
            setError(
              'The extension did not pick up the connection. Make sure xDigests is enabled in Chrome, then try again.'
            );
            setStatus('error');
          }, HANDOFF_TIMEOUT_MS);
          return;
        }

        if (!stored) {
          throw new Error('Chrome did not confirm the connection. Reload the page and try again.');
        }

        setStatus('connected');
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'We could not connect the extension.');
        setStatus('error');
      }
    }

    void connect();
  }, []);

  const steps = [
    { label: 'Install', complete: status !== 'needs_install' && status !== 'checking' },
    { label: 'Connect', complete: status === 'connected' || status === 'handoff' },
    { label: 'Import', complete: false },
  ];

  return (
    <main className="min-h-dvh bg-background px-4 py-8 text-foreground sm:py-14">
      <div className="mx-auto w-full max-w-lg">
        <Link href="/bookmarks" className="font-logo text-xl tracking-tight">
          xDigests
        </Link>

        <section className="mt-8 overflow-hidden rounded-2xl border bg-card shadow-sm">
          <div className="border-b px-6 py-5 sm:px-8">
            <div className="grid grid-cols-3 gap-2" aria-label="Extension setup progress">
              {steps.map((step, index) => (
                <div key={step.label} className="space-y-2">
                  <div
                    className={`h-1 rounded-full ${
                      step.complete || (index === 0 && status === 'needs_install')
                        ? 'bg-primary'
                        : 'bg-muted'
                    }`}
                  />
                  <p className="text-xs font-medium text-muted-foreground">{step.label}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="px-6 py-10 sm:px-8 sm:py-12">
            {(status === 'checking' || status === 'connecting' || status === 'handoff') && (
              <div className="text-center" role="status">
                <div className="mx-auto flex size-12 items-center justify-center rounded-xl bg-muted">
                  <Loader2 className="size-5 animate-spin" />
                </div>
                <h1 className="mt-5 text-2xl font-semibold tracking-tight">
                  {status === 'checking'
                    ? 'Checking Chrome'
                    : status === 'connecting'
                      ? 'Connecting your extension'
                      : 'Finishing in the extension'}
                </h1>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-muted-foreground">
                  {status === 'handoff'
                    ? 'This tab will close as soon as Chrome finishes the secure handoff.'
                    : 'This takes only a moment.'}
                </p>
              </div>
            )}

            {status === 'needs_install' && (
              <div className="text-center">
                <div className="mx-auto flex size-12 items-center justify-center rounded-xl bg-muted">
                  <Chrome className="size-5" />
                </div>
                <h1 className="mt-5 text-balance text-2xl font-semibold tracking-tight">
                  Install xDigests for Chrome
                </h1>
                <p className="mx-auto mt-2 max-w-sm text-pretty text-sm leading-6 text-muted-foreground">
                  On Pro, the extension imports your full X bookmark history — past the ~{X_API_RECENT_LIMIT} that
                  X&apos;s API reaches — and keeps new saves in sync.
                </p>
                {isPro === false && <FreePlanNote />}

                <div className="mt-7 flex flex-col gap-2.5">
                  <Button asChild size="lg" className="w-full">
                    <a
                      href={CHROME_STORE_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => { storeOpened.current = true; }}
                    >
                      <Chrome className="size-4" />
                      Add to Chrome
                    </a>
                  </Button>
                  <Button
                    variant="outline"
                    size="lg"
                    className="w-full"
                    onClick={() => window.location.reload()}
                  >
                    <RefreshCw className="size-4" />
                    I&apos;ve installed it — continue
                  </Button>
                </div>

                <p className="mt-5 text-xs leading-5 text-muted-foreground">
                  Already installed? Open the xDigests icon in Chrome and choose Connect.
                </p>
              </div>
            )}

            {status === 'connected' && (
              <div className="text-center">
                <div className="mx-auto flex size-12 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:text-emerald-400">
                  <Check className="size-5" />
                </div>
                <h1 className="mt-5 text-2xl font-semibold tracking-tight">Extension connected</h1>
                {isPro === false ? (
                  <FreePlanNote />
                ) : (
                  <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-muted-foreground">
                    xDigests is ready to import your full bookmark history. You can start it from here or the extension at any time.
                  </p>
                )}
                <div className="mt-7 flex flex-col gap-2.5">
                  <Button asChild size="lg" className="w-full">
                    {isPro === false
                      ? <Link href="/pricing">See Pro</Link>
                      : <Link href="/bookmarks?auto_sync=true">Import bookmarks</Link>}
                  </Button>
                  <Button asChild variant="ghost" className="w-full">
                    <Link href="/bookmarks">Back to bookmarks</Link>
                  </Button>
                </div>
              </div>
            )}

            {status === 'error' && (
              <div className="text-center" role="alert">
                <div className="mx-auto flex size-12 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
                  <RefreshCw className="size-5" />
                </div>
                <h1 className="mt-5 text-2xl font-semibold tracking-tight">Connection needs another try</h1>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-muted-foreground">{error}</p>
                <Button
                  size="lg"
                  className="mt-7 w-full"
                  // A fresh load without any #key= hash. A plain reload would
                  // keep a stale key in the URL.
                  onClick={() => window.location.replace(window.location.pathname + window.location.search)}
                >
                  Try again
                </Button>
              </div>
            )}
          </div>
        </section>

        <p className="mt-5 text-center text-xs leading-5 text-muted-foreground">
          The extension reads bookmarks using your existing X session. It never asks for your X password.
        </p>
      </div>
    </main>
  );
}

function FreePlanNote() {
  return (
    <p className="mx-auto mt-3 max-w-sm text-pretty text-sm leading-6 text-muted-foreground">
      Importing with the extension is part of{' '}
      <Link href="/pricing" className="underline underline-offset-2 hover:text-foreground">
        Pro
      </Link>
      . You can connect it now; it can import once you upgrade.
    </p>
  );
}

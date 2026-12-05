'use client';

import { useCallback, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { X } from 'lucide-react';

/**
 * Keyed by variant. One shared key let a Free user's dismissal of the upsell
 * suppress the "install the extension" prompt they get after upgrading — the
 * one variant that's actually actionable.
 */
const dismissKey = (variant: string) => `xdigests:import-notice-dismissed:${variant}`;

/** Cross-tab dismissal. Same-tab dismissal is handled by local state. */
function subscribe(onStoreChange: () => void) {
  window.addEventListener('storage', onStoreChange);
  return () => window.removeEventListener('storage', onStoreChange);
}

/**
 * Server render has no localStorage, so it assumes dismissed. The banner then
 * appears on hydration if it hasn't been dismissed — no mismatch, and no flash
 * of a banner the user already closed.
 */
function isDismissedOnServer(): boolean {
  return true;
}

interface ImportBannerProps {
  /** The plan with the extension: a sync provably hit X's depth wall. */
  canDeepImport: boolean;
  /** Plan names and limits, all read from src/lib/plans.ts by the page. */
  planName: string;
  planLibraryLimit: number;
  upgradeName: string;
  upgradeLibraryLimit: number;
  /** Roughly how deep X's API reaches (plans.ts `X_API_RECENT_LIMIT`). */
  xApiLimit: number;
  /**
   * Paid plans get this once, so closing it has to outlive the browser —
   * otherwise a permanent condition reads as a permanent nag on every device.
   * Free keeps the standing banner; its dismissal stays local.
   */
  persistDismissal: boolean;
}

/**
 * The import notice on the Library. Two variants share the slot:
 *
 * - `deep_import`: a sync exhausted X's pagination, so the extension is the
 *   only way to reach what's older.
 * - `plan_cap`: the person's own plan's ceiling is in the way.
 *
 * Gating lives in the Library page — both variants require proof, never a
 * guess. No plan names or numbers are written here: the page passes them in.
 */
export function ImportBanner({
  canDeepImport,
  planName,
  planLibraryLimit,
  upgradeName,
  upgradeLibraryLimit,
  xApiLimit,
  persistDismissal,
}: ImportBannerProps) {
  const variant = canDeepImport ? 'deep_import' : 'plan_cap';
  const key = dismissKey(variant);

  const readDismissed = useCallback(() => {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  }, [key]);

  const dismissedBefore = useSyncExternalStore(subscribe, readDismissed, isDismissedOnServer);
  const [dismissedNow, setDismissedNow] = useState(false);

  const dismiss = () => {
    setDismissedNow(true);
    try {
      localStorage.setItem(key, '1');
    } catch {
      // Private mode: the banner just comes back next visit.
    }
    if (persistDismissal) {
      fetch('/api/notices/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ variant }),
      }).catch(() => {});
    }
  };

  if (dismissedBefore || dismissedNow) return null;

  return (
    <aside className="relative mt-6 rounded-xl border border-border bg-card p-4 pr-12">
      <p className="text-[15px] font-medium">
        {canDeepImport ? 'You have more bookmarks than X will hand over' : 'There are more bookmarks waiting'}
      </p>
      <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
        {canDeepImport
          ? `X’s API only shares roughly your ${xApiLimit.toLocaleString()} most recent bookmarks. The xDigests Chrome extension brings in everything older.`
          : `${planName} keeps your latest ${planLibraryLimit.toLocaleString()} bookmarks. ${upgradeName} keeps up to ${upgradeLibraryLimit.toLocaleString()}, with your full history from the Chrome extension.`}
      </p>
      <Link
        href={canDeepImport ? '/extension/connect' : '/pricing'}
        className="mt-3 inline-flex h-11 items-center rounded-full bg-foreground px-4 text-sm font-medium text-background"
      >
        {canDeepImport ? 'Set up the extension' : `See ${upgradeName}`}
      </Link>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss"
        className="absolute right-1.5 top-1.5 flex size-11 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
      >
        <X className="h-4 w-4" />
      </button>
    </aside>
  );
}

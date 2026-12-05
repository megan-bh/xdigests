'use client';

import { useEffect } from 'react';

/**
 * Route-level error boundary. Its main real-world trigger is a deploy landing
 * while a tab from the previous build is open — that tab then requests chunks
 * that no longer exist and throws. The honest fix is a refresh, so that is
 * the whole UI. reset() is deliberately not offered: re-rendering with stale
 * chunks fails the same way.
 */
export default function Error({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-4 text-center">
      <h2 className="text-lg font-semibold">Something went wrong</h2>
      <p className="max-w-sm text-sm text-muted-foreground">
        A new version of xDigests may have just been deployed. Refreshing usually fixes this.
      </p>
      <button
        onClick={() => window.location.reload()}
        className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
      >
        Refresh
      </button>
    </div>
  );
}

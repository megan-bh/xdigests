'use client';

import Link from 'next/link';
import { useState, useSyncExternalStore } from 'react';
import { ArrowRight, X } from 'lucide-react';

const KEY = 'xdigests:ask-nudge-dismissed';

const subscribe = (cb: () => void) => {
  window.addEventListener('storage', cb);
  return () => window.removeEventListener('storage', cb);
};
const read = () => {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
};

/**
 * The one nudge toward Ask, for someone who has topics but has never asked
 * anything. It disappears for good once they ask (the page stops rendering it)
 * or close it.
 */
export function AskNudge({ question }: { question: string }) {
  const dismissedBefore = useSyncExternalStore(subscribe, read, () => true);
  const [dismissed, setDismissed] = useState(false);
  if (dismissedBefore || dismissed) return null;

  const close = () => {
    setDismissed(true);
    try {
      localStorage.setItem(KEY, '1');
    } catch {
      // Comes back next visit; harmless.
    }
  };

  return (
    <aside className="relative rounded-2xl bg-brand-soft p-4 pr-12 sm:p-5 sm:pr-12">
      <p className="text-sm font-medium text-brand">Ask your bookmarks</p>
      <Link
        href={`/ask?q=${encodeURIComponent(question)}`}
        onClick={close}
        className="mt-1.5 flex items-start gap-2 text-[15px] font-medium leading-snug"
      >
        <span>“{question}”</span>
        <ArrowRight className="mt-0.5 h-4 w-4 shrink-0" />
      </Link>
      <p className="mt-1.5 text-sm text-muted-foreground">Answers come from your saved posts, with links to each one.</p>
      <button
        type="button"
        onClick={close}
        aria-label="Dismiss"
        className="absolute right-1.5 top-1.5 flex size-11 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
      >
        <X className="h-4 w-4" />
      </button>
    </aside>
  );
}

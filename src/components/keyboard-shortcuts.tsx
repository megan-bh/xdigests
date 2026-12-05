'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const SHORTCUTS = [
  { keys: ['/'], description: 'Search your Library' },
  { keys: ['g', 'b'], description: 'Go to Library' },
  { keys: ['g', 'r'], description: 'Go to Read' },
  { keys: ['g', 'a'], description: 'Go to Ask' },
  { keys: ['g', 's'], description: 'Go to Settings' },
  { keys: ['?'], description: 'Show keyboard shortcuts' },
  { keys: ['Esc'], description: 'Close dialog / Clear focus' },
];

/** Second key of a "g" chord → destination. */
const CHORD_ROUTES: Record<string, string> = {
  b: '/bookmarks',
  r: '/read',
  a: '/ask',
  s: '/settings',
};

export function KeyboardShortcuts() {
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);
  // The first half of a two-key chord ('g'), with the timer that expires it.
  // One value, owned by a ref: a chord used to be state plus an untracked
  // timer, so an old chord's timer could cancel a newer chord, and the
  // single-key 's' (focus search) ran before the chord check — 'g s' could
  // never reach Settings.
  const chordRef = useRef<{ key: 'g'; timer: ReturnType<typeof setTimeout> } | null>(null);

  useEffect(() => {
    const endChord = () => {
      if (chordRef.current) clearTimeout(chordRef.current.timer);
      chordRef.current = null;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't trigger shortcuts when typing in inputs
      const target = e.target as HTMLElement;
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      ) {
        return;
      }

      const key = e.key.toLowerCase();

      // Second key of a chord first — it outranks single-key shortcuts. Any
      // other key just cancels the chord and is handled normally below.
      if (chordRef.current) {
        endChord();
        const to = CHORD_ROUTES[key];
        if (to) {
          e.preventDefault();
          router.push(to);
          return;
        }
      }

      // Show shortcuts dialog
      if (key === '?') {
        e.preventDefault();
        setIsOpen(true);
        return;
      }

      // Search: the Library's search box, or the Library if it isn't on screen.
      if (key === '/') {
        e.preventDefault();
        const searchInput = document.querySelector<HTMLInputElement>('[data-library-search]');
        if (searchInput) {
          searchInput.focus();
        } else {
          router.push('/bookmarks');
        }
        return;
      }

      // Start a two-key combination; it expires after 1 second.
      if (key === 'g') {
        endChord();
        chordRef.current = { key: 'g', timer: setTimeout(endChord, 1000) };
        return;
      }

      // Close dialogs on Escape
      if (key === 'escape') {
        setIsOpen(false);
        document.activeElement instanceof HTMLElement && document.activeElement.blur();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      endChord();
    };
  }, [router]);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Keyboard Shortcuts</DialogTitle>
          <DialogDescription>
            Navigate quickly using your keyboard
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          {SHORTCUTS.map(({ keys, description }) => (
            <div key={keys.join('-')} className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">{description}</span>
              <div className="flex gap-1">
                {keys.map((key, i) => (
                  <span key={i}>
                    <kbd className="px-2 py-1 text-xs font-semibold bg-muted rounded border">
                      {key}
                    </kbd>
                    {i < keys.length - 1 && (
                      <span className="mx-1 text-muted-foreground">then</span>
                    )}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

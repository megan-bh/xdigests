'use client';

import { ExternalLink } from 'lucide-react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { decodeEntities } from '@/lib/text-utils';
import type { StudioCitation } from '@/types';

/** The cited post, opened from a citation: what it says, and the way to the original. */
export function SourceSheet({ citation, onClose }: { citation: StudioCitation | null; onClose: () => void }) {
  return (
    <Sheet open={!!citation} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="bottom" className="mx-auto max-h-[85dvh] max-w-lg gap-0 rounded-t-2xl p-0">
        {citation && (
          <>
            <SheetHeader className="px-5 pb-1 pt-5 text-left">
              <SheetTitle className="flex items-center gap-2 text-base">
                <span className="flex h-6 min-w-6 items-center justify-center rounded-md bg-brand-soft px-1.5 text-xs font-semibold tabular-nums text-brand">
                  {citation.index}
                </span>
                {citation.author}
              </SheetTitle>
              <SheetDescription className="sr-only">The saved post this part of the answer cites.</SheetDescription>
            </SheetHeader>
            <div className="overflow-y-auto px-5 pb-4 pt-2">
              <p className="reading whitespace-pre-line">{decodeEntities(citation.content)}</p>
            </div>
            <div className="border-t border-border/70 px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]">
              <a
                href={citation.tweetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-foreground text-[15px] font-medium text-background"
              >
                <ExternalLink className="h-4 w-4" />
                Open on X
              </a>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

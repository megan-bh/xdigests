'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Check, ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { deferBookmark, pullFiveMore, setBookmarkRead } from '@/lib/actions/read';
import type { ReadItem } from '@/lib/read-queue-server';
import { currentIndex, finishLine, type ReadItemState } from '@/lib/read-queue';
import { readableText } from '@/lib/text-utils';
import { cn } from '@/lib/utils';
import { Avatar, displayName, PostBody, shortDate } from '@/components/library/post-body';

/**
 * Today's queue, one card at a time. Done marks the post read; Later skips it
 * for today; Open on X opens the original. When the queue runs out: a calm
 * finish, and five more if the reader wants them.
 */
export function ReadQueue({
  initialItems,
  initialMore,
  initialDayFull = false,
}: {
  initialItems: ReadItem[];
  initialMore: number;
  /** Today's queue is at its cap (MAX_QUEUE_IDS): no "five more" until tomorrow. */
  initialDayFull?: boolean;
}) {
  const [items, setItems] = useState(initialItems);
  const [more, setMore] = useState(initialMore);
  const [dayFull, setDayFull] = useState(initialDayFull);
  const [pulling, setPulling] = useState(false);
  const index = currentIndex(items);
  const item = index >= 0 ? items[index] : null;

  function setState(id: string, state: ReadItemState) {
    setItems((list) => list.map((i) => (i.bookmark.id === id ? { ...i, state } : i)));
  }

  async function act(kind: 'done' | 'later') {
    if (!item) return;
    const id = item.bookmark.id;
    setState(id, kind);
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    const result = kind === 'done' ? await setBookmarkRead(id, true) : await deferBookmark(id, true);
    if (!result.ok) {
      setState(id, 'unread');
      toast.error(result.error);
      return;
    }
    toast(kind === 'done' ? 'Marked as read' : 'Saved for later', {
      duration: 3500,
      action: {
        label: 'Undo',
        onClick: async () => {
          setState(id, 'unread');
          const undo = kind === 'done' ? await setBookmarkRead(id, false) : await deferBookmark(id, false);
          if (!undo.ok) {
            setState(id, kind);
            toast.error(undo.error);
          }
        },
      },
    });
  }

  async function fiveMore() {
    setPulling(true);
    const result = await pullFiveMore();
    setPulling(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setItems((list) => [...list, ...result.items]);
    setMore(result.moreAvailable);
    setDayFull(result.dayFull);
    if (result.items.length === 0) {
      toast(result.dayFull ? 'That’s plenty for one day. More tomorrow.' : 'That’s everything you haven’t read.');
    }
  }

  async function bringBackSkipped() {
    const skipped = items.filter((i) => i.state === 'later');
    skipped.forEach((i) => setState(i.bookmark.id, 'unread'));
    const results = await Promise.all(skipped.map((i) => deferBookmark(i.bookmark.id, false)));
    if (results.some((r) => !r.ok)) toast.error('Some of those didn’t come back. Try again.');
  }

  if (items.length === 0) {
    return (
      <Finish title="You’ve read everything you saved." line="New bookmarks will show up here as you save them on X." more={0} />
    );
  }

  const position = index >= 0 ? index + 1 : items.length;

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <h1 className="text-[28px] font-semibold leading-tight tracking-tight">Today</h1>
        {item && (
          <p className="text-sm tabular-nums text-muted-foreground" aria-live="polite">
            {position} of {items.length}
          </p>
        )}
      </div>
      <ol className="mt-3 flex gap-1.5" aria-label="Today’s progress">
        {items.map((i, n) => (
          <li
            key={i.bookmark.id}
            aria-label={`${n + 1}: ${i.state === 'done' ? 'read' : i.state === 'later' ? 'later' : n === index ? 'reading' : 'up next'}`}
            className={cn(
              'h-1 flex-1 rounded-full transition-colors duration-300',
              i.state === 'done' ? 'bg-brand' : i.state === 'later' ? 'bg-muted-foreground/35' : n === index ? 'bg-foreground/70' : 'bg-muted'
            )}
          />
        ))}
      </ol>

      {item ? (
        <>
          <ReadCard key={item.bookmark.id} item={item} />
          <div className="sticky bottom-[var(--tabbar-h)] z-20 -mx-4 mt-6 border-t border-border/70 bg-background px-4 py-3 md:mx-0 md:rounded-2xl md:border md:px-3">
            <div className="grid grid-cols-[1fr_1fr_1.35fr] gap-2">
              <button
                type="button"
                onClick={() => void act('later')}
                className="h-12 rounded-full text-[15px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                Later
              </button>
              <a
                href={item.bookmark.tweet_url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex h-12 items-center justify-center gap-1.5 rounded-full border border-border text-[15px] font-medium transition-colors hover:bg-accent"
              >
                <ExternalLink className="h-4 w-4" />
                Open on X
              </a>
              <button
                type="button"
                onClick={() => void act('done')}
                className="flex h-12 items-center justify-center gap-1.5 rounded-full bg-brand text-[15px] font-semibold text-brand-foreground transition-opacity hover:opacity-90"
              >
                <Check className="h-[18px] w-[18px]" strokeWidth={2.5} />
                Done
              </button>
            </div>
          </div>
        </>
      ) : (
        <Finish
          title={items.length <= 5 ? 'That’s today’s five.' : 'That’s today’s reading.'}
          line={finishLine(items)}
          more={more}
          dayFull={dayFull}
          pulling={pulling}
          onMore={() => void fiveMore()}
          skipped={items.filter((i) => i.state === 'later').length}
          onBringBack={() => void bringBackSkipped()}
        />
      )}
    </div>
  );
}

function ReadCard({ item }: { item: ReadItem }) {
  const b = item.bookmark;
  const text = readableText(b.content, b.urls);
  const hasExtras = (b.media_urls?.length ?? 0) > 0 || (b.urls?.length ?? 0) > 0;
  const showSummary = !!b.summary && (text.length > 220 || (text.length < 60 && hasExtras));
  const when = shortDate(b.tweet_created_at);
  const name = displayName(b);

  return (
    <article className="mt-8 animate-in fade-in slide-in-from-bottom-2 duration-300 motion-reduce:animate-none">
      <p className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
        {item.topicName && <span className="font-medium text-foreground/80">{item.topicName}</span>}
        {item.topicName && when && <span aria-hidden>·</span>}
        {when && <span>Posted {when}</span>}
      </p>
      <header className="mt-4 flex items-center gap-3">
        <Avatar bookmark={b} size={40} />
        <div className="min-w-0">
          {name && <p className="truncate font-semibold">{name}</p>}
          <p className={name ? 'truncate text-sm text-muted-foreground' : 'truncate font-semibold'}>@{b.author_username}</p>
        </div>
      </header>
      {showSummary && (
        <p className="mt-5 rounded-xl bg-muted/70 px-4 py-3 text-[15px] leading-snug">
          <span className="font-medium">In short: </span>
          <span className="text-muted-foreground">{b.summary}</span>
        </p>
      )}
      <PostBody bookmark={b} className="mt-5" textClassName="reading" />
    </article>
  );
}

function Finish({
  title,
  line,
  more,
  dayFull = false,
  pulling,
  onMore,
  skipped = 0,
  onBringBack,
}: {
  title: string;
  line: string;
  more: number;
  dayFull?: boolean;
  pulling?: boolean;
  onMore?: () => void;
  skipped?: number;
  onBringBack?: () => void;
}) {
  return (
    <section className="py-12 text-center md:py-16" aria-live="polite">
      <span className="mx-auto flex size-14 items-center justify-center rounded-full bg-brand-soft text-brand">
        <Check className="h-7 w-7" strokeWidth={2.25} />
      </span>
      <h2 className="mt-6 text-2xl font-semibold tracking-tight">{title}</h2>
      <p className="mx-auto mt-2 max-w-xs text-[15px] leading-relaxed text-muted-foreground">{line}</p>
      <div className="mx-auto mt-8 flex max-w-xs flex-col gap-2">
        {more > 0 && !dayFull && onMore && (
          <button
            type="button"
            onClick={onMore}
            disabled={pulling}
            className="flex h-12 items-center justify-center gap-2 rounded-full bg-foreground text-[15px] font-medium text-background disabled:opacity-70"
          >
            {pulling && <Loader2 className="h-4 w-4 animate-spin" />}
            Five more
          </button>
        )}
        {skipped > 0 && onBringBack && (
          <button
            type="button"
            onClick={onBringBack}
            className="h-12 rounded-full border border-border text-[15px] font-medium hover:bg-accent"
          >
            Go back to the {skipped === 1 ? 'one' : skipped} you skipped
          </button>
        )}
        <Link href="/bookmarks" className="flex h-12 items-center justify-center text-[15px] font-medium text-muted-foreground hover:text-foreground">
          Back to Library
        </Link>
      </div>
      {dayFull ? (
        <p className="mt-6 text-sm text-muted-foreground">That’s plenty for one day. More tomorrow.</p>
      ) : (
        more === 0 && <p className="mt-6 text-sm text-muted-foreground">That was everything you haven’t opened yet.</p>
      )}
    </section>
  );
}

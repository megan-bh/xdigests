import type { ReactNode } from 'react';
import { ArrowRight, Check, ChevronLeft, ChevronRight, ExternalLink, Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SAMPLE_ASK, SAMPLE_LIBRARY, SAMPLE_READ, SAMPLE_TOPIC, type SampleAuthor } from './sample-data';

/**
 * Live-looking previews of the three app screens, built from the same tokens,
 * sizes and shapes as the real components (bookmarks/page.tsx, read-queue.tsx,
 * ask/answer.tsx) so they stay sharp at any size and follow light/dark.
 *
 * They are pictures, not controls: the frame is aria-hidden, nothing inside is
 * focusable, and a visible caption says what the screen is and that the
 * content is sample data.
 */

function Frame({ caption, children, className }: { caption: string; children: ReactNode; className?: string }) {
  return (
    <figure className={cn('mx-auto w-full max-w-[26rem]', className)}>
      <div
        aria-hidden="true"
        className="select-none overflow-hidden rounded-[1.75rem] border border-border bg-background px-4 pb-5 pt-6 sm:px-5 sm:pb-6 shadow-[0_1px_2px_rgb(15_15_30/0.04),0_24px_48px_-24px_rgb(15_15_30/0.22)] dark:bg-card/40 dark:shadow-none"
      >
        {children}
      </div>
      <figcaption className="mt-3 text-center text-[13px] text-muted-foreground">{caption}</figcaption>
    </figure>
  );
}

function Avatar({ author, size = 'md' }: { author: SampleAuthor; size?: 'sm' | 'md' }) {
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full bg-muted font-medium text-muted-foreground',
        size === 'md' ? 'size-10 text-[13px]' : 'size-8 text-[11px]'
      )}
    >
      {author.initials}
    </span>
  );
}

function Chip({ n }: { n: number }) {
  return (
    <span className="mx-0.5 inline-flex h-[1.35em] min-w-[1.35em] items-center justify-center rounded-md bg-brand-soft px-1 align-[0.1em] text-[0.72em] font-semibold tabular-nums text-brand">
      {n}
    </span>
  );
}

/** Library home: search, today's five, topics. */
export function LibraryPreview({ className }: { className?: string }) {
  const lib = SAMPLE_LIBRARY;
  return (
    <Frame caption="Library, with sample bookmarks" className={className}>
      <p className="text-[26px] font-semibold leading-tight tracking-tight">Library</p>
      <p className="mt-1 text-[15px] text-muted-foreground">
        {lib.total.toLocaleString('en-US')} bookmarks in {lib.topicCount} topics
      </p>

      <div className="mt-5 flex h-12 items-center gap-3 rounded-2xl border border-border bg-card px-4 text-[15px] text-muted-foreground">
        <Search className="h-[18px] w-[18px] shrink-0" />
        <span className="truncate">Search everything you’ve saved</span>
      </div>

      <div className="mt-4 flex items-center gap-4 rounded-xl border border-border bg-card p-4">
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-medium">Today’s five are ready</p>
          <p className="mt-0.5 text-sm leading-snug text-muted-foreground">Things you saved and never opened.</p>
        </div>
        <span className="flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-brand px-4 text-sm font-medium text-brand-foreground">
          Read
          <ArrowRight className="h-4 w-4" />
        </span>
      </div>

      <p className="mt-7 text-sm font-medium text-muted-foreground">Topics</p>
      <ul className="mt-1">
        {lib.topics.map((t, i) => (
          <li
            key={t.name}
            className={cn('flex items-center gap-3 py-3', i < lib.topics.length - 1 && 'border-b border-border/70')}
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-[15px] font-semibold tracking-tight">{t.name}</p>
              <p className="mt-0.5 truncate text-sm text-muted-foreground">{t.hint}</p>
            </div>
            <span className="text-sm tabular-nums text-muted-foreground">{t.count}</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/60" />
          </li>
        ))}
      </ul>
    </Frame>
  );
}

/** A topic page: the summary card and the first post. */
export function TopicPreview({ className }: { className?: string }) {
  const t = SAMPLE_TOPIC;
  return (
    <Frame caption="A topic page, with sample posts" className={className}>
      <p className="-ml-1 flex items-center gap-1 text-[15px] text-muted-foreground">
        <ChevronLeft className="h-4 w-4" />
        Library
      </p>
      <p className="mt-4 text-[26px] font-semibold leading-tight tracking-tight">{t.name}</p>
      <p className="mt-1 text-[15px] text-muted-foreground">{t.count} bookmarks</p>

      <div className="mt-5 rounded-2xl border border-border bg-card p-5">
        <p className="text-[13px] font-medium text-brand">What’s in here</p>
        <p className="mt-2 text-[15px] leading-relaxed">{t.summary}</p>
        <p className="mt-3 text-[13px] text-muted-foreground">From {t.count} posts · today</p>
      </div>

      <div className="mt-6 flex items-start gap-3">
        <Avatar author={t.post.author} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px]">
            <span className="font-semibold">{t.post.author.name}</span>{' '}
            <span className="text-muted-foreground">@{t.post.author.handle}</span>
          </p>
          <p className="text-[13px] text-muted-foreground">{t.post.date}</p>
          <p className="mt-2 text-[15px] leading-relaxed">{t.post.text}</p>
        </div>
      </div>
    </Frame>
  );
}

/** Read: today's five, one card at a time. */
export function ReadPreview({ className }: { className?: string }) {
  const r = SAMPLE_READ;
  return (
    <Frame caption="Read, with a sample post" className={className}>
      <div className="flex items-baseline justify-between">
        <p className="text-[26px] font-semibold leading-tight tracking-tight">Today</p>
        <p className="text-sm tabular-nums text-muted-foreground">
          {r.position} of {r.of}
        </p>
      </div>
      <div className="mt-3 flex gap-1.5">
        {Array.from({ length: r.of }, (_, n) => (
          <span
            key={n}
            className={cn(
              'h-1 flex-1 rounded-full',
              n < r.position - 1 ? 'bg-brand' : n === r.position - 1 ? 'bg-foreground/70' : 'bg-muted'
            )}
          />
        ))}
      </div>

      <p className="mt-7 flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
        <span className="font-medium text-foreground/80">{r.topic}</span>
        <span aria-hidden>·</span>
        <span>{r.date}</span>
      </p>
      <div className="mt-4 flex items-center gap-3">
        <Avatar author={r.author} />
        <div className="min-w-0">
          <p className="truncate font-semibold">{r.author.name}</p>
          <p className="truncate text-sm text-muted-foreground">@{r.author.handle}</p>
        </div>
      </div>
      <p className="reading mt-4">{r.text}</p>

      <div className="mt-6 grid grid-cols-[0.8fr_1.2fr_1.2fr] gap-2 border-t border-border/70 pt-4 text-[14px] sm:text-[15px]">
        <span className="flex h-12 items-center justify-center rounded-full font-medium text-muted-foreground">
          Later
        </span>
        <span className="flex h-12 items-center justify-center gap-1.5 rounded-full border border-border font-medium">
          <ExternalLink className="h-4 w-4 shrink-0" />
          <span className="whitespace-nowrap">Open on X</span>
        </span>
        <span className="flex h-12 items-center justify-center gap-1.5 rounded-full bg-brand font-semibold text-brand-foreground">
          <Check className="h-[18px] w-[18px]" strokeWidth={2.5} />
          Done
        </span>
      </div>
    </Frame>
  );
}

/** Ask: an answer with numbered citations and its sources. */
export function AskPreview({ className }: { className?: string }) {
  const a = SAMPLE_ASK;
  return (
    <Frame caption="Ask, with a sample answer" className={className}>
      <p className="text-[26px] font-semibold leading-tight tracking-tight">Ask</p>
      <p className="mt-5 text-[17px] font-semibold leading-snug tracking-tight">{a.question}</p>
      <p className="reading mt-3">
        {a.answer.map((part, i) => {
          if (typeof part !== 'string') return <strong key={i} className="font-semibold">{part.strong}</strong>;
          // Split "[n]" markers out into chips.
          return part.split(/(\[\d+\])/g).map((bit, j) => {
            const m = bit.match(/^\[(\d+)\]$/);
            return m ? <Chip key={`${i}-${j}`} n={Number(m[1])} /> : <span key={`${i}-${j}`}>{bit}</span>;
          });
        })}
      </p>

      <p className="mt-6 text-[13px] font-medium text-muted-foreground">Sources</p>
      <ul className="mt-2 divide-y divide-border/70 border-y border-border/70">
        {a.sources.map((s) => (
          <li key={s.n} className="flex items-start gap-3 py-3 text-sm">
            <span className="mt-0.5 flex h-5 min-w-5 items-center justify-center rounded-md bg-brand-soft px-1 text-[11px] font-semibold tabular-nums text-brand">
              {s.n}
            </span>
            <span className="min-w-0 flex-1">
              <span className="font-medium">{s.author.name}</span>
              <span className="mt-0.5 line-clamp-1 text-muted-foreground">{s.text}</span>
            </span>
          </li>
        ))}
      </ul>
    </Frame>
  );
}

'use client';

import Image from 'next/image';
import { useState } from 'react';
import { cn } from '@/lib/utils';
import { readableText } from '@/lib/text-utils';
import type { Bookmark } from '@/types';

// next.config.ts whitelists these hostnames for the image optimizer; anything
// else renders `unoptimized` (the optimizer refuses other origins at runtime).
const OPTIMIZABLE = new Set(['pbs.twimg.com', 'abs.twimg.com']);
export function isOptimizable(url: string): boolean {
  try {
    return OPTIMIZABLE.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

function domain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

const hide = (e: React.SyntheticEvent<HTMLImageElement>) => {
  (e.currentTarget as HTMLImageElement).style.display = 'none';
};

export function Avatar({ bookmark, size = 36 }: { bookmark: Bookmark; size?: number }) {
  if (bookmark.author_avatar_url) {
    return (
      <Image
        src={bookmark.author_avatar_url}
        alt=""
        width={size}
        height={size}
        className="shrink-0 rounded-full bg-muted"
        style={{ width: size, height: size }}
        unoptimized={!isOptimizable(bookmark.author_avatar_url)}
        onError={hide}
      />
    );
  }
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-full bg-muted text-sm font-semibold text-muted-foreground"
      style={{ width: size, height: size }}
      aria-hidden
    >
      {(bookmark.author_username?.[0] ?? '?').toUpperCase()}
    </span>
  );
}

/**
 * The post itself: text, media, link preview. Shared by Library cards
 * (`clamp`, small type) and Read cards (full text, reading type).
 */
export function PostBody({
  bookmark,
  clamp = false,
  className,
  textClassName,
}: {
  bookmark: Bookmark;
  clamp?: boolean;
  className?: string;
  textClassName?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const text = readableText(bookmark.content, bookmark.urls);
  const isLong = clamp && (text.length > 360 || text.split('\n').length > 7);
  const media = (bookmark.media_urls ?? []).filter((m) => m.url).slice(0, 4);
  const link = bookmark.urls?.find(
    (u) => (u.title || u.image) && !/^https?:\/\/(x|twitter)\.com\/\w+\/status\//.test(u.expanded_url)
  );

  return (
    <div className={className}>
      {text && (
        <p className={cn('whitespace-pre-line break-words', !expanded && isLong && 'line-clamp-7', textClassName)}>
          {text}
        </p>
      )}
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 -ml-1 inline-flex h-11 items-center px-1 text-sm font-medium text-brand"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}

      {media.length > 0 && (
        <div
          className={cn(
            'mt-3 grid gap-0.5 overflow-hidden rounded-xl border border-border/60',
            media.length > 1 && 'grid-cols-2'
          )}
        >
          {media.map((m, i) => {
            const src = m.type === 'photo' ? m.url : m.preview_url || m.url;
            return (
              <div
                key={i}
                className={cn('relative bg-muted', media.length === 1 ? 'aspect-[16/10]' : 'aspect-square')}
              >
                <Image
                  src={src}
                  alt=""
                  fill
                  sizes="(max-width: 768px) 100vw, 640px"
                  className="object-cover"
                  unoptimized={!isOptimizable(src)}
                  onError={hide}
                />
                {(m.type === 'video' || m.type === 'animated_gif') && (
                  <span className="absolute bottom-2 left-2 rounded-md bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white">
                    {m.type === 'video' ? 'Video' : 'GIF'}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {link && media.length === 0 && (
        <a
          href={link.expanded_url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 flex overflow-hidden rounded-xl border border-border/70 transition-colors hover:bg-accent/50"
        >
          {link.image && (
            <span className="relative w-24 shrink-0 bg-muted sm:w-32">
              <Image
                src={link.image}
                alt=""
                fill
                sizes="128px"
                className="object-cover"
                unoptimized={!isOptimizable(link.image)}
                onError={hide}
              />
            </span>
          )}
          <span className="min-w-0 px-3 py-2.5">
            <span className="block text-xs text-muted-foreground">{domain(link.expanded_url)}</span>
            {link.title && <span className="mt-0.5 line-clamp-2 block text-sm font-medium leading-snug">{link.title}</span>}
          </span>
        </a>
      )}
    </div>
  );
}

/**
 * The author's display name, or null when it only repeats the handle — some
 * imports store "@handle" (or the bare handle) as the name, which would show
 * "@levelsio @levelsio".
 */
export function displayName(bookmark: Pick<Bookmark, 'author_name' | 'author_username'>): string | null {
  const name = bookmark.author_name?.trim();
  if (!name) return null;
  const bare = name.replace(/^@/, '').toLowerCase();
  return bare === (bookmark.author_username ?? '').toLowerCase() ? null : name;
}

/** "2h", "3d", "Jun 4", "Jun 4, 2023" — compact, X-style. */
export function shortDate(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const mins = Math.floor((now - t) / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const d = new Date(t);
  // UTC on both sides so the server render and the browser agree (no hydration mismatch).
  const sameYear = d.getUTCFullYear() === new Date(now).getUTCFullYear();
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC', ...(sameYear ? {} : { year: 'numeric' }) });
}

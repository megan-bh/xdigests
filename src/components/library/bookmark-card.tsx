'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useState } from 'react';
import { Archive, ArchiveRestore, Check, CircleDashed, ExternalLink, FolderInput, MoreHorizontal, Star } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { readableText } from '@/lib/text-utils';
import type { Bookmark } from '@/types';
import { MoveToTopic } from './move-to-topic';
import { Avatar, displayName, isOptimizable, PostBody, shortDate } from './post-body';
import type { BookmarkPatch } from './bookmark-actions';

export type FeedLayout = 'grid' | 'list';

export interface BookmarkCardProps {
  bookmark: Bookmark;
  /** Shown under the author when the list mixes topics (search, All, Starred). */
  topicName?: string | null;
  /** `grid`: a compact card for the card grid. `list`: the full post in a reading column. */
  layout?: FeedLayout;
  /** Applies a change; resolves to whether the server accepted it. */
  onChange: (patch: BookmarkPatch, topicName?: string | null) => Promise<boolean>;
}

const iconButton =
  'flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:size-9';

function domain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Who wrote it, when, and (on mixed lists) which topic it is filed in. */
function CardHeader({ bookmark, topicName, avatarSize }: { bookmark: Bookmark; topicName?: string | null; avatarSize: number }) {
  const when = shortDate(bookmark.tweet_created_at);
  const name = displayName(bookmark);
  return (
    <header className="flex items-center gap-3">
      <Avatar bookmark={bookmark} size={avatarSize} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5">
          {name && <span className="truncate text-[15px] font-semibold">{name}</span>}
          <span className={name ? 'truncate text-sm text-muted-foreground' : 'truncate text-[15px] font-semibold'}>
            @{bookmark.author_username}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          {when && <span className="shrink-0">{when}</span>}
          {topicName && (
            <>
              <span aria-hidden>·</span>
              {bookmark.user_category_id ? (
                <Link href={`/bookmarks/${bookmark.user_category_id}`} className="truncate hover:text-foreground hover:underline">
                  {topicName}
                </Link>
              ) : (
                <span className="truncate">{topicName}</span>
              )}
            </>
          )}
          {bookmark.is_read && (
            <>
              <span aria-hidden>·</span>
              <span className="inline-flex shrink-0 items-center gap-0.5">
                <Check className="h-3 w-3" /> Read
              </span>
            </>
          )}
        </div>
      </div>
    </header>
  );
}

/** Open on X, star, and a menu for read / move / archive. */
function CardActions({
  bookmark,
  onChange,
  onMove,
  className,
}: Pick<BookmarkCardProps, 'bookmark' | 'onChange'> & { onMove: () => void; className?: string }) {
  return (
    <footer className={cn('flex items-center', className)}>
      <a
        href={bookmark.tweet_url}
        target="_blank"
        rel="noopener noreferrer"
        className="flex h-11 items-center gap-1.5 rounded-full px-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground md:h-9"
      >
        <ExternalLink className="h-4 w-4" />
        Open on X
      </a>
      <span className="flex-1" />
      <button
        type="button"
        onClick={() => void onChange({ is_starred: !bookmark.is_starred })}
        aria-pressed={bookmark.is_starred}
        aria-label={bookmark.is_starred ? 'Unstar' : 'Star'}
        className={cn(iconButton, bookmark.is_starred && 'text-brand hover:text-brand')}
      >
        <Star className="h-[18px] w-[18px]" fill={bookmark.is_starred ? 'currentColor' : 'none'} />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label="More actions" className={iconButton}>
            <MoreHorizontal className="h-[18px] w-[18px]" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem className="py-2.5" onClick={() => void onChange({ is_read: !bookmark.is_read })}>
            {bookmark.is_read ? <CircleDashed className="mr-2.5 h-4 w-4" /> : <Check className="mr-2.5 h-4 w-4" />}
            {bookmark.is_read ? 'Mark as unread' : 'Mark as read'}
          </DropdownMenuItem>
          <DropdownMenuItem className="py-2.5" onClick={onMove}>
            <FolderInput className="mr-2.5 h-4 w-4" />
            Move to topic…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {bookmark.is_archived ? (
            <DropdownMenuItem className="py-2.5" onClick={() => void onChange({ is_archived: false })}>
              <ArchiveRestore className="mr-2.5 h-4 w-4" />
              Put back in Library
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem className="py-2.5" onClick={() => void onChange({ is_archived: true })}>
              <Archive className="mr-2.5 h-4 w-4" />
              Archive
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </footer>
  );
}

/**
 * The picture at the top of a grid card: the post's media, or its link's
 * image. Pictures that fail to load are dropped, and the cover with them when
 * none is left, so a card never shows an empty grey box.
 */
function Cover({ bookmark, linkImage, linkHref }: { bookmark: Bookmark; linkImage?: string; linkHref?: string }) {
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const media = (bookmark.media_urls ?? []).filter((m) => m.url);
  const fromPost = media.length > 0;
  const pictures = fromPost
    ? media.map((m) => ({ src: m.type === 'photo' ? m.url : m.preview_url || m.url, type: m.type }))
    : linkImage
      ? [{ src: linkImage, type: 'photo' as const }]
      : [];
  const usable = pictures.filter((p) => !failed.has(p.src));
  if (usable.length === 0) return null;

  const shown = usable.slice(0, 2);
  const extra = usable.length - shown.length;
  const badge = shown[0].type === 'photo' ? null : shown[0].type === 'video' ? 'Video' : 'GIF';

  return (
    <a
      href={fromPost ? bookmark.tweet_url : linkHref}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={fromPost ? 'Open this post on X' : 'Open the link'}
      className={cn('relative grid aspect-[16/9] gap-0.5 overflow-hidden bg-muted', shown.length === 2 && 'grid-cols-2')}
    >
      {shown.map((p) => (
        <span key={p.src} className="relative">
          <Image
            src={p.src}
            alt=""
            fill
            sizes="(max-width: 768px) 100vw, 560px"
            className="object-cover transition-transform duration-300 group-hover/card:scale-[1.02]"
            unoptimized={!isOptimizable(p.src)}
            onError={() => setFailed((prev) => new Set(prev).add(p.src))}
          />
        </span>
      ))}
      {badge && (
        <span className="absolute bottom-2 left-2 rounded-md bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white">{badge}</span>
      )}
      {extra > 0 && (
        <span className="absolute bottom-2 right-2 rounded-md bg-black/70 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white">
          +{extra}
        </span>
      )}
    </a>
  );
}

/**
 * One saved post in a Library list.
 *
 * `grid` is a compact card: picture on top when there is one, the text cut to
 * a few lines, actions pinned to the bottom so a row of cards lines up.
 * `list` is the whole post in a reading column.
 */
export function BookmarkCard({ bookmark, topicName, layout = 'grid', onChange }: BookmarkCardProps) {
  const [moving, setMoving] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const move = (
    <MoveToTopic
      open={moving}
      onOpenChange={setMoving}
      currentTopicId={bookmark.user_category_id}
      onMove={(topicId, name) => onChange({ user_category_id: topicId }, name)}
    />
  );

  if (layout === 'list') {
    return (
      <article className="border-b border-border/70 py-5 last:border-b-0">
        <CardHeader bookmark={bookmark} topicName={topicName} avatarSize={36} />
        <PostBody bookmark={bookmark} clamp className="mt-3" textClassName="text-[15px] leading-relaxed" />
        <CardActions bookmark={bookmark} onChange={onChange} onMove={() => setMoving(true)} className="-mx-2.5 mt-1.5 -mb-2" />
        {move}
      </article>
    );
  }

  const text = readableText(bookmark.content, bookmark.urls);
  const link = bookmark.urls?.find(
    (u) => (u.title || u.image) && !/^https?:\/\/(x|twitter)\.com\/\w+\/status\//.test(u.expanded_url)
  );
  const hasMedia = (bookmark.media_urls ?? []).some((m) => m.url);
  const hasCover = hasMedia || !!link?.image;
  const lines = text.split('\n').length;
  const isLong = hasCover ? text.length > 180 || lines > 4 : text.length > 420 || lines > 9;

  return (
    <article className="group/card flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border/80 bg-card transition-[border-color,box-shadow] duration-200 hover:border-foreground/20 hover:shadow-[0_10px_30px_-18px_oklch(0.35_0.06_280/0.45)]">
      <Cover bookmark={bookmark} linkImage={hasMedia ? undefined : link?.image} linkHref={link?.expanded_url} />

      <div className="flex min-w-0 flex-1 flex-col px-4 pt-4 pb-1.5">
        <CardHeader bookmark={bookmark} topicName={topicName} avatarSize={32} />

        {text && (
          <p
            className={cn(
              'mt-3 whitespace-pre-line break-words text-[15px] leading-relaxed',
              !expanded && (hasCover ? 'line-clamp-4' : 'line-clamp-9')
            )}
          >
            {expanded ? text : text.replace(/\n{2,}/g, '\n')}
          </p>
        )}
        {isLong && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="-ml-1 mt-0.5 inline-flex h-9 items-center self-start px-1 text-sm font-medium text-brand"
          >
            {expanded ? 'Show less' : 'Show more'}
          </button>
        )}

        {link && !hasMedia && (
          <a
            href={link.expanded_url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-3 block rounded-lg border border-border/70 px-3 py-2 transition-colors hover:bg-accent/50"
          >
            <span className="block text-xs text-muted-foreground">{domain(link.expanded_url)}</span>
            {link.title && <span className="mt-0.5 line-clamp-1 block text-sm font-medium leading-snug">{link.title}</span>}
          </a>
        )}

        <CardActions bookmark={bookmark} onChange={onChange} onMove={() => setMoving(true)} className="-mx-2.5 mt-1.5" />
      </div>
      {move}
    </article>
  );
}

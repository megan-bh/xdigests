'use client';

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
import type { Bookmark } from '@/types';
import { MoveToTopic } from './move-to-topic';
import { Avatar, displayName, PostBody, shortDate } from './post-body';
import type { BookmarkPatch } from './bookmark-actions';

export interface BookmarkCardProps {
  bookmark: Bookmark;
  /** Shown under the author when the list mixes topics (search, All, Starred). */
  topicName?: string | null;
  /** Applies a change; resolves to whether the server accepted it. */
  onChange: (patch: BookmarkPatch, topicName?: string | null) => Promise<boolean>;
}

const iconButton =
  'flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:size-9';

/**
 * One saved post in a Library list. Actions sit in the footer, under the
 * thumb: open on X, star, and a menu for read / move / archive.
 */
export function BookmarkCard({ bookmark, topicName, onChange }: BookmarkCardProps) {
  const [moving, setMoving] = useState(false);
  const when = shortDate(bookmark.tweet_created_at);
  const name = displayName(bookmark);

  return (
    <article className="border-b border-border/70 py-5 last:border-b-0">
      <header className="flex items-center gap-3">
        <Avatar bookmark={bookmark} />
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
                <span className="truncate">{topicName}</span>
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

      <PostBody bookmark={bookmark} clamp className="mt-3" textClassName="text-[15px] leading-relaxed" />

      <footer className="-mx-2.5 mt-1.5 -mb-2 flex items-center">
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
            <DropdownMenuItem className="py-2.5" onClick={() => setMoving(true)}>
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

      <MoveToTopic
        open={moving}
        onOpenChange={setMoving}
        currentTopicId={bookmark.user_category_id}
        onMove={(topicId, topicName) => onChange({ user_category_id: topicId }, topicName)}
      />
    </article>
  );
}

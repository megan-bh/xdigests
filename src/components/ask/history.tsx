'use client';

import { Loader2, Trash2 } from 'lucide-react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';

export interface ConversationSummary {
  id: string;
  title: string;
  updated_at: string;
}

/** "Just now", "5m ago", "3d ago", "Nov 2". */
export function formatWhen(iso: string, now = Date.now()): string {
  const mins = Math.floor((now - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * One past conversation. Open and delete are SIBLING buttons — a button inside
 * a button is invalid HTML (React warns, browsers re-parent it).
 */
export function ConversationRow({
  conversation,
  current,
  onOpen,
  onDelete,
}: {
  conversation: ConversationSummary;
  current: boolean;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <li className={cn('group relative', current && 'bg-brand-soft')}>
      <button
        type="button"
        onClick={() => onOpen(conversation.id)}
        aria-current={current ? 'true' : undefined}
        className="block min-h-14 w-full py-3 pl-4 pr-14 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="block truncate text-[15px] font-medium">{conversation.title}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{formatWhen(conversation.updated_at)}</span>
      </button>
      <button
        type="button"
        onClick={() => onDelete(conversation.id)}
        aria-label={`Delete conversation: ${conversation.title}`}
        className="absolute right-1.5 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
      >
        <Trash2 className="h-4 w-4" />
      </button>
    </li>
  );
}

/** Every past conversation, in a side sheet — history is kept, but out of the way. */
export function HistorySheet({
  open,
  onOpenChange,
  conversations,
  loading,
  currentId,
  onOpen,
  onDelete,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversations: ConversationSummary[];
  loading: boolean;
  currentId: string | null;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-sm">
        <SheetHeader className="border-b border-border/70 px-4 py-4">
          <SheetTitle className="text-base">Past conversations</SheetTitle>
          <SheetDescription className="sr-only">Open or delete a conversation you had before.</SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
          {loading && (
            <div className="flex justify-center py-8">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
          )}
          {!loading && conversations.length === 0 && (
            <p className="px-4 py-8 text-sm text-muted-foreground">Questions you ask will be kept here.</p>
          )}
          <ul className="divide-y divide-border/60">
            {conversations.map((c) => (
              <ConversationRow key={c.id} conversation={c} current={c.id === currentId} onOpen={onOpen} onDelete={onDelete} />
            ))}
          </ul>
        </div>
      </SheetContent>
    </Sheet>
  );
}

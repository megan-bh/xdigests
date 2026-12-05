'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/** Rename or delete a topic — tucked behind ⋯ on the topic page. */
export function TopicMenu({ id, name, isSubtopic }: { id: string; name: string; isSubtopic: boolean }) {
  const router = useRouter();
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);

  async function rename() {
    const next = value.trim();
    if (!next || next === name || busy) return setDialog(null);
    setBusy(true);
    const res = await fetch(`/api/categories/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: next }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const data = await res?.json().catch(() => null);
      toast.error(data?.error === 'Category already exists' ? 'You already have a topic with that name.' : 'Couldn’t rename it. Try again.');
      return;
    }
    setDialog(null);
    router.refresh();
  }

  async function remove() {
    setBusy(true);
    const res = await fetch(`/api/categories/${id}`, { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      toast.error('Couldn’t delete it. Try again.');
      return;
    }
    setDialog(null);
    toast(`Deleted “${name}”`);
    router.push('/bookmarks');
    router.refresh();
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Topic options"
            className="flex size-11 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <MoreHorizontal className="h-5 w-5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem className="py-2.5" onClick={() => { setValue(name); setDialog('rename'); }}>
            <Pencil className="mr-2.5 h-4 w-4" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem className="py-2.5 text-destructive focus:text-destructive" onClick={() => setDialog('delete')}>
            <Trash2 className="mr-2.5 h-4 w-4" />
            Delete topic
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={dialog === 'rename'} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename topic</DialogTitle>
            <DialogDescription className="sr-only">Give this topic a new name.</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void rename();
            }}
          >
            <input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              maxLength={60}
              className="h-11 w-full rounded-lg border border-border bg-background px-3 text-base outline-none focus:ring-2 focus:ring-ring/40"
            />
            <DialogFooter className="mt-4">
              <button type="submit" disabled={busy} className="inline-flex h-11 items-center justify-center gap-2 rounded-full bg-foreground px-5 text-sm font-medium text-background">
                {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                Save
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'delete'} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete “{name}”?</DialogTitle>
            <DialogDescription>
              {isSubtopic
                ? 'Its bookmarks stay in your Library.'
                : 'Its bookmarks stay in your Library and get sorted again. This topic won’t come back.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <button type="button" onClick={() => setDialog(null)} className="h-11 rounded-full border border-border px-5 text-sm font-medium">
              Keep it
            </button>
            <button
              type="button"
              onClick={() => void remove()}
              disabled={busy}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-full bg-destructive px-5 text-sm font-medium text-white"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              Delete
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

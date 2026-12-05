'use client';

import { useEffect, useState } from 'react';
import { Check, Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';

interface Topic {
  id: string;
  name: string;
}

/**
 * Topics for the picker. Fetched once per page load, the first time any
 * picker opens — not once per card on mount, which used to cost twenty
 * `/api/categories` calls for a twenty-row list.
 */
let topicsPromise: Promise<Topic[]> | null = null;
function loadTopics(): Promise<Topic[]> {
  if (!topicsPromise) {
    topicsPromise = fetch('/api/categories')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('topics'))))
      .then((d: { categories?: Topic[] }) => (d.categories ?? []).map((c) => ({ id: c.id, name: c.name })))
      .catch((err) => {
        topicsPromise = null;
        throw err;
      });
  }
  return topicsPromise;
}

type Load = { kind: 'loading' } | { kind: 'ready'; topics: Topic[] } | { kind: 'failed' };

/**
 * Re-file a bookmark: pick a topic, take it out of its topic, or start a new
 * one. `onMove` performs the PATCH and resolves to whether it stuck.
 */
export function MoveToTopic({
  open,
  onOpenChange,
  currentTopicId,
  onMove,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentTopicId: string | null;
  onMove: (topicId: string | null, topicName: string | null) => Promise<boolean>;
}) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [saving, setSaving] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    loadTopics()
      .then((topics) => alive && setLoad({ kind: 'ready', topics }))
      .catch(() => alive && setLoad({ kind: 'failed' }));
    return () => {
      alive = false;
    };
  }, [open]);

  async function choose(topicId: string | null, name: string | null) {
    if (saving) return;
    setSaving(topicId ?? 'none');
    const ok = await onMove(topicId, name);
    setSaving(null);
    if (ok) onOpenChange(false);
  }

  async function create() {
    const name = newName.trim();
    if (!name || creating) return;
    setCreating(true);
    try {
      const res = await fetch('/api/categories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.category?.id) throw new Error(data.error || 'create');
      topicsPromise = null;
      setNewName('');
      await choose(data.category.id, name);
    } catch {
      toast.error('Couldn’t create that topic. Try again.');
    } finally {
      setCreating(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="mx-auto max-h-[80dvh] max-w-lg rounded-t-2xl p-0">
        <SheetHeader className="px-5 pb-2 pt-5">
          <SheetTitle>Move to topic</SheetTitle>
          <SheetDescription className="sr-only">Choose the topic this bookmark belongs to.</SheetDescription>
        </SheetHeader>
        <div className="overflow-y-auto px-2 pb-[calc(1rem+env(safe-area-inset-bottom,0px))]">
          {load.kind === 'loading' && (
            <div className="flex h-24 items-center justify-center text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          )}
          {load.kind === 'failed' && (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              Couldn&apos;t load your topics. Close this and try again.
            </p>
          )}
          {load.kind === 'ready' && (
            <ul>
              {load.topics.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => void choose(t.id, t.name)}
                    disabled={!!saving}
                    className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-left text-[15px] hover:bg-accent disabled:opacity-60"
                  >
                    <span className="min-w-0 flex-1 truncate">{t.name}</span>
                    {saving === t.id ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      currentTopicId === t.id && <Check className="h-4 w-4 text-brand" />
                    )}
                  </button>
                </li>
              ))}
              {currentTopicId && (
                <li>
                  <button
                    type="button"
                    onClick={() => void choose(null, null)}
                    disabled={!!saving}
                    className="flex min-h-12 w-full items-center rounded-lg px-3 text-left text-[15px] text-muted-foreground hover:bg-accent"
                  >
                    Take out of its topic
                  </button>
                </li>
              )}
            </ul>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
            className="mx-1 mt-2 flex items-center gap-2 border-t border-border/70 px-2 pt-3"
          >
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="New topic"
              maxLength={60}
              className="h-11 min-w-0 flex-1 rounded-lg bg-muted px-3 text-base outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring/40"
            />
            <button
              type="submit"
              disabled={!newName.trim() || creating}
              className={cn(
                'flex h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-medium',
                newName.trim() ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground'
              )}
            >
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              Create
            </button>
          </form>
        </div>
      </SheetContent>
    </Sheet>
  );
}

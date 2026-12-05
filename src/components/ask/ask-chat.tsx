'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ArrowUpRight, CornerDownRight, History, Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { AskError, readAskResponse } from '@/lib/ask-stream';
import { cn } from '@/lib/utils';
import type { StudioCitation, StudioMessage } from '@/types';
import { Answer } from './answer';
import { SourceSheet } from './source-sheet';
import { ConversationRow, HistorySheet, type ConversationSummary } from './history';

/** Sent as the user turn of a "look through more" pass; shown as a quiet divider, not a question. */
export const CONTINUE_PROMPT = 'Continue analysis — find additional insights from remaining bookmarks';

/**
 * The open thread. `conversationId` and `messages` change together or not at
 * all, and `epoch` changes on every navigation (open a past conversation,
 * start a new one). Async work captures the epoch it started under and lands
 * only if that thread is still on screen — otherwise a late answer would be
 * appended to whatever thread is open now and send the next question to the
 * wrong conversation.
 */
interface ChatView {
  epoch: number;
  conversationId: string | null;
  messages: StudioMessage[];
}

/** The one question in flight (each one spends a question), bound to its thread. */
interface Pending {
  epoch: number;
  answerId: string;
  /** The first words have arrived. */
  writing: boolean;
}

interface Failure {
  epoch: number;
  message: string;
  upgrade: boolean;
  quota: boolean;
  question: string;
  opts?: ContinueOpts;
}

interface ContinueOpts {
  excludeBookmarkIds: string[];
  continuationOf: string;
}

/**
 * Ask: talk to your bookmarks. Starter questions come from the person's own
 * topics; answers stream in; every citation opens the post it cites. Past
 * conversations are kept one tap away, not on screen.
 */
export function AskChat({
  starters,
  libraryTotal,
  initialQuestion,
  initialConversationId,
}: {
  starters: string[];
  libraryTotal: number;
  initialQuestion?: string;
  initialConversationId?: string;
}) {
  const [view, setView] = useState<ChatView>({ epoch: 0, conversationId: null, messages: [] });
  const epochRef = useRef(0);
  // Bumped by every navigation intent, so an older load can't land on a newer one.
  const navRef = useRef(0);
  const inFlightRef = useRef(false);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [source, setSource] = useState<StudioCitation | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollToRef = useRef<string | null>(null);
  const bootRef = useRef(false);

  const busy = pending !== null;
  const pendingHere = pending !== null && pending.epoch === view.epoch;
  const failureHere = failure && failure.epoch === view.epoch ? failure : null;
  const isEmpty = view.messages.length === 0;

  async function refreshConversations() {
    try {
      const res = await fetch('/api/studio/conversations');
      if (!res.ok) return;
      const data = await res.json();
      setConversations(data.conversations || []);
    } catch {
      // History is secondary — a failed list just stays as it was.
    }
  }

  function openView(conversationId: string | null, messages: StudioMessage[]) {
    epochRef.current += 1;
    setView({ epoch: epochRef.current, conversationId, messages });
  }

  function updateView(epoch: number, update: (v: ChatView) => ChatView) {
    setView((v) => (v.epoch === epoch ? update(v) : v));
  }

  async function loadConversation(id: string) {
    const nav = ++navRef.current;
    setLoadingConversation(true);
    try {
      const res = await fetch(`/api/studio/conversations/${id}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'not_found');
      if (nav !== navRef.current) return;
      openView(data.conversation.id, data.conversation.messages || []);
      setHistoryOpen(false);
      window.scrollTo({ top: 0 });
    } catch {
      if (nav === navRef.current) toast.error('That conversation didn’t open. Try again.');
    } finally {
      if (nav === navRef.current) setLoadingConversation(false);
    }
  }

  function newConversation() {
    navRef.current += 1; // cancels a conversation load still in flight
    setLoadingConversation(false);
    openView(null, []);
    setInput('');
    setHistoryOpen(false);
    textareaRef.current?.focus();
  }

  async function deleteConversation(id: string) {
    try {
      const res = await fetch(`/api/studio/conversations/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('delete_failed');
      setConversations((list) => list.filter((c) => c.id !== id));
      if (view.conversationId === id) newConversation();
    } catch {
      toast.error('That conversation wasn’t deleted. Try again.');
    }
  }

  async function ask(text: string, opts?: ContinueOpts) {
    const question = text.trim();
    if (question.length < 2 || inFlightRef.current) return;
    inFlightRef.current = true;

    const epoch = epochRef.current;
    const isStillOpen = () => epochRef.current === epoch;
    const history = view.messages.map((m) => ({ role: m.role, content: m.content }));
    const conversationId = view.conversationId;
    const userMessage: StudioMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: opts ? CONTINUE_PROMPT : question,
      createdAt: new Date().toISOString(),
    };
    const answerId = crypto.randomUUID();

    if (!opts) setInput('');
    setFailure(null);
    scrollToRef.current = userMessage.id;
    updateView(epoch, (v) => ({ ...v, messages: [...v.messages, userMessage] }));
    setPending({ epoch, answerId, writing: false });

    // Streamed text is batched: re-rendering markdown on every token is wasted work.
    let streamed = '';
    let started = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const content = streamed;
      updateView(epoch, (v) => ({ ...v, messages: v.messages.map((m) => (m.id === answerId ? { ...m, content } : m)) }));
    };

    try {
      const res = await fetch('/api/studio/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          conversationId,
          conversationHistory: history,
          excludeBookmarkIds: opts?.excludeBookmarkIds,
          continuationOf: opts?.continuationOf,
          stream: true,
        }),
      });
      const result = await readAskResponse(res, (delta) => {
        streamed += delta;
        if (!started) {
          started = true;
          const first: StudioMessage = { id: answerId, role: 'assistant', content: streamed, createdAt: new Date().toISOString() };
          updateView(epoch, (v) => ({ ...v, messages: [...v.messages, first] }));
          setPending((p) => (p && p.answerId === answerId ? { ...p, writing: true } : p));
          return;
        }
        if (!timer) timer = setTimeout(flush, 40);
      });
      if (timer) clearTimeout(timer);

      const answer: StudioMessage = {
        id: answerId,
        role: 'assistant',
        content: result.answer || streamed,
        citations: result.citations,
        coverage: result.coverage,
        createdAt: new Date().toISOString(),
      };
      updateView(epoch, (v) => ({
        ...v,
        conversationId: result.conversationId ?? v.conversationId,
        messages: started ? v.messages.map((m) => (m.id === answerId ? answer : m)) : [...v.messages, answer],
      }));
      if (result.conversationId) void refreshConversations();

      if (!isStillOpen()) {
        // The reader moved on while this was answering. The server saved the
        // exchange to its own conversation — point there instead of dropping
        // it into the thread open now.
        const savedTo = result.conversationId;
        toast.success('Your answer is ready', {
          description: 'It was saved to its conversation.',
          ...(savedTo ? { action: { label: 'Open', onClick: () => void loadConversation(savedTo) } } : {}),
        });
      }
    } catch (err) {
      if (timer) clearTimeout(timer);
      const message =
        err instanceof AskError ? err.message : 'Couldn’t reach xDigests. Check your connection and try again.';
      const upgrade = err instanceof AskError && err.upgrade;
      const quota = err instanceof AskError && err.quota;
      updateView(epoch, (v) => ({
        ...v,
        messages: v.messages.filter((m) => m.id !== userMessage.id && m.id !== answerId),
      }));
      if (isStillOpen()) {
        if (!opts) setInput(question);
        setFailure({ epoch, message, upgrade, quota, question, opts });
      } else {
        toast.error(message);
      }
    } finally {
      inFlightRef.current = false;
      setPending(null);
    }
  }

  function goDeeper(index: number) {
    const msg = view.messages[index];
    if (!msg?.coverage) return;
    let original = '';
    for (let i = index - 1; i >= 0; i--) {
      const m = view.messages[i];
      if (m.role === 'user' && m.content !== CONTINUE_PROMPT) {
        original = m.content;
        break;
      }
    }
    if (!original) return;
    void ask(original, { excludeBookmarkIds: msg.coverage.analyzedBookmarkIds, continuationOf: original });
  }

  // First visit: load history; open ?c= or ask ?q= once.
  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = true;
    void refreshConversations();
    if (initialConversationId) void loadConversation(initialConversationId);
    else if (initialQuestion?.trim()) void ask(initialQuestion);
    // Mount-only by design: the ref guard makes it run once per page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the address on the open conversation, so reload and back return to it
  // (and a ?q= link isn't re-asked — and re-charged — on reload).
  useEffect(() => {
    const want = view.conversationId ? `/ask?c=${view.conversationId}` : '/ask';
    if (window.location.pathname + window.location.search !== want) {
      window.history.replaceState(window.history.state, '', want);
    }
  }, [view.conversationId]);

  // Bring a just-asked question to the top of the screen; the answer writes below it.
  useEffect(() => {
    const id = scrollToRef.current;
    if (!id) return;
    scrollToRef.current = null;
    document.getElementById(`m-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [view.messages]);

  useEffect(() => {
    const t = textareaRef.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, 160)}px`;
  }, [input]);

  const lastAssistant = view.messages.map((m) => m.role).lastIndexOf('assistant');

  if (libraryTotal === 0) {
    return (
      <Frame>
        <Header />
        <div className="py-12">
          <p className="text-lg font-medium">Nothing to ask about yet</p>
          <p className="mt-1 max-w-sm text-[15px] leading-relaxed text-muted-foreground">
            Once your bookmarks are in, ask them anything — answers come with the posts they’re drawn from.
          </p>
          <Link
            href="/bookmarks?auto_sync=true"
            className="mt-6 inline-flex h-12 items-center rounded-full bg-foreground px-6 text-[15px] font-medium text-background"
          >
            Import my bookmarks
          </Link>
        </div>
      </Frame>
    );
  }

  return (
    <Frame>
      <Header>
        {loadingConversation && <Loader2 className="mr-1 h-4 w-4 animate-spin text-muted-foreground" aria-label="Opening conversation" />}
        {conversations.length > 0 && (
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className="flex h-11 items-center gap-2 rounded-full px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <History className="h-[18px] w-[18px]" />
            History
          </button>
        )}
        {!isEmpty && (
          <button
            type="button"
            onClick={newConversation}
            className="flex h-11 items-center gap-2 rounded-full px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Plus className="h-[18px] w-[18px]" />
            New
          </button>
        )}
      </Header>

      {isEmpty && !pendingHere ? (
        <section className="flex-1 pb-8">
          <p className="mt-2 max-w-md text-[15px] leading-relaxed text-muted-foreground">
            Answers come from the {libraryTotal.toLocaleString('en-US')} {libraryTotal === 1 ? 'post' : 'posts'} you’ve saved, and
            show the posts they’re drawn from.
          </p>
          {failureHere && <FailureNote failure={failureHere} onRetry={() => void ask(failureHere.question, failureHere.opts)} />}
          <h2 className="mt-8 text-[13px] font-medium text-muted-foreground">Start with one of these</h2>
          <ul className="mt-2 divide-y divide-border/70 border-y border-border/70">
            {starters.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  onClick={() => void ask(s)}
                  disabled={busy}
                  className="group flex min-h-14 w-full items-center justify-between gap-4 py-3 text-left text-[15px] font-medium leading-snug transition-colors hover:text-brand disabled:opacity-60"
                >
                  {s}
                  <ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-brand" />
                </button>
              </li>
            ))}
          </ul>

          {conversations.length > 0 && (
            <>
              <div className="mt-10 flex items-center justify-between">
                <h2 className="text-[13px] font-medium text-muted-foreground">Recent conversations</h2>
                {conversations.length > 3 && (
                  <button type="button" onClick={() => setHistoryOpen(true)} className="h-11 text-sm font-medium text-brand">
                    See all {conversations.length}
                  </button>
                )}
              </div>
              <ul className="-mx-4 mt-1 divide-y divide-border/60">
                {conversations.slice(0, 3).map((c) => (
                  <ConversationRow
                    key={c.id}
                    conversation={c}
                    current={false}
                    onOpen={(id) => void loadConversation(id)}
                    onDelete={(id) => void deleteConversation(id)}
                  />
                ))}
              </ul>
            </>
          )}
        </section>
      ) : (
        <section className="flex-1 pb-8 pt-6" aria-live="polite" aria-busy={pendingHere}>
          {view.messages.map((m, i) =>
            m.role === 'user' ? (
              m.content === CONTINUE_PROMPT ? (
                <p
                  key={m.id}
                  id={`m-${m.id}`}
                  className="mt-8 flex scroll-mt-20 items-center gap-2 text-sm text-muted-foreground"
                >
                  <CornerDownRight className="h-4 w-4" />
                  Looking through more of your posts
                </p>
              ) : (
                <h2
                  key={m.id}
                  id={`m-${m.id}`}
                  className={cn(
                    'scroll-mt-20 text-lg font-semibold leading-snug tracking-tight md:text-xl',
                    i > 0 && 'mt-10 border-t border-border/70 pt-8'
                  )}
                >
                  {m.content}
                </h2>
              )
            ) : (
              <div key={m.id} className="mt-4">
                <Answer
                  message={m}
                  onOpenSource={setSource}
                  onGoDeeper={i === lastAssistant && !busy ? () => goDeeper(i) : undefined}
                  busy={busy}
                />
              </div>
            )
          )}
          {pendingHere && !pending?.writing && (
            <p className="mt-4 flex items-center gap-2 text-[15px] text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Searching your bookmarks…
            </p>
          )}
          {failureHere && <FailureNote failure={failureHere} onRetry={() => void ask(failureHere.question, failureHere.opts)} />}
        </section>
      )}

      <div className="sticky bottom-[var(--tabbar-h)] z-20 -mx-4 border-t border-border/60 bg-background px-4 pb-3 pt-3 md:-mx-6 md:border-t-0 md:px-6 md:pb-6">
        {busy && !pendingHere && (
          <p className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Finishing your question in another conversation…
          </p>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask(input);
          }}
          className="flex items-end gap-2 rounded-[1.375rem] border border-border bg-card p-1.5 pl-4 transition-colors focus-within:border-foreground/30"
        >
          <label htmlFor="ask-input" className="sr-only">
            Ask about your bookmarks
          </label>
          <textarea
            id="ask-input"
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask(input);
              }
            }}
            placeholder="Ask about your bookmarks"
            rows={1}
            enterKeyHint="send"
            maxLength={4000}
            className="max-h-40 min-h-11 flex-1 resize-none bg-transparent py-2.5 text-base leading-6 outline-none placeholder:text-muted-foreground"
          />
          <button
            type="submit"
            disabled={busy || input.trim().length < 2}
            aria-label="Ask"
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-brand text-brand-foreground transition-opacity disabled:bg-muted disabled:text-muted-foreground"
          >
            {pendingHere ? <Loader2 className="h-5 w-5 animate-spin" /> : <ArrowUp className="h-5 w-5" strokeWidth={2.25} />}
          </button>
        </form>
      </div>

      <SourceSheet citation={source} onClose={() => setSource(null)} />
      <HistorySheet
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        conversations={conversations}
        loading={loadingConversation}
        currentId={view.conversationId}
        onOpen={(id) => void loadConversation(id)}
        onDelete={(id) => void deleteConversation(id)}
      />
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-5rem-var(--tabbar-h))] max-w-[42rem] flex-col px-4 md:min-h-[calc(100dvh-6.5rem)] md:px-6">
      {children}
    </div>
  );
}

function Header({ children }: { children?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 pt-6 md:pt-10">
      <h1 className="text-[28px] font-semibold leading-tight tracking-tight">Ask</h1>
      <div className="-mr-3 flex items-center">{children}</div>
    </div>
  );
}

function FailureNote({ failure, onRetry }: { failure: Failure; onRetry: () => void }) {
  return (
    <div role="alert" className="mt-6 rounded-2xl border border-border bg-muted/50 px-4 py-3">
      <p className="text-[15px]">{failure.message}</p>
      <div className="mt-2 flex flex-wrap gap-x-4">
        {!failure.quota && (
          <button type="button" onClick={onRetry} className="h-11 text-sm font-medium text-brand">
            Try again
          </button>
        )}
        {failure.upgrade && (
          <Link href="/billing" className="flex h-11 items-center text-sm font-medium text-brand">
            See plans
          </Link>
        )}
      </div>
    </div>
  );
}

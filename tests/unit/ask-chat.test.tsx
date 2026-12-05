import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnchorHTMLAttributes } from 'react';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const { AskChat } = await import('@/components/ask/ask-chat');

/**
 * Ask's open thread (conversationId + messages) is one unit, and the question
 * in flight is bound to the thread it was asked in: an answer that lands after
 * the reader switched threads must not be appended to the other thread, nor
 * redirect the next question to the wrong conversation.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function ndjson(events: unknown[]): Response {
  const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  return new Response(text, { headers: { 'Content-Type': 'application/x-ndjson' } });
}

const threadA = {
  id: 'conv-a',
  messages: [
    { id: 'a1', role: 'user', content: 'Old question in A', createdAt: '2026-11-01T00:00:00Z' },
    { id: 'a2', role: 'assistant', content: 'Old answer in A', citations: [], createdAt: '2026-11-01T00:00:01Z' },
  ],
};

const citation = {
  index: 1,
  tweetId: 't1',
  bookmarkId: 'b1',
  author: '@researcher',
  content: 'The full text of the cited post.',
  tweetUrl: 'https://x.com/researcher/status/t1',
};

let askBodies: Array<Record<string, unknown>>;
let askReplies: Array<Response | Promise<Response>>;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  window.history.replaceState(null, '', '/ask');
  askBodies = [];
  askReplies = [];
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/api/studio/conversations') {
      return json({ conversations: [{ id: 'conv-a', title: 'Thread A', updated_at: '2026-11-01T00:00:01Z' }] });
    }
    if (url === '/api/studio/conversations/conv-a') return json({ conversation: threadA });
    if (url === '/api/studio/ask') {
      askBodies.push(JSON.parse(String(init?.body)));
      return askReplies.shift() ?? json({ error: 'no reply queued' }, 500);
    }
    return json({}, 404);
  });
});

function composer() {
  return screen.getByPlaceholderText('Ask about your bookmarks');
}

function askVia(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: 'Enter' });
}

describe('Ask threads', () => {
  it('keeps a late answer out of the thread the reader switched to', async () => {
    let release!: (r: Response) => void;
    askReplies.push(new Promise<Response>((resolve) => { release = resolve; }));
    askReplies.push(
      ndjson([
        { type: 'delta', text: 'Second ' },
        { type: 'delta', text: 'answer' },
        { type: 'done', answer: 'Second answer', citations: [], conversationId: 'conv-a' },
      ])
    );

    render(<AskChat starters={['What are the big ideas in my AI saves?']} libraryTotal={10} />);
    await screen.findByText('Thread A'); // recent conversations, on the empty screen

    askVia('First question');
    expect(await screen.findByText('Searching your bookmarks…')).toBeInTheDocument();

    // Switch to a past conversation while it is still answering.
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    fireEvent.click(await within(await screen.findByRole('dialog')).findByText('Thread A'));
    expect(await screen.findByText('Old question in A')).toBeInTheDocument();

    // The first answer lands — saved server-side to its own new conversation.
    await act(async () => {
      release(json({ answer: 'First answer', citations: [], conversationId: 'conv-new' }));
    });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Your answer is ready',
        expect.objectContaining({ action: expect.objectContaining({ label: 'Open' }) })
      )
    );
    expect(screen.queryByText('First answer')).not.toBeInTheDocument();
    expect(screen.queryByText('First question')).not.toBeInTheDocument();
    expect(await screen.findByText('Old answer in A')).toBeInTheDocument();

    // The next question in A goes to A, with A's history, streamed.
    askVia('Follow-up in A');
    expect(await screen.findByText('Second answer')).toBeInTheDocument();
    expect(askBodies[1]).toMatchObject({
      question: 'Follow-up in A',
      conversationId: 'conv-a',
      stream: true,
      conversationHistory: [
        { role: 'user', content: 'Old question in A' },
        { role: 'assistant', content: 'Old answer in A' },
      ],
    });
  });

  it('a starter question is asked as-is', async () => {
    askReplies.push(ndjson([{ type: 'done', answer: 'Here is what you saved.', citations: [], conversationId: 'c1' }]));
    render(<AskChat starters={['What are the big ideas in my AI saves?']} libraryTotal={10} />);
    fireEvent.click(screen.getByRole('button', { name: /What are the big ideas in my AI saves\?/ }));
    expect(await screen.findByText('Here is what you saved.')).toBeInTheDocument();
    expect(askBodies[0]).toMatchObject({ question: 'What are the big ideas in my AI saves?', conversationId: null });
  });

  it('asks a ?q= question once on arrival', async () => {
    askReplies.push(ndjson([{ type: 'done', answer: 'Answer to the nudge.', citations: [], conversationId: 'c9' }]));
    render(<AskChat starters={[]} libraryTotal={10} initialQuestion="What should I read first about AI?" />);
    expect(await screen.findByText('Answer to the nudge.')).toBeInTheDocument();
    expect(askBodies).toHaveLength(1);
    // The address moves to the saved conversation, so a reload doesn't re-ask.
    expect(window.location.search).toBe('?c=c9');
  });
});

describe('Ask citations', () => {
  it('an inline citation opens the cited post, with the way to the original', async () => {
    askReplies.push(
      ndjson([
        { type: 'delta', text: 'People agree on this [1].' },
        { type: 'done', answer: 'People agree on this [1].', citations: [citation], conversationId: 'c1' },
      ])
    );
    render(<AskChat starters={[]} libraryTotal={10} />);
    askVia('What do people agree on?');

    fireEvent.click(await screen.findByRole('button', { name: 'Open source 1' }));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText(citation.content)).toBeVisible();
    expect(within(sheet).getByRole('link', { name: /Open on X/ })).toHaveAttribute('href', citation.tweetUrl);
  });
});

describe('Ask failures', () => {
  it('a used-up allowance says so inline, offers plans, and gives the question back', async () => {
    askReplies.push(json({ error: 'You’ve used this month’s questions.', code: 'studio_quota', upgrade: true }, 429));
    render(<AskChat starters={[]} libraryTotal={10} />);
    askVia('Will this work?');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('You’ve used this month’s questions.');
    expect(within(alert).getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/billing');
    expect(within(alert).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(composer()).toHaveValue('Will this work?');
    expect(screen.queryByText('Will this work?', { selector: 'h2' })).not.toBeInTheDocument();
  });

  it('a stream that breaks offers Try again, which asks the same question', async () => {
    askReplies.push(ndjson([{ type: 'delta', text: 'Half an' }, { type: 'error', error: 'The answer stopped partway. Please try again.' }]));
    askReplies.push(ndjson([{ type: 'done', answer: 'A whole answer.', citations: [], conversationId: 'c1' }]));
    render(<AskChat starters={[]} libraryTotal={10} />);
    askVia('Tell me something');

    const alert = await screen.findByRole('alert');
    expect(screen.queryByText('Half an')).not.toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('A whole answer.')).toBeInTheDocument();
    expect(askBodies.map((b) => b.question)).toEqual(['Tell me something', 'Tell me something']);
  });
});

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('@/lib/actions/bookmarks', () => ({ loadLibraryPage: vi.fn() }));
const { LibrarySearch } = await import('@/components/library/library-search');

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const bookmark = {
  id: 'b1',
  user_id: 'u1',
  tweet_id: 't1',
  content: 'Agents that plan before they act',
  author_username: 'someone',
  author_name: 'Someone',
  author_profile_image: null,
  tweet_url: 'https://x.com/someone/status/t1',
  media_urls: [],
  urls: [],
  is_read: false,
  is_starred: false,
  is_archived: false,
  user_category_id: null,
  user_subcategory_id: null,
  tweet_created_at: '2026-11-01T00:00:00Z',
  bookmarked_at: '2026-11-02T00:00:00Z',
  summary: null,
};

function search(q: string) {
  const box = screen.getByRole('searchbox', { name: 'Search your bookmarks' });
  fireEvent.change(box, { target: { value: q } });
  fireEvent.submit(box.closest('form')!);
}

describe('Library search', () => {
  beforeEach(() => window.history.replaceState(null, '', '/bookmarks'));

  it('shows topics until a search runs', () => {
    render(<LibrarySearch topicNames={{}}><p>Topics list</p></LibrarySearch>);
    expect(screen.getByText('Topics list')).toBeInTheDocument();
  });

  it('a search that matches nothing says so — never "no bookmarks yet"', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ query: 'zebra', results: [], count: 0 }));
    render(<LibrarySearch topicNames={{}}><p>Topics list</p></LibrarySearch>);
    search('zebra');
    expect(await screen.findByText('Nothing you’ve saved matches “zebra”.')).toBeInTheDocument();
    expect(screen.queryByText(/no bookmarks yet/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Topics list')).not.toBeInTheDocument();
    expect(window.location.search).toBe('?q=zebra');
  });

  it('results replace the topics, and clearing brings them back', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ query: 'agents', results: [bookmark], count: 1 }));
    render(<LibrarySearch topicNames={{}}><p>Topics list</p></LibrarySearch>);
    search('agents');
    expect(await screen.findByText('1 match for “agents”')).toBeInTheDocument();
    expect(screen.getByText('Agents that plan before they act')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to topics' }));
    expect(screen.getByText('Topics list')).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('a failed search says it failed and can be retried', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({ error: 'Search is unavailable right now.' }, 500))
      .mockResolvedValueOnce(json({ query: 'agents', results: [bookmark], count: 1 }));
    render(<LibrarySearch topicNames={{}}><p>Topics list</p></LibrarySearch>);
    search('agents');
    expect(await screen.findByRole('alert')).toHaveTextContent('Search is unavailable right now.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('1 match for “agents”')).toBeInTheDocument();
  });

  it('a newer search wins over an older one that answers late', async () => {
    let releaseOld!: (r: Response) => void;
    vi.mocked(fetch)
      .mockImplementationOnce(() => new Promise<Response>((r) => { releaseOld = r; }))
      .mockResolvedValueOnce(json({ query: 'new', results: [], count: 0 }));
    render(<LibrarySearch topicNames={{}}><p>Topics list</p></LibrarySearch>);
    search('old');
    search('new');
    expect(await screen.findByText('Nothing you’ve saved matches “new”.')).toBeInTheDocument();
    releaseOld(json({ query: 'old', results: [bookmark], count: 1 }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Agents that plan before they act')).not.toBeInTheDocument();
  });
});

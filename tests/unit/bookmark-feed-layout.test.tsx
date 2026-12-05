import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseLayout, VIEW_COOKIE } from '@/lib/library-layout';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('@/lib/actions/bookmarks', () => ({ loadLibraryPage: vi.fn() }));
const { BookmarkFeed } = await import('@/components/library/bookmark-feed');

const bookmark = (n: number) => ({
  id: `b${n}`,
  user_id: 'u1',
  tweet_id: `t${n}`,
  content: `Post number ${n}`,
  author_username: `author${n}`,
  author_name: `Author ${n}`,
  author_avatar_url: null,
  tweet_url: `https://x.com/author${n}/status/t${n}`,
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
});

const rows = [0, 1, 2, 3, 4].map(bookmark) as never[];

/** Each card's position in the list, read from the `order` its wrapper carries. */
const orders = () => screen.getAllByRole('article').map((a) => Number((a.parentElement as HTMLElement).style.order));

describe('parseLayout', () => {
  it('is the card grid unless the cookie says list', () => {
    expect(parseLayout(undefined)).toBe('grid');
    expect(parseLayout('')).toBe('grid');
    expect(parseLayout('something-else')).toBe('grid');
    expect(parseLayout('grid')).toBe('grid');
    expect(parseLayout('list')).toBe('list');
  });
});

describe('BookmarkFeed layout', () => {
  beforeEach(() => {
    document.cookie = `${VIEW_COOKIE}=; path=/; max-age=0`;
  });

  it('deals the cards into two columns, left then right, and keeps each one’s place in the list', () => {
    render(<BookmarkFeed initial={rows} total={5} view={{ kind: 'all' }} slug="all" summary="5 bookmarks" />);

    // Document order is column by column: 0,2,4 then 1,3...
    expect(orders()).toEqual([0, 2, 4, 1, 3]);
    // ...and `order` is what puts them back in sequence when the columns collapse on a phone.
    expect([...orders()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    expect(screen.getByRole('button', { name: 'Cards' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('switches to the reading list, in list order, and remembers the choice', () => {
    render(<BookmarkFeed initial={rows} total={5} view={{ kind: 'all' }} slug="all" summary="5 bookmarks" />);

    fireEvent.click(screen.getByRole('button', { name: 'List' }));

    expect(screen.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('article').map((a) => a.textContent?.match(/Post number (\d)/)?.[1])).toEqual(['0', '1', '2', '3', '4']);
    expect(document.cookie).toContain(`${VIEW_COOKIE}=list`);
  });

  it('starts in the layout the server read from the cookie', () => {
    render(<BookmarkFeed initial={rows} total={5} view={{ kind: 'all' }} slug="all" summary="5 bookmarks" initialLayout="list" />);
    expect(screen.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows no layout switch where no summary is given (search results)', () => {
    render(<BookmarkFeed initial={rows} total={5} view={{ kind: 'search' }} />);
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(5);
  });
});

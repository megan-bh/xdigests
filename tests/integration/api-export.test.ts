import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Mock Supabase client
const mockSupabaseClient = {
  auth: {
    getUser: vi.fn(),
  },
  from: vi.fn(),
};

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => Promise.resolve(mockSupabaseClient)),
}));

describe('Export API', () => {
  const mockUser = { id: 'user-123' };
  const mockBookmarks = [
    {
      id: 'bm-1',
      tweet_id: 'tweet-1',
      author_username: 'testuser',
      author_name: 'Test User',
      content: 'Hello world!',
      tweet_url: 'https://x.com/testuser/status/tweet-1',
      tweet_created_at: '2024-01-15T10:00:00Z',
      imported_at: '2024-01-16T10:00:00Z',
      likes_count: 100,
      retweets_count: 50,
      replies_count: 10,
      category: 'Tech',
      // Export names the FILING (categories table), not the AI text above.
      user_category_id: 'cat-tech',
      tags: ['javascript', 'webdev'],
      is_starred: true,
      is_read: false,
      user_notes: 'Important tweet',
    },
    {
      id: 'bm-2',
      tweet_id: 'tweet-2',
      author_username: 'anotheruser',
      author_name: 'Another User',
      content: 'Second tweet with, commas and "quotes"',
      tweet_url: 'https://x.com/anotheruser/status/tweet-2',
      tweet_created_at: '2024-01-14T10:00:00Z',
      imported_at: '2024-01-16T10:00:00Z',
      likes_count: 50,
      retweets_count: 25,
      replies_count: 5,
      category: null,
      tags: null,
      is_starred: false,
      is_read: true,
      user_notes: null,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mockSupabaseClient.auth.getUser.mockResolvedValue({
      data: { user: mockUser },
      error: null,
    });

    const fromMock = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              in: vi.fn().mockResolvedValue({
                data: mockBookmarks,
                error: null,
              }),
            }),
          }),
        }),
      }),
    });
    // Fluent chain for the paged query (order, order, range); `categories`
    // answers the filed-name lookup.
    const bookmarksChain = () => {
      let rows: unknown[] = mockBookmarks;
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        in: () => q,
        order: () => q,
        range: (from: number, to: number) => {
          rows = mockBookmarks.slice(from, to + 1);
          return q;
        },
        then: (res: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(res),
      };
      return q;
    };
    const categoriesChain = {
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ data: [{ id: 'cat-tech', name: 'Tech' }], error: null }),
      }),
    };
    fromMock.mockImplementation((table: string) => (table === 'categories' ? categoriesChain : bookmarksChain()));
    mockSupabaseClient.from = fromMock;
  });

  describe('GET /api/export', () => {
    it('should return 401 for unauthenticated requests', async () => {
      mockSupabaseClient.auth.getUser.mockResolvedValue({
        data: { user: null },
        error: { message: 'Not authenticated' },
      });

      const { GET } = await import('@/app/api/export/route');
      const request = new NextRequest('http://localhost/api/export?format=json');
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe('Unauthorized');
    });

    it('should export as JSON by default', async () => {
      const { GET } = await import('@/app/api/export/route');
      const request = new NextRequest('http://localhost/api/export');
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/json');
      expect(response.headers.get('Content-Disposition')).toContain('bookmarks-');
      expect(response.headers.get('Content-Disposition')).toContain('.json');
    });

    it('should export as CSV when format=csv', async () => {
      const { GET } = await import('@/app/api/export/route');
      const request = new NextRequest('http://localhost/api/export?format=csv');
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/csv');
      
      const text = await response.text();
      // Check headers are present
      expect(text).toContain('Tweet ID');
      expect(text).toContain('Author');
      expect(text).toContain('Content');
    });

    it('should export as Markdown when format=markdown', async () => {
      const { GET } = await import('@/app/api/export/route');
      const request = new NextRequest('http://localhost/api/export?format=markdown');
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/markdown');
      
      const text = await response.text();
      expect(text).toContain('# xDigests Export');
      expect(text).toContain('## Tech'); // Category header
      expect(text).toContain('## Uncategorized'); // For bookmark without category
    });

    it('should reject invalid format', async () => {
      const { GET } = await import('@/app/api/export/route');
      const request = new NextRequest('http://localhost/api/export?format=invalid');
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Invalid format');
    });
  });
});

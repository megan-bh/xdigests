import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Mock Supabase client
const mockSupabaseClient = {
  auth: {
    getUser: vi.fn(),
  },
  from: vi.fn(() => ({
    select: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    delete: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    single: vi.fn(),
    order: vi.fn().mockReturnThis(),
  })),
};

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => Promise.resolve(mockSupabaseClient)),
}));

describe('Categories API', () => {
  const mockUser = { id: 'user-123', email: 'test@example.com' };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSupabaseClient.auth.getUser.mockResolvedValue({
      data: { user: mockUser },
      error: null,
    });
  });

  describe('GET /api/categories', () => {
    it('should return 401 for unauthenticated requests', async () => {
      mockSupabaseClient.auth.getUser.mockResolvedValue({
        data: { user: null },
        error: { message: 'Not authenticated' },
      });

      const { GET } = await import('@/app/api/categories/route');
      const response = await GET();
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe('Unauthorized');
    });

    it('should return categories for authenticated user', async () => {
      // Counts arrive under two aliased FK embeds since categories gained
      // subcategories: root_bookmarks (user_category_id) and sub_bookmarks
      // (user_subcategory_id). Roots read the former, children the latter.
      const mockCategories = [
        {
          id: 'cat-1',
          name: 'Tech',
          color: '#3b82f6',
          parent_id: null,
          root_bookmarks: [{ count: 5 }],
          sub_bookmarks: [{ count: 0 }],
        },
        {
          id: 'cat-2',
          name: 'Business',
          color: '#22c55e',
          parent_id: null,
          root_bookmarks: [{ count: 3 }],
          sub_bookmarks: [{ count: 0 }],
        },
      ];

      const fromMock = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            order: vi.fn().mockResolvedValue({
              data: mockCategories,
              error: null,
            }),
          }),
        }),
      });
      mockSupabaseClient.from = fromMock;

      const { GET } = await import('@/app/api/categories/route');
      const response = await GET();
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.categories).toHaveLength(2);
      expect(data.categories[0].bookmark_count).toBe(5);
    });
  });

  describe('POST /api/categories', () => {
    it('should create a new category', async () => {
      const newCategory = {
        id: 'cat-new',
        name: 'New Category',
        color: '#ef4444',
      };

      const fromMock = vi.fn().mockReturnValue({
        insert: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: newCategory,
              error: null,
            }),
          }),
        }),
      });
      mockSupabaseClient.from = fromMock;

      const { POST } = await import('@/app/api/categories/route');
      const request = new NextRequest('http://localhost/api/categories', {
        method: 'POST',
        body: JSON.stringify({ name: 'New Category', color: '#ef4444' }),
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(201);
      expect(data.category.name).toBe('New Category');
    });

    it('should reject empty name', async () => {
      const { POST } = await import('@/app/api/categories/route');
      const request = new NextRequest('http://localhost/api/categories', {
        method: 'POST',
        body: JSON.stringify({ name: '', color: '#ef4444' }),
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Name is required');
    });

    it('should handle duplicate category name', async () => {
      const fromMock = vi.fn().mockReturnValue({
        insert: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: null,
              error: { code: '23505', message: 'Duplicate key' },
            }),
          }),
        }),
      });
      mockSupabaseClient.from = fromMock;

      const { POST } = await import('@/app/api/categories/route');
      const request = new NextRequest('http://localhost/api/categories', {
        method: 'POST',
        body: JSON.stringify({ name: 'Existing', color: '#ef4444' }),
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(409);
      expect(data.error).toBe('Category already exists');
    });
  });
});

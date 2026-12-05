import { describe, it, expect } from 'vitest';
import type { XBookmarksResponse, XTweet, XUser, XMedia } from '@/types';

// Test the bookmark transformation logic
// (Extracted from sync route for testability)

interface BookmarkInsert {
  user_id: string;
  tweet_id: string;
  author_id: string;
  author_username: string;
  author_name: string | null;
  content: string;
  tweet_url: string;
  likes_count: number;
  retweets_count: number;
  has_media: boolean;
}

function transformBookmarksResponse(
  response: XBookmarksResponse,
  userId: string
): BookmarkInsert[] {
  if (!response.data) return [];

  const usersMap = new Map<string, XUser>();
  const mediaMap = new Map<string, XMedia>();

  response.includes?.users?.forEach((user) => {
    usersMap.set(user.id, user);
  });

  response.includes?.media?.forEach((media) => {
    mediaMap.set(media.media_key, media);
  });

  return response.data.map((tweet: XTweet) => {
    const author = usersMap.get(tweet.author_id);
    const mediaKeys = tweet.attachments?.media_keys || [];
    const hasMedia = mediaKeys.some((key) => mediaMap.has(key));

    return {
      user_id: userId,
      tweet_id: tweet.id,
      author_id: tweet.author_id,
      author_username: author?.username || 'unknown',
      author_name: author?.name || null,
      content: tweet.text,
      tweet_url: `https://x.com/${author?.username || 'x'}/status/${tweet.id}`,
      likes_count: tweet.public_metrics?.like_count || 0,
      retweets_count: tweet.public_metrics?.retweet_count || 0,
      has_media: hasMedia,
    };
  });
}

describe('Bookmark Transformations', () => {
  const userId = 'user-123';

  describe('transformBookmarksResponse', () => {
    it('should handle empty response', () => {
      const response: XBookmarksResponse = {};
      const result = transformBookmarksResponse(response, userId);
      
      expect(result).toEqual([]);
    });

    it('should handle response with no data', () => {
      const response: XBookmarksResponse = { data: undefined };
      const result = transformBookmarksResponse(response, userId);
      
      expect(result).toEqual([]);
    });

    it('should transform a single tweet', () => {
      const response: XBookmarksResponse = {
        data: [
          {
            id: 'tweet-1',
            text: 'Hello world!',
            author_id: 'author-1',
            public_metrics: {
              like_count: 100,
              retweet_count: 50,
              reply_count: 10,
              quote_count: 5,
            },
          },
        ],
        includes: {
          users: [
            {
              id: 'author-1',
              username: 'testuser',
              name: 'Test User',
            },
          ],
        },
      };

      const result = transformBookmarksResponse(response, userId);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        user_id: userId,
        tweet_id: 'tweet-1',
        author_id: 'author-1',
        author_username: 'testuser',
        author_name: 'Test User',
        content: 'Hello world!',
        likes_count: 100,
        retweets_count: 50,
        has_media: false,
      });
      expect(result[0].tweet_url).toContain('testuser');
      expect(result[0].tweet_url).toContain('tweet-1');
    });

    it('should handle missing author gracefully', () => {
      const response: XBookmarksResponse = {
        data: [
          {
            id: 'tweet-1',
            text: 'No author!',
            author_id: 'unknown-author',
          },
        ],
        includes: {
          users: [], // No matching user
        },
      };

      const result = transformBookmarksResponse(response, userId);

      expect(result).toHaveLength(1);
      expect(result[0].author_username).toBe('unknown');
      expect(result[0].author_name).toBeNull();
    });

    it('should handle missing metrics', () => {
      const response: XBookmarksResponse = {
        data: [
          {
            id: 'tweet-1',
            text: 'No metrics',
            author_id: 'author-1',
            // No public_metrics
          },
        ],
      };

      const result = transformBookmarksResponse(response, userId);

      expect(result[0].likes_count).toBe(0);
      expect(result[0].retweets_count).toBe(0);
    });

    it('should detect media attachments', () => {
      const response: XBookmarksResponse = {
        data: [
          {
            id: 'tweet-1',
            text: 'Tweet with image',
            author_id: 'author-1',
            attachments: {
              media_keys: ['media-1'],
            },
          },
        ],
        includes: {
          users: [{ id: 'author-1', username: 'user', name: 'User' }],
          media: [
            {
              media_key: 'media-1',
              type: 'photo',
              url: 'https://example.com/image.jpg',
            },
          ],
        },
      };

      const result = transformBookmarksResponse(response, userId);

      expect(result[0].has_media).toBe(true);
    });

    it('should transform multiple tweets', () => {
      const response: XBookmarksResponse = {
        data: [
          { id: 'tweet-1', text: 'First', author_id: 'author-1' },
          { id: 'tweet-2', text: 'Second', author_id: 'author-2' },
          { id: 'tweet-3', text: 'Third', author_id: 'author-1' },
        ],
        includes: {
          users: [
            { id: 'author-1', username: 'user1', name: 'User One' },
            { id: 'author-2', username: 'user2', name: 'User Two' },
          ],
        },
      };

      const result = transformBookmarksResponse(response, userId);

      expect(result).toHaveLength(3);
      expect(result[0].author_username).toBe('user1');
      expect(result[1].author_username).toBe('user2');
      expect(result[2].author_username).toBe('user1');
    });
  });
});

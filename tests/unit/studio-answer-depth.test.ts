import { beforeEach, describe, expect, it, vi } from 'vitest';

const chat = vi.hoisted(() => vi.fn());

vi.mock('@/lib/ai/client', () => ({ chat }));

import { generateStudioAnswer } from '@/lib/ai/studio';

const bookmarks = Array.from({ length: 4 }, (_, index) => ({
  id: `bookmark-${index + 1}`,
  tweet_id: `tweet-${index + 1}`,
  content: `Specific source material for bookmark ${index + 1}.`,
  author_username: `author${index + 1}`,
  tweet_url: `https://x.com/author${index + 1}/status/tweet-${index + 1}`,
}));

describe('Studio answer depth', () => {
  beforeEach(() => {
    chat.mockReset();
    chat.mockResolvedValue({
      choices: [{ message: { content: 'A grounded answer [1].' } }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
  });

  it('requests a fuller brief without turning it into an in-depth answer', async () => {
    await generateStudioAnswer('What matters?', bookmarks, undefined, undefined, 'brief');

    const request = chat.mock.calls[0][0];
    const userPrompt = request.messages.at(-1).content as string;

    expect(request.effort).toBe('low');
    expect(request.verbosity).toBe('medium');
    expect(userPrompt).toContain('usually 220-300 words');
    expect(userPrompt).toContain('Develop the 2-4 strongest insights');
    expect(userPrompt).toContain('Cite the 3-6 strongest bookmarks');
  });

  it('keeps high verbosity for in-depth answers', async () => {
    await generateStudioAnswer('What matters?', bookmarks, undefined, undefined, 'deep');

    const request = chat.mock.calls[0][0];

    expect(request.effort).toBe('medium');
    expect(request.verbosity).toBe('high');
  });
});

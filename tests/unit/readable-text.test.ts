import { describe, expect, it } from 'vitest';
import { readableText } from '@/lib/text-utils';

describe('readableText', () => {
  it('drops trailing links to a quoted post and to the post’s own photo', () => {
    const text = readableText('Never stop talking about your projects! https://t.co/AAA https://t.co/BBB', [
      { url: 'https://t.co/AAA', display_url: 'pic.x.com/AAA', expanded_url: 'https://x.com/someone/status/1/photo/1' },
      { url: 'https://t.co/BBB', display_url: 'x.com/someone/statu…', expanded_url: 'https://twitter.com/someone/status/2' },
    ]);
    expect(text).toBe('Never stop talking about your projects!');
  });

  it('keeps an article link, shown by its address', () => {
    const text = readableText('Worth reading https://t.co/CCC', [
      { url: 'https://t.co/CCC', display_url: 'example.com/essay', expanded_url: 'https://example.com/essay' },
    ]);
    expect(text).toContain('example.com/essay');
  });

  it('keeps a post link in the middle of the text', () => {
    const text = readableText('See https://t.co/DDD for the thread, it is good', [
      { url: 'https://t.co/DDD', display_url: 'x.com/a/status/3', expanded_url: 'https://x.com/a/status/3' },
    ]);
    expect(text).toContain('for the thread');
    expect(text).toContain('x.com/a/status/3');
  });
});

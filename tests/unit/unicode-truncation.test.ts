import { describe, expect, it } from 'vitest';
import { buildClassifierText } from '@/lib/ai/categorize';
import { MAX_CONTENT_LENGTH, truncateContent } from '@/lib/text-utils';

describe('Unicode-safe AI prompt truncation', () => {
  it('does not split an emoji at the bookmark-content boundary', () => {
    const content = `${'a'.repeat(MAX_CONTENT_LENGTH - 1)}😀tail`;

    const truncated = truncateContent(content);

    expect(truncated.isWellFormed()).toBe(true);
    expect(truncated).toBe(`${'a'.repeat(MAX_CONTENT_LENGTH - 1)}…`);
  });

  it('keeps link metadata well-formed at its shorter boundaries', () => {
    const text = buildClassifierText({
      id: 'bookmark-1',
      content: 'A bookmark with a link card',
      author_username: 'tester',
      urls: [{
        title: `${'t'.repeat(119)}😀tail`,
        description: `${'d'.repeat(139)}😀tail`,
      }],
    });

    expect(text.isWellFormed()).toBe(true);
  });
});

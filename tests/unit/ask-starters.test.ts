import { describe, expect, it } from 'vitest';
import { buildStarters } from '@/lib/ask-starters';

describe('Ask starter questions', () => {
  it('are built from the biggest topics and a much-mentioned tool', () => {
    const starters = buildStarters(
      [
        { name: 'Design', count: 12 },
        { name: 'AI Agents', count: 40 },
        { name: 'Startups', count: 25 },
        { name: 'Empty', count: 0 },
      ],
      [
        { name: 'Figma', type: 'tool', mention_count: 1 },
        { name: 'Cursor', type: 'tool', mention_count: 6 },
      ]
    );
    expect(starters).toEqual([
      'What are the big ideas in my AI Agents saves?',
      'What do my bookmarks say about Cursor?',
      'Where do people disagree about Startups?',
      'What’s worth trying from my Design saves?',
    ]);
  });

  it('never mention an empty topic or a tool seen only once', () => {
    const starters = buildStarters([{ name: 'Empty', count: 0 }], [{ name: 'Figma', type: 'tool', mention_count: 1 }]);
    expect(starters.join(' ')).not.toMatch(/Empty|Figma/);
  });

  it('fall back to general questions for a library with no topics yet', () => {
    const starters = buildStarters([]);
    expect(starters).toHaveLength(3);
    expect(starters[0]).toBe('What are the most useful ideas I’ve saved?');
  });

  it('fill up to the limit with one topic', () => {
    const starters = buildStarters([{ name: 'Health', count: 3 }], [], 3);
    expect(starters).toEqual([
      'What are the big ideas in my Health saves?',
      'What should I read first about Health?',
      'What are the most useful ideas I’ve saved?',
    ]);
  });
});

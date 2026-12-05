import { describe, it, expect } from 'vitest';
import { normalizeEntities, resolveCategory, buildClassifierText, ENTITY_TYPES } from '@/lib/ai/categorize';

/**
 * Entity extraction only pays off if names collapse. If "Claude Code",
 * "claude code" and "Claude Code." land as three rows, the entity table
 * fragments and "top tools" becomes noise instead of an answer — the exact
 * failure mode documented for knowledge-graph pipelines.
 *
 * The database enforces the final dedup via UNIQUE(user_id, normalized_name);
 * this layer is what makes that constraint actually collapse variants.
 */

describe('normalizeEntities', () => {
  it('keeps well-formed entities as-is', () => {
    expect(
      normalizeEntities([
        { name: 'Claude Code', type: 'tool' },
        { name: 'Linus Torvalds', type: 'person' },
      ])
    ).toEqual([
      { name: 'Claude Code', type: 'tool' },
      { name: 'Linus Torvalds', type: 'person' },
    ]);
  });

  it('strips trailing punctuation that would fragment the entity table', () => {
    expect(normalizeEntities([{ name: 'PostgreSQL.', type: 'tool' }])[0].name).toBe('PostgreSQL');
    expect(normalizeEntities([{ name: 'Rust,', type: 'tool' }])[0].name).toBe('Rust');
    expect(normalizeEntities([{ name: 'LangChain!', type: 'tool' }])[0].name).toBe('LangChain');
  });

  it('strips surrounding quotes, including smart quotes', () => {
    expect(normalizeEntities([{ name: '"Claude Code"', type: 'tool' }])[0].name).toBe('Claude Code');
    expect(normalizeEntities([{ name: '“Rust”', type: 'tool' }])[0].name).toBe('Rust');
  });

  it('trims whitespace', () => {
    expect(normalizeEntities([{ name: '  Deno  ', type: 'tool' }])[0].name).toBe('Deno');
  });

  it('dedupes case-insensitively within one bookmark, keeping the first spelling', () => {
    const result = normalizeEntities([
      { name: 'Claude Code', type: 'tool' },
      { name: 'claude code', type: 'tool' },
      { name: 'CLAUDE CODE', type: 'tool' },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('Claude Code');
  });

  it('caps at 5 entities — beyond that the model is listing, not identifying', () => {
    const result = normalizeEntities(
      Array.from({ length: 12 }, (_, i) => ({ name: `Tool${i}`, type: 'tool' }))
    );
    expect(result).toHaveLength(5);
  });

  it('rejects names long enough to be a sentence fragment', () => {
    expect(normalizeEntities([{ name: 'x'.repeat(65), type: 'tool' }])).toEqual([]);
    expect(normalizeEntities([{ name: 'x'.repeat(64), type: 'tool' }])).toHaveLength(1);
  });

  it('falls back to concept for an unknown type rather than dropping the entity', () => {
    expect(normalizeEntities([{ name: 'Thing', type: 'wildly-invalid' }])[0].type).toBe('concept');
    expect(normalizeEntities([{ name: 'Thing' }])[0].type).toBe('concept');
  });

  it('accepts every type the database CHECK allows', () => {
    for (const type of ENTITY_TYPES) {
      expect(normalizeEntities([{ name: 'X', type }])[0].type).toBe(type);
    }
  });

  it('survives malformed model output without throwing', () => {
    expect(normalizeEntities(null)).toEqual([]);
    expect(normalizeEntities(undefined)).toEqual([]);
    expect(normalizeEntities('not an array')).toEqual([]);
    expect(normalizeEntities([null, undefined, 42, 'str'])).toEqual([]);
    expect(normalizeEntities([{ type: 'tool' }])).toEqual([]);
    expect(normalizeEntities([{ name: 123, type: 'tool' }])).toEqual([]);
  });

  it('drops names that are empty once punctuation is stripped', () => {
    expect(normalizeEntities([{ name: '...', type: 'tool' }])).toEqual([]);
    expect(normalizeEntities([{ name: '   ', type: 'tool' }])).toEqual([]);
  });

  it('keeps distinct entities distinct', () => {
    const result = normalizeEntities([
      { name: 'React', type: 'tool' },
      { name: 'React Native', type: 'tool' },
    ]);
    expect(result.map((e) => e.name)).toEqual(['React', 'React Native']);
  });
});

describe('resolveCategory', () => {
  it('passes canonical categories through', () => {
    expect(resolveCategory('AI & Machine Learning')).toBe('AI & Machine Learning');
    expect(resolveCategory('Other')).toBe('Other');
  });

  it('recovers near-misses that used to fall into Other', () => {
    expect(resolveCategory('Tech and Programming')).toBe('Tech & Programming');
    expect(resolveCategory('tech & programming')).toBe('Tech & Programming');
    expect(resolveCategory(' AI & Machine Learning. ')).toBe('AI & Machine Learning');
    expect(resolveCategory('Tutorials & How To')).toBe('Tutorials & How-To');
  });

  it('falls back to Other for genuinely unknown or invalid input', () => {
    expect(resolveCategory('Cooking')).toBe('Other');
    expect(resolveCategory(undefined)).toBe('Other');
    expect(resolveCategory(42)).toBe('Other');
  });
});

describe('buildClassifierText', () => {
  it('strips bare t.co links and appends link-card titles', () => {
    const text = buildClassifierText({
      id: '1',
      author_username: 'a',
      content: 'must read https://t.co/abc123',
      urls: [{ title: 'Postgres at scale', description: 'Sharding lessons', expanded_url: 'https://x.test' }],
    });
    expect(text).not.toContain('t.co');
    expect(text).toContain('must read');
    expect(text).toContain('[link: "Postgres at scale" — Sharding lessons]');
  });

  it('marks link-only tweets instead of sending empty text', () => {
    const text = buildClassifierText({ id: '1', author_username: 'a', content: 'https://t.co/x' });
    expect(text).toContain('(no text)');
  });

  it('falls back to the readable URL when a link has no title', () => {
    const text = buildClassifierText({
      id: '1',
      author_username: 'a',
      content: 'https://t.co/x',
      urls: [{ expanded_url: 'https://github.com/anthropics/claude-code', display_url: 'github.com/anthropics…' }],
    });
    expect(text).toContain('[link: github.com/anthropics/claude-code]');
  });

  it('adds a media hint', () => {
    const text = buildClassifierText({
      id: '1', author_username: 'a', content: 'look', has_media: true, media_type: 'video',
    });
    expect(text).toContain('[video attached]');
  });
});

import { describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';

/**
 * Settings' "Categorized" stat counted `category NOT NULL` (the AI text),
 * while the Uncategorized view lists `user_category_id IS NULL` (the filing).
 * A bookmark whose category was deleted or removed counted as categorized AND
 * showed as Uncategorized. Filing is the one definition.
 */

type Row = Record<string, unknown>;
const rows: Row[] = [
  { id: 'filed', category: 'Tech & Programming', user_category_id: 'cat-1' },
  { id: 'unfiled-with-stale-ai-text', category: 'Memes & Humor', user_category_id: null },
  { id: 'pending', category: null, user_category_id: null },
];

function bookmarksQuery() {
  const preds: Array<(r: Row) => boolean> = [];
  const q: Record<string, unknown> = {
    select: () => q,
    eq: () => q,
    is: (col: string, v: unknown) => { preds.push((r) => r[col] === v); return q; },
    not: (col: string, op: string, v: unknown) => {
      if (op === 'is' && v === null) preds.push((r) => r[col] != null);
      return q;
    },
    then: (res: (v: unknown) => unknown) =>
      Promise.resolve({ count: rows.filter((r) => preds.every((p) => p(r))).length, error: null }).then(res),
  };
  return q;
}

function otherQuery() {
  const q: Record<string, unknown> = {
    select: () => q, eq: () => q, is: () => q, not: () => q, order: () => q, limit: () => q,
    single: async () => ({ data: null, error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
  };
  return q;
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: (table: string) => (table === 'bookmarks' ? bookmarksQuery() : otherQuery()),
  })),
}));
vi.mock('@/components/settings/delete-account-button', () => ({ DeleteAccountButton: () => null }));
vi.mock('@/components/settings/extension-keys-card', () => ({ ExtensionKeysCard: () => null }));
vi.mock('@/components/settings/deep-import-card', () => ({ DeepImportCard: () => null }));
vi.mock('@/components/settings/subscription-card', () => ({ SubscriptionCard: () => null }));

import SettingsPage from '@/app/(settings)/settings/page';

function isElement(n: unknown): n is ReactElement<{ children?: ReactNode }> {
  return typeof n === 'object' && n !== null && 'props' in n;
}
function walk(node: ReactNode, visit: (el: ReactElement<{ children?: ReactNode }>) => void): void {
  if (Array.isArray(node)) return node.forEach((n) => walk(n, visit));
  if (!isElement(node)) return;
  visit(node);
  walk(node.props.children, visit);
}

/** The value shown in the stat tile labelled `label`. */
function statValue(tree: ReactNode, label: string): unknown {
  let value: unknown;
  walk(tree, (el) => {
    const kids = ([] as ReactNode[]).concat(el.props.children ?? []);
    if (kids.some((k) => isElement(k) && k.props.children === label)) {
      const valueEl = kids.find((k) => isElement(k) && k.props.children !== label);
      if (isElement(valueEl)) value = valueEl.props.children;
    }
  });
  return value;
}

describe('Settings — "Categorized" is the filed count', () => {
  it('counts filed bookmarks, not bookmarks with leftover AI text', async () => {
    // SettingsPage wraps the async SettingsContent in Suspense; find and run it.
    let content: ReactElement | undefined;
    walk(SettingsPage(), (el) => {
      if (typeof el.type === 'function' && el.type.name === 'SettingsContent') content = el;
    });
    expect(content).toBeDefined();
    const tree = await (content!.type as () => Promise<ReactNode>)();

    expect(statValue(tree, 'Bookmarks')).toBe(3);
    expect(statValue(tree, 'Categorized')).toBe(1);
  });
});

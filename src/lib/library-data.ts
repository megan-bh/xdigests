/**
 * Server-side loaders for the Library (topics) and Ask (starter questions).
 *
 * Each loader is wrapped in `React.cache()` so one render pass shares one
 * query, and the expensive ones in `unstable_cache` under the per-user
 * `user-data:${userId}` tag that every write path already revalidates.
 */
import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import type { CategoryTree } from '@/types';

/**
 * Per-user cache TTL. Tags drive precise invalidation on every write path; the
 * TTL is only a safety net for a write path that forgets to revalidate.
 */
const CACHE_TTL_SECONDS = 600;

/** Tag every loader shares — one revalidateTag call refreshes them all. */
const userDataTag = (userId: string) => `user-data:${userId}`;

type EntityType = 'tool' | 'person' | 'project' | 'concept' | 'company';

export interface LibraryEntity {
  id: string;
  name: string;
  type: EntityType;
  mention_count: number;
}

export const getUserId = cache(async (): Promise<string | null> => {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user?.id ?? null;
});

/**
 * The `*Uncached` loaders run INSIDE `unstable_cache`, where Next.js forbids
 * dynamic APIs — the cookie-bound `createClient()` there once took down
 * /bookmarks in prod. They use the admin client instead: safe because auth
 * happens outside the cache scope (`getUserId`) and every query is scoped to
 * that verified userId.
 */
async function loadCategoryTreeUncached(userId: string): Promise<CategoryTree[]> {
  const supabase = createAdminClient();
  const { data: categories, error } = await supabase
    .from('categories')
    .select(
      '*, root_bookmarks:bookmarks!user_category_id(count), sub_bookmarks:bookmarks!user_subcategory_id(count)'
    )
    .eq('user_id', userId)
    .order('name');

  if (error) {
    console.error('[library-data] loadCategoryTree failed:', error);
    throw new Error('Could not load topics');
  }

  const roots: CategoryTree[] = [];
  const childrenByParent = new Map<string, CategoryTree[]>();

  for (const cat of categories || []) {
    const isChild = !!cat.parent_id;
    const rootCount = (cat as { root_bookmarks?: Array<{ count: number }> }).root_bookmarks?.[0]?.count || 0;
    const subCount = (cat as { sub_bookmarks?: Array<{ count: number }> }).sub_bookmarks?.[0]?.count || 0;

    const node: CategoryTree = {
      ...cat,
      bookmark_count: isChild ? subCount : rootCount,
      children: [],
    } as CategoryTree;
    delete (node as unknown as { root_bookmarks?: unknown }).root_bookmarks;
    delete (node as unknown as { sub_bookmarks?: unknown }).sub_bookmarks;

    if (isChild) {
      const list = childrenByParent.get(cat.parent_id) ?? [];
      list.push(node);
      childrenByParent.set(cat.parent_id, list);
    } else {
      roots.push(node);
    }
  }

  for (const root of roots) {
    const children = childrenByParent.get(root.id) || [];
    children.sort((a, b) => b.bookmark_count - a.bookmark_count);
    root.children = children;
  }

  return roots;
}

/** Root topics with their subtopics, alphabetical. Throws when the read fails. */
export const loadCategoryTree = cache(async (): Promise<CategoryTree[]> => {
  const userId = await getUserId();
  if (!userId) return [];
  const cached = unstable_cache(
    () => loadCategoryTreeUncached(userId),
    [`library:categories:${userId}`],
    { tags: [`categories:${userId}`, userDataTag(userId)], revalidate: CACHE_TTL_SECONDS }
  );
  return cached();
});

async function loadEntitiesUncached(userId: string, limit: number): Promise<LibraryEntity[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from('entities')
    .select('id, name, type, mention_count')
    .eq('user_id', userId)
    .gt('mention_count', 0)
    .order('mention_count', { ascending: false })
    .limit(limit);

  if (error) {
    console.error('[library-data] loadEntities failed:', error.message);
    return [];
  }
  return (data ?? []) as LibraryEntity[];
}

/** Most-mentioned entities (tools, people, projects…) — Ask's starter questions use them. */
export const loadEntities = cache(async (limit = 12): Promise<LibraryEntity[]> => {
  const userId = await getUserId();
  if (!userId) return [];
  const cached = unstable_cache(
    () => loadEntitiesUncached(userId, limit),
    [`library:entities:${userId}:${limit}`],
    { tags: [`entities:${userId}`, userDataTag(userId)], revalidate: CACHE_TTL_SECONDS }
  );
  return cached();
});

export interface TopicFace {
  username: string;
  avatar: string | null;
}

export interface TopicPreview {
  /** One line that says what's inside, when there is one. */
  hint?: string;
  /** Up to four different people most recently saved in this topic. */
  faces: TopicFace[];
}

const FACES_PER_TOPIC = 4;

/**
 * What a topic card shows besides its name and count. The hint is the topic's
 * biggest subtopics when it has a few, otherwise the AI summary of the most
 * recently saved post; the faces are the authors of its newest saves.
 */
async function loadTopicPreviewsUncached(
  userId: string,
  topics: Array<{ id: string; subtopics: string[] }>
): Promise<Record<string, TopicPreview>> {
  const supabase = createAdminClient();
  const previews: Record<string, TopicPreview> = {};
  await Promise.all(
    topics.map(async (t) => {
      const { data } = await supabase
        .from('bookmarks')
        .select('summary, content, author_username, author_avatar_url')
        .eq('user_id', userId)
        .eq('user_category_id', t.id)
        .eq('is_archived', false)
        .order('bookmarked_at', { ascending: false, nullsFirst: false })
        .limit(12);
      const rows = data ?? [];

      const faces: TopicFace[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const username = row.author_username?.trim();
        if (!username || seen.has(username.toLowerCase())) continue;
        seen.add(username.toLowerCase());
        faces.push({ username, avatar: row.author_avatar_url ?? null });
        if (faces.length === FACES_PER_TOPIC) break;
      }

      let hint: string | undefined;
      if (t.subtopics.length >= 2) hint = t.subtopics.slice(0, 3).join(' · ');
      else {
        const text = (rows[0]?.summary || rows[0]?.content || '').replace(/\s+/g, ' ').trim();
        if (text) hint = text;
      }
      previews[t.id] = { hint, faces };
    })
  );
  return previews;
}

export const loadTopicPreviews = cache(async (tree: CategoryTree[]): Promise<Record<string, TopicPreview>> => {
  const userId = await getUserId();
  if (!userId || tree.length === 0) return {};
  const topics = tree
    .filter((t) => t.bookmark_count > 0)
    .map((t) => ({
      id: t.id,
      subtopics: t.children.filter((c) => c.bookmark_count > 0).map((c) => c.name),
    }));
  if (topics.length === 0) return {};
  const key = topics.map((t) => `${t.id}:${t.subtopics.length}`).join(',');
  const cached = unstable_cache(
    () => loadTopicPreviewsUncached(userId, topics),
    [`library:previews:${userId}:${key}`],
    { tags: [userDataTag(userId)], revalidate: CACHE_TTL_SECONDS }
  );
  return cached();
});

export interface ShelfCounts {
  all: number;
  starred: number;
  unsorted: number;
  archived: number;
}

/** How many bookmarks sit on each built-in shelf. Fresh on every request. */
export const loadShelfCounts = cache(async (): Promise<ShelfCounts> => {
  const userId = await getUserId();
  if (!userId) return { all: 0, starred: 0, unsorted: 0, archived: 0 };
  const supabase = await createClient();
  const count = () => supabase.from('bookmarks').select('*', { count: 'exact', head: true }).eq('user_id', userId);
  const [all, starred, unsorted, archived] = await Promise.all([
    count().eq('is_archived', false),
    count().eq('is_archived', false).eq('is_starred', true),
    count().eq('is_archived', false).is('user_category_id', null),
    count().eq('is_archived', true),
  ]);
  return {
    all: all.count ?? 0,
    starred: starred.count ?? 0,
    unsorted: unsorted.count ?? 0,
    archived: archived.count ?? 0,
  };
});

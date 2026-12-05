import { NextRequest, NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { normalizeCategoryName } from '@/lib/ai/categorize';
import type { CategoryTree } from '@/types';

/** PostgREST embedded counts selected alongside each category. */
type CategoryCounts = { root_bookmarks?: { count: number }[]; sub_bookmarks?: { count: number }[] };

/**
 * GET /api/categories
 * Returns categories as a tree structure for the authenticated user.
 */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Fetch all categories with bookmark counts via explicit FK joins
  // Two FKs exist: user_category_id (root) and user_subcategory_id (sub)
  const { data: categories, error } = await supabase
    .from('categories')
    .select(
      '*, root_bookmarks:bookmarks!user_category_id(count), sub_bookmarks:bookmarks!user_subcategory_id(count)'
    )
    .eq('user_id', user.id)
    .order('name');

  if (error) {
    console.error('Failed to fetch categories:', error);
    return NextResponse.json({ error: 'Failed to fetch categories' }, { status: 500 });
  }

  // Build tree
  const roots: CategoryTree[] = [];
  const childrenByParent = new Map<string, CategoryTree[]>();

  for (const cat of categories || []) {
    const isChild = !!cat.parent_id;
    // Root categories count by user_category_id, subcategories by user_subcategory_id
    const rootCount = (cat as CategoryCounts).root_bookmarks?.[0]?.count || 0;
    const subCount = (cat as CategoryCounts).sub_bookmarks?.[0]?.count || 0;
    const count = isChild ? subCount : rootCount;

    const node: CategoryTree = {
      ...cat,
      bookmark_count: count,
      children: [],
      // Clean up join fields
      root_bookmarks: undefined,
      sub_bookmarks: undefined,
    } as CategoryTree;

    if (isChild) {
      if (!childrenByParent.has(cat.parent_id)) {
        childrenByParent.set(cat.parent_id, []);
      }
      childrenByParent.get(cat.parent_id)!.push(node);
    } else {
      roots.push(node);
    }
  }

  // Attach children to parents, sorted by bookmark_count desc
  for (const root of roots) {
    const children = childrenByParent.get(root.id) || [];
    children.sort((a, b) => b.bookmark_count - a.bookmark_count);
    root.children = children;
  }

  return NextResponse.json({ categories: roots });
}

/**
 * POST /api/categories
 * Creates a new category. Accepts optional parent_id for subcategories.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const { name, color = '#3b82f6', icon, parent_id } = body;

  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return NextResponse.json({ error: 'Name is required' }, { status: 400 });
  }

  // Validate parent_id if provided
  if (parent_id) {
    const { data: parent, error: parentError } = await supabase
      .from('categories')
      .select('id, parent_id')
      .eq('id', parent_id)
      .eq('user_id', user.id)
      .single();

    if (parentError || !parent) {
      return NextResponse.json({ error: 'Parent category not found' }, { status: 400 });
    }

    // Only 1 level of nesting allowed — parent must be a root category
    if (parent.parent_id !== null) {
      return NextResponse.json({ error: 'Cannot nest more than 1 level deep' }, { status: 400 });
    }
  }

  const { data: category, error } = await supabase
    .from('categories')
    .insert({
      user_id: user.id,
      name: name.trim(),
      color,
      icon,
      parent_id: parent_id || null,
    })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') {
      return NextResponse.json({ error: 'Category already exists' }, { status: 409 });
    }
    console.error('Failed to create category:', error);
    return NextResponse.json({ error: 'Failed to create category' }, { status: 500 });
  }

  // Creating a name by hand means the user wants it back: lift any suppression
  // a deletion recorded (migration 20261110010000), or the AI would never file
  // anything under it again. Best-effort — the category itself was created.
  const normalized = normalizeCategoryName(name.trim());
  if (normalized) {
    try {
      const { error: liftError } = await supabase
        .from('category_suppressions')
        .delete()
        .eq('user_id', user.id)
        .eq('normalized_name', normalized);
      if (liftError) console.warn('[Categories] Lifting suppression failed (non-fatal):', liftError.message);
    } catch (err) {
      console.warn('[Categories] Lifting suppression failed (non-fatal):', err);
    }
  }

  try {
    revalidateTag(`categories:${user.id}`, 'max');
    revalidateTag(`user-data:${user.id}`, 'max');
  } catch (err) {
    console.warn('[Categories] revalidateTag failed (non-fatal):', err);
  }

  return NextResponse.json({ category }, { status: 201 });
}

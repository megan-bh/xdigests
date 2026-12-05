import { NextRequest, NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { enqueueCategorize } from '@/lib/jobs/queue';
import { normalizeCategoryName } from '@/lib/ai/categorize';

function invalidateCategoriesFor(userId: string): void {
  try {
    revalidateTag(`categories:${userId}`, 'max');
    revalidateTag(`user-data:${userId}`, 'max');
  } catch (err) {
    console.warn('[Categories] revalidateTag failed (non-fatal):', err);
  }
}

/**
 * PATCH /api/categories/[id]
 * Updates a category.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const updates: Record<string, unknown> = {};

  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || body.name.trim().length === 0) {
      return NextResponse.json({ error: 'Invalid name' }, { status: 400 });
    }
    updates.name = body.name.trim();
  }

  if (body.color !== undefined) {
    updates.color = body.color;
  }

  if (body.icon !== undefined) {
    updates.icon = body.icon;
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No updates provided' }, { status: 400 });
  }

  const { data: category, error } = await supabase
    .from('categories')
    .update(updates)
    .eq('id', id)
    .eq('user_id', user.id)
    .select()
    .single();

  if (error) {
    if (error.code === 'PGRST116') {
      return NextResponse.json({ error: 'Category not found' }, { status: 404 });
    }
    console.error('Failed to update category:', error);
    return NextResponse.json({ error: 'Failed to update category' }, { status: 500 });
  }

  // Renaming a category TO a name the user once deleted means they want it
  // back — same as creating it (POST /api/categories). Best-effort.
  if (typeof updates.name === 'string') {
    await liftSuppression(supabase, user.id, updates.name);
  }

  invalidateCategoriesFor(user.id);
  return NextResponse.json({ category });
}

type ServerClient = Awaited<ReturnType<typeof createClient>>;

async function liftSuppression(supabase: ServerClient, userId: string, name: string): Promise<void> {
  const normalized = normalizeCategoryName(name);
  if (!normalized) return;
  try {
    const { error } = await supabase
      .from('category_suppressions')
      .delete()
      .eq('user_id', userId)
      .eq('normalized_name', normalized);
    if (error) console.warn('[Categories] Lifting suppression failed (non-fatal):', error.message);
  } catch (err) {
    console.warn('[Categories] Lifting suppression failed (non-fatal):', err);
  }
}

/**
 * DELETE /api/categories/[id]
 * Deletes a category (and, via ON DELETE CASCADE, its subcategories).
 *
 * "Categorized" means filed (`user_category_id`); the pipeline's pending set
 * is `category IS NULL` (the AI text). Deleting a category used to clear only
 * `user_category_id` on rows filed directly under it, leaving the AI text set:
 * the row showed as Uncategorized but was never re-run — stranded for good.
 * Subcategory filings weren't touched at all (the FK nulled the id and left
 * the AI `subcategory` text behind).
 *
 * Steps, in this order:
 *   1. Suppress the deleted names (category_suppressions, migration
 *      20261110010000) so re-classification can't recreate them — without
 *      this, step 2 is a deletion loop.
 *   2. Release the filings; rows re-enter the pending set:
 *      - filed under a deleted category (`user_category_id` ∈ deleted): the
 *        whole filing goes — ids, `category_source`, AI `category`/`subcategory`.
 *      - only its subcategory deleted (`user_subcategory_id` ∈ deleted): that
 *        filing and the AI text go; the surviving parent filing and its
 *        `category_source` stay, so a hand filing ('user') survives the re-run.
 *   3. Delete the category row.  4. Enqueue categorization.
 * If 2 or 3 fails, the suppressions from 1 are withdrawn (the category still
 * exists, so the AI must still be able to file into it).
 * If 1 fails (e.g. the migration isn't applied yet), deletion still works but
 * degrades to plain unfiling — AI text kept, rows NOT re-pended — because
 * re-pending without a suppression recreates the category.
 * Bulk "remove category" is different on purpose: intentionally unfiled, not
 * pending.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [{ data: self, error: selfError }, { data: children, error: childrenError }] = await Promise.all([
    supabase.from('categories').select('id, name').eq('user_id', user.id).eq('id', id).maybeSingle(),
    // Subcategories cascade-delete with their parent, so they're deleted too.
    supabase.from('categories').select('id, name').eq('user_id', user.id).eq('parent_id', id),
  ]);

  if (selfError || childrenError) {
    console.error('Failed to load category for delete:', selfError ?? childrenError);
    return NextResponse.json({ error: 'Failed to delete category' }, { status: 500 });
  }
  // Nothing to delete (already gone, or not this user's): idempotent success.
  if (!self) return NextResponse.json({ success: true });

  const deleted = [self, ...((children as { id: string; name: string }[] | null) ?? [])] as {
    id: string;
    name: string;
  }[];
  const deletedIds = deleted.map((c) => c.id);
  const names = Array.from(new Set(deleted.map((c) => normalizeCategoryName(c.name)).filter(Boolean)));

  // 1. Suppress.
  let suppressed = false;
  try {
    const { error: suppressError } = await supabase
      .from('category_suppressions')
      .upsert(
        names.map((normalized_name) => ({ user_id: user.id, normalized_name })),
        { onConflict: 'user_id,normalized_name', ignoreDuplicates: true }
      );
    if (suppressError) {
      console.error('[Categories] Recording suppressions failed; deleting without re-pending:', suppressError.message);
    } else {
      suppressed = true;
    }
  } catch (err) {
    console.error('[Categories] Recording suppressions failed; deleting without re-pending:', err);
  }

  const withdrawSuppressions = async () => {
    if (!suppressed) return;
    try {
      await supabase
        .from('category_suppressions')
        .delete()
        .eq('user_id', user.id)
        .in('normalized_name', names);
    } catch (err) {
      console.error('[Categories] Withdrawing suppressions failed:', err);
    }
  };

  // 2. Release the filings. Must precede the row delete: deleting first would
  // let the FK's SET NULL recreate the stranded state.
  const repend = suppressed ? { category: null, subcategory: null } : {};
  const { error: unfileError } = await supabase
    .from('bookmarks')
    .update({
      user_category_id: null,
      user_subcategory_id: null,
      category_source: null,
      ...repend,
    })
    .eq('user_id', user.id)
    .in('user_category_id', deletedIds);

  const { error: unfileSubError } = unfileError
    ? { error: null }
    : await supabase
        .from('bookmarks')
        .update({ user_subcategory_id: null, ...repend })
        .eq('user_id', user.id)
        .in('user_subcategory_id', deletedIds);

  if (unfileError || unfileSubError) {
    console.error('Failed to unfile bookmarks before category delete:', unfileError ?? unfileSubError);
    await withdrawSuppressions();
    return NextResponse.json({ error: 'Failed to delete category' }, { status: 500 });
  }

  // 3. Delete.
  const { error } = await supabase
    .from('categories')
    .delete()
    .eq('id', id)
    .eq('user_id', user.id);

  if (error) {
    console.error('Failed to delete category:', error);
    await withdrawSuppressions();
    return NextResponse.json({ error: 'Failed to delete category' }, { status: 500 });
  }

  // 4. The released rows are pending again; re-file them in the background
  // (never throws). An empty backlog costs one count query.
  if (suppressed) enqueueCategorize(user.id);

  invalidateCategoriesFor(user.id);
  return NextResponse.json({ success: true });
}

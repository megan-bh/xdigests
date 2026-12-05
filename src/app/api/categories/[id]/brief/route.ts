import { NextRequest, NextResponse } from 'next/server';
import { BOOKMARK_COLUMNS } from '@/lib/bookmark-columns';
import { createClient } from '@/lib/supabase/server';
import { generateBrief } from '@/lib/ai/brief';
import { chatModel } from '@/lib/ai/client';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { BRIEF_BOOKMARK_LIMIT, isBriefStale } from '@/lib/brief-staleness';

/**
 * GET /api/categories/[id]/brief
 * Returns the cached brief for a category, with staleness info.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Verify category belongs to user
  const { data: category, error: catError } = await supabase
    .from('categories')
    .select('id, name')
    .eq('id', id)
    .eq('user_id', user.id)
    .single();

  if (catError || !category) {
    return NextResponse.json({ error: 'Category not found' }, { status: 404 });
  }

  // Get the brief
  const { data: brief } = await supabase
    .from('category_briefs')
    .select('*')
    .eq('category_id', id)
    .eq('user_id', user.id)
    .single();

  if (!brief) {
    return NextResponse.json({ brief: null, stale: false });
  }

  // Staleness: compare the window the brief was generated from with the
  // window it would be generated from now. Same query shape as POST and the
  // brief page — see src/lib/brief-staleness.ts.
  const { data: windowRows, error: windowError } = await supabase
    .from('bookmarks')
    .select('id')
    .eq('user_category_id', id)
    .eq('user_id', user.id)
    .order('bookmarked_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(BRIEF_BOOKMARK_LIMIT);

  // A failed read can't prove the brief is out of date — don't nag.
  const stale = !windowError && isBriefStale(brief, (windowRows ?? []).map((b) => b.id));

  return NextResponse.json({ brief, stale });
}

/**
 * POST /api/categories/[id]/brief
 * Generates (or regenerates) a brief for a category.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit: LLM completion over the category's bookmarks.
  const rateLimit = await checkRateLimit(`brief:${user.id}`, RATE_LIMITS.analyze);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Please wait before generating another brief.', code: 'rate_limited' },
      { status: 429 }
    );
  }

  // Verify category belongs to user
  const { data: category, error: catError } = await supabase
    .from('categories')
    .select('id, name')
    .eq('id', id)
    .eq('user_id', user.id)
    .single();

  if (catError || !category) {
    return NextResponse.json({ error: 'Category not found' }, { status: 404 });
  }

  // Fetch bookmarks in this category
  const { data: bookmarks, error: bmError } = await supabase
    .from('bookmarks')
    .select(BOOKMARK_COLUMNS)
    .eq('user_category_id', id)
    .eq('user_id', user.id)
    .order('bookmarked_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(BRIEF_BOOKMARK_LIMIT);

  if (bmError) {
    console.error('Failed to fetch bookmarks for brief:', bmError);
    return NextResponse.json({ error: 'Failed to fetch bookmarks' }, { status: 500 });
  }

  if (!bookmarks || bookmarks.length === 0) {
    return NextResponse.json({ error: 'No bookmarks in this category' }, { status: 400 });
  }

  try {
    const { content, tokensUsed } = await generateBrief(bookmarks);

    const briefData = {
      category_id: id,
      user_id: user.id,
      content,
      // The generation window — what isBriefStale() compares against.
      bookmark_count_at_generation: bookmarks.length,
      bookmark_ids: bookmarks.map(b => b.id),
      model: chatModel(),
      tokens_used: tokensUsed,
      generated_at: new Date().toISOString(),
    };

    // Upsert: one brief per category
    const { data: brief, error: upsertError } = await supabase
      .from('category_briefs')
      .upsert(briefData, { onConflict: 'category_id' })
      .select()
      .single();

    if (upsertError) {
      console.error('Failed to save brief:', upsertError);
      return NextResponse.json({ error: 'Failed to save brief' }, { status: 500 });
    }

    return NextResponse.json({ brief, stale: false });
  } catch (err) {
    console.error('Brief generation failed:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Brief generation failed' },
      { status: 500 }
    );
  }
}

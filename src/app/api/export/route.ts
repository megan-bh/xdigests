import { NextRequest, NextResponse } from 'next/server';
import { BOOKMARK_COLUMNS } from '@/lib/bookmark-columns';
import { createClient } from '@/lib/supabase/server';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import type { Bookmark } from '@/types';

/** PostgREST's response cap; also the page size. */
const EXPORT_PAGE_SIZE = 1000;
/** Far above the largest library (10,000 + overflow buffer); only stops a runaway loop. */
const EXPORT_MAX_PAGES = 50;

/**
 * GET /api/export
 * Exports bookmarks in JSON, CSV, or Markdown format.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const format = searchParams.get('format') || 'json';
  const filter = searchParams.get('filter'); // starred, unread, category:<id>
  const ids = searchParams.get('ids'); // comma-separated bookmark IDs

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit exports
  const rateLimit = await checkRateLimit(`export:${user.id}`, RATE_LIMITS.export);
  if (!rateLimit.allowed) {
    return NextResponse.json({ error: 'Too many export requests. Please wait.' }, { status: 429 });
  }

  // PostgREST caps every response at 1,000 rows, so one query silently
  // exported the newest 1,000 bookmarks of a 4,000-bookmark library. Page with
  // an ORDERED range (id breaks the imported_at ties a whole batch shares) and
  // stop only on an empty page.
  const buildQuery = () => {
    let query = supabase
      .from('bookmarks')
      .select(BOOKMARK_COLUMNS)
      .eq('user_id', user.id)
      .eq('is_archived', false)
      .order('imported_at', { ascending: false })
      .order('id', { ascending: true });

    if (ids) {
      const idArray = ids.split(',').map(id => id.trim());
      query = query.in('id', idArray);
    } else if (filter) {
      if (filter === 'starred') {
        query = query.eq('is_starred', true);
      } else if (filter === 'unread') {
        query = query.eq('is_read', false);
      } else if (filter.startsWith('category:')) {
        const categoryId = filter.replace('category:', '');
        query = query.eq('user_category_id', categoryId);
      }
    }
    return query;
  };

  const bookmarks: Bookmark[] = [];
  for (let page = 0; page < EXPORT_MAX_PAGES; page++) {
    const from = page * EXPORT_PAGE_SIZE;
    const { data, error } = await buildQuery().range(from, from + EXPORT_PAGE_SIZE - 1);
    if (error) {
      console.error('Export query failed:', error);
      return NextResponse.json({ error: 'Export failed' }, { status: 500 });
    }
    if (!data || data.length === 0) break;
    bookmarks.push(...(data as unknown as Bookmark[]));
  }

  if (bookmarks.length === 0) {
    return NextResponse.json({ error: 'No bookmarks to export' }, { status: 404 });
  }

  // A bookmark's category is its FILING (user_category_id /
  // user_subcategory_id), named from the categories table — the same
  // definition the app's sidebar and Uncategorized view use. The AI text
  // column `category` is only the classifier's last answer: it stays set
  // after the user re-files, removes or deletes the category, so exporting it
  // printed names the user no longer sees anywhere.
  const { data: categoryRows } = await supabase
    .from('categories')
    .select('id, name')
    .eq('user_id', user.id);
  const names = new Map<string, string>(
    ((categoryRows as { id: string; name: string }[] | null) ?? []).map((c) => [c.id, c.name])
  );
  const rows: ExportRow[] = bookmarks.map((b) => ({
    ...b,
    filedCategory: (b.user_category_id && names.get(b.user_category_id)) || null,
    filedSubcategory: (b.user_subcategory_id && names.get(b.user_subcategory_id)) || null,
  }));

  // Generate export based on format
  switch (format) {
    case 'json':
      return exportJSON(rows);
    case 'csv':
      return exportCSV(rows);
    case 'markdown':
    case 'md':
      return exportMarkdown(rows);
    default:
      return NextResponse.json({ error: 'Invalid format' }, { status: 400 });
  }
}

type ExportRow = Bookmark & {
  filedCategory: string | null;
  filedSubcategory: string | null;
};

function exportJSON(bookmarks: ExportRow[]) {
  const exportData = bookmarks.map(b => ({
    id: b.id,
    tweet_id: b.tweet_id,
    author: {
      username: b.author_username,
      name: b.author_name,
    },
    content: b.content,
    url: b.tweet_url,
    created_at: b.tweet_created_at,
    bookmarked_at: b.imported_at,
    metrics: {
      likes: b.likes_count,
      retweets: b.retweets_count,
      replies: b.replies_count,
    },
    category: b.filedCategory,
    subcategory: b.filedSubcategory,
    tags: b.tags,
    is_starred: b.is_starred,
    is_read: b.is_read,
    notes: b.user_notes,
  }));

  const json = JSON.stringify(exportData, null, 2);

  return new NextResponse(json, {
    headers: {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="bookmarks-${Date.now()}.json"`,
    },
  });
}

function exportCSV(bookmarks: ExportRow[]) {
  const headers = [
    'Tweet ID',
    'Author',
    'Content',
    'URL',
    'Created At',
    'Likes',
    'Retweets',
    'Replies',
    'Category',
    'Subcategory',
    'Tags',
    'Starred',
    'Read',
    'Notes',
  ];

  const escapeCSV = (value: string | null | undefined): string => {
    if (value === null || value === undefined) return '';
    const str = String(value);
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const rows = bookmarks.map(b => [
    b.tweet_id,
    `@${b.author_username}`,
    escapeCSV(b.content.replace(/\n/g, ' ')),
    b.tweet_url,
    b.tweet_created_at || '',
    b.likes_count,
    b.retweets_count,
    b.replies_count,
    b.filedCategory || '',
    b.filedSubcategory || '',
    (b.tags || []).join('; '),
    b.is_starred ? 'Yes' : 'No',
    b.is_read ? 'Yes' : 'No',
    escapeCSV(b.user_notes),
  ]);

  const csv = [
    headers.join(','),
    ...rows.map(row => row.map(cell => escapeCSV(String(cell))).join(',')),
  ].join('\n');

  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv',
      'Content-Disposition': `attachment; filename="bookmarks-${Date.now()}.csv"`,
    },
  });
}

function exportMarkdown(bookmarks: ExportRow[]) {
  const lines: string[] = [
    '# xDigests Export',
    '',
    `Exported: ${new Date().toISOString()}`,
    `Total: ${bookmarks.length} bookmarks`,
    '',
    '---',
    '',
  ];

  // Group by category
  const byCategory: Record<string, ExportRow[]> = {};
  bookmarks.forEach(b => {
    const cat = b.filedCategory || 'Uncategorized';
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(b);
  });

  for (const [category, catBookmarks] of Object.entries(byCategory)) {
    lines.push(`## ${category}`);
    lines.push('');

    for (const b of catBookmarks) {
      const starred = b.is_starred ? ' ⭐' : '';
      lines.push(`### [@${b.author_username}](https://x.com/${b.author_username})${starred}`);
      lines.push('');
      lines.push(b.content);
      lines.push('');
      lines.push(`🔗 [View on X](${b.tweet_url})`);
      
      if (b.tweet_created_at) {
        lines.push(`📅 ${new Date(b.tweet_created_at).toLocaleDateString()}`);
      }
      
      lines.push(`❤️ ${b.likes_count} | 🔄 ${b.retweets_count} | 💬 ${b.replies_count}`);

      if (b.filedSubcategory) {
        lines.push(`📂 ${b.filedSubcategory}`);
      }
      
      if (b.tags && b.tags.length > 0) {
        lines.push(`🏷️ ${b.tags.map(t => `#${t}`).join(' ')}`);
      }
      
      if (b.user_notes) {
        lines.push('');
        lines.push(`> **Notes:** ${b.user_notes}`);
      }
      
      lines.push('');
      lines.push('---');
      lines.push('');
    }
  }

  const markdown = lines.join('\n');

  return new NextResponse(markdown, {
    headers: {
      'Content-Type': 'text/markdown',
      'Content-Disposition': `attachment; filename="bookmarks-${Date.now()}.md"`,
    },
  });
}

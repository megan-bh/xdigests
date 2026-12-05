import { createAdminClient } from '@/lib/supabase/server';
import { chat } from './client';
import { sliceUnicodeSafe, truncateContent } from '@/lib/text-utils';
import { recordCategorizationBacklog } from '@/lib/metrics';

// Batch size for classification. Very large outputs come back as truncated
// JSON; 50 bookmarks ≈ 5K output tokens, well within limits.
const CLASSIFY_BATCH_SIZE = 50;

/**
 * AI categorization through the shared AI client (src/lib/ai/client.ts).
 * Zero-shot clustering in batches of CLASSIFY_BATCH_SIZE — the LLM finds the
 * semantic groups.
 *
 * Subcategories are assigned when 3+ bookmarks share a specific subtopic.
 */

const DEFAULT_CATEGORIES = [
  'Tech & Programming',
  'AI & Machine Learning',
  'Design & UX',
  'Business & Startups',
  'Finance & Trading',
  'Productivity & Tools',
  'Career & Work',
  'Philosophy & Ideas',
  'Science & Research',
  'Health & Fitness',
  'Entertainment & Media',
  'Personal Development',
  'News & Current Events',
  'Tutorials & How-To',
  'Memes & Humor',
  'Other',
];

/**
 * Maps whatever category string the model returned onto the canonical list.
 * Strict equality alone silently dumped near-misses ("Tech and Programming",
 * trailing periods, case drift) into Other, which is indistinguishable from a
 * real "none of the above" answer.
 */
/**
 * The one way category names are compared: case, '&' vs 'and', punctuation
 * and spacing don't make two names different. Used to resolve the model's
 * answer onto the canonical list AND as `category_suppressions.normalized_name`
 * (written by DELETE /api/categories/[id], cleared by POST /api/categories).
 * Letters and digits of any script survive, so "Web3" ≠ "Web" and a
 * non-Latin label doesn't collapse to ''.
 */
export function normalizeCategoryName(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
}

const CATEGORY_LOOKUP = new Map(DEFAULT_CATEGORIES.map((c) => [normalizeCategoryName(c), c]));

export function resolveCategory(raw: unknown): string {
  if (typeof raw !== 'string') return 'Other';
  return CATEGORY_LOOKUP.get(normalizeCategoryName(raw)) ?? 'Other';
}

/** Names the user deleted (normalized). See migration 20261110010000. */
type Suppressed = ReadonlySet<string>;

const isSuppressed = (suppressed: Suppressed, name: string | null | undefined): boolean =>
  !!name && suppressed.has(normalizeCategoryName(name));

/**
 * Fail-open: a missing table (migration not applied yet) or a read error must
 * not stop categorization — it just runs without suppressions.
 */
export async function loadSuppressedNames(
  supabase: ReturnType<typeof createAdminClient>,
  userId: string
): Promise<Set<string>> {
  try {
    const { data, error } = await supabase
      .from('category_suppressions')
      .select('normalized_name')
      .eq('user_id', userId);
    if (error) {
      console.warn('[Categorize] Suppression read failed; continuing without suppressions:', error.message);
      return new Set();
    }
    return new Set(((data as { normalized_name: string }[] | null) ?? []).map((r) => r.normalized_name));
  } catch (err) {
    console.warn('[Categorize] Suppression read threw; continuing without suppressions:', err);
    return new Set();
  }
}

/** Fresh single-name check, for the moment before CREATING a category row. */
async function isSuppressedNow(
  supabase: ReturnType<typeof createAdminClient>,
  userId: string,
  name: string
): Promise<boolean> {
  const normalized = normalizeCategoryName(name);
  if (!normalized) return false;
  try {
    const { data, error } = await supabase
      .from('category_suppressions')
      .select('normalized_name')
      .eq('user_id', userId)
      .eq('normalized_name', normalized)
      .maybeSingle();
    if (error) return false; // fail-open, same as loadSuppressedNames
    return !!data;
  } catch {
    return false;
  }
}

/** Categories the model may choose from, minus the ones the user deleted. */
function allowedCategories(suppressed: Suppressed): string[] {
  return DEFAULT_CATEGORIES.filter((c) => !isSuppressed(suppressed, c));
}

/** Prompt rule naming the deleted labels. Bounded; post-processing enforces all. */
function suppressedLabelsRule(suppressed: Suppressed): string {
  const labels = Array.from(suppressed).slice(0, 50);
  return labels.length
    ? `\n- NEVER use these labels (the user deleted them; compared ignoring case and punctuation): ${labels.join(', ')}`
    : '';
}

/** Entity types the classifier may assign. Mirrors the CHECK on entities.type. */
export const ENTITY_TYPES = ['tool', 'person', 'project', 'concept', 'company'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export interface ExtractedEntity {
  name: string;
  type: EntityType;
}

/** Beyond this, the model is listing rather than identifying. */
const MAX_ENTITIES_PER_BOOKMARK = 5;
/** Long strings are almost always a sentence fragment, not an entity. */
const MAX_ENTITY_NAME_CHARS = 64;

interface CategorizationResult {
  category: string;
  subcategory: string | null;
  tags: string[];
  summary: string;
  readTime: string; // e.g., "<2min", "2-5min", "5-10min", "10+min"
  entities: ExtractedEntity[];
  /**
   * True only when the prompt actually asked for entities. The single-bookmark
   * fallback prompt doesn't, so its empty `entities` is "not asked", not "none
   * found" — stamping `entities_extracted_at` on it would hide the bookmark
   * from the entity backfill forever.
   */
  entitiesExtracted: boolean;
}

/**
 * Cleans up the model's entity output.
 *
 * Entity extraction is only worth having if the names collapse — "Claude Code",
 * "claude code" and "Claude Code." must all become one row. Normalisation
 * happens here rather than in SQL so the display spelling is preserved while
 * the dedup key is not.
 */
export function normalizeEntities(raw: unknown): ExtractedEntity[] {
  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();
  const out: ExtractedEntity[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawName = (item as { name?: unknown }).name;
    if (typeof rawName !== 'string') continue;

    // Trailing punctuation and surrounding quotes come back often enough to
    // matter; left in, they would fragment the entity table.
    const name = rawName.trim().replace(/^["'“”‘’]+|["'“”‘’.,;:!?]+$/g, '').trim();
    if (!name || name.length > MAX_ENTITY_NAME_CHARS) continue;

    const key = name.toLowerCase();
    if (seen.has(key)) continue;

    const rawType = (item as { type?: unknown }).type;
    const type: EntityType =
      typeof rawType === 'string' && (ENTITY_TYPES as readonly string[]).includes(rawType)
        ? (rawType as EntityType)
        : 'concept';

    seen.add(key);
    out.push({ name, type });
    if (out.length >= MAX_ENTITIES_PER_BOOKMARK) break;
  }

  return out;
}

// Anti-fragmentation thresholds
const MIN_BOOKMARKS_PER_SUBCATEGORY = 3;
const MAX_SUBCATEGORIES_PER_PARENT = 6;

// Calculate reading time in minutes based on character count
// ~280 chars ≈ 1 minute reading time (normal reading speed)
export function calculateReadTimeMinutes(content: string): number {
  if (!content || content.length === 0) return 1;
  return Math.max(1, Math.ceil(content.length / 280));
}

// Convert minutes to user-friendly bucket for categorization
export function getReadTimeBucket(minutes: number): string {
  if (minutes < 2) return '<2min';
  if (minutes <= 5) return '2-5min';
  if (minutes <= 10) return '5-10min';
  return '10+min';
}

/**
 * Enforces anti-fragmentation rules on subcategory assignments.
 * - Minimum 3 bookmarks per subcategory (below → null)
 * - Maximum 6 subcategories per parent (keep top 6 by count, null the rest)
 */
function enforceSubcategoryThresholds(
  results: Map<string, CategorizationResult>
): void {
  // Group subcategories by parent category
  const subcatCounts = new Map<string, Map<string, string[]>>(); // category → subcategory → bookmark ids

  for (const [bookmarkId, result] of results) {
    if (!result.subcategory) continue;
    if (!subcatCounts.has(result.category)) {
      subcatCounts.set(result.category, new Map());
    }
    const parentMap = subcatCounts.get(result.category)!;
    if (!parentMap.has(result.subcategory)) {
      parentMap.set(result.subcategory, []);
    }
    parentMap.get(result.subcategory)!.push(bookmarkId);
  }

  for (const subcatMap of subcatCounts.values()) {
    // Remove subcategories with fewer than MIN_BOOKMARKS_PER_SUBCATEGORY
    const validSubcats: [string, string[]][] = [];
    for (const [subcat, ids] of subcatMap) {
      if (ids.length < MIN_BOOKMARKS_PER_SUBCATEGORY) {
        // Null out these assignments
        for (const id of ids) {
          const r = results.get(id);
          if (r) r.subcategory = null;
        }
      } else {
        validSubcats.push([subcat, ids]);
      }
    }

    // Keep only top MAX_SUBCATEGORIES_PER_PARENT by count
    if (validSubcats.length > MAX_SUBCATEGORIES_PER_PARENT) {
      validSubcats.sort((a, b) => b[1].length - a[1].length);
      const overflow = validSubcats.slice(MAX_SUBCATEGORIES_PER_PARENT);
      for (const [, ids] of overflow) {
        for (const id of ids) {
          const r = results.get(id);
          if (r) r.subcategory = null;
        }
      }
    }
  }
}

/**
 * Batch-clusters bookmarks using GPT-5.6 Luna's context window.
 * Sends up to 2,000 bookmarks in a single call for smarter grouping —
 * the model can see relationships across all bookmarks at once.
 */
interface BookmarkForClustering {
  id: string;
  content: string;
  author_username: string;
  urls?: { title?: string; description?: string; expanded_url?: string; display_url?: string }[] | null;
  has_media?: boolean;
  media_type?: string | null;
}

/**
 * What the classifier actually reads for one bookmark.
 *
 * The tweet text alone is a poor signal for a large slice of bookmarks — many
 * are just "this is great https://t.co/x". The link card's title/description
 * (already captured from X, including native article titles) is usually the
 * real subject, so it goes into the prompt; bare t.co URLs are stripped since
 * the model can't resolve them and they only burn context.
 */
export function buildClassifierText(b: BookmarkForClustering): string {
  const text = truncateContent(b.content.replace(/https:\/\/t\.co\/\S+/g, '').replace(/\s+/g, ' ').trim());
  const parts = [text || '(no text)'];

  for (const u of (b.urls ?? []).slice(0, 2)) {
    if (u?.title) {
      const desc = u.description ? ` — ${sliceUnicodeSafe(u.description, 140)}` : '';
      parts.push(`[link: "${sliceUnicodeSafe(u.title, 120)}"${desc}]`);
      continue;
    }
    // No title, but the readable URL itself is often a usable signal
    // ("github.com/anthropics/claude-code" classifies fine without a card).
    const bare = u?.expanded_url || u?.display_url;
    if (bare) {
      parts.push(`[link: ${sliceUnicodeSafe(bare.replace(/^https?:\/\/(www\.)?/, ''), 80)}]`);
    }
  }

  if (b.has_media) parts.push(`[${b.media_type || 'media'} attached]`);
  return parts.join(' ');
}

async function clusterBatch(
  bookmarks: BookmarkForClustering[],
  suppressed: Suppressed = new Set()
): Promise<Map<string, CategorizationResult>> {
  if (bookmarks.length === 0) return new Map();

  // Calculate read times and build compact list
  const bookmarkList = bookmarks
    .map((b, i) => {
      const minutes = calculateReadTimeMinutes(b.content);
      const bucket = getReadTimeBucket(minutes);
      return `[${i}] [${bucket}] @${b.author_username}: ${buildClassifierText(b)}`;
    })
    .join('\n');

  const prompt = `You are a bookmark organizer. Categorize each tweet/post into the best-fitting category, optionally assign a subcategory, and determine reading time.

Categories: ${allowedCategories(suppressed).join(', ')}
Reading Time Buckets: <2min, 2-5min, 5-10min, 10+min

SUBCATEGORY RULES:
- Subcategories are OPTIONAL. Only assign one if a clear cluster of 3+ bookmarks shares a specific subtopic.
- Use 1-3 word labels (e.g., "Claude", "React", "LLMs", "Crypto").
- Maximum 6 subcategories per parent category across the entire batch.
- Prefer broader subcategories over narrow ones. "LLMs" > "GPT-4 Turbo benchmarks".
- If no clear cluster, set subcategory to null.
- Subcategories must be REUSED across bookmarks — do NOT create a unique subcategory for a single bookmark.${suppressedLabelsRule(suppressed)}

ENTITY RULES:
- Extract the specific, named things the post is actually about. Max 5 per bookmark, usually 0-3.
- Types: tool (software/product/library), person, project, concept (a named technique or idea), company.
- Use the canonical name: "Claude Code" not "claude code cli", "PostgreSQL" not "postgres db".
- Extract ONLY things named in the post. Never infer or invent.
- Skip generic words. "AI", "software", "the internet" are not entities. "LangChain", "RAG", "Linus Torvalds" are.
- A post with nothing specific gets an empty array. That is a correct answer, not a failure.

For each bookmark, provide:
- category: best match from the categories list
- subcategory: short label or null (see rules above)
- tags: 1-3 short lowercase keywords
- summary: one-sentence summary (max 80 chars)
- readTime: reading time bucket (<2min, 2-5min, 5-10min, 10+min)
- entities: array of {name, type} (see rules above; [] if none)

Bookmarks (with pre-calculated read times):
${bookmarkList}

Respond with JSON: {"results": [{"index": 0, "category": "...", "subcategory": "Claude" or null, "tags": ["..."], "summary": "...", "readTime": "<2min", "entities": [{"name": "Claude Code", "type": "tool"}]}, ...]}
Include every bookmark index. Be precise with category, time, and entities.`;

  try {
    const response = await chat({
      operation: 'categorize.cluster',
      messages: [{ role: 'user', content: prompt }],
      json: true,
      effort: 'low',
    });

    const content = response.choices[0].message.content || '{}';
    const parsed = JSON.parse(content);

    // Extract results array
    let results: Array<{ index: number; category: string; subcategory?: string | null; tags: string[]; summary: string; readTime: string; entities?: unknown }>;
    if (Array.isArray(parsed)) {
      results = parsed;
    } else if (parsed.results && Array.isArray(parsed.results)) {
      results = parsed.results;
    } else {
      const arrayValue = Object.values(parsed).find((v): v is typeof results => Array.isArray(v));
      results = arrayValue || [];
    }

    const resultMap = new Map<string, CategorizationResult>();

    for (const item of results) {
      const bookmark = bookmarks[item.index];
      if (!bookmark) continue;

      const validatedReadTime = item.readTime && ['<2min', '2-5min', '5-10min', '10+min'].includes(item.readTime)
        ? item.readTime
        : getReadTimeBucket(calculateReadTimeMinutes(bookmark.content));

      resultMap.set(bookmark.id, {
        category: resolveCategory(item.category),
        subcategory: typeof item.subcategory === 'string' && item.subcategory.trim() ? item.subcategory.trim() : null,
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 3) : [],
        summary: item.summary || '',
        readTime: validatedReadTime,
        entities: normalizeEntities(item.entities),
        entitiesExtracted: true,
      });
    }

    // Enforce anti-fragmentation thresholds
    enforceSubcategoryThresholds(resultMap);

    return resultMap;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errStatus = (err as { status?: number })?.status;
    console.error(`[Categorize] Batch clustering error (status=${errStatus}, bookmarks=${bookmarks.length}):`, errMsg);
    return new Map();
  }
}

/**
 * Fallback: categorize a single bookmark individually.
 * Always returns subcategory: null — subcategories require cross-bookmark clustering.
 */
async function categorizeSingle(
  bookmark: BookmarkForClustering,
  suppressed: Suppressed = new Set()
): Promise<CategorizationResult | null> {
  const content = bookmark.content;

  const prompt = `Categorize this tweet. Categories: ${allowedCategories(suppressed).join(', ')}

Tweet by @${bookmark.author_username}: "${buildClassifierText(bookmark)}"

Respond as JSON: {"category": "...", "tags": ["..."], "summary": "..."}`;

  try {
    const response = await chat({
      operation: 'categorize.single',
      messages: [{ role: 'user', content: prompt }],
      json: true,
      effort: 'low',
      maxTokens: 500,
    });

    const result = JSON.parse(response.choices[0].message.content || '{}');
    return {
      category: resolveCategory(result.category),
      subcategory: null,
      tags: Array.isArray(result.tags) ? result.tags.slice(0, 3) : [],
      summary: result.summary || '',
      readTime: getReadTimeBucket(calculateReadTimeMinutes(content)),
      entities: normalizeEntities(result.entities),
      entitiesExtracted: false,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errStatus = (err as { status?: number })?.status;
    console.error(`[Categorize] Single categorization error (status=${errStatus}):`, errMsg);
    // null, NOT a fabricated 'Other': the caller leaves the bookmark
    // uncategorized so the next pass retries it. Writing Other here once
    // buried 100 bookmarks with empty summaries after an API outage,
    // indistinguishable from the model genuinely answering "Other".
    return null;
  }
}

/** Postgres unique_violation. */
const UNIQUE_VIOLATION = '23505';

/**
 * Looks up a category (parentId null) or subcategory by its unique key —
 * the same `(user_id, parent_id, name)` that `UNIQUE NULLS NOT DISTINCT`
 * enforces.
 */
async function findCategoryId(
  supabase: ReturnType<typeof createAdminClient>,
  userId: string,
  name: string,
  parentId: string | null
): Promise<string | null> {
  const base = supabase
    .from('categories')
    .select('id')
    .eq('user_id', userId)
    .eq('name', name);
  const { data } = await (parentId ? base.eq('parent_id', parentId) : base.is('parent_id', null))
    .maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
}

/**
 * Select-or-insert on the categories unique key.
 *
 * The select and insert are not atomic, so two concurrent runs for one user
 * (the queued job racing the sync button's POST, or two containers across a
 * deploy) can both miss on select and both insert. The loser gets 23505 —
 * which used to return null, and the caller then wrote the AI text with no
 * filing: out of the pending set (`category` set) and out of every category,
 * permanently. The winner's row is exactly the one we wanted, so use it.
 */
async function ensureCategoryRow(
  supabase: ReturnType<typeof createAdminClient>,
  userId: string,
  name: string,
  parentId: string | null,
  color: string,
  suppressed: Set<string>
): Promise<string | null> {
  const existing = await findCategoryId(supabase, userId, name, parentId);
  if (existing) return existing;

  // About to CREATE: re-check suppression against the DB, not the run's
  // snapshot. A user who deletes this category while a run is classifying
  // must not see it recreated by that run. A hit joins the run's set, so the
  // caller files nothing under it.
  if (await isSuppressedNow(supabase, userId, name)) {
    suppressed.add(normalizeCategoryName(name));
    return null;
  }

  const { data: created, error } = await supabase
    .from('categories')
    .insert({
      user_id: userId,
      name,
      color,
      ...(parentId ? { parent_id: parentId } : {}),
      is_auto: true,
    })
    .select('id')
    .single();

  if (!error && created) return created.id;

  if (error?.code === UNIQUE_VIOLATION) {
    const winner = await findCategoryId(supabase, userId, name, parentId);
    if (winner) return winner;
  }

  console.error(`Failed to create ${parentId ? 'subcategory' : 'category'}:`, error);
  return null;
}

/**
 * Ensures a category row exists in the categories table.
 * Returns the category id.
 */
async function ensureCategory(
  supabase: ReturnType<typeof createAdminClient>,
  userId: string,
  categoryName: string,
  categoryMap: Map<string, string>,
  suppressed: Set<string>
): Promise<string | null> {
  const cached = categoryMap.get(categoryName);
  if (cached) return cached;

  const id = await ensureCategoryRow(
    supabase,
    userId,
    categoryName,
    null,
    CATEGORY_COLORS[categoryName] || '#6b7280',
    suppressed
  );
  if (id) categoryMap.set(categoryName, id);
  return id;
}

/**
 * Ensures a subcategory row exists in the categories table with parent_id set.
 * Returns the subcategory id.
 */
async function ensureSubcategory(
  supabase: ReturnType<typeof createAdminClient>,
  userId: string,
  subcategoryName: string,
  parentId: string,
  parentColor: string,
  subcategoryMap: Map<string, string>,
  suppressed: Set<string>
): Promise<string | null> {
  const cacheKey = `${parentId}:${subcategoryName}`;
  const cached = subcategoryMap.get(cacheKey);
  if (cached) return cached;

  const id = await ensureCategoryRow(supabase, userId, subcategoryName, parentId, parentColor, suppressed);
  if (id) subcategoryMap.set(cacheKey, id);
  return id;
}

const CATEGORY_COLORS: Record<string, string> = {
  'Tech & Programming': '#3b82f6',
  'AI & Machine Learning': '#8b5cf6',
  'Design & UX': '#ec4899',
  'Business & Startups': '#f97316',
  'Finance & Trading': '#22c55e',
  'Productivity & Tools': '#14b8a6',
  'Career & Work': '#eab308',
  'Philosophy & Ideas': '#a855f7',
  'Science & Research': '#06b6d4',
  'Health & Fitness': '#ef4444',
  'Entertainment & Media': '#f43f5e',
  'Personal Development': '#10b981',
  'News & Current Events': '#64748b',
  'Tutorials & How-To': '#0ea5e9',
  'Memes & Humor': '#fbbf24',
  'Other': '#6b7280',
};

/**
 * Categorizes uncategorized bookmarks for a user.
 * Classifies in batches of CLASSIFY_BATCH_SIZE, up to `limit` rows per run.
 */
export async function categorizeUncategorized(
  userId: string,
  limit: number = 2000
): Promise<{ processed: number; errors: number }> {
  const supabase = createAdminClient();

  let processed = 0;
  let errors = 0;

  // Snapshot the backlog once at the top of the run. Cheap COUNT via head:true
  // — no rows returned, only the total. Silently 0 if the count query errors:
  // this is instrumentation, not correctness.
  const { count: pendingCount } = await supabase
    .from('bookmarks')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('category', null);
  recordCategorizationBacklog(userId, pendingCount ?? 0);

  // PostgREST silently caps any select at ~1,000 rows regardless of .limit(),
  // so one fetch cannot see a large backlog. Fetch-and-process in waves until
  // the backlog is empty or the caller's limit is reached — each wave queries
  // `category IS NULL`, so completed work naturally falls out of view.
  while (processed < limit) {
  const processedBeforeWave = processed;
  const { data: bookmarks, error } = await supabase
    .from('bookmarks')
    .select('id, content, author_username, urls, has_media, media_type')
    .eq('user_id', userId)
    .is('category', null)
    .limit(Math.min(limit - processed, 1000));

  if (error) {
    console.error('[Categorize] Failed to fetch bookmarks:', error.message, error.code, error.details);
    throw new Error(`Failed to fetch bookmarks: ${error.message}`);
  }

  if (!bookmarks?.length) {
    break;
  }

  // Read AFTER this wave's rows: a row re-pended by a category deletion was
  // re-pended after its suppression was recorded (the route writes the
  // suppression first), so this set is at least as new as every row it is
  // applied to. Per-wave caches for the same reason — an id cached by an
  // earlier wave may belong to a category deleted since.
  const suppressed = await loadSuppressedNames(supabase, userId);
  const categoryMap = new Map<string, string>();
  const subcategoryMap = new Map<string, string>();

  // Process in batches
  for (let i = 0; i < bookmarks.length; i += CLASSIFY_BATCH_SIZE) {
    const batch = bookmarks.slice(i, i + CLASSIFY_BATCH_SIZE);
    const batchNum = i / CLASSIFY_BATCH_SIZE + 1;

    try {
      console.log(`[Categorize] Processing batch ${batchNum}: ${batch.length} bookmarks`);
      const results = await clusterBatch(batch, suppressed);
      console.log(`[Categorize] Batch ${batchNum} returned ${results.size}/${batch.length} results`);

      // Retry missed bookmarks individually
      const missed = batch.filter((b) => !results.has(b.id));
      if (missed.length > 0) {
        console.warn(
          `[Categorize] Batch ${batchNum}: retrying ${missed.length} individually`
        );
        for (const bookmark of missed) {
          try {
            const result = await categorizeSingle(bookmark, suppressed);
            if (result) results.set(bookmark.id, result);
          } catch (retryErr) {
            console.error(`[Categorize] Individual retry failed for ${bookmark.id}:`, retryErr);
          }
        }
      }

      // Resolve category IDs. A suppressed name is never looked up or created.
      const categoryIds = new Map<string, string | null>();
      for (const bookmark of batch) {
        const result = results.get(bookmark.id);
        if (result && !categoryIds.has(result.category) && !isSuppressed(suppressed, result.category)) {
          categoryIds.set(
            result.category,
            await ensureCategory(supabase, userId, result.category, categoryMap, suppressed)
          );
        }
      }

      // Resolve subcategory IDs
      const subcategoryIds = new Map<string, string | null>();
      for (const bookmark of batch) {
        const result = results.get(bookmark.id);
        if (result?.subcategory && !isSuppressed(suppressed, result.subcategory)) {
          const parentId = categoryIds.get(result.category);
          if (parentId) {
            const cacheKey = `${parentId}:${result.subcategory}`;
            if (!subcategoryIds.has(cacheKey)) {
              const parentColor = CATEGORY_COLORS[result.category] || '#6b7280';
              subcategoryIds.set(
                cacheKey,
                await ensureSubcategory(supabase, userId, result.subcategory, parentId, parentColor, subcategoryMap, suppressed)
              );
            }
          }
        }
      }

      // Write updates in parallel
      const updateResults = await Promise.all(
        batch.map(async (bookmark) => {
          const result = results.get(bookmark.id);
          if (!result) return { error: true };

          // Checked after resolution: ensureCategory may have just found the
          // name suppressed in the DB (a deletion during this run).
          // A suppressed result is "classified, intentionally unfiled": it
          // files nothing, but its AI text still lands below, so the row
          // leaves the pending set and can't loop through re-classification.
          const categorySuppressed = isSuppressed(suppressed, result.category);
          const parentId = categorySuppressed ? null : categoryIds.get(result.category) || null;
          // The category row couldn't be resolved (insert failed for a reason
          // other than a concurrent duplicate). Writing now would set the AI
          // text with no filing — out of the pending set and out of every
          // category for good. Leave the row pending so the next pass retries.
          if (!parentId && !categorySuppressed) return { error: true };
          let subcatId: string | null = null;
          if (parentId && result.subcategory && !isSuppressed(suppressed, result.subcategory)) {
            const cacheKey = `${parentId}:${result.subcategory}`;
            subcatId = subcategoryIds.get(cacheKey) || null;
          }

          // The filing is written ONLY where the row's CURRENT source (in the
          // DB, not the pre-LLM snapshot) still allows it: never filed (NULL)
          // or the AI's own. A hand filing made while the LLM call was in
          // flight used to be overwritten here, flipping 'user' → 'ai' (and
          // so evictable). `.neq('category_source','user')` would be wrong:
          // in SQL, NULL <> 'user' is not true, so it would skip unfiled rows.
          // Written first: if it fails, the row stays pending and is retried.
          const { error: filingError } = await supabase
            .from('bookmarks')
            .update({
              user_category_id: parentId,
              user_subcategory_id: subcatId,
              category_source: parentId || subcatId ? 'ai' : null,
            })
            .eq('id', bookmark.id)
            .or('category_source.is.null,category_source.eq.ai');

          if (filingError) {
            console.error(`[Categorize] Failed to file bookmark ${bookmark.id}:`, filingError);
            return { error: true };
          }

          // Entity links first, marker after: `entities_extracted_at` means
          // "examined AND recorded". It used to be stamped before the link
          // call, so a failed link left the bookmark marked done with no
          // entities and the backfill never looked at it again. Failure here
          // is still not a categorization error — category, tags and summary
          // land either way; the row just stays visible to the backfill.
          let entitiesRecorded = result.entitiesExtracted;
          if (entitiesRecorded && result.entities.length > 0) {
            const { error: entityError } = await supabase.rpc('link_bookmark_entities', {
              p_user_id: userId,
              p_bookmark_id: bookmark.id,
              p_entities: result.entities,
            });
            if (entityError) {
              console.error(`[Categorize] Failed to link entities for ${bookmark.id}:`, entityError.message);
              entitiesRecorded = false;
            }
          }

          // The AI's own fields, unconditionally: they never encode a filing.
          const minutes = calculateReadTimeMinutes(bookmark.content);
          const { error: updateError } = await supabase
            .from('bookmarks')
            .update({
              category: result.category,
              subcategory: result.subcategory,
              tags: result.tags,
              summary: result.summary,
              read_time_minutes: minutes,
              // Stamped when the model genuinely found none, too, so the
              // backfill pass doesn't re-examine this bookmark forever.
              ...(entitiesRecorded ? { entities_extracted_at: new Date().toISOString() } : {}),
            })
            .eq('id', bookmark.id);

          if (updateError) {
            console.error(`[Categorize] Failed to update bookmark ${bookmark.id}:`, updateError);
          }

          return { error: !!updateError };
        })
      );

      for (const result of updateResults) {
        if (result.error) errors++;
        else processed++;
      }
      console.log(`[Categorize] Batch ${batchNum} complete: ${processed} processed, ${errors} errors so far`);
    } catch (batchErr) {
      // Surface batch-level errors instead of silently failing
      const msg = batchErr instanceof Error ? batchErr.message : String(batchErr);
      console.error(`[Categorize] Batch ${batchNum} threw:`, msg);
      errors += batch.length;
      // Re-throw so the route handler can return the actual error
      throw new Error(`Categorization batch ${batchNum} failed: ${msg}`);
    }
  }

  // A wave that advanced nothing (every write failed) would refetch the same
  // rows forever — stop and let the next kick retry instead.
  if (processed === processedBeforeWave) break;
  }

  return { processed, errors };
}

/**
 * Extracts entities for bookmarks that were classified before entity
 * extraction existed.
 *
 * `categorizeUncategorized` only looks at rows where `category IS NULL`, so
 * every bookmark imported before this feature would otherwise never get
 * entities — the entity tables would only ever describe new bookmarks, which
 * makes "top tools" wrong rather than merely incomplete.
 *
 * Entity-only prompt, so this is much cheaper than re-running full
 * classification: no categories, no subcategory clustering, no summaries.
 */
export async function extractEntitiesForExisting(
  userId: string,
  limit: number = 500
): Promise<{ processed: number; entitiesLinked: number }> {
  const supabase = createAdminClient();

  // Bookmarks with no entity links yet. `bookmark_entities` is empty for both
  // "never processed" and "processed, found nothing", so the marker column
  // below distinguishes them — without it this would reprocess the same
  // entity-less bookmarks forever.
  const { data: pending, error } = await supabase
    .from('bookmarks')
    .select('id, content, author_username')
    .eq('user_id', userId)
    .is('entities_extracted_at', null)
    .limit(limit);

  if (error) {
    console.error('[Entities] Failed to fetch pending bookmarks:', error.message);
    return { processed: 0, entitiesLinked: 0 };
  }
  if (!pending?.length) return { processed: 0, entitiesLinked: 0 };

  let processed = 0;
  let entitiesLinked = 0;

  for (let i = 0; i < pending.length; i += CLASSIFY_BATCH_SIZE) {
    const batch = pending.slice(i, i + CLASSIFY_BATCH_SIZE);
    const list = batch
      .map((b, idx) => `[${idx}] @${b.author_username}: ${truncateContent(b.content)}`)
      .join('\n');

    const prompt = `Extract the specific, named things each post is about.

RULES:
- Max 5 entities per post, usually 0-3.
- Types: tool (software/product/library), person, project, concept (a named technique or idea), company.
- Use the canonical name: "Claude Code" not "claude code cli", "PostgreSQL" not "postgres db".
- Extract ONLY things named in the post. Never infer or invent.
- Skip generic words. "AI", "software", "the internet" are not entities. "LangChain", "RAG", "Linus Torvalds" are.
- A post with nothing specific gets an empty array. That is a correct answer, not a failure.

Posts:
${list}

Respond with JSON: {"results": [{"index": 0, "entities": [{"name": "Claude Code", "type": "tool"}]}, ...]}
Include every index, even when entities is [].`;

    try {
      const response = await chat({
        operation: 'entities.extract',
        messages: [{ role: 'user', content: prompt }],
        json: true,
        effort: 'low',
        userId,
      });

      const parsed = JSON.parse(response.choices[0].message.content || '{}');
      const results: Array<{ index: number; entities?: unknown }> = Array.isArray(parsed)
        ? parsed
        : parsed.results && Array.isArray(parsed.results)
          ? parsed.results
          : [];

      // Only bookmarks whose entities are actually recorded get the marker:
      // a successful link, or the model explicitly answering [] for that
      // index. Stamping the whole batch also marked rows whose link failed
      // and indices the model silently omitted — both then vanished from
      // this backfill for good with no entities.
      const recorded = new Set<string>();
      for (const item of results) {
        const bookmark = batch[item.index];
        if (!bookmark || recorded.has(bookmark.id)) continue;
        // A missing/malformed `entities` field is not an answer of "none".
        if (!Array.isArray(item.entities)) continue;

        const entities = normalizeEntities(item.entities);
        if (entities.length > 0) {
          const { error: linkError } = await supabase.rpc('link_bookmark_entities', {
            p_user_id: userId,
            p_bookmark_id: bookmark.id,
            p_entities: entities,
          });
          if (linkError) {
            console.error(`[Entities] Link failed for ${bookmark.id}:`, linkError.message);
            continue;
          }
          entitiesLinked += entities.length;
        }
        recorded.add(bookmark.id);
        processed++;
      }

      if (recorded.size > 0) {
        await supabase
          .from('bookmarks')
          .update({ entities_extracted_at: new Date().toISOString() })
          .in('id', Array.from(recorded));
      }
    } catch (err) {
      console.error(
        `[Entities] Batch ${Math.floor(i / CLASSIFY_BATCH_SIZE) + 1} failed:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  console.log(`[Entities] user=${userId} processed=${processed} linked=${entitiesLinked}`);
  return { processed, entitiesLinked };
}

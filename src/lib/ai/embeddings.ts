import { embedModel, getAIClient } from './client';
import { recordExternalApiError, recordLlmSpend } from '@/lib/metrics';

/**
 * Embedding generation for hybrid retrieval.
 *
 * Retrieval was lexical-only (FTS then LLM re-rank), so a query for "LLM evals"
 * could not reach a bookmark reading "benchmark harness for language models".
 * These vectors are the semantic arm of `hybrid_search_bookmarks`.
 *
 * Model: the shared AI client's embedding model (src/lib/ai/client.ts,
 * default text-embedding-3-small at ~$0.02/1M input tokens). A 5,000-bookmark
 * library is roughly 250K tokens — about half a cent to embed once.
 *
 * Vectors from different models are NOT comparable. Switching AI_EMBED_MODEL
 * (or the provider) means re-embedding every row — see
 * scripts/reembed-after-provider-switch.sql.
 */

/**
 * Must match `vector(768)` in the bookmarks table. Requested through the
 * API's `dimensions` parameter (text-embedding-3-* are Matryoshka-trained, so
 * 768 is a genuine truncation, not a worse model). Changing this requires a
 * schema change AND re-embedding every row.
 */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * The API rejects oversized inputs outright, and a bookmark that fails to embed
 * silently drops out of semantic search. Long posts are truncated instead:
 * ~8000 chars keeps us well inside the model's token limit while covering the
 * whole of all but the longest articles.
 */
const MAX_INPUT_CHARS = 8000;

/** Inputs per API call. Larger batches mean fewer round trips on backfill. */
const BATCH_SIZE = 100;

const MAX_RETRIES = 3;

/**
 * Row-attributable rejections (see `EmbedResult.rejectedIds`) a bookmark may
 * accumulate before it is retired: it keeps a NULL embedding (FTS-only) and is
 * no longer re-sent on every sync. Counted in `bookmarks.embedding_attempts`
 * (migration 20261110020000); reset to 0 once an embedding is written.
 */
export const MAX_EMBEDDING_ATTEMPTS = 5;

const statusOf = (err: unknown): number | undefined => (err as { status?: number })?.status;

/**
 * The API refused the input itself (400 invalid argument, 413 too large, 422).
 * Only a CANDIDATE row rejection: some providers also answer 400 for an
 * invalid API key, so it is charged only once the API is shown to be healthy
 * in the same run (see `embedBookmarks`).
 */
function isInputRejection(err: unknown): boolean {
  const status = statusOf(err);
  return status === 400 || status === 413 || status === 422;
}

/**
 * Refusals about the account, not the text: bad key (401/403), billing or
 * depleted prepaid credits (402), model gone (404). Every later call fails the
 * same way, so the run stops and nothing is charged.
 */
function isAccountFailure(err: unknown): boolean {
  const status = statusOf(err);
  return status === 401 || status === 402 || status === 403 || status === 404;
}

export interface EmbeddingInput {
  id: string;
  content: string;
  author_username?: string | null;
}

/**
 * Builds the text that actually gets embedded.
 *
 * The author is prepended because on X the source carries real topical signal —
 * a post from a known Rust maintainer is about Rust even when the text alone is
 * ambiguous. The same shape must be used at query time or the vectors live in
 * different spaces.
 */
export function buildEmbeddingText(content: string, author?: string | null): string {
  const body = (content ?? '').trim();
  const text = author ? `@${author}: ${body}` : body;
  return text.slice(0, MAX_INPUT_CHARS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A reply we can't map back onto the inputs. Carries no status: it's an outage, never charged to rows. */
class MalformedEmbeddingResponse extends Error {}

/**
 * Puts each returned vector back with the input it belongs to, by `index`:
 * the API doesn't promise ordering. A misalignment would attach every bookmark
 * to the wrong vector, and nothing would throw.
 *
 * A missing `index` means 0. Google's OpenAI-compatible endpoint serializes
 * protobuf JSON, which leaves out fields equal to their default value, so the
 * first item arrives as `{object, embedding}` with no index (measured on prod,
 * Nov 2026). Kept so AI_BASE_URL can point there. A duplicate or missing slot
 * is still refused.
 */
export function alignVectors(
  expected: number,
  data: ReadonlyArray<{ index?: number | null; embedding: unknown }>
): number[][] {
  const byIndex = new Map<number, number[]>();
  for (const item of data) {
    const index = typeof item.index === 'number' ? item.index : 0;
    if (byIndex.has(index)) {
      throw new MalformedEmbeddingResponse(`Embedding API returned index ${index} twice`);
    }
    byIndex.set(index, item.embedding as number[]);
  }
  return Array.from({ length: expected }, (_, i) => {
    const vec = byIndex.get(i);
    if (!vec) throw new MalformedEmbeddingResponse(`Embedding API omitted index ${i}`);
    return vec;
  });
}

/**
 * Embeds a batch of strings. Retries transient failures; throws if the API is
 * still failing after MAX_RETRIES so the caller can decide whether a partial
 * result is acceptable.
 */
async function embedRaw(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const client = getAIClient();
  const model = embedModel();
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await client.embeddings.create({
        model,
        input: texts,
        dimensions: EMBEDDING_DIMENSIONS,
        // Plain floats: some OpenAI-compatible endpoints ignore base64.
        encoding_format: 'float',
      });

      // Not every OpenAI-compatible endpoint populates usage; pass what we get.
      const usage = (response as unknown as { usage?: { total_tokens?: number } }).usage;
      recordLlmSpend('system', 'embeddings.batch', usage?.total_tokens);

      return alignVectors(texts.length, response.data);
    } catch (err) {
      lastError = err;
      // The same request gets the same reply shape back; retrying only burns calls.
      if (err instanceof MalformedEmbeddingResponse) break;
      const status = (err as { status?: number })?.status;
      const retryable = status === 429 || status === undefined || (status >= 500 && status < 600);
      if (!retryable || attempt === MAX_RETRIES) break;
      await sleep(1000 * Math.pow(2, attempt));
    }
  }

  recordExternalApiError('embeddings.batch', lastError);
  throw lastError instanceof Error ? lastError : new Error('Embedding request failed');
}

/**
 * Embeds a single query string.
 *
 * Returns null rather than throwing: hybrid_search_bookmarks accepts a NULL
 * embedding and degrades to full-text search, so a transient embedding outage
 * makes search worse rather than broken.
 */
export async function embedQuery(query: string): Promise<number[] | null> {
  const text = query.trim();
  if (!text) return null;

  try {
    const [vector] = await embedRaw([text.slice(0, MAX_INPUT_CHARS)]);
    return vector ?? null;
  } catch (err) {
    console.error('[Embeddings] Query embedding failed, falling back to FTS:', err);
    return null;
  }
}

export interface EmbedResult {
  /** id -> vector, only for inputs that embedded successfully. */
  vectors: Map<string, number[]>;
  /** rejectedIds.length + transientIds.length */
  failed: number;
  /**
   * The API refused THIS input (400 / 413 / 422) while accepting other input
   * in the same run — retrying the same text won't help, so it is charged an
   * attempt.
   */
  rejectedIds: string[];
  /**
   * Lost to a failure that isn't about the row: 429 / 5xx / network /
   * incomplete response, an account-level refusal (401 / 402 / 403 / 404,
   * e.g. depleted prepaid credits), or an input refusal while the API can't
   * embed anything. Never charged: an outage must not retire a library.
   */
  transientIds: string[];
}

/**
 * Embeds bookmarks in batches.
 *
 * A failing batch is skipped rather than aborting the run: those bookmarks stay
 * with a NULL embedding and are picked up by the next backfill pass, which is
 * strictly better than losing the batches that already succeeded.
 *
 * A batch REJECTED by the API (non-transient) is retried one input at a time,
 * so one bad input is charged alone instead of failing — and eventually
 * retiring — the 99 others it happened to share a batch with.
 */
export async function embedBookmarks(inputs: EmbeddingInput[]): Promise<EmbedResult> {
  const vectors = new Map<string, number[]>();
  const transientIds: string[] = [];
  /** Refused as input; charged only if the API proves healthy in this run. */
  const candidateIds: string[] = [];
  const textOf = (b: EmbeddingInput) => buildEmbeddingText(b.content, b.author_username);

  let next = 0;
  /** Account-level failure: everything not yet embedded is lost to the outage. */
  const abandonFrom = (index: number) => {
    transientIds.push(...inputs.slice(index).map((b) => b.id));
    next = inputs.length;
  };

  while (next < inputs.length) {
    const start = next;
    const batch = inputs.slice(start, start + BATCH_SIZE);
    next = start + batch.length;

    try {
      const embedded = await embedRaw(batch.map(textOf));
      batch.forEach((b, idx) => {
        const vec = embedded[idx];
        if (vec) vectors.set(b.id, vec);
      });
    } catch (err) {
      console.error(
        `[Embeddings] Batch ${Math.floor(start / BATCH_SIZE) + 1} failed (${batch.length} bookmarks skipped):`,
        err instanceof Error ? err.message : err
      );
      if (isAccountFailure(err)) {
        abandonFrom(start);
      } else if (!isInputRejection(err)) {
        transientIds.push(...batch.map((b) => b.id));
      } else if (batch.length === 1) {
        candidateIds.push(batch[0].id);
      } else {
        // Retry one at a time so one bad input is charged alone instead of
        // failing (and eventually retiring) its batch-mates.
        for (let j = 0; j < batch.length; j++) {
          const b = batch[j];
          try {
            const [vec] = await embedRaw([textOf(b)]);
            vectors.set(b.id, vec);
          } catch (rowErr) {
            if (isAccountFailure(rowErr)) {
              abandonFrom(start + j);
              break;
            }
            (isInputRejection(rowErr) ? candidateIds : transientIds).push(b.id);
          }
        }
      }
    }
  }

  // A refusal is only about the row if the API works for other input: either
  // something embedded in this run, or a known-good canary does.
  let rejectedIds: string[] = [];
  if (candidateIds.length > 0) {
    const healthy = vectors.size > 0 || (await canaryEmbeds());
    if (healthy) rejectedIds = candidateIds;
    else transientIds.push(...candidateIds);
  }

  return { vectors, failed: rejectedIds.length + transientIds.length, rejectedIds, transientIds };
}

/** One tiny request that only fails when the API itself is unusable. */
async function canaryEmbeds(): Promise<boolean> {
  try {
    await embedRaw(['ok']);
    return true;
  } catch {
    return false;
  }
}

/** pgvector's text input format. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(',')}]`;
}

type PendingRow = EmbeddingInput & {
  embedding_attempts?: number | null;
  embedding_last_error_at?: string | null;
};

/**
 * Embeds a user's bookmarks that don't have a vector yet, and writes them back.
 *
 * Called after every sync and after extension ingest, and safe to call on a
 * schedule: it selects only rows with a NULL embedding (backed by a partial
 * index), so repeat calls on a fully-embedded library cost one cheap query.
 *
 * Failure state (migration 20261110020000): a row the API rejects is charged
 * an attempt; at MAX_EMBEDDING_ATTEMPTS it is no longer selected. Transient
 * failures are not charged and are reported as `retryable`; those rows stay
 * pending and the scheduler's backlog sweep (src/lib/scheduler.ts) retries them.
 *
 * Never throws. Embeddings are an enhancement to retrieval — hybrid search
 * degrades to full-text without them, so a failure here must not fail a sync
 * that already saved the user's bookmarks.
 */
export async function embedPendingBookmarks(
  userId: string,
  limit: number = 1000
): Promise<{ embedded: number; failed: number; retryable: number }> {
  // Imported here rather than at module scope so this file stays importable
  // from tests without pulling in the Supabase server client.
  const { createAdminClient } = await import('@/lib/supabase/server');
  const supabase = createAdminClient();

  const selectPending = (withAttempts: boolean) => {
    const q = supabase
      .from('bookmarks')
      .select(withAttempts ? 'id, content, author_username, embedding_attempts, embedding_last_error_at' : 'id, content, author_username')
      .eq('user_id', userId)
      .is('embedding', null);
    // Still served by idx_bookmarks_needs_embedding (user_id) WHERE embedding
    // IS NULL — the attempts check is a residual filter over few rows.
    return (withAttempts ? q.lt('embedding_attempts', MAX_EMBEDDING_ATTEMPTS) : q).limit(limit);
  };

  let tracked = true;
  let { data, error } = await selectPending(true);
  if (error) {
    // Deployed before migration 20261110020000? Embed without bookkeeping
    // rather than not at all.
    const legacy = await selectPending(false);
    if (!legacy.error) {
      console.warn('[Embeddings] embedding_attempts unavailable; running without failure tracking:', error.message);
      ({ data, error } = legacy);
      tracked = false;
    }
  }

  if (error) {
    console.error('[Embeddings] Failed to fetch pending bookmarks:', error.message);
    return { embedded: 0, failed: 0, retryable: 0 };
  }
  const pending = (data ?? []) as unknown as PendingRow[];
  if (!pending.length) return { embedded: 0, failed: 0, retryable: 0 };

  const { vectors, failed, rejectedIds, transientIds } = await embedBookmarks(pending);

  const rows = Array.from(vectors.entries()).map(([id, vector]) => ({
    id,
    embedding: toVectorLiteral(vector),
  }));

  // Chunked because the payload is ~10KB per row at 768 dims and a single
  // 1,000-row call would be a ~10MB request body.
  const WRITE_CHUNK = 200;
  let embedded = 0;
  let writeFailed = 0;
  const writtenIds: string[] = [];

  for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
    const chunk = rows.slice(i, i + WRITE_CHUNK);
    const { data: updated, error: writeError } = await supabase.rpc('set_bookmark_embeddings', {
      p_user_id: userId,
      p_rows: chunk,
    });

    if (writeError) {
      console.error('[Embeddings] Failed to write vectors:', writeError.message);
      writeFailed += chunk.length;
      continue;
    }
    embedded += updated ?? 0;
    writtenIds.push(...chunk.map((r) => r.id));
  }

  if (tracked) await recordAttempts(supabase, pending, rejectedIds, transientIds, writtenIds);

  console.log(`[Embeddings] user=${userId} embedded=${embedded} failed=${failed} writeFailed=${writeFailed}`);
  // A DB write failure is as transient as an API outage: worth a retry.
  return { embedded, failed: failed + writeFailed, retryable: transientIds.length + writeFailed };
}

/**
 * Failure bookkeeping. Best-effort: a failed write here only means a row is
 * retried once more than it needed to be.
 *
 * PostgREST can't express `attempts = attempts + 1`, so rejected rows are
 * grouped by the attempts value read with them (at most MAX groups). Two
 * overlapping runs on the same row could lose one increment — harmless.
 */
/**
 * `.in('id', …)` travels in the URL, and Supabase's gateway answers 400 once
 * that passes roughly 700 uuids (measured on production, Nov 11, 2026). A run
 * covers up to 1,000 rows, so one unchunked write silently recorded nothing.
 */
const IN_FILTER_CHUNK = 200;

function idChunks(ids: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_FILTER_CHUNK) out.push(ids.slice(i, i + IN_FILTER_CHUNK));
  return out;
}

async function recordAttempts(
  supabase: ReturnType<typeof import('@/lib/supabase/server').createAdminClient>,
  pending: PendingRow[],
  rejectedIds: string[],
  transientIds: string[],
  writtenIds: string[]
): Promise<void> {
  const byId = new Map(pending.map((r) => [r.id, r]));
  const now = new Date().toISOString();
  const writes: Array<PromiseLike<{ error: { message: string } | null }>> = [];

  const byAttempts = new Map<number, string[]>();
  for (const id of rejectedIds) {
    const next = (byId.get(id)?.embedding_attempts ?? 0) + 1;
    byAttempts.set(next, [...(byAttempts.get(next) ?? []), id]);
  }
  for (const [attempts, ids] of byAttempts) {
    for (const chunk of idChunks(ids)) {
      writes.push(
        supabase
          .from('bookmarks')
          .update({ embedding_attempts: attempts, embedding_last_error_at: now })
          .in('id', chunk)
          .is('embedding', null)
      );
    }
  }

  for (const chunk of idChunks(transientIds)) {
    writes.push(
      supabase.from('bookmarks').update({ embedding_last_error_at: now }).in('id', chunk).is('embedding', null)
    );
  }

  // Reset on success, only where there is something to reset.
  const recovered = writtenIds.filter((id) => {
    const row = byId.get(id);
    return (row?.embedding_attempts ?? 0) > 0 || row?.embedding_last_error_at != null;
  });
  for (const chunk of idChunks(recovered)) {
    writes.push(
      supabase
        .from('bookmarks')
        .update({ embedding_attempts: 0, embedding_last_error_at: null })
        .in('id', chunk)
    );
  }

  const results = await Promise.allSettled(writes);
  for (const r of results) {
    const message = r.status === 'rejected' ? String(r.reason) : r.value.error?.message;
    if (message) console.error('[Embeddings] Failed to record embedding attempts (non-fatal):', message);
  }
}

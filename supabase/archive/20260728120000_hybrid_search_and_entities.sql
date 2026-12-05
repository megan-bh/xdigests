-- Hybrid retrieval + entity graph.
--
-- Two changes, both aimed at the same weakness: retrieval is currently lexical
-- only (FTS -> LLM re-rank), so a query for "LLM evals" cannot reach a bookmark
-- that says "benchmark harness for language models".
--
-- 1. bookmarks.embedding + HNSW index, and hybrid_search_bookmarks() fusing
--    full-text and vector rankings with Reciprocal Rank Fusion.
-- 2. entities / bookmark_entities, populated by the classification pass that
--    already reads every new bookmark. Turns "what tools did people recommend"
--    from an LLM retrieval problem into a GROUP BY.
--
-- Deliberately NOT a knowledge graph: no communities (categories already are
-- one), no traversal, no graph database. See docs/graph-rag-assessment.md.

CREATE EXTENSION IF NOT EXISTS "vector";

-- ---------------------------------------------------------------------------
-- 1. Embeddings
-- ---------------------------------------------------------------------------
-- 768 dimensions, not the 1536 the old dropped column used: gemini-embedding-001
-- supports Matryoshka truncation, and 768 keeps the HNSW index roughly half the
-- size at negligible quality cost for short text. Changing this later means a
-- full re-embed, so it is pinned in src/lib/ai/embeddings.ts too.
ALTER TABLE bookmarks ADD COLUMN IF NOT EXISTS embedding vector(768);
ALTER TABLE bookmarks ADD COLUMN IF NOT EXISTS embedding_generated_at TIMESTAMPTZ;

COMMENT ON COLUMN bookmarks.embedding IS
  'gemini-embedding-001 @ 768 dims over "@author: content". NULL until the '
  'embedding pass runs; hybrid_search_bookmarks degrades to FTS-only for those.';

-- HNSW rather than IVFFlat: no training step (IVFFlat needs representative data
-- present before building, which fails on a fresh table), and better recall at
-- this scale. Cosine distance to match the normalized embeddings we store.
CREATE INDEX IF NOT EXISTS idx_bookmarks_embedding_hnsw
  ON bookmarks USING hnsw (embedding vector_cosine_ops);

-- Lets the embedding backfill find its work without scanning every row.
CREATE INDEX IF NOT EXISTS idx_bookmarks_needs_embedding
  ON bookmarks(user_id)
  WHERE embedding IS NULL;

-- ---------------------------------------------------------------------------
-- 2. Hybrid search: FTS + vector, fused with RRF
-- ---------------------------------------------------------------------------
-- RRF (score = sum of 1/(k + rank)) rather than score normalisation, because
-- ts_rank and cosine distance are not on comparable scales and any attempt to
-- normalise them needs per-corpus tuning. RRF only needs the orderings.
--
-- query_embedding is nullable on purpose: if the embedding API is down or the
-- corpus is not embedded yet, this degrades to pure FTS instead of returning
-- nothing.
CREATE OR REPLACE FUNCTION hybrid_search_bookmarks(
  match_user_id UUID,
  query_text TEXT,
  -- TEXT, not vector(768), and cast below. PostgREST serialises RPC arguments
  -- as JSON, and handing it an extension type is a reliable way to get an
  -- ambiguous-function or cast error at runtime. A '[0.1,0.2,...]' literal is
  -- unambiguous over the wire.
  query_embedding TEXT DEFAULT NULL,
  match_count INT DEFAULT 60,
  rrf_k INT DEFAULT 60,
  full_text_weight FLOAT DEFAULT 1.0,
  semantic_weight FLOAT DEFAULT 1.0,
  -- Cosine-distance cutoff for the vector arm. Nearest-neighbour search always
  -- returns *something*: without this, a query unrelated to anything in the
  -- library still comes back with arm_limit rows, and every one of them is then
  -- paid for in the downstream LLM re-rank. 0.6 distance is ~0.4 similarity,
  -- loose enough to keep genuine paraphrase matches.
  max_semantic_distance FLOAT DEFAULT 0.6
) RETURNS TABLE (
  id UUID,
  content TEXT,
  author_username TEXT,
  tweet_url TEXT,
  score FLOAT,
  matched_by TEXT
) AS $$
DECLARE
  -- Each arm retrieves deeper than the final cut so fusion has room to promote
  -- something ranked low by one arm and high by the other — the whole point.
  arm_limit INT := GREATEST(match_count * 2, 40);
  query_vec vector(768) := CASE
    WHEN query_embedding IS NULL OR query_embedding = '' THEN NULL
    ELSE query_embedding::vector
  END;
BEGIN
  RETURN QUERY
  WITH fts AS (
    SELECT
      b.id AS bid,
      ROW_NUMBER() OVER (
        ORDER BY ts_rank(to_tsvector('english', b.content),
                         websearch_to_tsquery('english', query_text)) DESC
      ) AS rank
    FROM bookmarks b
    WHERE b.user_id = match_user_id
      AND query_text IS NOT NULL
      AND query_text <> ''
      AND to_tsvector('english', b.content) @@ websearch_to_tsquery('english', query_text)
    LIMIT arm_limit
  ),
  semantic AS (
    SELECT
      b.id AS bid,
      ROW_NUMBER() OVER (ORDER BY b.embedding <=> query_vec) AS rank
    FROM bookmarks b
    WHERE b.user_id = match_user_id
      AND query_vec IS NOT NULL
      AND b.embedding IS NOT NULL
      AND (b.embedding <=> query_vec) <= max_semantic_distance
    ORDER BY b.embedding <=> query_vec
    LIMIT arm_limit
  ),
  fused AS (
    SELECT
      COALESCE(f.bid, s.bid) AS bid,
      COALESCE(1.0 / (rrf_k + f.rank), 0.0) * full_text_weight
        + COALESCE(1.0 / (rrf_k + s.rank), 0.0) * semantic_weight AS rrf_score,
      CASE
        WHEN f.bid IS NOT NULL AND s.bid IS NOT NULL THEN 'both'
        WHEN f.bid IS NOT NULL THEN 'fts'
        ELSE 'vector'
      END AS how
    FROM fts f
    FULL OUTER JOIN semantic s ON f.bid = s.bid
  )
  SELECT
    b.id,
    b.content,
    b.author_username,
    b.tweet_url,
    fused.rrf_score::FLOAT,
    fused.how
  FROM fused
  JOIN bookmarks b ON b.id = fused.bid
  ORDER BY fused.rrf_score DESC
  LIMIT match_count;
END;
$$ LANGUAGE plpgsql STABLE;

COMMENT ON FUNCTION hybrid_search_bookmarks IS
  'Reciprocal Rank Fusion over full-text and vector rankings. Falls back to '
  'FTS-only when query_embedding is NULL. matched_by reports which arm found '
  'each row, which is what makes retrieval regressions debuggable.';

-- ---------------------------------------------------------------------------
-- 3. Entities
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entities (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  -- Display form, first spelling wins ("Claude Code", not "claude code").
  name TEXT NOT NULL,
  -- Dedup key: lowercased, trimmed, punctuation-stripped.
  normalized_name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('tool', 'person', 'project', 'concept', 'company')),
  -- Denormalised so "top tools" is an index scan, not a join+aggregate.
  -- Maintained by trigger, so it cannot drift from the link table.
  mention_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  -- Deliberately NOT (user_id, normalized_name, type): the same name arriving
  -- as both 'tool' and 'project' across batches would fragment into two rows
  -- that mean the same thing. First type wins, same principle as the
  -- subcategory anti-fragmentation rules.
  UNIQUE (user_id, normalized_name)
);

CREATE INDEX IF NOT EXISTS idx_entities_user_type_count
  ON entities(user_id, type, mention_count DESC);
CREATE INDEX IF NOT EXISTS idx_entities_user_count
  ON entities(user_id, mention_count DESC);

CREATE TABLE IF NOT EXISTS bookmark_entities (
  bookmark_id UUID NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (bookmark_id, entity_id)
);

-- Reverse lookup: "which bookmarks mention this entity".
CREATE INDEX IF NOT EXISTS idx_bookmark_entities_entity ON bookmark_entities(entity_id);

-- An empty bookmark_entities set is ambiguous: it means either "not looked at
-- yet" or "looked at, genuinely has no named entities". Without this marker the
-- backfill would re-pay to examine every entity-less bookmark on every run.
ALTER TABLE bookmarks ADD COLUMN IF NOT EXISTS entities_extracted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_bookmarks_needs_entities
  ON bookmarks(user_id)
  WHERE entities_extracted_at IS NULL;

ALTER TABLE entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookmark_entities ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own entities" ON entities
  FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Service role can manage entities" ON entities
  FOR ALL USING (auth.role() = 'service_role');

-- bookmark_entities has no user_id of its own; ownership is inherited from the
-- bookmark, so the policy has to reach through.
CREATE POLICY "Users can view own bookmark entities" ON bookmark_entities
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM bookmarks b
      WHERE b.id = bookmark_entities.bookmark_id AND b.user_id = auth.uid()
    )
  );
CREATE POLICY "Service role can manage bookmark entities" ON bookmark_entities
  FOR ALL USING (auth.role() = 'service_role');

-- Keep mention_count honest under every path that touches the link table,
-- including cascade deletes when a bookmark is removed.
CREATE OR REPLACE FUNCTION sync_entity_mention_count() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE entities SET mention_count = mention_count + 1, updated_at = NOW()
    WHERE id = NEW.entity_id;
    RETURN NEW;
  ELSE
    UPDATE entities SET mention_count = GREATEST(mention_count - 1, 0), updated_at = NOW()
    WHERE id = OLD.entity_id;
    RETURN OLD;
  END IF;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_bookmark_entities_count ON bookmark_entities;
CREATE TRIGGER trg_bookmark_entities_count
  AFTER INSERT OR DELETE ON bookmark_entities
  FOR EACH ROW EXECUTE FUNCTION sync_entity_mention_count();

CREATE TRIGGER update_entities_updated_at
  BEFORE UPDATE ON entities
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ---------------------------------------------------------------------------
-- 4. Entity write path
-- ---------------------------------------------------------------------------
-- One call per bookmark, idempotent: re-classifying a bookmark replaces its
-- links rather than accumulating them. Entity rows are kept even at zero
-- mentions so the display spelling survives a re-classification.
CREATE OR REPLACE FUNCTION link_bookmark_entities(
  p_user_id UUID,
  p_bookmark_id UUID,
  p_entities JSONB
) RETURNS INT AS $$
DECLARE
  v_entity JSONB;
  v_entity_id UUID;
  v_normalized TEXT;
  v_linked INT := 0;
BEGIN
  DELETE FROM bookmark_entities WHERE bookmark_id = p_bookmark_id;

  FOR v_entity IN SELECT * FROM jsonb_array_elements(p_entities)
  LOOP
    v_normalized := lower(btrim(v_entity->>'name'));
    CONTINUE WHEN v_normalized IS NULL OR v_normalized = '' OR length(v_normalized) > 64;

    INSERT INTO entities (user_id, name, normalized_name, type)
    VALUES (
      p_user_id,
      btrim(v_entity->>'name'),
      v_normalized,
      COALESCE(v_entity->>'type', 'concept')
    )
    ON CONFLICT (user_id, normalized_name) DO UPDATE
      -- Touch a column so RETURNING yields the existing row's id.
      SET updated_at = NOW()
    RETURNING id INTO v_entity_id;

    INSERT INTO bookmark_entities (bookmark_id, entity_id)
    VALUES (p_bookmark_id, v_entity_id)
    ON CONFLICT DO NOTHING;

    v_linked := v_linked + 1;
  END LOOP;

  RETURN v_linked;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

REVOKE ALL ON FUNCTION link_bookmark_entities(UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION link_bookmark_entities(UUID, UUID, JSONB) TO service_role;

-- ---------------------------------------------------------------------------
-- 5. Bulk embedding write
-- ---------------------------------------------------------------------------
-- Backfilling a 5,000-bookmark library one UPDATE at a time is 5,000 round
-- trips. This takes a whole batch as JSON and applies it in a single statement.
-- Scoped by user_id so a caller cannot write vectors onto someone else's rows.
CREATE OR REPLACE FUNCTION set_bookmark_embeddings(
  p_user_id UUID,
  p_rows JSONB
) RETURNS INT AS $$
DECLARE
  v_updated INT;
BEGIN
  WITH incoming AS (
    SELECT * FROM jsonb_to_recordset(p_rows) AS x(id UUID, embedding TEXT)
  ),
  applied AS (
    UPDATE bookmarks b
    SET embedding = i.embedding::vector,
        embedding_generated_at = NOW()
    FROM incoming i
    WHERE b.id = i.id
      AND b.user_id = p_user_id
    RETURNING b.id
  )
  SELECT COUNT(*)::INT INTO v_updated FROM applied;

  RETURN v_updated;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

REVOKE ALL ON FUNCTION set_bookmark_embeddings(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION set_bookmark_embeddings(UUID, JSONB) TO service_role;

-- ---------------------------------------------------------------------------
-- Related entities (Jul 29, 2026)
--
-- "What else shows up alongside this?" — given one entity, the other entities
-- that appear in the same bookmarks, ranked by how many bookmarks they share.
--
-- This replaces a force-directed graph view that was built and removed. The
-- graph rendered every entity at once and coloured by community detection,
-- which looked impressive and answered nothing: in a force layout, position and
-- proximity are artifacts of the optimiser, not properties of the data, so
-- there is no relationship a reader can legitimately take from the picture. A
-- ranked list carries the one thing the graph could not — *how strong* each
-- connection is, as a number — and is navigable one hop at a time.
--
-- Note what this does and does not mean. Co-occurrence is "named in the same
-- bookmark", not "similar to". Two competing models that no single bookmark
-- mentions together will never appear here regardless of how alike they are;
-- that question belongs to the embeddings in hybrid_search_bookmarks.
--
-- Still not a knowledge graph: one hop, computed on demand, nothing stored.
-- See docs/graph-rag-assessment.md.
-- ---------------------------------------------------------------------------

-- The multi-layer graph this replaces. Dropped rather than left behind as an
-- unreferenced RPC that reads like a supported entry point.
DROP FUNCTION IF EXISTS library_graph(UUID, INT, BOOLEAN, BOOLEAN, BOOLEAN);

-- Kept from that work: the lookup below joins bookmark_entities by
-- bookmark_id, and only the entity_id direction was indexed.
CREATE INDEX IF NOT EXISTS idx_bookmark_entities_bookmark
  ON bookmark_entities(bookmark_id, entity_id);

CREATE OR REPLACE FUNCTION related_entities(
  match_user_id UUID,
  source_entity_id UUID,
  match_count INT DEFAULT 20
) RETURNS TABLE (
  id UUID,
  name TEXT,
  type TEXT,
  mention_count INT,
  shared_bookmarks INT
) AS $$
  SELECT
    other_entity.id,
    other_entity.name,
    other_entity.type,
    other_entity.mention_count,
    COUNT(*)::INT AS shared_bookmarks
  FROM bookmark_entities src
  -- Same bookmark, different entity. The inequality is what makes this
  -- "everything alongside it" rather than "itself, once per bookmark".
  JOIN bookmark_entities other
    ON other.bookmark_id = src.bookmark_id
   AND other.entity_id <> src.entity_id
  JOIN entities other_entity
    ON other_entity.id = other.entity_id
   AND other_entity.user_id = match_user_id
  -- Ownership of the *source* is checked too. RLS already scopes both tables,
  -- but without this an id belonging to another user would simply return an
  -- empty set rather than being rejected on its own terms.
  JOIN entities src_entity
    ON src_entity.id = src.entity_id
   AND src_entity.user_id = match_user_id
  WHERE src.entity_id = source_entity_id
  GROUP BY other_entity.id, other_entity.name, other_entity.type, other_entity.mention_count
  -- Shared count first: an entity mentioned everywhere would otherwise
  -- dominate every list purely by being common.
  ORDER BY shared_bookmarks DESC, other_entity.mention_count DESC, other_entity.name
  LIMIT match_count;
$$ LANGUAGE sql STABLE;

COMMENT ON FUNCTION related_entities IS
  'Entities co-occurring with a given entity, ranked by shared bookmark count. '
  'Co-occurrence, not semantic similarity — see hybrid_search_bookmarks for that.';

GRANT EXECUTE ON FUNCTION related_entities(UUID, UUID, INT) TO authenticated;

-- Improve full-text search to handle natural language queries better.
-- plainto_tsquery requires ALL terms to match (AND logic), which causes
-- queries like "top open source tools in AI agent memory" to return 0 results
-- because no bookmark contains every single word.
--
-- websearch_to_tsquery handles natural language more gracefully:
-- - "AI agent memory" → requires all three
-- - ai agent OR memory → supports OR
-- - Handles stop words, quoting, negation

-- Also add a broader OR-based search function as fallback
CREATE OR REPLACE FUNCTION search_bookmarks_fulltext(
  query TEXT,
  match_user_id UUID,
  match_count INTEGER DEFAULT 50
)
RETURNS TABLE (
  id UUID,
  content TEXT,
  author_username TEXT,
  tweet_url TEXT,
  rank REAL
) AS $$
BEGIN
  RETURN QUERY
  SELECT
    b.id,
    b.content,
    b.author_username,
    b.tweet_url,
    ts_rank(to_tsvector('english', b.content), websearch_to_tsquery('english', query)) AS rank
  FROM bookmarks b
  WHERE b.user_id = match_user_id
    AND to_tsvector('english', b.content) @@ websearch_to_tsquery('english', query)
  ORDER BY rank DESC
  LIMIT match_count;
END;
$$ LANGUAGE plpgsql;

-- OR-based fallback: matches bookmarks containing ANY of the query terms
-- Used when the primary search returns 0 results
CREATE OR REPLACE FUNCTION search_bookmarks_fulltext_any(
  query TEXT,
  match_user_id UUID,
  match_count INTEGER DEFAULT 50
)
RETURNS TABLE (
  id UUID,
  content TEXT,
  author_username TEXT,
  tweet_url TEXT,
  rank REAL
) AS $$
DECLARE
  or_query tsquery;
BEGIN
  -- Build OR query from individual words: 'ai' | 'agent' | 'memory'
  SELECT string_agg(lexeme, ' | ')::tsquery
  INTO or_query
  FROM unnest(to_tsvector('english', query)) AS t(lexeme, positions, weights);

  IF or_query IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    b.id,
    b.content,
    b.author_username,
    b.tweet_url,
    ts_rank(to_tsvector('english', b.content), or_query) AS rank
  FROM bookmarks b
  WHERE b.user_id = match_user_id
    AND to_tsvector('english', b.content) @@ or_query
  ORDER BY rank DESC
  LIMIT match_count;
END;
$$ LANGUAGE plpgsql;

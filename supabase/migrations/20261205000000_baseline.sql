-- xDigests database schema — the starting point for a new install.
--
-- One file builds everything the app needs on a fresh Supabase project:
-- tables, indexes, functions, triggers, row-level-security policies and
-- grants. It is a schema-only dump of the hosted service's database
-- (Dec 5, 2026), so it matches the code in this repository.
--
-- Apply it with the Supabase CLI:
--     supabase link --project-ref <your-project-ref>
--     supabase db push
-- or locally with `supabase start`, which runs it automatically.
--
-- Later schema changes are added as new files in this folder. The files in
-- ../archive are the historical changes that led here; they are kept for
-- reference and are NOT meant to be replayed.

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

COMMENT ON SCHEMA "public" IS 'standard public schema';



CREATE EXTENSION IF NOT EXISTS "pg_stat_statements" WITH SCHEMA "extensions";






CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA "extensions";






CREATE EXTENSION IF NOT EXISTS "supabase_vault" WITH SCHEMA "vault";






CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA "extensions";






CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "public";






CREATE OR REPLACE FUNCTION "public"."bookmark_months"("p_user_id" "uuid") RETURNS TABLE("month" "date", "count" bigint)
    LANGUAGE "sql" STABLE
    AS $$
  SELECT
    date_trunc('month', b.tweet_created_at)::DATE AS month,
    COUNT(*)::BIGINT AS count
  FROM bookmarks b
  WHERE b.user_id = p_user_id
    AND b.is_archived = FALSE
    AND b.tweet_created_at IS NOT NULL
  GROUP BY month
  ORDER BY month DESC;
$$;


ALTER FUNCTION "public"."bookmark_months"("p_user_id" "uuid") OWNER TO "postgres";


COMMENT ON FUNCTION "public"."bookmark_months"("p_user_id" "uuid") IS 'Server-side month histogram for the date sidebar. Replaces a select-all-timestamps-then-bucket-in-JS path that silently truncated at PostgREST''s 1000-row cap — users with more than 1K bookmarks were missing months.';



CREATE OR REPLACE FUNCTION "public"."evict_overflow_bookmarks"("p_user_id" "uuid", "p_keep" integer) RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_deleted INT;
BEGIN
  WITH total AS (
    SELECT count(*) AS n FROM bookmarks WHERE user_id = p_user_id
  ),
  victims AS (
    SELECT id FROM bookmarks
    WHERE user_id = p_user_id
      AND NOT is_starred
      AND NOT is_archived
      AND COALESCE(user_notes, '') = ''
      -- Unknown source on a filed row (written by code that predates this
      -- column) counts as the user's: never delete what might be curated.
      AND NOT (
        COALESCE(category_source, 'user') = 'user'
        AND (user_category_id IS NOT NULL OR user_subcategory_id IS NOT NULL)
      )
    ORDER BY bookmarked_at ASC
    LIMIT GREATEST((SELECT n FROM total) - p_keep, 0)
  ),
  deleted AS (
    DELETE FROM bookmarks b USING victims v WHERE b.id = v.id RETURNING b.id
  )
  SELECT count(*)::INT INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$;


ALTER FUNCTION "public"."evict_overflow_bookmarks"("p_user_id" "uuid", "p_keep" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."finish_cli_sync"("p_job_id" "uuid", "p_succeeded" boolean, "p_cursor" "text" DEFAULT NULL::"text", "p_new_bookmarks" integer DEFAULT 0, "p_import_complete" boolean DEFAULT false) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'finish_cli_sync: not authenticated' USING ERRCODE = '42501';
  END IF;

  -- sync_jobs is active-only: a terminal state is a deleted row.
  IF p_job_id IS NOT NULL THEN
    DELETE FROM sync_jobs WHERE id = p_job_id AND user_id = v_uid;
  END IF;

  IF NOT COALESCE(p_succeeded, FALSE) THEN
    RETURN;
  END IF;

  UPDATE profiles SET
    last_sync_at = now(),
    bookmarks_count = (SELECT count(*) FROM bookmarks WHERE user_id = v_uid),
    last_sync_cursor = COALESCE(NULLIF(p_cursor, ''), last_sync_cursor),
    backfill_complete = COALESCE(backfill_complete, FALSE) OR COALESCE(p_import_complete, FALSE),
    sync_resume_token = CASE WHEN p_import_complete THEN NULL ELSE sync_resume_token END,
    sync_resume_token_at = CASE WHEN p_import_complete THEN NULL ELSE sync_resume_token_at END,
    updated_at = now()
  WHERE id = v_uid;

  IF COALESCE(p_new_bookmarks, 0) > 0 THEN
    -- Same period key as the server (src/lib/usage-period.ts): UTC month start.
    PERFORM increment_sync_usage(
      v_uid,
      (date_trunc('month', now() AT TIME ZONE 'utc'))::date,
      p_new_bookmarks,
      0
    );
  END IF;
END;
$$;


ALTER FUNCTION "public"."finish_cli_sync"("p_job_id" "uuid", "p_succeeded" boolean, "p_cursor" "text", "p_new_bookmarks" integer, "p_import_complete" boolean) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."hybrid_search_bookmarks"("match_user_id" "uuid", "query_text" "text", "query_embedding" "text" DEFAULT NULL::"text", "match_count" integer DEFAULT 60, "rrf_k" integer DEFAULT 60, "full_text_weight" double precision DEFAULT 1.0, "semantic_weight" double precision DEFAULT 1.0, "max_semantic_distance" double precision DEFAULT 0.6) RETURNS TABLE("id" "uuid", "content" "text", "author_username" "text", "tweet_url" "text", "score" double precision, "matched_by" "text")
    LANGUAGE "plpgsql" STABLE
    AS $$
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
$$;


ALTER FUNCTION "public"."hybrid_search_bookmarks"("match_user_id" "uuid", "query_text" "text", "query_embedding" "text", "match_count" integer, "rrf_k" integer, "full_text_weight" double precision, "semantic_weight" double precision, "max_semantic_distance" double precision) OWNER TO "postgres";


COMMENT ON FUNCTION "public"."hybrid_search_bookmarks"("match_user_id" "uuid", "query_text" "text", "query_embedding" "text", "match_count" integer, "rrf_k" integer, "full_text_weight" double precision, "semantic_weight" double precision, "max_semantic_distance" double precision) IS 'Reciprocal Rank Fusion over full-text and vector rankings. Falls back to FTS-only when query_embedding is NULL. matched_by reports which arm found each row, which is what makes retrieval regressions debuggable.';



CREATE OR REPLACE FUNCTION "public"."increment_sync_usage"("p_user_id" "uuid", "p_period_start" "date", "p_count" integer, "p_posts_read" integer DEFAULT 0) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
BEGIN
  INSERT INTO sync_usage (user_id, period_start, bookmarks_synced, posts_read)
  VALUES (p_user_id, p_period_start, p_count, p_posts_read)
  ON CONFLICT (user_id, period_start)
  DO UPDATE SET
    bookmarks_synced = sync_usage.bookmarks_synced + p_count,
    posts_read       = sync_usage.posts_read + p_posts_read,
    updated_at       = NOW();
END;
$$;


ALTER FUNCTION "public"."increment_sync_usage"("p_user_id" "uuid", "p_period_start" "date", "p_count" integer, "p_posts_read" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."link_bookmark_entities"("p_user_id" "uuid", "p_bookmark_id" "uuid", "p_entities" "jsonb") RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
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
$$;


ALTER FUNCTION "public"."link_bookmark_entities"("p_user_id" "uuid", "p_bookmark_id" "uuid", "p_entities" "jsonb") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."related_entities"("match_user_id" "uuid", "source_entity_id" "uuid", "match_count" integer DEFAULT 20) RETURNS TABLE("id" "uuid", "name" "text", "type" "text", "mention_count" integer, "shared_bookmarks" integer)
    LANGUAGE "sql" STABLE
    AS $$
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
$$;


ALTER FUNCTION "public"."related_entities"("match_user_id" "uuid", "source_entity_id" "uuid", "match_count" integer) OWNER TO "postgres";


COMMENT ON FUNCTION "public"."related_entities"("match_user_id" "uuid", "source_entity_id" "uuid", "match_count" integer) IS 'Entities co-occurring with a given entity, ranked by shared bookmark count. Co-occurrence, not semantic similarity — see hybrid_search_bookmarks for that.';



CREATE OR REPLACE FUNCTION "public"."search_bookmarks_fulltext"("query" "text", "match_user_id" "uuid", "match_count" integer DEFAULT 50) RETURNS TABLE("id" "uuid", "content" "text", "author_username" "text", "tweet_url" "text", "rank" real)
    LANGUAGE "plpgsql"
    AS $$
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
$$;


ALTER FUNCTION "public"."search_bookmarks_fulltext"("query" "text", "match_user_id" "uuid", "match_count" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."search_bookmarks_fulltext_any"("query" "text", "match_user_id" "uuid", "match_count" integer DEFAULT 50) RETURNS TABLE("id" "uuid", "content" "text", "author_username" "text", "tweet_url" "text", "rank" real)
    LANGUAGE "plpgsql"
    AS $$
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
$$;


ALTER FUNCTION "public"."search_bookmarks_fulltext_any"("query" "text", "match_user_id" "uuid", "match_count" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."set_bookmark_embeddings"("p_user_id" "uuid", "p_rows" "jsonb") RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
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
$$;


ALTER FUNCTION "public"."set_bookmark_embeddings"("p_user_id" "uuid", "p_rows" "jsonb") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."sync_entity_mention_count"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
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
$$;


ALTER FUNCTION "public"."sync_entity_mention_count"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."top_authors"("p_user_id" "uuid", "p_limit" integer DEFAULT 30) RETURNS TABLE("author_username" "text", "author_name" "text", "author_avatar_url" "text", "count" bigint)
    LANGUAGE "sql" STABLE
    AS $$
  SELECT
    b.author_username,
    -- MAX() rather than including these in GROUP BY: same author can have
    -- rows where name/avatar drifted over time (rename, new pfp). We want
    -- one row per username, using whatever the latest-looking value is.
    MAX(b.author_name) AS author_name,
    MAX(b.author_avatar_url) AS author_avatar_url,
    COUNT(*)::BIGINT AS count
  FROM bookmarks b
  WHERE b.user_id = p_user_id
  GROUP BY b.author_username
  ORDER BY count DESC, b.author_username ASC
  LIMIT p_limit;
$$;


ALTER FUNCTION "public"."top_authors"("p_user_id" "uuid", "p_limit" integer) OWNER TO "postgres";


COMMENT ON FUNCTION "public"."top_authors"("p_user_id" "uuid", "p_limit" integer) IS 'Server-side author histogram with name + avatar. Replaces a select-all-then-count-in-JS path that silently truncated at PostgREST''s 1000-row cap. Uses idx_bookmarks_author_username.';



CREATE OR REPLACE FUNCTION "public"."top_tags"("p_user_id" "uuid", "p_limit" integer DEFAULT 30) RETURNS TABLE("tag" "text", "count" bigint)
    LANGUAGE "sql" STABLE
    AS $$
  SELECT
    unnest(b.tags) AS tag,
    COUNT(*)::BIGINT AS count
  FROM bookmarks b
  WHERE b.user_id = p_user_id
    AND b.tags IS NOT NULL
  GROUP BY tag
  ORDER BY count DESC, tag ASC
  LIMIT p_limit;
$$;


ALTER FUNCTION "public"."top_tags"("p_user_id" "uuid", "p_limit" integer) OWNER TO "postgres";


COMMENT ON FUNCTION "public"."top_tags"("p_user_id" "uuid", "p_limit" integer) IS 'Server-side tag histogram. Replaces a select-all-then-count-in-JS path that silently truncated at PostgREST''s 1000-row cap (wrong top tags for anyone with a real library) and shipped hundreds of KB per request. Uses idx_bookmarks_user_id.';



CREATE OR REPLACE FUNCTION "public"."try_consume_studio_question"("p_user_id" "uuid", "p_period_start" "date", "p_limit" integer) RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_ok BOOLEAN := false;
BEGIN
  IF p_limit <= 0 THEN
    RETURN false;
  END IF;

  INSERT INTO sync_usage (user_id, period_start, bookmarks_synced, posts_read, studio_questions)
  VALUES (p_user_id, p_period_start, 0, 0, 1)
  ON CONFLICT (user_id, period_start)
  DO UPDATE SET
    studio_questions = sync_usage.studio_questions + 1,
    updated_at       = NOW()
  WHERE sync_usage.studio_questions < p_limit
  RETURNING true INTO v_ok;

  RETURN COALESCE(v_ok, false);
END;
$$;


ALTER FUNCTION "public"."try_consume_studio_question"("p_user_id" "uuid", "p_period_start" "date", "p_limit" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."update_updated_at_column"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;


ALTER FUNCTION "public"."update_updated_at_column"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."upsert_bookmarks"("p_user_id" "uuid", "p_bookmarks" "jsonb") RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_inserted INT;
BEGIN
  WITH raw AS (
    SELECT x.*, row_number() OVER () AS rn
    FROM jsonb_to_recordset(p_bookmarks) AS x(
      tweet_id TEXT,
      author_id TEXT,
      author_username TEXT,
      author_name TEXT,
      author_avatar_url TEXT,
      content TEXT,
      tweet_url TEXT,
      tweet_created_at TIMESTAMPTZ,
      bookmarked_at TIMESTAMPTZ,
      likes_count INTEGER,
      retweets_count INTEGER,
      replies_count INTEGER,
      quotes_count INTEGER,
      has_media BOOLEAN,
      media_type TEXT,
      media_urls JSONB,
      urls JSONB,
      conversation_id TEXT,
      in_reply_to_user_id TEXT,
      is_thread_start BOOLEAN
    )
  ),
  -- A single batch can legitimately contain the same tweet twice (X has been
  -- observed repeating an item across page boundaries). ON CONFLICT cannot
  -- touch the same row twice in one statement, so de-duplicate first —
  -- otherwise one repeat aborts the entire batch. First occurrence wins.
  incoming AS (
    SELECT DISTINCT ON (raw.tweet_id) raw.*
    FROM raw
    ORDER BY raw.tweet_id, raw.rn
  ),
  upserted AS (
    INSERT INTO bookmarks (
      user_id, tweet_id, author_id, author_username, author_name,
      author_avatar_url, content, tweet_url, tweet_created_at, bookmarked_at,
      likes_count, retweets_count, replies_count, quotes_count,
      has_media, media_type, media_urls, urls,
      conversation_id, in_reply_to_user_id, is_thread_start
    )
    SELECT
      p_user_id, i.tweet_id, i.author_id, COALESCE(i.author_username, 'unknown'),
      i.author_name, i.author_avatar_url, COALESCE(i.content, ''), i.tweet_url,
      i.tweet_created_at, COALESCE(i.bookmarked_at, NOW()),
      COALESCE(i.likes_count, 0), COALESCE(i.retweets_count, 0),
      COALESCE(i.replies_count, 0), COALESCE(i.quotes_count, 0),
      COALESCE(i.has_media, false), i.media_type, i.media_urls, i.urls,
      i.conversation_id, i.in_reply_to_user_id, COALESCE(i.is_thread_start, false)
    FROM incoming i
    ON CONFLICT (user_id, tweet_id) DO UPDATE SET
      -- X owns these: refresh them so engagement counts and edits stay current.
      author_id          = EXCLUDED.author_id,
      -- ...except when the incoming username is a placeholder. When X omits the
      -- author expansion (suspended/deleted account, dropped expansion) the API
      -- transformer emits 'unknown', which would otherwise overwrite a good
      -- username captured earlier by the extension.
      author_username    = COALESCE(
                             NULLIF(NULLIF(EXCLUDED.author_username, 'unknown'), ''),
                             bookmarks.author_username
                           ),
      author_name        = EXCLUDED.author_name,
      author_avatar_url  = EXCLUDED.author_avatar_url,
      content            = EXCLUDED.content,
      -- tweet_url embeds the username, so a placeholder author poisons it too.
      tweet_url          = CASE
                             WHEN EXCLUDED.tweet_url LIKE '%/unknown/status/%'
                               OR EXCLUDED.tweet_url LIKE '%x.com//status/%'
                             THEN bookmarks.tweet_url
                             ELSE EXCLUDED.tweet_url
                           END,
      tweet_created_at   = EXCLUDED.tweet_created_at,
      likes_count        = EXCLUDED.likes_count,
      retweets_count     = EXCLUDED.retweets_count,
      replies_count      = EXCLUDED.replies_count,
      quotes_count       = EXCLUDED.quotes_count,
      has_media          = EXCLUDED.has_media,
      media_type         = EXCLUDED.media_type,
      media_urls         = EXCLUDED.media_urls,
      urls               = EXCLUDED.urls,
      conversation_id    = EXCLUDED.conversation_id,
      in_reply_to_user_id = EXCLUDED.in_reply_to_user_id,
      is_thread_start    = EXCLUDED.is_thread_start,
      updated_at         = NOW()
      -- Deliberately NOT updated, and the reason this function exists:
      --   bookmarked_at, imported_at  — first write wins, preserves ordering
      --   is_read, is_starred, is_archived, user_notes — user's own state
      --   user_category_id, user_subcategory_id — manual filing
      --   category, tags, summary, read_time_minutes — AI output, costly to redo
    RETURNING (xmax = 0) AS was_insert
  )
  SELECT COUNT(*)::INT INTO v_inserted FROM upserted WHERE was_insert;

  RETURN v_inserted;
END;
$$;


ALTER FUNCTION "public"."upsert_bookmarks"("p_user_id" "uuid", "p_bookmarks" "jsonb") OWNER TO "postgres";


COMMENT ON FUNCTION "public"."upsert_bookmarks"("p_user_id" "uuid", "p_bookmarks" "jsonb") IS 'Canonical bookmark merge for both the X API sync and the extension ingest. Returns the count of rows genuinely inserted (not updated).';



CREATE OR REPLACE FUNCTION "public"."upsert_my_bookmarks"("p_bookmarks" "jsonb") RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'upsert_my_bookmarks: not authenticated' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_bookmarks) IS DISTINCT FROM 'array' OR jsonb_array_length(p_bookmarks) > 1000 THEN
    RAISE EXCEPTION 'upsert_my_bookmarks: expected an array of at most 1000 bookmarks' USING ERRCODE = '22023';
  END IF;
  RETURN upsert_bookmarks(v_uid, p_bookmarks);
END;
$$;


ALTER FUNCTION "public"."upsert_my_bookmarks"("p_bookmarks" "jsonb") OWNER TO "postgres";

SET default_tablespace = '';

SET default_table_access_method = "heap";


CREATE TABLE IF NOT EXISTS "public"."bookmark_entities" (
    "bookmark_id" "uuid" NOT NULL,
    "entity_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."bookmark_entities" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."bookmarks" (
    "id" "uuid" DEFAULT "extensions"."uuid_generate_v4"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "tweet_id" "text" NOT NULL,
    "author_id" "text" NOT NULL,
    "author_username" "text" NOT NULL,
    "author_name" "text",
    "author_avatar_url" "text",
    "content" "text" NOT NULL,
    "tweet_url" "text" NOT NULL,
    "tweet_created_at" timestamp with time zone,
    "bookmarked_at" timestamp with time zone,
    "imported_at" timestamp with time zone DEFAULT "now"(),
    "likes_count" integer DEFAULT 0,
    "retweets_count" integer DEFAULT 0,
    "replies_count" integer DEFAULT 0,
    "quotes_count" integer DEFAULT 0,
    "has_media" boolean DEFAULT false,
    "media_type" "text",
    "media_urls" "jsonb",
    "urls" "jsonb",
    "conversation_id" "text",
    "in_reply_to_user_id" "text",
    "is_thread_start" boolean DEFAULT false,
    "thread_position" integer,
    "category" "text",
    "tags" "text"[],
    "summary" "text",
    "is_read" boolean DEFAULT false,
    "is_starred" boolean DEFAULT false,
    "is_archived" boolean DEFAULT false,
    "user_notes" "text",
    "user_category_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "subcategory" "text",
    "user_subcategory_id" "uuid",
    "read_time_minutes" integer,
    "embedding" "public"."vector"(768),
    "embedding_generated_at" timestamp with time zone,
    "entities_extracted_at" timestamp with time zone,
    "category_source" "text",
    "embedding_attempts" smallint DEFAULT 0 NOT NULL,
    "embedding_last_error_at" timestamp with time zone,
    CONSTRAINT "bookmarks_category_source_check" CHECK (("category_source" = ANY (ARRAY['ai'::"text", 'user'::"text"])))
);


ALTER TABLE "public"."bookmarks" OWNER TO "postgres";


COMMENT ON COLUMN "public"."bookmarks"."embedding" IS 'gemini-embedding-001 @ 768 dims over "@author: content". NULL until the embedding pass runs; hybrid_search_bookmarks degrades to FTS-only for those.';



CREATE TABLE IF NOT EXISTS "public"."categories" (
    "id" "uuid" DEFAULT "extensions"."uuid_generate_v4"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "color" "text" DEFAULT '#3b82f6'::"text" NOT NULL,
    "icon" "text",
    "is_auto" boolean DEFAULT false,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "parent_id" "uuid"
);


ALTER TABLE "public"."categories" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."category_briefs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "category_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "content" "jsonb" NOT NULL,
    "bookmark_count_at_generation" integer NOT NULL,
    "bookmark_ids" "uuid"[] NOT NULL,
    "model" "text" DEFAULT 'grok-4-1-fast'::"text" NOT NULL,
    "tokens_used" integer,
    "generated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."category_briefs" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."category_suppressions" (
    "user_id" "uuid" NOT NULL,
    "normalized_name" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "category_suppressions_normalized_name_check" CHECK (("normalized_name" <> ''::"text"))
);


ALTER TABLE "public"."category_suppressions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."contact_messages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "email" "text" NOT NULL,
    "message" "text" NOT NULL,
    "source" "text" DEFAULT 'landing'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."contact_messages" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."digests" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "digest_date" "date" DEFAULT CURRENT_DATE NOT NULL,
    "bookmark_ids" "uuid"[] NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."digests" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."entities" (
    "id" "uuid" DEFAULT "extensions"."uuid_generate_v4"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "normalized_name" "text" NOT NULL,
    "type" "text" NOT NULL,
    "mention_count" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    CONSTRAINT "entities_type_check" CHECK (("type" = ANY (ARRAY['tool'::"text", 'person'::"text", 'project'::"text", 'concept'::"text", 'company'::"text"])))
);


ALTER TABLE "public"."entities" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."extension_api_keys" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "key_hash" "text" NOT NULL,
    "key_prefix" "text" NOT NULL,
    "name" "text" DEFAULT 'Default'::"text",
    "last_used_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "revoked_at" timestamp with time zone
);


ALTER TABLE "public"."extension_api_keys" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."growth_events" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_name" "text" NOT NULL,
    "user_id" "uuid",
    "source" "text",
    "campaign" "text",
    "referrer_host" "text",
    "metadata" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "growth_events_event_name_check" CHECK (("event_name" = ANY (ARRAY['oauth_started'::"text", 'signup_completed'::"text", 'bookmark_import_completed'::"text", 'first_search_submitted'::"text", 'first_studio_answered'::"text"])))
);


ALTER TABLE "public"."growth_events" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."ops_flags" (
    "key" "text" NOT NULL,
    "detail" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."ops_flags" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."profiles" (
    "id" "uuid" NOT NULL,
    "x_username" "text",
    "x_user_id" "text",
    "x_name" "text",
    "x_avatar_url" "text",
    "x_access_token_encrypted" "text",
    "x_refresh_token_encrypted" "text",
    "x_token_expires_at" timestamp with time zone,
    "last_sync_at" timestamp with time zone,
    "last_sync_cursor" "text",
    "bookmarks_count" integer DEFAULT 0,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "api_depth_limit_hit" boolean DEFAULT false NOT NULL,
    "sync_resume_token" "text",
    "sync_resume_token_at" timestamp with time zone,
    "backfill_complete" boolean DEFAULT false NOT NULL,
    "post_upgrade_syncs" integer DEFAULT 0 NOT NULL,
    "import_notice_dismissed" "text",
    "read_queue" "jsonb",
    CONSTRAINT "profiles_import_notice_dismissed_check" CHECK ((("import_notice_dismissed" IS NULL) OR ("import_notice_dismissed" = ANY (ARRAY['plan_cap'::"text", 'deep_import'::"text"]))))
);


ALTER TABLE "public"."profiles" OWNER TO "postgres";


COMMENT ON COLUMN "public"."profiles"."api_depth_limit_hit" IS 'True when a full-history API sync exhausted pagination at X''s ~800-bookmark ceiling, meaning the user has older bookmarks only the extension can reach.';



COMMENT ON COLUMN "public"."profiles"."sync_resume_token" IS 'X API pagination_token to resume an interrupted backfill. NULL when no backfill is in flight.';



COMMENT ON COLUMN "public"."profiles"."sync_resume_token_at" IS 'When sync_resume_token was issued. X expires pagination cursors, so a stale token is discarded rather than retried forever.';



COMMENT ON COLUMN "public"."profiles"."read_queue" IS 'Today''s Read queue: {day, ids, later, prev}. Server-written; see src/lib/read-queue.ts.';



CREATE TABLE IF NOT EXISTS "public"."studio_conversations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "title" "text" NOT NULL,
    "messages" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."studio_conversations" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."subscriptions" (
    "id" "uuid" DEFAULT "extensions"."uuid_generate_v4"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "dodo_customer_id" "text",
    "dodo_subscription_id" "text",
    "status" "text" DEFAULT 'inactive'::"text" NOT NULL,
    "current_period_start" timestamp with time zone,
    "current_period_end" timestamp with time zone,
    "cancel_at_period_end" boolean DEFAULT false,
    "canceled_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "plan_tier" "text" DEFAULT 'free'::"text",
    CONSTRAINT "subscriptions_plan_tier_check" CHECK (("plan_tier" = ANY (ARRAY['free'::"text", 'pro_monthly'::"text", 'pro_annual'::"text", 'premium_monthly'::"text", 'premium_annual'::"text"]))),
    CONSTRAINT "subscriptions_status_check" CHECK (("status" = ANY (ARRAY['inactive'::"text", 'active'::"text", 'canceled'::"text", 'past_due'::"text", 'trialing'::"text"])))
);


ALTER TABLE "public"."subscriptions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."sync_jobs" (
    "id" "uuid" DEFAULT "extensions"."uuid_generate_v4"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "job_type" "text" DEFAULT 'bookmarks_sync'::"text" NOT NULL,
    "started_at" timestamp with time zone,
    "completed_at" timestamp with time zone,
    "items_processed" integer DEFAULT 0,
    "items_total" integer,
    "error_message" "text",
    "created_at" timestamp with time zone DEFAULT "now"(),
    CONSTRAINT "sync_jobs_job_type_check" CHECK (("job_type" = ANY (ARRAY['bookmarks_sync'::"text", 'embedding_generation'::"text"]))),
    CONSTRAINT "sync_jobs_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'running'::"text", 'completed'::"text", 'failed'::"text"])))
);


ALTER TABLE "public"."sync_jobs" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."sync_usage" (
    "id" "uuid" DEFAULT "extensions"."uuid_generate_v4"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "period_start" "date" NOT NULL,
    "bookmarks_synced" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "posts_read" integer DEFAULT 0 NOT NULL,
    "studio_questions" integer DEFAULT 0 NOT NULL
);


ALTER TABLE "public"."sync_usage" OWNER TO "postgres";


COMMENT ON COLUMN "public"."sync_usage"."posts_read" IS 'Posts actually read from the X API this period. Billing driver at $0.001/post (owned reads); bookmarks_synced counts only rows newly written.';



COMMENT ON COLUMN "public"."sync_usage"."studio_questions" IS 'Studio questions asked this period. Capped per plan (plans.ts studioMonthlyQuestions); refused attempts are not counted.';



ALTER TABLE ONLY "public"."bookmark_entities"
    ADD CONSTRAINT "bookmark_entities_pkey" PRIMARY KEY ("bookmark_id", "entity_id");



ALTER TABLE ONLY "public"."bookmarks"
    ADD CONSTRAINT "bookmarks_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."bookmarks"
    ADD CONSTRAINT "bookmarks_user_id_tweet_id_key" UNIQUE ("user_id", "tweet_id");



ALTER TABLE ONLY "public"."categories"
    ADD CONSTRAINT "categories_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."categories"
    ADD CONSTRAINT "categories_user_id_parent_id_name_key" UNIQUE NULLS NOT DISTINCT ("user_id", "parent_id", "name");



ALTER TABLE ONLY "public"."category_briefs"
    ADD CONSTRAINT "category_briefs_category_id_key" UNIQUE ("category_id");



ALTER TABLE ONLY "public"."category_briefs"
    ADD CONSTRAINT "category_briefs_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."category_suppressions"
    ADD CONSTRAINT "category_suppressions_pkey" PRIMARY KEY ("user_id", "normalized_name");



ALTER TABLE ONLY "public"."contact_messages"
    ADD CONSTRAINT "contact_messages_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."digests"
    ADD CONSTRAINT "digests_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."digests"
    ADD CONSTRAINT "digests_user_id_digest_date_key" UNIQUE ("user_id", "digest_date");



ALTER TABLE ONLY "public"."entities"
    ADD CONSTRAINT "entities_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."entities"
    ADD CONSTRAINT "entities_user_id_normalized_name_key" UNIQUE ("user_id", "normalized_name");



ALTER TABLE ONLY "public"."extension_api_keys"
    ADD CONSTRAINT "extension_api_keys_key_hash_key" UNIQUE ("key_hash");



ALTER TABLE ONLY "public"."extension_api_keys"
    ADD CONSTRAINT "extension_api_keys_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."growth_events"
    ADD CONSTRAINT "growth_events_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."ops_flags"
    ADD CONSTRAINT "ops_flags_pkey" PRIMARY KEY ("key");



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_x_user_id_key" UNIQUE ("x_user_id");



ALTER TABLE ONLY "public"."studio_conversations"
    ADD CONSTRAINT "studio_conversations_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_stripe_customer_id_key" UNIQUE ("dodo_customer_id");



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_stripe_subscription_id_key" UNIQUE ("dodo_subscription_id");



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_user_id_key" UNIQUE ("user_id");



ALTER TABLE ONLY "public"."sync_jobs"
    ADD CONSTRAINT "sync_jobs_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."sync_usage"
    ADD CONSTRAINT "sync_usage_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."sync_usage"
    ADD CONSTRAINT "sync_usage_user_id_period_start_key" UNIQUE ("user_id", "period_start");



CREATE INDEX "idx_bookmark_entities_bookmark" ON "public"."bookmark_entities" USING "btree" ("bookmark_id", "entity_id");



CREATE INDEX "idx_bookmark_entities_entity" ON "public"."bookmark_entities" USING "btree" ("entity_id");



CREATE INDEX "idx_bookmarks_author_username" ON "public"."bookmarks" USING "btree" ("author_username");



CREATE INDEX "idx_bookmarks_category" ON "public"."bookmarks" USING "btree" ("user_id", "category");



CREATE INDEX "idx_bookmarks_content_fts" ON "public"."bookmarks" USING "gin" ("to_tsvector"('"english"'::"regconfig", "content"));



CREATE INDEX "idx_bookmarks_embedding_hnsw" ON "public"."bookmarks" USING "hnsw" ("embedding" "public"."vector_cosine_ops");



CREATE INDEX "idx_bookmarks_evictable_v2" ON "public"."bookmarks" USING "btree" ("user_id", "bookmarked_at") WHERE ((NOT "is_starred") AND (NOT "is_archived") AND (COALESCE("user_notes", ''::"text") = ''::"text") AND (NOT ((COALESCE("category_source", 'user'::"text") = 'user'::"text") AND (("user_category_id" IS NOT NULL) OR ("user_subcategory_id" IS NOT NULL)))));



CREATE INDEX "idx_bookmarks_is_read" ON "public"."bookmarks" USING "btree" ("user_id", "is_read");



CREATE INDEX "idx_bookmarks_is_starred" ON "public"."bookmarks" USING "btree" ("user_id", "is_starred") WHERE ("is_starred" = true);



CREATE INDEX "idx_bookmarks_needs_embedding" ON "public"."bookmarks" USING "btree" ("user_id") WHERE ("embedding" IS NULL);



CREATE INDEX "idx_bookmarks_needs_entities" ON "public"."bookmarks" USING "btree" ("user_id") WHERE ("entities_extracted_at" IS NULL);



CREATE INDEX "idx_bookmarks_subcategory_id" ON "public"."bookmarks" USING "btree" ("user_subcategory_id") WHERE ("user_subcategory_id" IS NOT NULL);



CREATE INDEX "idx_bookmarks_tweet_created_at" ON "public"."bookmarks" USING "btree" ("tweet_created_at" DESC);



CREATE INDEX "idx_bookmarks_user_bookmarked_at" ON "public"."bookmarks" USING "btree" ("user_id", "bookmarked_at" DESC) WHERE ("is_archived" = false);



CREATE INDEX "idx_bookmarks_user_id" ON "public"."bookmarks" USING "btree" ("user_id");



CREATE INDEX "idx_categories_parent_id" ON "public"."categories" USING "btree" ("parent_id") WHERE ("parent_id" IS NOT NULL);



CREATE INDEX "idx_category_briefs_category" ON "public"."category_briefs" USING "btree" ("category_id");



CREATE INDEX "idx_category_briefs_user" ON "public"."category_briefs" USING "btree" ("user_id");



CREATE INDEX "idx_contact_messages_created_at" ON "public"."contact_messages" USING "btree" ("created_at" DESC);



CREATE INDEX "idx_digests_user_date" ON "public"."digests" USING "btree" ("user_id", "digest_date" DESC);



CREATE INDEX "idx_entities_user_count" ON "public"."entities" USING "btree" ("user_id", "mention_count" DESC);



CREATE INDEX "idx_entities_user_type_count" ON "public"."entities" USING "btree" ("user_id", "type", "mention_count" DESC);



CREATE INDEX "idx_ext_keys_hash" ON "public"."extension_api_keys" USING "btree" ("key_hash") WHERE ("revoked_at" IS NULL);



CREATE INDEX "idx_ext_keys_user" ON "public"."extension_api_keys" USING "btree" ("user_id") WHERE ("revoked_at" IS NULL);



CREATE INDEX "idx_growth_events_name_created_at" ON "public"."growth_events" USING "btree" ("event_name", "created_at" DESC);



CREATE INDEX "idx_growth_events_user_created_at" ON "public"."growth_events" USING "btree" ("user_id", "created_at" DESC) WHERE ("user_id" IS NOT NULL);



CREATE INDEX "idx_subscriptions_dodo_customer_id" ON "public"."subscriptions" USING "btree" ("dodo_customer_id");



CREATE INDEX "idx_subscriptions_status" ON "public"."subscriptions" USING "btree" ("status");



CREATE INDEX "idx_subscriptions_user_id" ON "public"."subscriptions" USING "btree" ("user_id");



CREATE UNIQUE INDEX "idx_sync_jobs_one_running_per_user" ON "public"."sync_jobs" USING "btree" ("user_id") WHERE ("status" = 'running'::"text");



CREATE INDEX "idx_sync_jobs_user_status" ON "public"."sync_jobs" USING "btree" ("user_id", "status");



CREATE INDEX "idx_sync_usage_user_period" ON "public"."sync_usage" USING "btree" ("user_id", "period_start");



CREATE INDEX "studio_conversations_user_updated" ON "public"."studio_conversations" USING "btree" ("user_id", "updated_at" DESC);



CREATE OR REPLACE TRIGGER "trg_bookmark_entities_count" AFTER INSERT OR DELETE ON "public"."bookmark_entities" FOR EACH ROW EXECUTE FUNCTION "public"."sync_entity_mention_count"();



CREATE OR REPLACE TRIGGER "update_bookmarks_updated_at" BEFORE UPDATE ON "public"."bookmarks" FOR EACH ROW EXECUTE FUNCTION "public"."update_updated_at_column"();



CREATE OR REPLACE TRIGGER "update_entities_updated_at" BEFORE UPDATE ON "public"."entities" FOR EACH ROW EXECUTE FUNCTION "public"."update_updated_at_column"();



CREATE OR REPLACE TRIGGER "update_profiles_updated_at" BEFORE UPDATE ON "public"."profiles" FOR EACH ROW EXECUTE FUNCTION "public"."update_updated_at_column"();



CREATE OR REPLACE TRIGGER "update_subscriptions_updated_at" BEFORE UPDATE ON "public"."subscriptions" FOR EACH ROW EXECUTE FUNCTION "public"."update_updated_at_column"();



CREATE OR REPLACE TRIGGER "update_sync_usage_updated_at" BEFORE UPDATE ON "public"."sync_usage" FOR EACH ROW EXECUTE FUNCTION "public"."update_updated_at_column"();



ALTER TABLE ONLY "public"."bookmark_entities"
    ADD CONSTRAINT "bookmark_entities_bookmark_id_fkey" FOREIGN KEY ("bookmark_id") REFERENCES "public"."bookmarks"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."bookmark_entities"
    ADD CONSTRAINT "bookmark_entities_entity_id_fkey" FOREIGN KEY ("entity_id") REFERENCES "public"."entities"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."bookmarks"
    ADD CONSTRAINT "bookmarks_user_category_id_fkey" FOREIGN KEY ("user_category_id") REFERENCES "public"."categories"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."bookmarks"
    ADD CONSTRAINT "bookmarks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."bookmarks"
    ADD CONSTRAINT "bookmarks_user_subcategory_id_fkey" FOREIGN KEY ("user_subcategory_id") REFERENCES "public"."categories"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."categories"
    ADD CONSTRAINT "categories_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "public"."categories"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."categories"
    ADD CONSTRAINT "categories_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."category_briefs"
    ADD CONSTRAINT "category_briefs_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."category_briefs"
    ADD CONSTRAINT "category_briefs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."category_suppressions"
    ADD CONSTRAINT "category_suppressions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."contact_messages"
    ADD CONSTRAINT "contact_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."digests"
    ADD CONSTRAINT "digests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."entities"
    ADD CONSTRAINT "entities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."extension_api_keys"
    ADD CONSTRAINT "extension_api_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."growth_events"
    ADD CONSTRAINT "growth_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_id_fkey" FOREIGN KEY ("id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."studio_conversations"
    ADD CONSTRAINT "studio_conversations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."sync_jobs"
    ADD CONSTRAINT "sync_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."sync_usage"
    ADD CONSTRAINT "sync_usage_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



CREATE POLICY "Service role can manage bookmark entities" ON "public"."bookmark_entities" USING (("auth"."role"() = 'service_role'::"text"));



CREATE POLICY "Service role can manage entities" ON "public"."entities" USING (("auth"."role"() = 'service_role'::"text"));



CREATE POLICY "Service role can manage subscriptions" ON "public"."subscriptions" USING (("auth"."role"() = 'service_role'::"text"));



CREATE POLICY "Service role can manage sync usage" ON "public"."sync_usage" USING (("auth"."role"() = 'service_role'::"text"));



CREATE POLICY "Users can add own category suppressions" ON "public"."category_suppressions" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can delete own bookmarks" ON "public"."bookmarks" FOR DELETE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can delete own briefs" ON "public"."category_briefs" FOR DELETE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can delete own categories" ON "public"."categories" FOR DELETE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can delete own conversations" ON "public"."studio_conversations" FOR DELETE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can insert own briefs" ON "public"."category_briefs" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can insert own categories" ON "public"."categories" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can insert own conversations" ON "public"."studio_conversations" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can insert own digests" ON "public"."digests" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can insert own keys" ON "public"."extension_api_keys" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can insert own sync jobs" ON "public"."sync_jobs" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can read own briefs" ON "public"."category_briefs" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can read own conversations" ON "public"."studio_conversations" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can read own digests" ON "public"."digests" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can remove own category suppressions" ON "public"."category_suppressions" FOR DELETE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can update own bookmarks" ON "public"."bookmarks" FOR UPDATE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can update own briefs" ON "public"."category_briefs" FOR UPDATE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can update own categories" ON "public"."categories" FOR UPDATE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can update own conversations" ON "public"."studio_conversations" FOR UPDATE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can update own keys" ON "public"."extension_api_keys" FOR UPDATE USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own bookmark entities" ON "public"."bookmark_entities" FOR SELECT USING ((EXISTS ( SELECT 1
   FROM "public"."bookmarks" "b"
  WHERE (("b"."id" = "bookmark_entities"."bookmark_id") AND ("b"."user_id" = "auth"."uid"())))));



CREATE POLICY "Users can view own bookmarks" ON "public"."bookmarks" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own categories" ON "public"."categories" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own category suppressions" ON "public"."category_suppressions" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own entities" ON "public"."entities" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own keys" ON "public"."extension_api_keys" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own profile" ON "public"."profiles" FOR SELECT USING (("auth"."uid"() = "id"));



CREATE POLICY "Users can view own subscription" ON "public"."subscriptions" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own sync jobs" ON "public"."sync_jobs" FOR SELECT USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view own sync usage" ON "public"."sync_usage" FOR SELECT USING (("auth"."uid"() = "user_id"));



ALTER TABLE "public"."bookmark_entities" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."bookmarks" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."categories" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."category_briefs" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."category_suppressions" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."contact_messages" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."digests" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."entities" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."extension_api_keys" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."growth_events" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."ops_flags" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."profiles" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."studio_conversations" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."subscriptions" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."sync_jobs" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."sync_usage" ENABLE ROW LEVEL SECURITY;




ALTER PUBLICATION "supabase_realtime" OWNER TO "postgres";





GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_in"("cstring", "oid", integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_in"("cstring", "oid", integer) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_in"("cstring", "oid", integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_in"("cstring", "oid", integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_out"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_out"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_out"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_out"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_recv"("internal", "oid", integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_recv"("internal", "oid", integer) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_recv"("internal", "oid", integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_recv"("internal", "oid", integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_send"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_send"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_send"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_send"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_typmod_in"("cstring"[]) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_typmod_in"("cstring"[]) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_typmod_in"("cstring"[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_typmod_in"("cstring"[]) TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_in"("cstring", "oid", integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_in"("cstring", "oid", integer) TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_in"("cstring", "oid", integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_in"("cstring", "oid", integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_out"("public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_out"("public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_out"("public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_out"("public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_recv"("internal", "oid", integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_recv"("internal", "oid", integer) TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_recv"("internal", "oid", integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_recv"("internal", "oid", integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_send"("public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_send"("public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_send"("public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_send"("public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_typmod_in"("cstring"[]) TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_typmod_in"("cstring"[]) TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_typmod_in"("cstring"[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_typmod_in"("cstring"[]) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_in"("cstring", "oid", integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_in"("cstring", "oid", integer) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_in"("cstring", "oid", integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_in"("cstring", "oid", integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_out"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_out"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_out"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_out"("public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_recv"("internal", "oid", integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_recv"("internal", "oid", integer) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_recv"("internal", "oid", integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_recv"("internal", "oid", integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_send"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_send"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_send"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_send"("public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_typmod_in"("cstring"[]) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_typmod_in"("cstring"[]) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_typmod_in"("cstring"[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_typmod_in"("cstring"[]) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_halfvec"(real[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(real[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(real[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(real[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(real[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(real[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(real[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(real[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_vector"(real[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_vector"(real[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_vector"(real[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_vector"(real[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_halfvec"(double precision[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(double precision[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(double precision[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(double precision[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(double precision[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(double precision[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(double precision[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(double precision[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_vector"(double precision[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_vector"(double precision[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_vector"(double precision[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_vector"(double precision[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_halfvec"(integer[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(integer[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(integer[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(integer[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(integer[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(integer[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(integer[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(integer[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_vector"(integer[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_vector"(integer[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_vector"(integer[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_vector"(integer[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_halfvec"(numeric[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(numeric[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(numeric[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_halfvec"(numeric[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(numeric[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(numeric[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(numeric[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_sparsevec"(numeric[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."array_to_vector"(numeric[], integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."array_to_vector"(numeric[], integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."array_to_vector"(numeric[], integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."array_to_vector"(numeric[], integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_to_float4"("public"."halfvec", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_to_float4"("public"."halfvec", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_to_float4"("public"."halfvec", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_to_float4"("public"."halfvec", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec"("public"."halfvec", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec"("public"."halfvec", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec"("public"."halfvec", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec"("public"."halfvec", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_to_sparsevec"("public"."halfvec", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_to_sparsevec"("public"."halfvec", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_to_sparsevec"("public"."halfvec", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_to_sparsevec"("public"."halfvec", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_to_vector"("public"."halfvec", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_to_vector"("public"."halfvec", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_to_vector"("public"."halfvec", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_to_vector"("public"."halfvec", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_to_halfvec"("public"."sparsevec", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_to_halfvec"("public"."sparsevec", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_to_halfvec"("public"."sparsevec", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_to_halfvec"("public"."sparsevec", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec"("public"."sparsevec", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec"("public"."sparsevec", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec"("public"."sparsevec", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec"("public"."sparsevec", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_to_vector"("public"."sparsevec", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_to_vector"("public"."sparsevec", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_to_vector"("public"."sparsevec", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_to_vector"("public"."sparsevec", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_to_float4"("public"."vector", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_to_float4"("public"."vector", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_to_float4"("public"."vector", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_to_float4"("public"."vector", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_to_halfvec"("public"."vector", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_to_halfvec"("public"."vector", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_to_halfvec"("public"."vector", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_to_halfvec"("public"."vector", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_to_sparsevec"("public"."vector", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_to_sparsevec"("public"."vector", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_to_sparsevec"("public"."vector", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_to_sparsevec"("public"."vector", integer, boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector"("public"."vector", integer, boolean) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector"("public"."vector", integer, boolean) TO "anon";
GRANT ALL ON FUNCTION "public"."vector"("public"."vector", integer, boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector"("public"."vector", integer, boolean) TO "service_role";











































































































































































GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."binary_quantize"("public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."bookmark_months"("p_user_id" "uuid") TO "anon";
GRANT ALL ON FUNCTION "public"."bookmark_months"("p_user_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."bookmark_months"("p_user_id" "uuid") TO "service_role";



GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."cosine_distance"("public"."vector", "public"."vector") TO "service_role";



REVOKE ALL ON FUNCTION "public"."evict_overflow_bookmarks"("p_user_id" "uuid", "p_keep" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."evict_overflow_bookmarks"("p_user_id" "uuid", "p_keep" integer) TO "service_role";



REVOKE ALL ON FUNCTION "public"."finish_cli_sync"("p_job_id" "uuid", "p_succeeded" boolean, "p_cursor" "text", "p_new_bookmarks" integer, "p_import_complete" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."finish_cli_sync"("p_job_id" "uuid", "p_succeeded" boolean, "p_cursor" "text", "p_new_bookmarks" integer, "p_import_complete" boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_accum"(double precision[], "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_accum"(double precision[], "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_accum"(double precision[], "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_accum"(double precision[], "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_add"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_add"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_add"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_add"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_avg"(double precision[]) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_avg"(double precision[]) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_avg"(double precision[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_avg"(double precision[]) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_cmp"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_cmp"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_cmp"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_cmp"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_combine"(double precision[], double precision[]) TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_combine"(double precision[], double precision[]) TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_combine"(double precision[], double precision[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_combine"(double precision[], double precision[]) TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_concat"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_concat"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_concat"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_concat"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_eq"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_eq"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_eq"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_eq"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_ge"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_ge"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_ge"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_ge"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_gt"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_gt"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_gt"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_gt"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_l2_squared_distance"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_l2_squared_distance"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_l2_squared_distance"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_l2_squared_distance"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_le"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_le"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_le"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_le"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_lt"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_lt"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_lt"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_lt"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_mul"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_mul"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_mul"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_mul"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_ne"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_ne"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_ne"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_ne"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_negative_inner_product"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_negative_inner_product"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_negative_inner_product"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_negative_inner_product"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_spherical_distance"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_spherical_distance"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_spherical_distance"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_spherical_distance"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."halfvec_sub"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."halfvec_sub"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."halfvec_sub"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."halfvec_sub"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."hamming_distance"(bit, bit) TO "postgres";
GRANT ALL ON FUNCTION "public"."hamming_distance"(bit, bit) TO "anon";
GRANT ALL ON FUNCTION "public"."hamming_distance"(bit, bit) TO "authenticated";
GRANT ALL ON FUNCTION "public"."hamming_distance"(bit, bit) TO "service_role";



GRANT ALL ON FUNCTION "public"."hnsw_bit_support"("internal") TO "postgres";
GRANT ALL ON FUNCTION "public"."hnsw_bit_support"("internal") TO "anon";
GRANT ALL ON FUNCTION "public"."hnsw_bit_support"("internal") TO "authenticated";
GRANT ALL ON FUNCTION "public"."hnsw_bit_support"("internal") TO "service_role";



GRANT ALL ON FUNCTION "public"."hnsw_halfvec_support"("internal") TO "postgres";
GRANT ALL ON FUNCTION "public"."hnsw_halfvec_support"("internal") TO "anon";
GRANT ALL ON FUNCTION "public"."hnsw_halfvec_support"("internal") TO "authenticated";
GRANT ALL ON FUNCTION "public"."hnsw_halfvec_support"("internal") TO "service_role";



GRANT ALL ON FUNCTION "public"."hnsw_sparsevec_support"("internal") TO "postgres";
GRANT ALL ON FUNCTION "public"."hnsw_sparsevec_support"("internal") TO "anon";
GRANT ALL ON FUNCTION "public"."hnsw_sparsevec_support"("internal") TO "authenticated";
GRANT ALL ON FUNCTION "public"."hnsw_sparsevec_support"("internal") TO "service_role";



GRANT ALL ON FUNCTION "public"."hnswhandler"("internal") TO "postgres";
GRANT ALL ON FUNCTION "public"."hnswhandler"("internal") TO "anon";
GRANT ALL ON FUNCTION "public"."hnswhandler"("internal") TO "authenticated";
GRANT ALL ON FUNCTION "public"."hnswhandler"("internal") TO "service_role";



GRANT ALL ON FUNCTION "public"."hybrid_search_bookmarks"("match_user_id" "uuid", "query_text" "text", "query_embedding" "text", "match_count" integer, "rrf_k" integer, "full_text_weight" double precision, "semantic_weight" double precision, "max_semantic_distance" double precision) TO "anon";
GRANT ALL ON FUNCTION "public"."hybrid_search_bookmarks"("match_user_id" "uuid", "query_text" "text", "query_embedding" "text", "match_count" integer, "rrf_k" integer, "full_text_weight" double precision, "semantic_weight" double precision, "max_semantic_distance" double precision) TO "authenticated";
GRANT ALL ON FUNCTION "public"."hybrid_search_bookmarks"("match_user_id" "uuid", "query_text" "text", "query_embedding" "text", "match_count" integer, "rrf_k" integer, "full_text_weight" double precision, "semantic_weight" double precision, "max_semantic_distance" double precision) TO "service_role";



REVOKE ALL ON FUNCTION "public"."increment_sync_usage"("p_user_id" "uuid", "p_period_start" "date", "p_count" integer, "p_posts_read" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."increment_sync_usage"("p_user_id" "uuid", "p_period_start" "date", "p_count" integer, "p_posts_read" integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."inner_product"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."inner_product"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."inner_product"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."inner_product"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."ivfflat_bit_support"("internal") TO "postgres";
GRANT ALL ON FUNCTION "public"."ivfflat_bit_support"("internal") TO "anon";
GRANT ALL ON FUNCTION "public"."ivfflat_bit_support"("internal") TO "authenticated";
GRANT ALL ON FUNCTION "public"."ivfflat_bit_support"("internal") TO "service_role";



GRANT ALL ON FUNCTION "public"."ivfflat_halfvec_support"("internal") TO "postgres";
GRANT ALL ON FUNCTION "public"."ivfflat_halfvec_support"("internal") TO "anon";
GRANT ALL ON FUNCTION "public"."ivfflat_halfvec_support"("internal") TO "authenticated";
GRANT ALL ON FUNCTION "public"."ivfflat_halfvec_support"("internal") TO "service_role";



GRANT ALL ON FUNCTION "public"."ivfflathandler"("internal") TO "postgres";
GRANT ALL ON FUNCTION "public"."ivfflathandler"("internal") TO "anon";
GRANT ALL ON FUNCTION "public"."ivfflathandler"("internal") TO "authenticated";
GRANT ALL ON FUNCTION "public"."ivfflathandler"("internal") TO "service_role";



GRANT ALL ON FUNCTION "public"."jaccard_distance"(bit, bit) TO "postgres";
GRANT ALL ON FUNCTION "public"."jaccard_distance"(bit, bit) TO "anon";
GRANT ALL ON FUNCTION "public"."jaccard_distance"(bit, bit) TO "authenticated";
GRANT ALL ON FUNCTION "public"."jaccard_distance"(bit, bit) TO "service_role";



GRANT ALL ON FUNCTION "public"."l1_distance"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l1_distance"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l1_distance"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l1_distance"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_distance"("public"."halfvec", "public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."halfvec", "public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."halfvec", "public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."halfvec", "public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_distance"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_distance"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_distance"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_norm"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_norm"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_norm"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_norm"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_norm"("public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_norm"("public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_norm"("public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_norm"("public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."l2_normalize"("public"."vector") TO "service_role";



REVOKE ALL ON FUNCTION "public"."link_bookmark_entities"("p_user_id" "uuid", "p_bookmark_id" "uuid", "p_entities" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."link_bookmark_entities"("p_user_id" "uuid", "p_bookmark_id" "uuid", "p_entities" "jsonb") TO "service_role";



GRANT ALL ON FUNCTION "public"."related_entities"("match_user_id" "uuid", "source_entity_id" "uuid", "match_count" integer) TO "anon";
GRANT ALL ON FUNCTION "public"."related_entities"("match_user_id" "uuid", "source_entity_id" "uuid", "match_count" integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."related_entities"("match_user_id" "uuid", "source_entity_id" "uuid", "match_count" integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."search_bookmarks_fulltext"("query" "text", "match_user_id" "uuid", "match_count" integer) TO "anon";
GRANT ALL ON FUNCTION "public"."search_bookmarks_fulltext"("query" "text", "match_user_id" "uuid", "match_count" integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."search_bookmarks_fulltext"("query" "text", "match_user_id" "uuid", "match_count" integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."search_bookmarks_fulltext_any"("query" "text", "match_user_id" "uuid", "match_count" integer) TO "anon";
GRANT ALL ON FUNCTION "public"."search_bookmarks_fulltext_any"("query" "text", "match_user_id" "uuid", "match_count" integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."search_bookmarks_fulltext_any"("query" "text", "match_user_id" "uuid", "match_count" integer) TO "service_role";



REVOKE ALL ON FUNCTION "public"."set_bookmark_embeddings"("p_user_id" "uuid", "p_rows" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."set_bookmark_embeddings"("p_user_id" "uuid", "p_rows" "jsonb") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_cmp"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_cmp"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_cmp"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_cmp"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_eq"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_eq"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_eq"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_eq"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_ge"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_ge"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_ge"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_ge"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_gt"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_gt"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_gt"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_gt"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_l2_squared_distance"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_l2_squared_distance"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_l2_squared_distance"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_l2_squared_distance"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_le"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_le"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_le"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_le"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_lt"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_lt"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_lt"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_lt"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_ne"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_ne"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_ne"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_ne"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sparsevec_negative_inner_product"("public"."sparsevec", "public"."sparsevec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sparsevec_negative_inner_product"("public"."sparsevec", "public"."sparsevec") TO "anon";
GRANT ALL ON FUNCTION "public"."sparsevec_negative_inner_product"("public"."sparsevec", "public"."sparsevec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sparsevec_negative_inner_product"("public"."sparsevec", "public"."sparsevec") TO "service_role";



GRANT ALL ON FUNCTION "public"."subvector"("public"."halfvec", integer, integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."subvector"("public"."halfvec", integer, integer) TO "anon";
GRANT ALL ON FUNCTION "public"."subvector"("public"."halfvec", integer, integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."subvector"("public"."halfvec", integer, integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."subvector"("public"."vector", integer, integer) TO "postgres";
GRANT ALL ON FUNCTION "public"."subvector"("public"."vector", integer, integer) TO "anon";
GRANT ALL ON FUNCTION "public"."subvector"("public"."vector", integer, integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."subvector"("public"."vector", integer, integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."sync_entity_mention_count"() TO "anon";
GRANT ALL ON FUNCTION "public"."sync_entity_mention_count"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."sync_entity_mention_count"() TO "service_role";



GRANT ALL ON FUNCTION "public"."top_authors"("p_user_id" "uuid", "p_limit" integer) TO "anon";
GRANT ALL ON FUNCTION "public"."top_authors"("p_user_id" "uuid", "p_limit" integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."top_authors"("p_user_id" "uuid", "p_limit" integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."top_tags"("p_user_id" "uuid", "p_limit" integer) TO "anon";
GRANT ALL ON FUNCTION "public"."top_tags"("p_user_id" "uuid", "p_limit" integer) TO "authenticated";
GRANT ALL ON FUNCTION "public"."top_tags"("p_user_id" "uuid", "p_limit" integer) TO "service_role";



REVOKE ALL ON FUNCTION "public"."try_consume_studio_question"("p_user_id" "uuid", "p_period_start" "date", "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."try_consume_studio_question"("p_user_id" "uuid", "p_period_start" "date", "p_limit" integer) TO "service_role";



GRANT ALL ON FUNCTION "public"."update_updated_at_column"() TO "anon";
GRANT ALL ON FUNCTION "public"."update_updated_at_column"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."update_updated_at_column"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."upsert_bookmarks"("p_user_id" "uuid", "p_bookmarks" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."upsert_bookmarks"("p_user_id" "uuid", "p_bookmarks" "jsonb") TO "service_role";



REVOKE ALL ON FUNCTION "public"."upsert_my_bookmarks"("p_bookmarks" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."upsert_my_bookmarks"("p_bookmarks" "jsonb") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_accum"(double precision[], "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_accum"(double precision[], "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_accum"(double precision[], "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_accum"(double precision[], "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_add"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_add"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_add"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_add"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_avg"(double precision[]) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_avg"(double precision[]) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_avg"(double precision[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_avg"(double precision[]) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_cmp"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_cmp"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_cmp"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_cmp"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_combine"(double precision[], double precision[]) TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_combine"(double precision[], double precision[]) TO "anon";
GRANT ALL ON FUNCTION "public"."vector_combine"(double precision[], double precision[]) TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_combine"(double precision[], double precision[]) TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_concat"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_concat"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_concat"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_concat"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_dims"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_dims"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_dims"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_dims"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_dims"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_dims"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_dims"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_dims"("public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_eq"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_eq"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_eq"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_eq"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_ge"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_ge"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_ge"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_ge"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_gt"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_gt"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_gt"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_gt"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_l2_squared_distance"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_l2_squared_distance"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_l2_squared_distance"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_l2_squared_distance"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_le"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_le"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_le"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_le"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_lt"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_lt"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_lt"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_lt"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_mul"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_mul"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_mul"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_mul"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_ne"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_ne"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_ne"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_ne"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_negative_inner_product"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_negative_inner_product"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_negative_inner_product"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_negative_inner_product"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_norm"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_norm"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_norm"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_norm"("public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_spherical_distance"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_spherical_distance"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_spherical_distance"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_spherical_distance"("public"."vector", "public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."vector_sub"("public"."vector", "public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."vector_sub"("public"."vector", "public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."vector_sub"("public"."vector", "public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."vector_sub"("public"."vector", "public"."vector") TO "service_role";












GRANT ALL ON FUNCTION "public"."avg"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."avg"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."avg"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."avg"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."avg"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."avg"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."avg"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."avg"("public"."vector") TO "service_role";



GRANT ALL ON FUNCTION "public"."sum"("public"."halfvec") TO "postgres";
GRANT ALL ON FUNCTION "public"."sum"("public"."halfvec") TO "anon";
GRANT ALL ON FUNCTION "public"."sum"("public"."halfvec") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sum"("public"."halfvec") TO "service_role";



GRANT ALL ON FUNCTION "public"."sum"("public"."vector") TO "postgres";
GRANT ALL ON FUNCTION "public"."sum"("public"."vector") TO "anon";
GRANT ALL ON FUNCTION "public"."sum"("public"."vector") TO "authenticated";
GRANT ALL ON FUNCTION "public"."sum"("public"."vector") TO "service_role";















GRANT ALL ON TABLE "public"."bookmark_entities" TO "anon";
GRANT ALL ON TABLE "public"."bookmark_entities" TO "authenticated";
GRANT ALL ON TABLE "public"."bookmark_entities" TO "service_role";



GRANT ALL ON TABLE "public"."bookmarks" TO "anon";
GRANT ALL ON TABLE "public"."bookmarks" TO "authenticated";
GRANT ALL ON TABLE "public"."bookmarks" TO "service_role";



GRANT ALL ON TABLE "public"."categories" TO "anon";
GRANT ALL ON TABLE "public"."categories" TO "authenticated";
GRANT ALL ON TABLE "public"."categories" TO "service_role";



GRANT ALL ON TABLE "public"."category_briefs" TO "anon";
GRANT ALL ON TABLE "public"."category_briefs" TO "authenticated";
GRANT ALL ON TABLE "public"."category_briefs" TO "service_role";



GRANT ALL ON TABLE "public"."category_suppressions" TO "authenticated";
GRANT ALL ON TABLE "public"."category_suppressions" TO "service_role";



GRANT ALL ON TABLE "public"."contact_messages" TO "anon";
GRANT ALL ON TABLE "public"."contact_messages" TO "authenticated";
GRANT ALL ON TABLE "public"."contact_messages" TO "service_role";



GRANT ALL ON TABLE "public"."digests" TO "anon";
GRANT ALL ON TABLE "public"."digests" TO "authenticated";
GRANT ALL ON TABLE "public"."digests" TO "service_role";



GRANT ALL ON TABLE "public"."entities" TO "anon";
GRANT ALL ON TABLE "public"."entities" TO "authenticated";
GRANT ALL ON TABLE "public"."entities" TO "service_role";



GRANT ALL ON TABLE "public"."extension_api_keys" TO "anon";
GRANT ALL ON TABLE "public"."extension_api_keys" TO "authenticated";
GRANT ALL ON TABLE "public"."extension_api_keys" TO "service_role";



GRANT ALL ON TABLE "public"."growth_events" TO "anon";
GRANT ALL ON TABLE "public"."growth_events" TO "authenticated";
GRANT ALL ON TABLE "public"."growth_events" TO "service_role";



GRANT ALL ON TABLE "public"."ops_flags" TO "anon";
GRANT ALL ON TABLE "public"."ops_flags" TO "authenticated";
GRANT ALL ON TABLE "public"."ops_flags" TO "service_role";



GRANT ALL ON TABLE "public"."profiles" TO "anon";
GRANT ALL ON TABLE "public"."profiles" TO "authenticated";
GRANT ALL ON TABLE "public"."profiles" TO "service_role";



GRANT ALL ON TABLE "public"."studio_conversations" TO "anon";
GRANT ALL ON TABLE "public"."studio_conversations" TO "authenticated";
GRANT ALL ON TABLE "public"."studio_conversations" TO "service_role";



GRANT ALL ON TABLE "public"."subscriptions" TO "anon";
GRANT ALL ON TABLE "public"."subscriptions" TO "authenticated";
GRANT ALL ON TABLE "public"."subscriptions" TO "service_role";



GRANT ALL ON TABLE "public"."sync_jobs" TO "anon";
GRANT ALL ON TABLE "public"."sync_jobs" TO "authenticated";
GRANT ALL ON TABLE "public"."sync_jobs" TO "service_role";



GRANT ALL ON TABLE "public"."sync_usage" TO "anon";
GRANT ALL ON TABLE "public"."sync_usage" TO "authenticated";
GRANT ALL ON TABLE "public"."sync_usage" TO "service_role";









ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";

































--
-- Lock down the privileged functions.
--
-- A Supabase database grants anon and authenticated EXECUTE on every new
-- function in public through default privileges, and a schema dump does not
-- undo that. The functions below are SECURITY DEFINER: they run with the
-- owner's rights and skip row-level security, and the server calls them with
-- the service role only. Left callable by anon, anyone holding the public
-- anon key could write to or delete from another user's library, so the
-- grants are removed here. tests/security/schema-grants.test.ts keeps this
-- list complete.
--
REVOKE ALL ON FUNCTION public.evict_overflow_bookmarks(p_user_id uuid, p_keep integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_cli_sync(p_job_id uuid, p_succeeded boolean, p_cursor text, p_new_bookmarks integer, p_import_complete boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_sync_usage(p_user_id uuid, p_period_start date, p_count integer, p_posts_read integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.link_bookmark_entities(p_user_id uuid, p_bookmark_id uuid, p_entities jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_bookmark_embeddings(p_user_id uuid, p_rows jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.try_consume_studio_question(p_user_id uuid, p_period_start date, p_limit integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_bookmarks(p_user_id uuid, p_bookmarks jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_my_bookmarks(p_bookmarks jsonb) FROM PUBLIC, anon, authenticated;

-- Same reason, lower stakes: this table is only ever touched by signed-in users.
REVOKE ALL ON TABLE "public"."category_suppressions" FROM "anon";

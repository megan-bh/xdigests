-- Production-shaped schema for tests/integration/category-source-db-e2e.test.ts.
--
-- Generated Nov 10, 2026 from the PRODUCTION catalog with read-only queries
-- (pg_attribute/format_type, pg_get_constraintdef, pg_get_indexdef,
-- pg_get_triggerdef, pg_get_functiondef, pg_policies, pg_class.relacl,
-- pg_roles) via the Supabase Management API. Prod at the time: Postgres 17.6,
-- PostgREST v14.1, pgvector 0.8.0, and migration 20261110000000_category_source
-- already applied (category_source column + its CHECK + new eviction body).
--
-- Only the tables / functions / triggers / RLS the categorize -> file ->
-- evict path touches. Supabase-platform pieces are stubbed minimally:
--   * roles anon / authenticated / service_role(BYPASSRLS) / authenticator
--   * auth.users (id only) so profiles_id_fkey stays real
--   * auth.uid() / auth.role() / auth.jwt() copied verbatim from prod
-- Loaded by scripts/category-db-e2e.sh into a throwaway cluster, after which
-- the script applies supabase/archive/20261110000000_category_source.sql
-- verbatim on top (idempotent here; it re-creates evict_overflow_bookmarks
-- from the migration file so the file, not this dump, is what's under test).

\set ON_ERROR_STOP on
SET client_min_messages = warning;

-- ---------------------------------------------------------------- roles ----
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    CREATE ROLE authenticator LOGIN NOINHERIT;
  END IF;
END $$;
GRANT anon, authenticated, service_role TO authenticator;

-- ----------------------------------------------------- schemas/extensions ----
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
GRANT USAGE ON SCHEMA public, extensions TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

-- ------------------------------------------------------------ auth stub ----
CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY,
  created_at timestamptz DEFAULT now()
);

CREATE OR REPLACE FUNCTION auth.jwt()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
  select 
    coalesce(
        nullif(current_setting('request.jwt.claim', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')
    )::jsonb
$function$;

CREATE OR REPLACE FUNCTION auth.role()
 RETURNS text
 LANGUAGE sql
 STABLE
AS $function$
  select 
  coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$function$;

CREATE OR REPLACE FUNCTION auth.uid()
 RETURNS uuid
 LANGUAGE sql
 STABLE
AS $function$
  select 
  coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$function$;

-- --------------------------------------------------------------- tables ----
CREATE TABLE public.profiles (
  id uuid NOT NULL,
  x_username text,
  x_user_id text,
  x_name text,
  x_avatar_url text,
  x_access_token_encrypted text,
  x_refresh_token_encrypted text,
  x_token_expires_at timestamp with time zone,
  last_sync_at timestamp with time zone,
  last_sync_cursor text,
  bookmarks_count integer DEFAULT 0,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  api_depth_limit_hit boolean DEFAULT false NOT NULL,
  sync_resume_token text,
  sync_resume_token_at timestamp with time zone,
  backfill_complete boolean DEFAULT false NOT NULL,
  post_upgrade_syncs integer DEFAULT 0 NOT NULL,
  import_notice_dismissed text
);
CREATE TABLE public.categories (
  id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
  user_id uuid NOT NULL,
  name text NOT NULL,
  color text DEFAULT '#3b82f6'::text NOT NULL,
  icon text,
  is_auto boolean DEFAULT false,
  created_at timestamp with time zone DEFAULT now(),
  parent_id uuid
);
CREATE TABLE public.bookmarks (
  id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
  user_id uuid NOT NULL,
  tweet_id text NOT NULL,
  author_id text NOT NULL,
  author_username text NOT NULL,
  author_name text,
  author_avatar_url text,
  content text NOT NULL,
  tweet_url text NOT NULL,
  tweet_created_at timestamp with time zone,
  bookmarked_at timestamp with time zone,
  imported_at timestamp with time zone DEFAULT now(),
  likes_count integer DEFAULT 0,
  retweets_count integer DEFAULT 0,
  replies_count integer DEFAULT 0,
  quotes_count integer DEFAULT 0,
  has_media boolean DEFAULT false,
  media_type text,
  media_urls jsonb,
  urls jsonb,
  conversation_id text,
  in_reply_to_user_id text,
  is_thread_start boolean DEFAULT false,
  thread_position integer,
  category text,
  tags text[],
  summary text,
  is_read boolean DEFAULT false,
  is_starred boolean DEFAULT false,
  is_archived boolean DEFAULT false,
  user_notes text,
  user_category_id uuid,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  subcategory text,
  user_subcategory_id uuid,
  read_time_minutes integer,
  embedding vector(768),
  embedding_generated_at timestamp with time zone,
  entities_extracted_at timestamp with time zone,
  category_source text
);
CREATE TABLE public.entities (
  id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
  user_id uuid NOT NULL,
  name text NOT NULL,
  normalized_name text NOT NULL,
  type text NOT NULL,
  mention_count integer DEFAULT 0 NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now()
);
CREATE TABLE public.bookmark_entities (
  bookmark_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  created_at timestamp with time zone DEFAULT now()
);

-- ---------------------------------------------------------- constraints ----
ALTER TABLE ONLY public.bookmark_entities ADD CONSTRAINT bookmark_entities_pkey PRIMARY KEY (bookmark_id, entity_id);
ALTER TABLE ONLY public.bookmarks ADD CONSTRAINT bookmarks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.categories ADD CONSTRAINT categories_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.entities ADD CONSTRAINT entities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.bookmarks ADD CONSTRAINT bookmarks_user_id_tweet_id_key UNIQUE (user_id, tweet_id);
ALTER TABLE ONLY public.categories ADD CONSTRAINT categories_user_id_parent_id_name_key UNIQUE NULLS NOT DISTINCT (user_id, parent_id, name);
ALTER TABLE ONLY public.entities ADD CONSTRAINT entities_user_id_normalized_name_key UNIQUE (user_id, normalized_name);
ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_x_user_id_key UNIQUE (x_user_id);
ALTER TABLE ONLY public.bookmarks ADD CONSTRAINT bookmarks_category_source_check CHECK ((category_source = ANY (ARRAY['ai'::text, 'user'::text])));
ALTER TABLE ONLY public.entities ADD CONSTRAINT entities_type_check CHECK ((type = ANY (ARRAY['tool'::text, 'person'::text, 'project'::text, 'concept'::text, 'company'::text])));
ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_import_notice_dismissed_check CHECK (((import_notice_dismissed IS NULL) OR (import_notice_dismissed = ANY (ARRAY['plan_cap'::text, 'deep_import'::text]))));
ALTER TABLE ONLY public.bookmark_entities ADD CONSTRAINT bookmark_entities_bookmark_id_fkey FOREIGN KEY (bookmark_id) REFERENCES bookmarks(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.bookmark_entities ADD CONSTRAINT bookmark_entities_entity_id_fkey FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.bookmarks ADD CONSTRAINT bookmarks_user_category_id_fkey FOREIGN KEY (user_category_id) REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.bookmarks ADD CONSTRAINT bookmarks_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.bookmarks ADD CONSTRAINT bookmarks_user_subcategory_id_fkey FOREIGN KEY (user_subcategory_id) REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.categories ADD CONSTRAINT categories_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES categories(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.categories ADD CONSTRAINT categories_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.entities ADD CONSTRAINT entities_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;

-- -------------------------------------------------------------- indexes ----
-- (idx_bookmarks_evictable still carries the pre-category_source predicate in prod.)
CREATE INDEX idx_bookmark_entities_bookmark ON public.bookmark_entities USING btree (bookmark_id, entity_id);
CREATE INDEX idx_bookmark_entities_entity ON public.bookmark_entities USING btree (entity_id);
CREATE INDEX idx_bookmarks_author_username ON public.bookmarks USING btree (author_username);
CREATE INDEX idx_bookmarks_category ON public.bookmarks USING btree (user_id, category);
CREATE INDEX idx_bookmarks_content_fts ON public.bookmarks USING gin (to_tsvector('english'::regconfig, content));
CREATE INDEX idx_bookmarks_embedding_hnsw ON public.bookmarks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_bookmarks_evictable ON public.bookmarks USING btree (user_id, bookmarked_at) WHERE ((NOT is_starred) AND (NOT is_archived) AND (COALESCE(user_notes, ''::text) = ''::text) AND (user_category_id IS NULL) AND (user_subcategory_id IS NULL));
CREATE INDEX idx_bookmarks_is_read ON public.bookmarks USING btree (user_id, is_read);
CREATE INDEX idx_bookmarks_is_starred ON public.bookmarks USING btree (user_id, is_starred) WHERE (is_starred = true);
CREATE INDEX idx_bookmarks_needs_embedding ON public.bookmarks USING btree (user_id) WHERE (embedding IS NULL);
CREATE INDEX idx_bookmarks_needs_entities ON public.bookmarks USING btree (user_id) WHERE (entities_extracted_at IS NULL);
CREATE INDEX idx_bookmarks_subcategory_id ON public.bookmarks USING btree (user_subcategory_id) WHERE (user_subcategory_id IS NOT NULL);
CREATE INDEX idx_bookmarks_tweet_created_at ON public.bookmarks USING btree (tweet_created_at DESC);
CREATE INDEX idx_bookmarks_user_bookmarked_at ON public.bookmarks USING btree (user_id, bookmarked_at DESC) WHERE (is_archived = false);
CREATE INDEX idx_bookmarks_user_id ON public.bookmarks USING btree (user_id);
CREATE INDEX idx_categories_parent_id ON public.categories USING btree (parent_id) WHERE (parent_id IS NOT NULL);
CREATE INDEX idx_entities_user_count ON public.entities USING btree (user_id, mention_count DESC);
CREATE INDEX idx_entities_user_type_count ON public.entities USING btree (user_id, type, mention_count DESC);

-- ---------------------------------------------------- trigger functions ----
CREATE OR REPLACE FUNCTION public.sync_entity_mention_count()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$function$
;

-- ------------------------------------------------------------- triggers ----
CREATE TRIGGER trg_bookmark_entities_count AFTER INSERT OR DELETE ON public.bookmark_entities FOR EACH ROW EXECUTE FUNCTION sync_entity_mention_count();
CREATE TRIGGER update_bookmarks_updated_at BEFORE UPDATE ON public.bookmarks FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_entities_updated_at BEFORE UPDATE ON public.entities FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_profiles_updated_at BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ----------------------------------------------------------------- RPCs ----
-- evict_overflow_bookmarks below is prod's body (identical to the migration
-- file's); the script re-applies the migration file over it anyway.
CREATE OR REPLACE FUNCTION public.upsert_bookmarks(p_user_id uuid, p_bookmarks jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.evict_overflow_bookmarks(p_user_id uuid, p_keep integer)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.link_bookmark_entities(p_user_id uuid, p_bookmark_id uuid, p_entities jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

-- Function ACLs as in prod: SECURITY DEFINER RPCs are service_role-only.
REVOKE ALL ON FUNCTION public.upsert_bookmarks(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_bookmarks(uuid, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.link_bookmark_entities(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_bookmark_entities(uuid, uuid, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.evict_overflow_bookmarks(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.evict_overflow_bookmarks(uuid, integer) TO service_role;

-- ------------------------------------------------------------------ RLS ----
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bookmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bookmark_entities ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role can manage bookmark entities" ON public.bookmark_entities AS PERMISSIVE FOR ALL TO public
  USING ((auth.role() = 'service_role'::text));
CREATE POLICY "Users can view own bookmark entities" ON public.bookmark_entities AS PERMISSIVE FOR SELECT TO public
  USING ((EXISTS ( SELECT 1
   FROM bookmarks b
  WHERE ((b.id = bookmark_entities.bookmark_id) AND (b.user_id = auth.uid())))));
CREATE POLICY "Users can delete own bookmarks" ON public.bookmarks AS PERMISSIVE FOR DELETE TO public
  USING ((auth.uid() = user_id));
CREATE POLICY "Users can update own bookmarks" ON public.bookmarks AS PERMISSIVE FOR UPDATE TO public
  USING ((auth.uid() = user_id));
CREATE POLICY "Users can view own bookmarks" ON public.bookmarks AS PERMISSIVE FOR SELECT TO public
  USING ((auth.uid() = user_id));
CREATE POLICY "Users can delete own categories" ON public.categories AS PERMISSIVE FOR DELETE TO public
  USING ((auth.uid() = user_id));
CREATE POLICY "Users can insert own categories" ON public.categories AS PERMISSIVE FOR INSERT TO public
  WITH CHECK ((auth.uid() = user_id));
CREATE POLICY "Users can update own categories" ON public.categories AS PERMISSIVE FOR UPDATE TO public
  USING ((auth.uid() = user_id));
CREATE POLICY "Users can view own categories" ON public.categories AS PERMISSIVE FOR SELECT TO public
  USING ((auth.uid() = user_id));
CREATE POLICY "Service role can manage entities" ON public.entities AS PERMISSIVE FOR ALL TO public
  USING ((auth.role() = 'service_role'::text));
CREATE POLICY "Users can view own entities" ON public.entities AS PERMISSIVE FOR SELECT TO public
  USING ((auth.uid() = user_id));
CREATE POLICY "Users can view own profile" ON public.profiles AS PERMISSIVE FOR SELECT TO public
  USING ((auth.uid() = id));

-- Table ACLs as in prod (relacl: arwdDxtm for all three API roles).
GRANT ALL ON public.profiles, public.categories, public.bookmarks,
  public.entities, public.bookmark_entities TO anon, authenticated, service_role;

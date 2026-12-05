-- Remove embedding columns and related objects (migrated to Grok LLM-powered search)
ALTER TABLE bookmarks DROP COLUMN IF EXISTS embedding;
ALTER TABLE bookmarks DROP COLUMN IF EXISTS embedding_generated_at;
DROP INDEX IF EXISTS idx_bookmarks_embedding;
DROP FUNCTION IF EXISTS search_bookmarks_semantic;

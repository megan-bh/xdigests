-- idx_bookmarks_evictable matched the OLD eviction predicate
-- (user_category_id IS NULL AND user_subcategory_id IS NULL), which treated every
-- AI filing as protected. evict_overflow_bookmarks() now protects only hand
-- filings (category_source = 'user') and is served by idx_bookmarks_evictable_v2
-- (20261110030000_evictable_index_v2.sql). Nothing uses the old index any more.
DROP INDEX IF EXISTS public.idx_bookmarks_evictable;

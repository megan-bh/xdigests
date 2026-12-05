-- Hierarchy support on categories
ALTER TABLE categories ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES categories(id) ON DELETE CASCADE;

-- Subcategory fields on bookmarks (mirrors existing category/user_category_id pattern)
ALTER TABLE bookmarks ADD COLUMN IF NOT EXISTS subcategory TEXT;
ALTER TABLE bookmarks ADD COLUMN IF NOT EXISTS user_subcategory_id UUID REFERENCES categories(id) ON DELETE SET NULL;

-- Allow same name under different parents (NULLS NOT DISTINCT treats NULL=NULL for root-level uniqueness)
ALTER TABLE categories DROP CONSTRAINT IF EXISTS categories_user_id_name_key;
ALTER TABLE categories ADD CONSTRAINT categories_user_id_parent_id_name_key
  UNIQUE NULLS NOT DISTINCT (user_id, parent_id, name);

-- Indexes
CREATE INDEX idx_categories_parent_id ON categories(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_bookmarks_subcategory_id ON bookmarks(user_subcategory_id) WHERE user_subcategory_id IS NOT NULL;

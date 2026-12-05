-- Add read_time_minutes column to bookmarks
ALTER TABLE bookmarks ADD COLUMN IF NOT EXISTS read_time_minutes INTEGER;

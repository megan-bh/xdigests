-- Dormant objects nothing reads or writes (all three were empty when dropped,
-- Nov 11, 2026; approved by the owner):
--   * studio_briefs     - cache for the deleted /api/briefs/{bookmarks,cached,generate} routes
--   * archive_purchases - the retired "Deep Clean" archive add-on (full history is Premium now)
--   * contact_messages.handled - never set by any code path; /ops lists messages by created_at
-- Apply only after the web deploy that removed the /api/briefs/* routes.
DROP TABLE IF EXISTS public.studio_briefs;
DROP TABLE IF EXISTS public.archive_purchases;
ALTER TABLE IF EXISTS public.contact_messages DROP COLUMN IF EXISTS handled;

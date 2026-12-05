# Extension pre-publish QA

Manual checklist to run against **real x.com** before every Chrome Web Store
submission. Everything here is deliberately outside the automated suite: the
extension scrapes a logged-in x.com session, and no fixture can tell you that X
quietly renamed a field in its client payload overnight.

Budget ~30 minutes. Do not skip the schema-drift canary — it is the only check
that catches the failure mode that has actually bitten this product.

## Before you start

| Item | Value |
| --- | --- |
| Test account | A real X account with **> 900 bookmarks** (past the API's ~800 wall) |
| Plan | Pro — the extension's full-history import is gated behind `isPro()` |
| Environment | Point the extension at staging, not production |
| DevTools | Open on both the x.com tab (extension console) and the app tab (network) |

Record the account's true bookmark count before you begin: open x.com/i/bookmarks
and scroll to the very bottom, or trust the previous run's number. Every count
below is checked against it.

---

## 1. Fresh full import

Start from a wiped account: no bookmarks, `sync_resume_token` null,
`api_depth_limit_hit` false, `last_sync_cursor` null.

- [ ] Install the unpacked build; the extension icon shows "not connected".
- [ ] Pair with an API key generated in Settings. Key is stored, never logged.
- [ ] Trigger a full import from the app's Deep Import card.
- [ ] The extension navigates/scrolls x.com/i/bookmarks and reports progress.
- [ ] Batches POST to `/api/extension/ingest`, **max 100 bookmarks per request**
      (the Zod `ingestSchema` caps it — a 101-item batch is a 400).
- [ ] The **final** batch carries `X-Final-Batch: true`. Only that request should
      trigger the count refresh + categorization.
- [ ] Final bookmark count in the app matches the account's true count (±0).
- [ ] `profiles.api_depth_limit_hit` flips back to **false** — the extension has
      now reached past what the API could see, so the Deep Import prompt must
      disappear.
- [ ] Spot-check 5 rows in the DB against the live post:
  - [ ] `content` is the **full** text for a long post, not the 280-char stub.
  - [ ] `author_username`, `author_name`, `author_avatar_url` all populated
        (`unknown` in `author_username` means the author parse broke — see §4).
  - [ ] `media_urls` present and openable for a post with a photo and one with a video.
  - [ ] `urls[].expanded_url` is the real destination, not a `t.co` shortlink.
  - [ ] `is_thread_start` true for a self-thread root, false for a reply.
- [ ] Bookmark ordering in the app matches the order on x.com (newest first).
      Wrong order means `bookmarked_at` was not assigned from scroll order.

## 2. Incremental capture

- [ ] Bookmark 3 new posts on x.com: one plain, one with media, one long post.
- [ ] The extension captures them without a full re-scroll.
- [ ] All 3 appear in the app; total count increased by exactly 3.
- [ ] The 3 new rows sort above everything else.
- [ ] Unbookmark one on x.com. Confirm the documented behaviour — removal is
      **not** propagated today; the row must simply remain rather than
      corrupting the count or the ordering.

## 3. Re-sync (idempotence — the expensive one to get wrong)

This is what `upsert_bookmarks` exists for. Before starting, pick 3 bookmarks and
set user state on them in the app:

- star one, mark one as read, archive one
- add a note to one, move one to a manual category and a subcategory
- note their exact `bookmarked_at` values

Then run a **second full import** over the same account.

- [ ] Total count is unchanged — no duplicates.
- [ ] `bookmarked_at` unchanged on all three. **If ordering reshuffled, stop and
      file a bug** — this is the regression `upsert_bookmarks` was written to
      prevent, and a plain PostgREST upsert reintroduces it.
- [ ] `is_read`, `is_starred`, `is_archived` unchanged.
- [ ] `user_notes` unchanged.
- [ ] `user_category_id` and `user_subcategory_id` unchanged.
- [ ] `category`, `tags`, `summary` unchanged — AI output is expensive; a
        re-import must not force a re-classification pass.
- [ ] Engagement counts (`likes_count` etc.) **did** refresh to current values.
      These are X-owned and are supposed to move.
- [ ] Edited post: if any bookmarked post was edited on X, `content` reflects the
      new text.

Also run the mixed-pipe case, because it is the one users hit:

- [ ] Run an **API sync** (Sync button) on the same account after the extension
      import. Count must not change, ordering must not change, user state must
      not change. Both importers land in the same RPC; if this drifts, the row a
      user sees depends on which pipe touched it last.

## 4. Schema-drift canary

X has silently renamed fields in the client payload before — `screen_name` →
`username` is the known case, and it landed every scraped author as `unknown`
with no error anywhere. Nothing in CI can catch this; only a real page can.

Run this **last**, on a fresh page load, with the extension console open.

- [ ] Zero console warnings of the form "could not resolve author/handle/avatar".
- [ ] Query staging for the canaries:

```sql
-- All four MUST return 0 rows after a fresh import.
select count(*) from bookmarks where user_id = :uid and author_username = 'unknown';
select count(*) from bookmarks where user_id = :uid and coalesce(author_name, '') = '';
select count(*) from bookmarks where user_id = :uid and author_avatar_url is null;
select count(*) from bookmarks where user_id = :uid and coalesce(content, '') = '';
```

- [ ] Compare a raw captured object against the previous release's shape. Log one
      bookmark's parsed object to the console and diff the **key set** against the
      canonical field list in `src/lib/x-api/transform.ts` (`BookmarkRecord`) and
      the Zod `bookmarkSchema` in `src/app/api/extension/ingest/route.ts`. Any
      key the extension stopped producing, or any new key it started producing,
      is drift.
- [ ] Long-post check: bookmark a post over 280 characters, re-import, and
      confirm `content.length > 280`. A silent truncation here is invisible in
      the UI but poisons categorization and briefs.
- [ ] Media type check: confirm a video post yields `media_type = 'video'` and a
      photo post `'photo'`. A renamed media field degrades both to null without
      failing anything.

If any canary fires, do not ship. Fix the selector/parser, add the new shape to
`tests/fixtures/extension-ingest.json`, and re-run
`npx vitest run tests/unit/transform-parity.test.ts` — the parity test is what
keeps the fix from drifting the two importers apart.

## 5. Failure paths

- [ ] Revoked API key → ingest returns 401 and the extension surfaces it as
      "reconnect", not a silent stall.
- [ ] Free-tier account → ingest returns **402** with
      `code: deep_import_requires_pro` and the extension shows the upgrade
      prompt in place rather than an error.
- [ ] Rate limit → hammer ingest past `RATE_LIMITS.extensionIngest`; expect 429
      and a backoff, not a dropped batch.
- [ ] Close the x.com tab mid-import → partial batches already sent are kept
      (they are valid rows), and restarting the import completes without
      duplicates.
- [ ] Offline mid-import → the extension retries rather than discarding the queue.

## Sign-off

| Field | |
| --- | --- |
| Build / version | |
| Test account handle | |
| True bookmark count | |
| Count after §1 | |
| Count after §3 | |
| Canaries clean? | |
| Tester / date | |

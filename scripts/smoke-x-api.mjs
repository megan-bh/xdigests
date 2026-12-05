#!/usr/bin/env node
/**
 * X API pre-launch smoke test.
 *
 * Verifies that a real access token can read bookmarks, and reports exactly
 * how many posts the call consumed so you can reconcile against the billing
 * console the next day.
 *
 * Why this exists: X moved to pay-per-use in Feb 2026, and "Owned Reads"
 * (reading your own authenticated users' data — bookmarks included) are
 * supposed to bill at $0.001/post rather than the standard $0.005. A
 * mischarge was reported in April 2026 where bookmark reads were billed at
 * the standard rate. There is no API that reports your bill, so the only way
 * to confirm the rate is: read a known number of posts, then check the
 * console. Run this before launch and after any X pricing announcement.
 *
 * Usage:
 *   X_ACCESS_TOKEN=<token> node scripts/smoke-x-api.mjs
 *   X_ACCESS_TOKEN=<token> node scripts/smoke-x-api.mjs --pages 2
 */

const API_BASE = process.env.X_API_BASE ?? 'https://api.x.com/2';
const OWNED_READ_RATE = 0.001;
const STANDARD_READ_RATE = 0.005;

const token = process.env.X_ACCESS_TOKEN;
if (!token) {
  console.error('Set X_ACCESS_TOKEN to a valid OAuth 2.0 user access token with the bookmark.read scope.');
  process.exit(1);
}

const pagesArgIndex = process.argv.indexOf('--pages');
const maxPages = pagesArgIndex > -1 ? Number(process.argv[pagesArgIndex + 1]) : 1;
const pageSize = 1;

async function call(path) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  }
  return { body, headers: res.headers };
}

async function main() {
  console.log(`→ Resolving authenticated user against ${API_BASE}`);
  const { body: me } = await call('/users/me?user.fields=username');
  const userId = me?.data?.id;
  if (!userId) throw new Error(`Unexpected /users/me response: ${JSON.stringify(me)}`);
  console.log(`  authenticated as @${me.data.username} (${userId})`);

  let postsRead = 0;
  let token_ = undefined;
  const fields = [
    'tweet.fields=created_at,public_metrics,entities,conversation_id,in_reply_to_user_id,attachments,article,note_tweet',
    'user.fields=profile_image_url,name,username',
    'media.fields=type,url,preview_image_url',
    'expansions=author_id,attachments.media_keys',
  ].join('&');

  for (let page = 1; page <= maxPages; page++) {
    const cursor = token_ ? `&pagination_token=${token_}` : '';
    const { body, headers } = await call(
      `/users/${userId}/bookmarks?max_results=${pageSize}&${fields}${cursor}`
    );

    const count = body.data?.length ?? 0;
    postsRead += count;
    token_ = body.meta?.next_token;

    const remaining = headers.get('x-rate-limit-remaining');
    console.log(`  page ${page}: ${count} post(s), next_token: ${token_ ? 'yes' : 'no'}, rate-limit remaining: ${remaining ?? 'n/a'}`);

    if (page === 1 && body.data?.[0]) {
      const t = body.data[0];
      const longForm = t.note_tweet?.text;
      console.log(`  newest bookmark: ${t.id}`);
      console.log(`    note_tweet present: ${longForm ? `yes (${longForm.length} chars vs text ${t.text?.length})` : 'no'}`);
      console.log(`    author expansion: ${body.includes?.users?.[0]?.username ? 'ok' : 'MISSING — transformer would fall back to "unknown"'}`);
    }

    if (!token_) break;
  }

  console.log('');
  console.log(`Posts read this run: ${postsRead}`);
  console.log(`  if billed as owned reads:  $${(postsRead * OWNED_READ_RATE).toFixed(4)}`);
  console.log(`  if billed at standard:     $${(postsRead * STANDARD_READ_RATE).toFixed(4)}`);
  console.log('');
  console.log('Next: check console.x.com tomorrow (billing settles on a 24h UTC window)');
  console.log('and confirm the charge matches the owned-read figure. If it matches the');
  console.log('standard figure instead, the April 2026 mischarge bug is still live —');
  console.log('Pro margins still hold, but update the cost model in docs/.');
}

main().catch((err) => {
  console.error('\nSmoke test FAILED:', err.message);
  process.exit(1);
});

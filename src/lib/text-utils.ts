import type { TweetUrl } from '@/types';

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"',
  '&#39;': "'", '&apos;': "'", '&nbsp;': ' ',
};
const ENTITY_RE = /&(?:amp|lt|gt|quot|apos|nbsp|#39);/g;

export function decodeEntities(text: string): string {
  return text.replace(ENTITY_RE, (m) => HTML_ENTITIES[m] || m);
}

/**
 * Replaces t.co URLs in tweet text with their article/link titles.
 * Falls back to display_url if no title available.
 */
export function replaceUrlsWithTitles(content: string, urls: TweetUrl[] | null): string {
  if (!urls || urls.length === 0) return content;
  let result = content;
  for (const u of urls) {
    if (!u.url) continue;
    const replacement = u.title || u.display_url || u.expanded_url;
    result = result.replace(u.url, replacement);
  }
  return result;
}

/**
 * Max content length per bookmark in LLM prompts (classification, re-rank).
 * Articles get truncated to heading + first ~2 lines — enough for grouping.
 */
export const MAX_CONTENT_LENGTH = 400;

/**
 * Slice by UTF-16 code units without leaving a dangling high surrogate.
 * JSON.stringify preserves lone surrogates as escapes, but the OpenAI API
 * rejects such request bodies. This matters when an emoji lands exactly on
 * a truncation boundary.
 */
export function sliceUnicodeSafe(content: string, maxLength: number): string {
  const sliced = content.slice(0, maxLength);
  const lastCodeUnit = sliced.charCodeAt(sliced.length - 1);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff
    ? sliced.slice(0, -1)
    : sliced;
}

/** Truncates bookmark content for compact LLM prompts. */
export function truncateContent(content: string): string {
  if (content.length <= MAX_CONTENT_LENGTH) return content;
  return sliceUnicodeSafe(content, MAX_CONTENT_LENGTH).trimEnd() + '…';
}

const MEDIA_LINK_RE = /(?:https?:\/\/)?pic\.(?:x|twitter)\.com\/\w+/g;
const TCO_RE = /https?:\/\/t\.co\/\w+/g;
/** A link to a post (or its photo/video) on X — "Open on X" and the media grid already cover it. */
const POST_LINK_RE = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/\d+(?:\/(?:photo|video)\/\d+)?\/?$/;

/**
 * Drops trailing t.co links that point at a post or its media. Done on the raw
 * text, before links become their display form — X truncates that form
 * ("x.com/levelsio/statu…"), which no pattern can recognise afterwards.
 */
function stripTrailingPostLinks(content: string, urls: TweetUrl[] | null): string {
  const postLinks = (urls ?? []).filter((u) => u.url && POST_LINK_RE.test(u.expanded_url ?? ''));
  let text = content.trimEnd();
  for (let changed = true; changed; ) {
    changed = false;
    for (const u of postLinks) {
      if (text.endsWith(u.url)) {
        text = text.slice(0, -u.url.length).trimEnd();
        changed = true;
      }
    }
  }
  return text;
}

const TRAILING_STATUS_RE = /\s*(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/[\w…./?=&-]*\s*$/;

/**
 * Post text as a reader should see it: entities decoded, links shown by their
 * titles, and the noise X appends stripped — `pic.x.com/…` placeholders for
 * media we render anyway, leftover t.co shortlinks, and a trailing link to the
 * post itself or a quoted post ("Open on X" covers both).
 */
export function readableText(content: string, urls: TweetUrl[] | null): string {
  let text = decodeEntities(replaceUrlsWithTitles(stripTrailingPostLinks(content, urls), urls));
  text = text.replace(MEDIA_LINK_RE, '').replace(TCO_RE, '');
  for (let i = 0; i < 2; i++) text = text.replace(TRAILING_STATUS_RE, '');
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

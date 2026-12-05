import { FREE_LIBRARY_LIMIT } from '@/lib/plans';

/**
 * Link-preview metadata shared by the root layout (the default for every page)
 * and the landing page (which adds its canonical URL).
 */

/**
 * Absolute base for canonical and og:image URLs. Crawlers need absolute URLs,
 * and Next resolves every relative metadata URL against this.
 */
export function siteUrl(): URL {
  try {
    return new URL(process.env.NEXT_PUBLIC_APP_URL || 'https://xdigests.com');
  } catch {
    return new URL('https://xdigests.com');
  }
}

export const SITE_NAME = 'xDigests';

export const SITE_TITLE = 'xDigests: your X bookmarks, sorted and actually read';

export const SITE_DESCRIPTION =
  `Your X bookmarks, grouped into topics, five a day to actually read, and answers that cite ` +
  `the exact posts you saved. Free for your latest ${FREE_LIBRARY_LIMIT}.`;

/** Static 1200×630 card in public/, rendered from an HTML design. */
export const OG_IMAGE = {
  url: '/og.png',
  width: 1200,
  height: 630,
  alt: 'xDigests. You saved it for later. This is later. Beside it, a sample of the daily Read card.',
  type: 'image/png',
};

/** twitter:image with its alt text (Next only emits the alt for object form). */
export const TWITTER_IMAGE = { url: OG_IMAGE.url, alt: OG_IMAGE.alt };

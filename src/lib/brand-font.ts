import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The wordmark's typeface is a commercial webfont (Gridular, CoType Foundry).
 * Its licence does not allow redistribution, so the file is NOT part of the
 * open-source repository: the hosted site ships it, a self-hosted copy simply
 * falls back to the body font (see .font-logo in globals.css).
 *
 * If you hold a licence, drop the file at
 * public/fonts/gridular/Gridular-Regular.woff2 and it is picked up on the
 * next server start. Checked once, at module load.
 */
const FILE = 'fonts/gridular/Gridular-Regular.woff2';

export const BRAND_FONT_HREF: string | null = existsSync(path.join(process.cwd(), 'public', FILE))
  ? `/${FILE}`
  : null;

/** The @font-face rule for the wordmark, or null when the file is absent. */
export const BRAND_FONT_CSS: string | null = BRAND_FONT_HREF
  ? `@font-face{font-family:"Gridular";src:url("${BRAND_FONT_HREF}") format("woff2");font-weight:400;font-style:normal;font-display:swap}`
  : null;

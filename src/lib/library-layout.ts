/**
 * How a Library list is laid out: a grid of compact cards, or one reading
 * column. The reader's choice is kept in a cookie so the server renders the
 * right one first (no flash of the other layout).
 */
export const VIEW_COOKIE = 'xd_view';

export type LibraryLayout = 'grid' | 'list';

export function parseLayout(value: string | undefined | null): LibraryLayout {
  return value === 'list' ? 'list' : 'grid';
}

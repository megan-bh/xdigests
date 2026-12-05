/**
 * The `sync_usage` table is keyed by `period_start`, a DATE marking the first
 * day of the usage month.
 *
 * Computed in UTC deliberately. Building this from server-local time means a
 * server east of UTC serializes `2026-07-01T00:00+09:00` as `2026-06-30`, so a
 * user's fair-use counter would roll over on the wrong day — and, worse, the
 * writer and the reader would disagree about which row is current if they ever
 * ran in different zones.
 *
 * Every caller must use this rather than deriving the key inline.
 */
export function currentPeriodKey(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}-01`;
}

import { createAdminClient } from '@/lib/supabase/server';

/**
 * Operational beacons shown on /ops.
 *
 * A flag is a *state*, not a log line: raised when a failure is observed,
 * lowered by the next success, so the dashboard reports "broken right now"
 * rather than "broke at some point". Everything here is best-effort — a beacon
 * must never break the request that lights it — so failures are swallowed
 * after a console line (the caller already logged the underlying error).
 */

/** X pay-per-use credits ran out — every API sync fails until topped up. */
export const X_CREDITS_FLAG = 'x_credits_exhausted';

export interface OpsFlag {
  key: string;
  detail: Record<string, unknown>;
  updated_at: string;
}

export async function raiseOpsFlag(key: string, detail: Record<string, unknown> = {}): Promise<void> {
  try {
    const { error } = await createAdminClient()
      .from('ops_flags')
      .upsert({ key, detail, updated_at: new Date().toISOString() });
    if (error) console.error(`[OpsFlags] Failed to raise ${key}:`, error.message);
  } catch (err) {
    console.error(`[OpsFlags] Failed to raise ${key}:`, err);
  }
}

export async function clearOpsFlag(key: string): Promise<void> {
  try {
    const { error } = await createAdminClient().from('ops_flags').delete().eq('key', key);
    if (error) console.error(`[OpsFlags] Failed to clear ${key}:`, error.message);
  } catch (err) {
    console.error(`[OpsFlags] Failed to clear ${key}:`, err);
  }
}

export async function readOpsFlag(key: string): Promise<OpsFlag | null> {
  try {
    const { data, error } = await createAdminClient()
      .from('ops_flags')
      .select('key, detail, updated_at')
      .eq('key', key)
      .maybeSingle();
    if (error) {
      console.error(`[OpsFlags] Failed to read ${key}:`, error.message);
      return null;
    }
    return (data as OpsFlag | null) ?? null;
  } catch (err) {
    console.error(`[OpsFlags] Failed to read ${key}:`, err);
    return null;
  }
}

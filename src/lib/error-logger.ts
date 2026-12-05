/**
 * Logs an error as one JSON line on stderr. Railway captures stdout/stderr, so
 * `"level":"error"` is the search key there. No DB writes and no third-party
 * error tracker — one less integration to fail.
 *
 * Never throws — logging failures should not break the user's request.
 */
export async function logError(
  source: 'sync' | 'studio' | 'search' | 'auth' | 'classify' | 'billing' | 'jobs' | 'scheduler',
  message: string,
  opts?: {
    userId?: string;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  try {
    console.error(
      JSON.stringify({
        level: 'error',
        source,
        message,
        userId: opts?.userId ?? null,
        metadata: opts?.metadata ?? null,
        ts: new Date().toISOString(),
      })
    );
  } catch {
    console.error(`[error-logger] Failed to serialize: ${source}: ${message}`);
  }
}

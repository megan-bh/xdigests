type AuthEvent =
  | 'login'
  | 'login_failed'
  | 'signup'
  | 'logout'
  | 'token_refresh'
  | 'token_refresh_failed'
  | 'password_migrated';

interface AuditMetadata {
  ip?: string;
  user_agent?: string;
  x_username?: string;
  error?: string;
  [key: string]: string | undefined;
}

/**
 * Logs an authentication event as one JSON line on stdout (Railway captures).
 * No DB writes — at 5K users the auth log write path is a cost driver with no
 * operational use.
 *
 * Non-blocking: never throws. Signature preserved for callers.
 */
export async function logAuthEvent(
  userId: string | null,
  event: AuthEvent,
  metadata?: AuditMetadata
): Promise<void> {
  const ts = new Date().toISOString();
  try {
    console.log(
      JSON.stringify({
        level: 'info',
        kind: 'auth',
        event,
        userId,
        meta: metadata ?? null,
        ts,
      })
    );
  } catch {
    // Serialising a cyclic value shouldn't take down the request.
  }
}

/**
 * Extracts IP and user agent from a request for audit logging.
 */
export function getRequestMeta(request: Request): Pick<AuditMetadata, 'ip' | 'user_agent'> {
  return {
    ip: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
      ?? request.headers.get('x-real-ip')
      ?? undefined,
    user_agent: request.headers.get('user-agent') ?? undefined,
  };
}

import { createAdminClient } from '@/lib/supabase/server';

export type GrowthEventName =
  | 'oauth_started'
  | 'signup_completed'
  | 'bookmark_import_completed'
  | 'first_search_submitted'
  | 'first_studio_answered';

type GrowthMetadata = Record<string, boolean | number | string | null | undefined>;

function attribution(request: Request) {
  const url = new URL(request.url);
  const referrer = request.headers.get('referer');
  let referrerHost: string | null = null;
  try {
    referrerHost = referrer ? new URL(referrer).host : null;
  } catch {
    // Unparseable referrers are not useful attribution and must not block a flow.
  }

  return {
    source: url.searchParams.get('utm_source'),
    campaign: url.searchParams.get('utm_campaign'),
    referrer_host: referrerHost,
  };
}

/**
 * Best-effort server-side growth tracking. This intentionally has no public
 * write endpoint: every event is emitted only from a trusted route after the
 * associated product action has happened.
 */
export async function trackGrowthEvent(
  eventName: GrowthEventName,
  options: { request: Request; userId?: string | null; metadata?: GrowthMetadata }
): Promise<void> {
  try {
    const metadata = Object.fromEntries(
      Object.entries(options.metadata ?? {}).filter(([, value]) => value !== undefined)
    );
    const { error } = await createAdminClient().from('growth_events').insert({
      event_name: eventName,
      user_id: options.userId ?? null,
      ...attribution(options.request),
      metadata,
    });
    if (error) console.error('[growth-events] insert failed:', error.message);
  } catch (error) {
    console.error('[growth-events] unexpected tracking failure:', error);
  }
}

/** Emits an event only once per user, for activation milestones. */
export async function trackFirstGrowthEvent(
  eventName: Extract<GrowthEventName, 'first_search_submitted' | 'first_studio_answered'>,
  options: { request: Request; userId: string; metadata?: GrowthMetadata }
): Promise<void> {
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from('growth_events')
      .select('id')
      .eq('event_name', eventName)
      .eq('user_id', options.userId)
      .limit(1)
      .maybeSingle();
    if (error || data) return;
    await trackGrowthEvent(eventName, options);
  } catch (error) {
    console.error('[growth-events] first-event tracking failure:', error);
  }
}

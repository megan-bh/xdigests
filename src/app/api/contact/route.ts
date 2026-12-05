import { NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

/**
 * POST /api/contact  { email, message, source?, website? }
 *
 * Reachable without a session, because the landing-page form is public. That
 * makes it the only unauthenticated write path in the app, so everything here
 * exists to keep it from becoming a spam funnel: a rate limit, hard length
 * caps, and a honeypot.
 *
 * `contact_messages` has RLS on with no policies, so this route's service-role
 * client is the only thing that can write it — a public INSERT policy would
 * have been the same open endpoint with no throttle in front of it.
 */
const MAX_EMAIL = 254; // RFC 5321 maximum
const MAX_MESSAGE = 4000;

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 });
  }

  const { email, message, source, website } = body as {
    email?: unknown;
    message?: unknown;
    source?: unknown;
    website?: unknown;
  };

  // Honeypot: a field hidden from humans via CSS. Anything that fills it is a
  // bot, and it gets a 200 so it has no signal that submission failed.
  if (typeof website === 'string' && website.trim() !== '') {
    return NextResponse.json({ ok: true });
  }

  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanMessage = typeof message === 'string' ? message.trim() : '';

  // Intentionally loose: the goal is to catch typos, not to adjudicate what a
  // valid address looks like. Over-strict patterns reject real addresses.
  if (!cleanEmail || cleanEmail.length > MAX_EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 });
  }
  if (cleanMessage.length < 5) {
    return NextResponse.json({ error: 'Please tell us a little more.' }, { status: 400 });
  }
  if (cleanMessage.length > MAX_MESSAGE) {
    return NextResponse.json(
      { error: `Please keep it under ${MAX_MESSAGE.toLocaleString()} characters.` },
      { status: 400 }
    );
  }

  // Attribute to the account when there is one, but never require it.
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser().catch(() => ({ data: { user: null } }));

  // Logged-in users are limited per account; anonymous ones per IP. Behind
  // Cloudflare, cf-connecting-ip is the one the client cannot forge — the
  // left-most X-Forwarded-For entry is caller-supplied.
  const ip =
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-real-ip') ??
    'unknown';
  const rateKey = user ? `contact:user:${user.id}` : `contact:ip:${ip}`;

  const rateLimit = await checkRateLimit(rateKey, RATE_LIMITS.contact);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Thanks — we already have your message. Please give us a little time to reply.' },
      { status: 429 }
    );
  }

  const admin = createAdminClient();
  const { error } = await admin.from('contact_messages').insert({
    user_id: user?.id ?? null,
    email: cleanEmail,
    message: cleanMessage,
    source: source === 'app' ? 'app' : 'landing',
  });

  if (error) {
    console.error('[contact] Failed to save message:', error.message);
    return NextResponse.json(
      { error: 'We could not send that just now. Please try again shortly.' },
      { status: 500 }
    );
  }

  return NextResponse.json({ ok: true });
}

import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { randomBytes, createHash } from 'crypto';

/**
 * GET /api/extension/keys
 * List the current user's active extension API keys.
 */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: keys, error } = await supabase
    .from('extension_api_keys')
    .select('id, key_prefix, name, last_used_at, created_at')
    .eq('user_id', user.id)
    .is('revoked_at', null)
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json({ error: 'Failed to fetch keys' }, { status: 500 });
  }

  return NextResponse.json({ keys: keys || [] });
}

/**
 * POST /api/extension/keys
 * Generate a new extension API key. Max 3 active keys per user.
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Parse optional name
  let name = 'Default';
  let autoRevoke = false;
  try {
    const body = await request.json();
    if (body.name && typeof body.name === 'string') {
      name = body.name.slice(0, 50);
    }
    if (body.autoRevoke === true) {
      autoRevoke = true;
    }
  } catch {
    // No body or invalid JSON — use default name
  }

  // Check active key count
  const { data: activeKeys, count } = await supabase
    .from('extension_api_keys')
    .select('id, name', { count: 'exact' })
    .eq('user_id', user.id)
    .is('revoked_at', null);

  if ((count || 0) >= 3) {
    if (autoRevoke && activeKeys) {
      // Auto-revoke all existing auto-generated keys to make room
      const autoKeyIds = activeKeys
        .filter(k => k.name?.startsWith('Chrome Extension'))
        .map(k => k.id);

      if (autoKeyIds.length > 0) {
        await supabase
          .from('extension_api_keys')
          .update({ revoked_at: new Date().toISOString() })
          .in('id', autoKeyIds);
      } else {
        return NextResponse.json(
          { error: 'Maximum 3 active keys allowed. Revoke an existing key first.' },
          { status: 400 }
        );
      }
    } else {
      return NextResponse.json(
        { error: 'Maximum 3 active keys allowed. Revoke an existing key first.' },
        { status: 400 }
      );
    }
  }

  // Generate key: ext_ + 32 random hex bytes
  const rawKey = `ext_${randomBytes(32).toString('hex')}`;
  const keyHash = createHash('sha256').update(rawKey).digest('hex');
  const keyPrefix = rawKey.slice(0, 12);

  const { error } = await supabase
    .from('extension_api_keys')
    .insert({
      user_id: user.id,
      key_hash: keyHash,
      key_prefix: keyPrefix,
      name,
    });

  if (error) {
    console.error('[Extension Keys] Insert error:', error);
    return NextResponse.json({ error: 'Failed to create key' }, { status: 500 });
  }

  // Return the raw key — only time it's ever shown
  return NextResponse.json({
    key: rawKey,
    key_prefix: keyPrefix,
    name,
  });
}

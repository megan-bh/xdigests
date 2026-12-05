import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import { createHash } from 'crypto';

/**
 * POST /api/extension/keys/revoke
 * Revoke the calling extension API key (self-revocation).
 * Auth: Bearer ext_<api_key>
 */
export async function POST(request: Request) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const key = authHeader.replace('Bearer ', '');
  if (!key.startsWith('ext_')) {
    return NextResponse.json({ error: 'Invalid key format' }, { status: 401 });
  }

  const keyHash = createHash('sha256').update(key).digest('hex');
  const adminSupabase = createAdminClient();

  const { error } = await adminSupabase
    .from('extension_api_keys')
    .update({ revoked_at: new Date().toISOString() })
    .eq('key_hash', keyHash)
    .is('revoked_at', null);

  if (error) {
    return NextResponse.json({ error: 'Failed to revoke key' }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}

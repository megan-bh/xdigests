import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logAuthEvent, getRequestMeta } from '@/lib/audit';

export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (user) {
    await logAuthEvent(user.id, 'logout', getRequestMeta(request));
  }

  await supabase.auth.signOut();

  const origin = process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin;
  // 303 turns the logout POST into a GET of the landing page; the default 307
  // would replay the POST against `/`.
  return NextResponse.redirect(`${origin}/`, { status: 303 });
}

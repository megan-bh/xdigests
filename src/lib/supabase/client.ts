import { createBrowserClient } from '@supabase/ssr';

/**
 * Creates a Supabase client for use in browser/client components.
 * Uses singleton pattern to avoid multiple client instances.
 */

let client: ReturnType<typeof createBrowserClient> | null = null;

export function createClient() {
  if (client) return client;
  
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Missing Supabase environment variables');
  }

  // No maxAge here on purpose: @supabase/ssr hardcodes it on every write and
  // discards whatever we pass (see src/lib/supabase/session.ts). Cookies this
  // client writes get the library's 400-day default; the middleware rewrites
  // the same cookies with the real 30-day policy on the next request.
  client = createBrowserClient(supabaseUrl, supabaseAnonKey, {
    cookieOptions: {
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    },
  });
  return client;
}

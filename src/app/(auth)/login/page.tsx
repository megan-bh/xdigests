import type { Metadata } from 'next';
import Link from 'next/link';
import { AlertCircle } from 'lucide-react';
import { AUTH_START, SignInWithX, TrustFacts, Wordmark } from '@/components/landing/brand';
import { safeRedirectPath } from '@/lib/safe-redirect';

export const metadata: Metadata = {
  title: 'Sign in · xDigests',
  description: 'Sign in with X to see your bookmarks grouped into topics, five a day to read, and answers that cite what you saved.',
};

const CONTACT_EMAIL = 'contact@xdigests.com';

interface LoginError {
  title: string;
  body: string;
  /** Nothing the visitor did caused it: say so, and offer a way to reach us. */
  notYou?: boolean;
}

/**
 * Every `?error=` code /api/auth/x/callback can send back, in plain words.
 * Keep in step with that route. Unknown codes fall back to FALLBACK.
 */
const LOGIN_ERRORS: Record<string, LoginError> = {
  // X returned an OAuth error, almost always "Cancel" on X's consent screen.
  oauth_denied: {
    title: 'Sign-in was cancelled',
    body: 'X didn’t connect your account, so nothing was shared. Try again whenever you’re ready.',
  },
  // The state / PKCE cookies were missing or didn't match.
  invalid_state: {
    title: 'Your sign-in timed out',
    body: 'This happens when sign-in takes too long, or starts in one browser and finishes in another, like X’s in-app browser. Try again here, or open xdigests.com in your phone’s main browser.',
  },
  missing_verifier: {
    title: 'Your sign-in timed out',
    body: 'This happens when sign-in takes too long, or starts in one browser and finishes in another, like X’s in-app browser. Try again here, or open xdigests.com in your phone’s main browser.',
  },
  missing_params: {
    title: 'Sign-in didn’t finish',
    body: 'X sent you back before sign-in was complete. Please try again.',
  },
  auth_failed: {
    title: 'We couldn’t sign you in',
    body: 'Something went wrong on our side, not yours. Please try again in a minute.',
    notYou: true,
  },
  callback_failed: {
    title: 'Sign-in didn’t complete',
    body: 'Something went wrong between us and X while connecting your account. It wasn’t anything you did. Please try again.',
    notYou: true,
  },
  service_unavailable: {
    title: 'xDigests is having trouble right now',
    body: 'Our sign-in service isn’t responding. It’s not you, and your X account is fine. Please try again in a few minutes.',
    notYou: true,
  },
};

const FALLBACK: LoginError = {
  title: 'Sign-in didn’t complete',
  body: 'Please try again.',
};

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[]; redirect?: string | string[] }>;
}) {
  const params = await searchParams;
  const code = first(params.error);
  // Same-origin relative paths only (query kept); anything else is dropped here
  // as well as re-checked by the start route and the callback.
  const redirect = safeRedirectPath(first(params.redirect));
  // Own keys only, so ?error=constructor can't resolve to a prototype member.
  const problem = code
    ? Object.prototype.hasOwnProperty.call(LOGIN_ERRORS, code)
      ? LOGIN_ERRORS[code]
      : FALLBACK
    : null;

  // Carry the post-login destination through the OAuth round trip.
  const authHref = redirect ? `${AUTH_START}?redirect=${encodeURIComponent(redirect)}` : AUTH_START;

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="mx-auto flex h-16 w-full max-w-6xl items-center px-4 md:px-8">
        <Wordmark />
      </header>

      <main className="flex flex-1 items-start justify-center px-4 pb-16 pt-8 sm:items-center sm:pt-0">
        <div className="w-full max-w-sm">
          <h1 className="text-[2rem] font-semibold leading-tight tracking-[-0.025em]">Sign in to xDigests</h1>
          <p className="mt-2 text-[17px] leading-relaxed text-muted-foreground">
            Your X bookmarks, grouped into topics, five a day to read, and answers that cite what you saved.
          </p>

          {problem && (
            <div role="alert" className="mt-6 flex gap-3 rounded-2xl border border-border bg-muted/50 px-4 py-3.5">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden />
              <div className="min-w-0">
                <p className="text-[15px] font-semibold">{problem.title}</p>
                <p className="mt-1 text-[15px] leading-relaxed text-muted-foreground">{problem.body}</p>
                {problem.notYou && (
                  <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
                    If it keeps happening, email{' '}
                    <a href={`mailto:${CONTACT_EMAIL}`} className="font-medium text-foreground underline underline-offset-2">
                      {CONTACT_EMAIL}
                    </a>
                    .
                  </p>
                )}
              </div>
            </div>
          )}

          <SignInWithX href={authHref} label={problem ? 'Try again with X' : 'Sign in with X'} className="mt-6 w-full" />
          <TrustFacts className="mt-5 sm:grid-cols-1" />

          <p className="mt-6 border-t border-border/70 pt-5 text-[13px] leading-relaxed text-muted-foreground">
            By continuing you agree to the{' '}
            <Link href="/terms" className="underline underline-offset-2 hover:text-foreground">Terms</Link> and{' '}
            <Link href="/privacy" className="underline underline-offset-2 hover:text-foreground">Privacy Policy</Link>.
          </p>
          <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
            New here?{' '}
            <Link href="/" className="underline underline-offset-2 hover:text-foreground">See what xDigests does</Link>.
          </p>
        </div>
      </main>
    </div>
  );
}

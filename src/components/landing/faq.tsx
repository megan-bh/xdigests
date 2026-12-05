import type { ReactNode } from 'react';
import Link from 'next/link';
import { Plus } from 'lucide-react';

/**
 * Landing FAQ. Native <details>, so it opens and closes with no JavaScript.
 *
 * Every answer must stay true to the code and the Privacy Policy:
 *  - scopes:   src/lib/x-api/client.ts (bookmark.read tweet.read users.read
 *              offline.access; X requires tweet.read + users.read for the
 *              bookmarks endpoint). No write scopes, no DM scopes.
 *  - X calls:  getMe and getBookmarks only.
 *  - deletion: DELETE /api/account hard-deletes the auth user (everything
 *              cascades); Privacy §8 gives the seven-day backup expiry.
 *  - export:   Settings → Export (JSON, CSV, Markdown).
 */

const FAQ: Array<{ q: string; a: ReactNode }> = [
  {
    q: 'What does xDigests ask X for?',
    a: (
      <>
        Four read-only permissions, which X lists on its sign-in screen: read your bookmarks; read
        posts, which X requires alongside bookmarks; read your basic profile (name, handle and
        picture); and stay connected, so you can re-sync without signing in again. xDigests uses
        them to import your bookmarks and show your name in the app.
      </>
    ),
  },
  {
    q: 'Can it post, like or send DMs as me?',
    a: (
      <>
        No. xDigests never asks X for permission to post, like, follow, or read or send direct
        messages, so it can’t do any of those things on your account. You can remove its access at
        any time in your X settings under Security and account access → Apps and sessions →
        Connected apps.
      </>
    ),
  },
  {
    q: 'Does it work on my phone?',
    a: (
      <>
        Yes. xDigests runs in your phone’s browser, and Library, Read and Ask were designed for a
        phone first. You can add it to your home screen. The one part that needs a computer is the
        Pro Chrome extension for older bookmarks, which runs in desktop Chrome.
      </>
    ),
  },
  {
    q: 'What happens to my data, and how do I delete it?',
    a: (
      <>
        Your bookmarks are stored in your xDigests account so they can be grouped, searched and
        asked about; to do that, post text is processed through OpenAI’s API. Your X sign-in tokens
        are encrypted before they’re stored. We don’t sell your data or use it for advertising. You
        can export everything as JSON, CSV or Markdown from Settings, and Delete account in Settings
        removes it all straight away; encrypted backups expire within seven days. The{' '}
        <Link href="/privacy" className="font-medium text-foreground underline underline-offset-2">
          Privacy Policy
        </Link>{' '}
        has the details.
      </>
    ),
  },
  {
    q: 'Do I need X Premium?',
    a: (
      <>
        No. Any X account works, free or Premium. xDigests reads your bookmarks through X’s official
        API, which works the same way for every account.
      </>
    ),
  },
];

export function Faq() {
  return (
    <div className="divide-y divide-border border-y border-border">
      {FAQ.map(({ q, a }) => (
        <details key={q} className="group">
          <summary className="flex min-h-16 cursor-pointer list-none items-center justify-between gap-6 py-4 text-[17px] font-medium leading-snug [&::-webkit-details-marker]:hidden">
            {q}
            <Plus
              className="h-5 w-5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-45 motion-reduce:transition-none"
              aria-hidden
            />
          </summary>
          <p className="max-w-2xl pb-6 text-[16px] leading-relaxed text-muted-foreground">{a}</p>
        </details>
      ))}
    </div>
  );
}

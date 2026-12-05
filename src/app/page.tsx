import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { BookOpen, LibraryBig, MessageCircle, type LucideIcon } from 'lucide-react';
import {
  FREE_LIBRARY_LIMIT,
  PLANS,
  PRO_LIBRARY_LIMIT,
  X_API_RECENT_LIMIT,
  annualSavingsPercent,
} from '@/lib/plans';
import { SignInWithX, TrustFacts } from '@/components/landing/brand';
import { SiteFooter, SiteHeader } from '@/components/landing/site-chrome';
import { AskPreview, LibraryPreview, ReadPreview, TopicPreview } from '@/components/landing/previews';
import { Faq } from '@/components/landing/faq';
import { OG_IMAGE, SITE_DESCRIPTION, SITE_NAME, SITE_TITLE, TWITTER_IMAGE } from '@/components/landing/meta';

/**
 * The landing page. Most visitors arrive from a link in an X post, on a phone,
 * knowing nothing. Order: the problem and the fix, the button with the trust
 * facts beside it, then the three screens (Library, Read, Ask), the one honest
 * limit, the two plans, questions people have at the button.
 *
 * A Server Component with no client children: it prerenders to static HTML and
 * ships no page JavaScript. It uses the app's own tokens, so it follows the
 * visitor's light/dark setting like the app does.
 */

export const metadata: Metadata = {
  title: { absolute: SITE_TITLE },
  description: SITE_DESCRIPTION,
  alternates: { canonical: '/' },
  openGraph: {
    type: 'website',
    url: '/',
    siteName: SITE_NAME,
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [OG_IMAGE],
  },
  twitter: {
    card: 'summary_large_image',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [TWITTER_IMAGE],
  },
};

const n = (v: number) => v.toLocaleString('en-US');
const price = (v: number) => (Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2)}`);

const free = PLANS.free;
const proMonthly = PLANS.pro_monthly;
const proAnnual = PLANS.pro_annual;

/** How far back each way in reaches. */
const DEPTH = [
  { how: 'Free · Sign in with X', value: n(FREE_LIBRARY_LIMIT), what: 'your most recent bookmarks' },
  { how: 'Pro · Sign in with X', value: `~${n(X_API_RECENT_LIMIT)}`, what: 'as far back as X’s API goes' },
  { how: 'Pro · Chrome extension, desktop', value: n(PRO_LIBRARY_LIMIT), what: 'bookmarks, older history included' },
];

function Feature({
  icon: Icon,
  label,
  title,
  children,
  preview,
  flip = false,
}: {
  icon: LucideIcon;
  label: string;
  title: string;
  children: ReactNode;
  preview: ReactNode;
  flip?: boolean;
}) {
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-1 items-center gap-10 px-4 py-14 md:px-8 lg:grid-cols-2 lg:gap-20 lg:py-24">
      <div className={flip ? 'lg:order-2' : undefined}>
        <p className="flex items-center gap-2 text-[15px] font-medium text-brand">
          <Icon className="h-[18px] w-[18px]" aria-hidden />
          {label}
        </p>
        <h2 className="mt-3 text-[2rem] font-semibold leading-[1.1] tracking-[-0.025em] text-balance sm:text-[2.5rem]">{title}</h2>
        <div className="mt-4 max-w-lg space-y-4 text-[17px] leading-relaxed text-muted-foreground">{children}</div>
      </div>
      <div className={flip ? 'lg:order-1' : undefined}>{preview}</div>
    </div>
  );
}

function SectionHeading({ id, eyebrow, title }: { id: string; eyebrow: string; title: string }) {
  return (
    <div className="max-w-2xl">
      <p className="text-[15px] font-medium text-brand">{eyebrow}</p>
      <h2 id={id} className="mt-3 text-[2rem] font-semibold leading-[1.1] tracking-[-0.025em] text-balance sm:text-[2.5rem]">
        {title}
      </h2>
    </div>
  );
}

export default function Home() {
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <SiteHeader />

      <main>
        {/* Hero */}
        <section className="mx-auto grid max-w-6xl grid-cols-1 items-center gap-12 px-4 pb-16 pt-6 md:px-8 md:pt-10 lg:grid-cols-[minmax(0,1fr)_26rem] lg:gap-20 lg:pb-24 lg:pt-14">
          <div>
            <p className="text-[15px] font-medium text-brand">For your X bookmarks</p>
            <h1 className="mt-3 text-[2.6rem] font-semibold leading-[1.04] tracking-[-0.035em] sm:text-6xl lg:text-[4.25rem]">
              You saved it for later.{' '}
              <span className="block text-muted-foreground">This is later.</span>
            </h1>
            <p className="mt-5 max-w-xl text-[17px] leading-relaxed text-muted-foreground sm:text-xl sm:leading-relaxed">
              xDigests groups your X bookmarks into topics, picks five a day for you to actually read,
              and answers your questions with the exact posts you saved.
            </p>
            <div className="mt-8 max-w-xl">
              <SignInWithX className="w-full sm:w-auto" />
              <TrustFacts className="mt-5" />
              <p className="mt-5 text-[13px] leading-relaxed text-muted-foreground">
                By signing in you agree to the{' '}
                <Link href="/terms" className="underline underline-offset-2 hover:text-foreground">Terms</Link> and{' '}
                <Link href="/privacy" className="underline underline-offset-2 hover:text-foreground">Privacy Policy</Link>.
              </p>
            </div>
          </div>
          <LibraryPreview />
        </section>

        {/* The three screens. id="features" keeps old "/#features" links landing here. */}
        <section id="features" aria-label="What you get" className="scroll-mt-4 border-t border-border/70">
          <Feature icon={LibraryBig} label="Library" title="Sorted into topics, on its own." preview={<TopicPreview />}>
            <p>
              Sign in and your bookmarks arrive grouped into plain-language topics, each with a short
              summary of what’s in it. No folders to build, no tags to keep up.
            </p>
            <p>One search box covers everything you’ve saved.</p>
          </Feature>
          <Feature icon={BookOpen} label="Read" title="Five a day you’ll actually read." preview={<ReadPreview />} flip>
            <p>
              Every day, xDigests picks five things you saved and never opened, and shows them one card
              at a time. Done, Later, or Open on X.
            </p>
            <p>A few minutes a day, and the things you saved stop disappearing.</p>
          </Feature>
          <Feature icon={MessageCircle} label="Ask" title="Ask what you saved." preview={<AskPreview />}>
            <p>
              Ask a question in plain words and get an answer written from your own bookmarks. Every
              point is numbered back to the post it came from, so you can tap through and read the
              original.
            </p>
          </Feature>
        </section>

        {/* The honest limit */}
        <section aria-labelledby="limit-heading" className="border-t border-border/70">
          <div className="mx-auto max-w-6xl px-4 py-16 md:px-8 lg:py-24">
            <div className="max-w-2xl">
              <p className="text-[15px] font-medium text-brand">Straight with you</p>
              <h2 id="limit-heading" className="mt-3 text-[2rem] font-semibold leading-[1.1] tracking-[-0.025em] text-balance sm:text-[2.5rem]">
                X only hands over your latest ~{n(X_API_RECENT_LIMIT)} bookmarks.
              </h2>
              <div className="mt-4 space-y-4 text-[17px] leading-relaxed text-muted-foreground">
                <p>
                  That limit is on X’s side: its API returns roughly your {n(X_API_RECENT_LIMIT)} most recent
                  bookmarks, and syncing again doesn’t change it. We’d rather tell you before you sign in.
                </p>
                <p>
                  If your history goes deeper, the Chrome extension on Pro brings older bookmarks in from
                  Chrome on a desktop or laptop.
                </p>
              </div>
            </div>

            <dl className="mt-10 grid grid-cols-1 gap-px overflow-hidden rounded-2xl border border-border bg-border sm:grid-cols-3">
              {DEPTH.map((d) => (
                <div key={d.how} className="bg-background px-5 py-4 sm:p-6">
                  <dt className="text-sm text-muted-foreground">{d.how}</dt>
                  <dd className="mt-1 flex items-baseline gap-3 sm:mt-2 sm:block">
                    <span className="min-w-[5.5rem] text-[1.75rem] font-semibold tabular-nums tracking-tight sm:block sm:text-[2rem]">
                      {d.value}
                    </span>
                    <span className="text-[15px] leading-snug text-muted-foreground">{d.what}</span>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        {/* Pricing teaser */}
        <section aria-labelledby="pricing-heading" className="border-t border-border/70">
          <div className="mx-auto max-w-6xl px-4 py-16 md:px-8 lg:py-24">
            <SectionHeading id="pricing-heading" eyebrow="Pricing" title="Two plans. Start free." />

            <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:max-w-4xl">
              <div className="rounded-2xl border border-border bg-card p-6">
                <p className="text-[15px] font-medium">{free.name}</p>
                <p className="mt-2 text-[2.25rem] font-semibold leading-none tracking-tight">{price(free.price)}</p>
                <p className="mt-2 text-sm text-muted-foreground">No card needed</p>
                <ul className="mt-6 space-y-3 text-[15px] leading-snug">
                  <li>Your {n(free.libraryLimit)} most recent bookmarks, via Sign in with X</li>
                  <li>Re-sync once a day</li>
                  <li>{n(free.studioMonthlyQuestions)} questions a month in Ask</li>
                </ul>
              </div>
              <div className="rounded-2xl border border-border bg-card p-6">
                <p className="text-[15px] font-medium">{proMonthly.name}</p>
                <p className="mt-2 text-[2.25rem] font-semibold leading-none tracking-tight">
                  {price(proMonthly.price)}
                  <span className="text-base font-normal text-muted-foreground"> / month</span>
                </p>
                <p className="mt-2 text-sm text-muted-foreground">
                  or {price(proAnnual.price)} a year, save {annualSavingsPercent()}%
                </p>
                <ul className="mt-6 space-y-3 text-[15px] leading-snug">
                  <li>Chrome extension for your full history</li>
                  <li>Up to {n(PRO_LIBRARY_LIMIT)} bookmarks</li>
                  <li>{n(proMonthly.studioMonthlyQuestions)} questions a month in Ask</li>
                </ul>
              </div>
            </div>
            <Link
              href="/pricing"
              className="mt-6 inline-flex h-11 items-center text-[15px] font-medium text-brand underline-offset-4 hover:underline"
            >
              Compare plans in full →
            </Link>
          </div>
        </section>

        {/* FAQ */}
        <section aria-labelledby="faq-heading" className="border-t border-border/70">
          <div className="mx-auto grid max-w-6xl grid-cols-1 gap-10 px-4 py-16 md:px-8 lg:grid-cols-[22rem_minmax(0,1fr)] lg:gap-20 lg:py-24">
            <div>
              <p className="text-[15px] font-medium text-brand">Questions</p>
              <h2 id="faq-heading" className="mt-3 text-[2rem] font-semibold leading-[1.1] tracking-[-0.025em] text-balance sm:text-[2.5rem]">
                Before you sign in
              </h2>
            </div>
            <Faq />
          </div>
        </section>

        {/* Closing CTA */}
        <section className="border-t border-border/70">
          <div className="mx-auto flex max-w-6xl flex-col items-center px-4 py-20 text-center md:px-8 lg:py-28">
            <h2 className="text-[2.25rem] font-semibold leading-[1.08] tracking-[-0.03em] sm:text-5xl">Read what you saved.</h2>
            <p className="mt-4 max-w-md text-[17px] leading-relaxed text-muted-foreground">
              Sign in with X and your latest {n(FREE_LIBRARY_LIMIT)} bookmarks come in, grouped into topics.
            </p>
            <SignInWithX className="mt-8 w-full max-w-sm sm:w-auto" />
            <TrustFacts className="mt-6 max-w-xl text-left" />
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}

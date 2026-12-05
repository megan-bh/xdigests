import { Metadata } from 'next';
import Link from 'next/link';
import { FAIR_USE_MONTHLY_POST_READS, PLANS } from '@/lib/plans';

export const metadata: Metadata = {
  title: 'Terms of Service | xDigests',
  description: 'Terms governing the worldwide use of xDigests by Billion Products.',
};

const contactEmail = 'contact@xdigests.com';
const address = 'TS 96-E, 1st Floor, SIDCO Industrial Estate, Kurichi, Coimbatore - 641 021, Tamil Nadu, India';

export default function TermsOfServicePage() {
  return (
    <div className="min-h-screen bg-background px-4 py-12">
      <div className="prose prose-invert mx-auto max-w-3xl">
        <Link href="/" className="text-sm text-primary hover:underline">
          ← Back to Home
        </Link>

        <h1 className="mb-2 mt-6 text-3xl font-bold">Terms of Service</h1>
        <p className="mb-8 text-muted-foreground">Last updated: December 4, 2026</p>

        <section className="mb-8">
          <h2>1. Agreement and Operator</h2>
          <p>
            These Terms of Service (&quot;Terms&quot;) are a binding agreement between you and
            Billion Products, which operates xDigests (&quot;xDigests&quot;, &quot;we&quot;,
            &quot;us&quot;, or &quot;our&quot;). They govern the xDigests website, application,
            browser extension, and related services (collectively, the &quot;Service&quot;).
          </p>
          <p>
            By creating an account or using the Service, you agree to these Terms and our{' '}
            <Link href="/privacy">Privacy Policy</Link>. If you do not agree, do not use the
            Service.
          </p>
          <p>
            Billion Products<br />
            {address}<br />
            <a href={`mailto:${contactEmail}`}>{contactEmail}</a>
          </p>
        </section>

        <section className="mb-8">
          <h2>2. Eligibility and Availability</h2>
          <p>
            You must be at least 18 years old and legally able to enter into a contract to use the
            Service. You must hold a valid X account in good standing for features that connect to X.
          </p>
          <p>
            The Service is offered worldwide, but we do not represent that every feature is lawful or
            available in every location. You are responsible for complying with laws and third-party
            terms that apply to you. We may restrict availability where required by law, sanctions,
            provider limitations, or operational risk.
          </p>
        </section>

        <section className="mb-8">
          <h2>3. The Service</h2>
          <p>xDigests provides tools to:</p>
          <ul>
            <li>Import and organize bookmarks saved to your X account</li>
            <li>Automatically categorize, tag, summarize, and extract entities from bookmarks</li>
            <li>Search bookmarks using text and semantic search</li>
            <li>Generate AI briefs and cited Studio answers grounded in selected bookmarks</li>
            <li>View bookmark insights and export active bookmark records</li>
          </ul>
          <p>
            The official X API has depth and availability limits. On Pro, a browser extension offers
            an additional import path for bookmark history available through the user&apos;s
            logged-in X session, separate from X API sync.
          </p>
        </section>

        <section className="mb-8">
          <h2>4. Account and X Connection</h2>
          <p>
            Authentication uses X OAuth 2.0 with PKCE. By connecting X, you authorize xDigests to
            access the profile and bookmark information covered by the permissions shown by X. You
            may revoke OAuth access from X settings.
          </p>
          <p>
            If you install the browser extension and start a sync, you direct it to access
            bookmark-related responses and authentication context in your own logged-in X session as
            described in the Privacy Policy. You are responsible for reviewing the extension&apos;s
            permissions and ensuring your use complies with X&apos;s terms and applicable law.
          </p>
          <p>
            Keep your devices and account access secure. Notify us promptly if you believe your
            account or extension connection key has been compromised.
          </p>
        </section>

        <section className="mb-8">
          <h2>5. Plans and Usage Limits</h2>
          <ul>
            <li>
              <strong>{PLANS.free.name}:</strong> $0; user-initiated X API sync of up to your{' '}
              {PLANS.free.libraryLimit.toLocaleString('en-US')} most recent bookmarks, at most once
              every {PLANS.free.syncCooldownMs / 3_600_000} hours; up to{' '}
              {PLANS.free.libraryLimit.toLocaleString('en-US')} stored bookmarks; and{' '}
              {PLANS.free.studioMonthlyQuestions} Studio questions per calendar month. The browser
              extension import path is not included
            </li>
            <li>
              <strong>{PLANS.pro_monthly.name}:</strong> ${PLANS.pro_monthly.price} USD per month or
              ${PLANS.pro_annual.price} USD per year; user-initiated X API sync and browser-extension
              import, up to {PLANS.pro_monthly.libraryLimit.toLocaleString('en-US')} stored bookmarks,
              and {PLANS.pro_monthly.studioMonthlyQuestions} Studio questions per calendar month
            </li>
          </ul>
          <p>
            Sync is always user-initiated; no scheduled automatic sync is included. Studio allowances
            reset on the first day of each calendar month and unused questions do not roll over.
            Subscriptions purchased under earlier plan names receive the {PLANS.pro_monthly.name}{' '}
            plan&apos;s features and limits.
          </p>
          <p>
            Sync on every plan is subject to a fair-use ceiling of{' '}
            {FAIR_USE_MONTHLY_POST_READS.toLocaleString('en-US')} X post reads per user per calendar
            month to prevent abuse and protect service availability. A post read is not necessarily a
            newly imported bookmark because X may return content already stored. We may apply
            reasonable technical safeguards against excessive, automated, fraudulent, or
            service-disrupting usage.
          </p>

          <h3>5.1 Rolling Library Limits</h3>
          <p>
            When new bookmarks take a library over its plan limit, xDigests may permanently remove
            the oldest untouched bookmarks. Bookmarks that are starred, archived, annotated with
            notes, or manually categorized are protected from automatic removal. If protected items
            leave no removable capacity, a sync may pause or refuse additional records. Export data
            you wish to retain outside the Service.
          </p>
        </section>

        <section className="mb-8">
          <h2>6. Billing and Automatic Renewal</h2>
          <p>
            Dodo Payments acts as Merchant of Record and authorized reseller for paid xDigests
            subscriptions. Dodo processes payment methods, taxes, invoices, refunds, chargebacks, and
            billing details. Your purchase is also governed by the{' '}
            <a href="https://dodopayments.com/buyer-terms" target="_blank" rel="noopener noreferrer">
              Dodo Payments Buyer Terms
            </a>.
          </p>
          <ul>
            <li>Monthly plans are billed monthly in advance</li>
            <li>Annual plans are billed yearly in advance</li>
            <li>
              Subscriptions renew automatically at the disclosed then-current price until cancelled
            </li>
            <li>
              The price, billing interval, renewal terms, and any applicable taxes are shown at or
              before checkout
            </li>
          </ul>
          <p>
            We may change prices with at least 30 days&apos; advance notice. A price increase applies
            no earlier than the next renewal after that notice. Where law requires express consent,
            renewal reminders, or additional notice, those requirements apply.
          </p>
        </section>

        <section className="mb-8">
          <h2>7. Cancellation</h2>
          <p>
            You may cancel at any time from the Billing page. Ordinary cancellation is scheduled for
            the end of the current paid period: paid access continues until that date and no further
            renewal charge should occur. You may resume before the cancellation date.
          </p>
          <p>
            Cancelling a subscription does not delete the account or its data. At the end of the paid
            period the account moves to Free and becomes subject to Free limits. Deleting the account
            from Settings immediately cancels an active subscription, ends paid access, and begins
            account-data deletion as described in Section 10 and the Privacy Policy.
          </p>
        </section>

        <section className="mb-8">
          <h2>8. Refund Policy</h2>
          <p>
            We want to resolve genuine billing and product failures fairly. Contact{' '}
            <a href={`mailto:${contactEmail}`}>{contactEmail}</a> with the billing email, transaction
            or order ID, and a short explanation.
          </p>
          <ul>
            <li>
              <strong>Initial purchase:</strong> request within 14 calendar days. A full or
              proportionate refund may be provided when paid access was not delivered, the Service
              materially failed to work as described and could not be restored within a reasonable
              time, a charge was duplicated or incorrect, or another genuine reason makes a refund
              reasonable
            </li>
            <li>
              <strong>Renewal:</strong> request within seven calendar days after renewal. A refund may
              be provided where there has been no material use since renewal, the renewal was
              accidental, or a material Service failure prevented use
            </li>
            <li>
              <strong>Material outage or non-conformity:</strong> where the Service is materially
              unavailable or deficient, we may first attempt to restore it and may provide a
              proportionate refund, service credit, or termination remedy as appropriate
            </li>
          </ul>
          <p>
            Refunds are normally not provided for ordinary change of mind after substantial use,
            unused portions of a correctly delivered billing period, violation of these Terms, fraud,
            or refund abuse. Approved refunds are processed by Dodo Payments to the original payment
            method. Processing time depends on Dodo and the payment provider.
          </p>
          <p>
            This policy does not exclude or limit any non-waivable refund, withdrawal, repair, price
            reduction, cancellation, chargeback, or other consumer right available under applicable
            law. Where local law gives you stronger rights, those rights control.
          </p>
        </section>

        <section className="mb-8">
          <h2>9. Export</h2>
          <p>
            Every plan can export active, non-archived bookmark records in JSON, CSV, or Markdown.
            The standard export is a bookmark-library export, not a complete copy of every account,
            billing, log, support, extension, or AI-conversation record. Broader legally required
            access requests may be submitted under the Privacy Policy.
          </p>
        </section>

        <section className="mb-8">
          <h2>10. Data Storage and Deletion</h2>
          <p>
            Bookmark and account data are stored on secured infrastructure using encryption in
            transit and provider-level encryption at rest. X OAuth tokens are additionally encrypted
            using AES-256-GCM before database storage.
          </p>
          <ul>
            <li>Deleting a bookmark removes it from the active database</li>
            <li>
              Deleting an account immediately cancels an active Dodo subscription and deletes linked
              application records, including bookmarks, categories, sync data, extension keys,
              Studio data, AI briefs, entities, subscription state, profile, and linked contact
              messages
            </li>
            <li>Deleted database data may remain in encrypted Supabase backups for up to seven days</li>
            <li>
              Dodo and other providers may retain transaction, tax, security, abuse-prevention,
              backup, or legal records under their own obligations and retention periods
            </li>
            <li>
              Account deletion does not clear data stored only in extension storage on your device;
              uninstall or clear the extension to remove it
            </li>
          </ul>
          <p>Deletion is irreversible. Export desired bookmark records first.</p>
        </section>

        <section className="mb-8">
          <h2>11. AI Features</h2>
          <p>
            AI processing is integral to categorization, semantic search, briefs, and Studio. As
            explained in the Privacy Policy, feature inputs may be processed through the OpenAI API.
            If you do not want bookmark content processed by that provider, do not use the Service.
          </p>
          <p>
            AI output can be incomplete, inaccurate, outdated, or inappropriate. Categories,
            summaries, briefs, search rankings, and Studio answers are informational organization
            tools—not legal, medical, financial, tax, investment, or other professional advice. Check
            important information against the cited source and qualified professional advice.
          </p>
        </section>

        <section className="mb-8">
          <h2>12. Content and Intellectual Property</h2>
          <p>
            Billion Products owns the Service software, design, branding, and original materials,
            subject to applicable open-source licenses. These Terms do not transfer ownership of the
            Service to you.
          </p>
          <p>
            You retain rights you have in notes, prompts, and other content you provide. You grant us
            and our service providers a limited, worldwide license to host, reproduce, transform, and
            process that content only as needed to provide, secure, and support the Service and comply
            with law.
          </p>
          <p>
            Posts, author information, images, links, and other X content belong to their respective
            owners and may be subject to X&apos;s terms and intellectual-property rules. Saving or
            processing a bookmark does not transfer ownership of the underlying content to you or to
            Billion Products.
          </p>
        </section>

        <section className="mb-8">
          <h2>13. Acceptable Use</h2>
          <p>You must not:</p>
          <ul>
            <li>Use the Service unlawfully or in violation of another person&apos;s rights</li>
            <li>Access another user&apos;s account or data without authorization</li>
            <li>Circumvent plan limits, rate limits, security controls, or provider restrictions</li>
            <li>Interfere with, overload, probe, or disrupt the Service or its providers</li>
            <li>Resell access, share account credentials, or use the Service to operate a competing service</li>
            <li>Upload malware or use the Service for fraud, harassment, or abuse</li>
            <li>Use automation against xDigests except through interfaces we expressly provide</li>
          </ul>
        </section>

        <section className="mb-8">
          <h2>14. Third-Party Dependencies</h2>
          <p>
            The Service depends on X, Chrome, Supabase, Railway, Cloudflare, OpenAI, and Dodo
            Payments. Their APIs, policies, pricing, permissions, or
            availability may change and may cause a feature to become delayed, limited, redesigned,
            or unavailable.
          </p>
          <p>
            We are responsible for selecting and integrating our providers with reasonable care, but
            do not control third-party networks or services. Nothing in these Terms excludes
            responsibility that cannot lawfully be excluded.
          </p>
        </section>

        <section className="mb-8">
          <h2>15. Suspension and Termination</h2>
          <p>
            We may suspend or terminate access for material breach, fraud, abuse, security risk,
            non-payment, unlawful use, or conduct that threatens users, providers, or the Service.
            Where reasonable, we will provide notice and an opportunity to remedy the issue.
          </p>
          <p>
            We may discontinue the Service or a material paid feature with reasonable advance notice
            where practicable. If we terminate a prepaid subscription without cause and do not provide
            a substantially equivalent service through the prepaid period, we will provide a
            proportionate refund for the unused period. We will provide a reasonable export
            opportunity where operationally and legally possible.
          </p>
        </section>

        <section className="mb-8">
          <h2>16. Disclaimers</h2>
          <p>
            To the maximum extent permitted by law, the Service is provided &quot;as is&quot; and
            &quot;as available&quot;. We do not guarantee uninterrupted availability, that X will
            expose every bookmark, that an import will preserve X&apos;s original bookmark order, or
            that AI output will be accurate.
          </p>
          <p>
            These disclaimers do not exclude statutory guarantees, warranties, remedies, or consumer
            rights that cannot legally be excluded.
          </p>
        </section>

        <section className="mb-8">
          <h2>17. Limitation of Liability</h2>
          <p>
            To the maximum extent permitted by law, Billion Products will not be liable for indirect,
            incidental, special, exemplary, punitive, or consequential loss, or loss of profits,
            revenue, goodwill, or business opportunity arising from the Service.
          </p>
          <p>
            To the maximum extent permitted by law, our aggregate liability arising from the Service
            will not exceed the greater of the amount you paid for xDigests during the 12 months before
            the event giving rise to the claim or USD $100.
          </p>
          <p>
            Nothing in these Terms limits liability for fraud, wilful misconduct, death or personal
            injury caused by negligence, breach of confidentiality or data-protection duties where
            liability cannot be limited, or any other liability or remedy that applicable law does not
            permit us to exclude or limit.
          </p>
        </section>

        <section className="mb-8">
          <h2>18. Changes to These Terms</h2>
          <p>
            We may update these Terms when the Service, providers, pricing, or law changes. Material
            changes will receive reasonable advance notice through the Service, email where available,
            or another effective channel. Changes will not retroactively reduce non-waivable rights.
            If you do not accept a material change, you may cancel before it takes effect.
          </p>
        </section>

        <section className="mb-8">
          <h2>19. Governing Law and Disputes</h2>
          <p>
            These Terms are governed by the laws of India. Subject to any mandatory right to bring a
            claim before a local court, consumer commission, regulator, or other competent authority,
            courts in Coimbatore, Tamil Nadu will have jurisdiction over disputes relating to the
            Service.
          </p>
          <p>
            Before filing a claim, please contact us and allow a reasonable opportunity to resolve the
            matter. This informal step does not shorten a statutory limitation period or prevent you
            from seeking urgent relief or using a mandatory consumer or regulatory process.
          </p>
        </section>

        <section className="mb-8">
          <h2>20. General</h2>
          <p>
            If a provision is invalid or unenforceable, it will be enforced to the greatest lawful
            extent and the remaining provisions remain effective. Failure to enforce a provision is
            not a waiver. You may not transfer these Terms without our consent; we may transfer them
            as part of a genuine reorganization, financing, merger, acquisition, or sale of the
            Service, subject to applicable law.
          </p>
        </section>

        <section className="mb-8">
          <h2>21. Contact and Grievances</h2>
          <p>
            Questions, complaints, cancellation assistance, and refund requests may be sent to the
            Grievance Officer at <a href={`mailto:${contactEmail}`}>{contactEmail}</a> or by post to:
          </p>
          <address className="not-italic">
            Grievance Officer<br />
            Billion Products<br />
            {address}
          </address>
        </section>

        <div className="mt-12 border-t border-border pt-8">
          <Link href="/privacy" className="text-primary hover:underline">
            View Privacy Policy →
          </Link>
        </div>
      </div>
    </div>
  );
}

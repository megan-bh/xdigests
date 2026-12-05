import { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Privacy Policy | xDigests',
  description: 'How Billion Products collects, uses, shares, retains, and protects xDigests data.',
};

const contactEmail = 'contact@xdigests.com';
const address = 'TS 96-E, 1st Floor, SIDCO Industrial Estate, Kurichi, Coimbatore - 641 021, Tamil Nadu, India';

export default function PrivacyPolicyPage() {
  return (
    <div className="min-h-screen bg-background px-4 py-12">
      <div className="prose prose-invert mx-auto max-w-3xl">
        <Link href="/" className="text-sm text-primary hover:underline">
          ← Back to Home
        </Link>

        <h1 className="mb-2 mt-6 text-3xl font-bold">Privacy Policy</h1>
        <p className="mb-8 text-muted-foreground">Last updated: December 4, 2026</p>

        <section className="mb-8">
          <h2>1. Who We Are</h2>
          <p>
            Billion Products operates xDigests, including the web application at{' '}
            <a href="https://xdigests.com">https://xdigests.com</a> and the xDigests browser
            extension (together, the &quot;Service&quot;). For privacy-law purposes, Billion
            Products is the organization responsible for deciding how personal data is processed.
          </p>
          <p>
            Contact: <a href={`mailto:${contactEmail}`}>{contactEmail}</a><br />
            Address: {address}
          </p>
        </section>

        <section className="mb-8">
          <h2>2. Scope and Age Requirement</h2>
          <p>
            This Policy applies to the Service worldwide. The Service is intended only for people
            who are at least 18 years old. We do not knowingly collect personal data from anyone
            under 18. If you believe a person under 18 has used the Service, contact us so we can
            investigate and delete the account.
          </p>
        </section>

        <section className="mb-8">
          <h2>3. Information We Process</h2>

          <h3>3.1 X Account and Bookmark Data</h3>
          <ul>
            <li>X user ID, username, display name, and profile image</li>
            <li>
              Bookmarked posts, including post text, author details, links, media metadata,
              timestamps, and public engagement counts
            </li>
            <li>
              OAuth access and refresh tokens used for authorized X API access; these tokens are
              encrypted at the application level using AES-256-GCM before database storage
            </li>
            <li>Sync state, import history, usage counters, and error state</li>
          </ul>
          <p>
            The official X API path requests access to bookmarks and basic profile information. It
            does not request access to direct messages or permission to publish posts.
          </p>

          <h3>3.2 Browser Extension Data</h3>
          <p>
            Pro users may use the browser extension to import older bookmarks that are visible
            through their logged-in X session. To perform a user-requested import, the extension:
          </p>
          <ul>
            <li>Runs on X and xDigests pages covered by its declared browser permissions</li>
            <li>Detects bookmark-related X network responses</li>
            <li>
              Temporarily reads X authorization and CSRF context on the device to request additional
              bookmark pages
            </li>
            <li>
              Stores pending bookmark records in the browser&apos;s local IndexedDB queue until they
              are uploaded
            </li>
            <li>Stores an xDigests connection key in browser-local storage</li>
          </ul>
          <p>
            X authentication headers and the X CSRF cookie are used on the device for the import and
            are not sent to xDigests. The extension sends the resulting bookmark records to the
            user&apos;s xDigests account. It is designed to detect bookmark-related content, not to
            collect general browsing history. Disconnecting removes the xDigests connection key;
            uninstalling the extension or clearing its storage removes locally queued data.
          </p>

          <h3>3.3 Organization and AI Data</h3>
          <ul>
            <li>Categories, subcategories, tags, notes, starred/read/archive state, and summaries</li>
            <li>Search queries and semantic-search results</li>
            <li>Studio questions, conversation history, cited answers, and coverage information</li>
            <li>AI brief selections and optional custom prompts</li>
            <li>Generated embeddings, entities, categories, summaries, briefs, and answers</li>
          </ul>

          <h3>3.4 Account, Billing, and Support Data</h3>
          <ul>
            <li>Internal account identifiers and subscription status</li>
            <li>
              Dodo Payments customer, subscription, product, payment, and transaction identifiers
            </li>
            <li>
              Billing name, email, address, tax information, and payment-method information supplied
              to Dodo Payments; xDigests does not store complete card details
            </li>
            <li>Contact-form email address, message, source, and support status</li>
          </ul>

          <h3>3.5 Technical and Security Data</h3>
          <ul>
            <li>IP address, browser and device information, and user agent</li>
            <li>Authentication events, route timing, feature usage, rate limits, and job status</li>
            <li>Error messages, diagnostic metadata, and security events</li>
            <li>Strictly necessary authentication, OAuth-state, and session cookies</li>
          </ul>
        </section>

        <section className="mb-8">
          <h2>4. How and Why We Use Information</h2>
          <ul>
            <li>
              <strong>Provide the Service:</strong> authenticate users; import, store, organize,
              search, display, and export bookmarks; and provide extension sync
            </li>
            <li>
              <strong>AI Features:</strong> categorize content, extract entities, generate
              embeddings and briefs, rank search candidates, and answer Studio questions
            </li>
            <li>
              <strong>Billing:</strong> create and administer subscriptions, prevent duplicate
              subscriptions, process cancellations, and resolve payment issues
            </li>
            <li>
              <strong>Security and Reliability:</strong> authenticate requests, rate-limit abuse,
              deliver background jobs, investigate errors, and protect users and the Service
            </li>
            <li>
              <strong>Support and Legal Compliance:</strong> answer messages, enforce our Terms,
              comply with law, and establish or defend legal claims
            </li>
          </ul>
          <p>
            Where a law requires a legal basis, we rely as applicable on performing our contract
            with you, your consent or voluntary provision of data, our legitimate interests in
            securing and operating the Service, and compliance with legal obligations. Where
            processing is based on consent, you may withdraw it, although features that require the
            processing may stop working.
          </p>
        </section>

        <section className="mb-8">
          <h2>5. AI Processing</h2>
          <p>
            We send only the information reasonably needed for the requested or enabled AI feature.
            Depending on the feature, this may include bookmark text and metadata, your search
            query, relevant bookmark excerpts, a Studio question and conversation context, or a
            custom brief prompt.
          </p>
          <ul>
            <li>
              <strong>OpenAI:</strong> categorization, summaries, entity extraction, vector
              embeddings for semantic search, semantic candidate reranking, AI briefs, and final
              cited Studio answers. See{' '}
              <a href="https://openai.com/policies/privacy-policy" target="_blank" rel="noopener noreferrer">
                OpenAI&apos;s Privacy Policy
              </a>.
            </li>
          </ul>
          <p>
            Billion Products does not sell bookmark content or use it to train a general-purpose
            xDigests model. AI providers process API data under their own business/API terms and may
            temporarily retain requests and responses for security, abuse prevention, or legal
            compliance. Provider practices and available retention controls can change; current
            details are available in their linked policies and API data-control documentation.
          </p>
        </section>

        <section className="mb-8">
          <h2>6. Service Providers and Other Disclosures</h2>
          <p>We use the following service providers to operate the Service:</p>
          <ul>
            <li><strong>Supabase:</strong> authentication, PostgreSQL database, and backups</li>
            <li><strong>Railway:</strong> application hosting and server logs</li>
            <li><strong>Cloudflare:</strong> content delivery, network security, and connection metadata</li>
            <li><strong>OpenAI:</strong> AI processing described in Section 5</li>
            <li>
              <strong>Dodo Payments:</strong> Merchant of Record, payment processing, tax,
              chargebacks, refunds, and subscription administration
            </li>
          </ul>
          <p>
            We may also disclose information when reasonably necessary to comply with law or legal
            process, protect users or the Service, investigate fraud or security incidents, or as
            part of a merger, financing, acquisition, reorganization, or sale of assets subject to
            appropriate confidentiality and notice requirements.
          </p>
          <p>
            <strong>We do not sell personal information and do not share it for cross-context
            behavioral advertising or targeted advertising.</strong>
          </p>
        </section>

        <section className="mb-8">
          <h2>7. Cookies and Local Storage</h2>
          <p>
            xDigests uses only storage required for authentication, OAuth security, session
            continuity, extension connection, sync progress, and application preferences. OAuth
            state cookies are short-lived. Authentication cookies remain until their configured
            expiry, sign-out, or account deletion. The extension uses local storage and IndexedDB
            as described in Section 3.2. We do not currently use advertising cookies.
          </p>
        </section>

        <section className="mb-8">
          <h2>8. Retention and Deletion</h2>
          <ul>
            <li>
              Account, bookmark, organization, Studio, and AI-generated data are generally retained
              while the account is active or until the user deletes the relevant item
            </li>
            <li>
              When a plan&apos;s library limit is exceeded, the oldest untouched bookmarks may be
              permanently removed; starred, archived, annotated, or manually categorized bookmarks
              are protected from automatic removal
            </li>
            <li>
              Cancelling a subscription does not delete the account; it moves to Free after the paid
              period and remains subject to Free plan limits
            </li>
            <li>
              Deleting an account immediately cancels an active Dodo subscription, deletes linked
              contact submissions and the user&apos;s active application records, and invalidates the
              xDigests account
            </li>
            <li>
              Deleted database data may remain in encrypted Supabase backups for up to seven days
              before backup expiry
            </li>
            <li>
              Dodo Payments may retain invoices, transaction, tax, fraud, and chargeback records for
              periods required by law and its Merchant-of-Record obligations
            </li>
            <li>
              AI providers, hosting providers, security providers, and job infrastructure may retain
              limited request, response, or log data under their documented security, abuse, backup,
              and legal-retention rules
            </li>
            <li>
              Support messages and operational/security records are retained only for as long as
              reasonably needed to resolve the request, operate and secure the Service, comply with
              law, or establish and defend legal claims
            </li>
          </ul>
          <p>
            Account deletion cannot clear data stored only inside a browser extension on your
            device. Uninstall the extension or clear its storage to remove that local data.
          </p>
        </section>

        <section className="mb-8">
          <h2>9. Security</h2>
          <p>Measures used to protect data include:</p>
          <ul>
            <li>TLS encryption in transit</li>
            <li>Application-level AES-256-GCM encryption for stored X OAuth tokens</li>
            <li>Supabase row-level security and service-role separation</li>
            <li>OAuth 2.0 with PKCE, signed extension keys, rate limits, and authenticated jobs</li>
            <li>Error monitoring, access controls, and security logging</li>
          </ul>
          <p>
            No system is completely secure. If we become aware of a personal-data breach, we will
            investigate and provide notifications required by applicable law.
          </p>
        </section>

        <section className="mb-8">
          <h2>10. International Transfers</h2>
          <p>
            We operate from India and use providers that process information in India, the United
            States, and other countries where they maintain facilities. Where required, transfers
            are made under contractual safeguards, adequacy decisions, approved transfer mechanisms,
            or other lawful bases. Local laws in a processing country may differ from those where you
            live.
          </p>
        </section>

        <section className="mb-8">
          <h2>11. Your Choices and Rights</h2>
          <p>Depending on where you live, you may have rights to:</p>
          <ul>
            <li>Access and receive a copy of personal data we hold about you</li>
            <li>Correct inaccurate information</li>
            <li>Delete information or your account</li>
            <li>Object to or restrict certain processing</li>
            <li>Receive portable data where required</li>
            <li>Withdraw consent where consent is the basis for processing</li>
            <li>Complain to the applicable privacy or consumer-protection authority</li>
          </ul>
          <p>
            The Export feature provides active bookmark records in JSON, CSV, or Markdown. For a
            broader access request, correction, objection, restriction, or complaint, email{' '}
            <a href={`mailto:${contactEmail}`}>{contactEmail}</a>. We may need to verify that the
            request comes from the account owner. We will respond within the period required by
            applicable law.
          </p>
          <p>
            You can disconnect X authorization through X account settings, revoke extension access
            by disconnecting or uninstalling the extension, cancel a subscription from the xDigests
            Billing page, and delete the account from Settings.
          </p>
        </section>

        <section className="mb-8">
          <h2>12. Changes to This Policy</h2>
          <p>
            We may update this Policy when the Service, providers, or legal requirements change. We
            will update the date above and, for material changes, provide reasonable advance notice
            through the Service or another effective channel where required.
          </p>
        </section>

        <section className="mb-8">
          <h2>13. Contact and Grievances</h2>
          <p>
            Privacy, data-rights, and grievance requests may be sent to the Grievance Officer at{' '}
            <a href={`mailto:${contactEmail}`}>{contactEmail}</a> or by post to:
          </p>
          <address className="not-italic">
            Grievance Officer<br />
            Billion Products<br />
            {address}
          </address>
        </section>

        <div className="mt-12 border-t border-border pt-8">
          <Link href="/terms" className="text-primary hover:underline">
            View Terms of Service →
          </Link>
        </div>
      </div>
    </div>
  );
}

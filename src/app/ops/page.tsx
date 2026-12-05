import { notFound } from 'next/navigation';
import { timingSafeEqual } from 'crypto';
import { createAdminClient } from '@/lib/supabase/server';
import { readOpsFlag, X_CREDITS_FLAG } from '@/lib/ops-flags';

/**
 * /ops — founder stats page. Deliberately NOT an admin app:
 * one server-rendered file, plain HTML, no client JS, no nav link anywhere.
 *
 * Access: /ops?key=<OPS_DASH_KEY>. Wrong or missing key renders a plain 404,
 * indistinguishable from a route that doesn't exist. The page is noindex and
 * force-dynamic (live numbers, never cached).
 *
 * Errors live in the Railway logs (one JSON line each, `"level":"error"`).
 * Business numbers (signups, actives, subscriptions) live in Supabase, which
 * is why this page exists at all.
 */
export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'ops',
  robots: { index: false, follow: false },
};

function keyMatches(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const DAY_MS = 24 * 60 * 60 * 1000;

interface WindowCounts {
  day: number;
  week: number;
  month: number;
}

function countWithin(dates: Array<string | null | undefined>, now: number): WindowCounts {
  const counts = { day: 0, week: 0, month: 0 };
  for (const d of dates) {
    if (!d) continue;
    const t = new Date(d).getTime();
    if (Number.isNaN(t)) continue;
    const age = now - t;
    if (age <= DAY_MS) counts.day++;
    if (age <= 7 * DAY_MS) counts.week++;
    if (age <= 30 * DAY_MS) counts.month++;
  }
  return counts;
}

async function loadStats() {
  const supabase = createAdminClient();
  const now = Date.now();

  // Auth users: signup dates + last sign-in. Paged; 1,000/page covers well
  // past current scale (capped at 20 pages as a runaway guard).
  const authUsers: Array<{ id: string; created_at: string; last_sign_in_at?: string | null }> = [];
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error || !data?.users?.length) break;
    authUsers.push(...(data.users as typeof authUsers));
    if (data.users.length < 1000) break;
  }

  const [{ data: profiles }, { data: subs }] = await Promise.all([
    supabase.from('profiles').select('id, last_sync_at, bookmarks_count'),
    supabase.from('subscriptions').select('user_id, status, plan_tier, created_at'),
  ]);

  const lastSyncById = new Map((profiles ?? []).map((p) => [p.id, p.last_sync_at as string | null]));

  // "Active" = signed in OR ran a sync in the window. Sessions persist for
  // weeks, so last_sign_in_at alone badly undercounts; last_sync_at alone
  // misses read-only visitors. The union is the honest founder number
  // available without adding tracking.
  const activityDates = authUsers.map((u) => {
    const signIn = u.last_sign_in_at ? new Date(u.last_sign_in_at).getTime() : 0;
    const syncRaw = lastSyncById.get(u.id);
    const sync = syncRaw ? new Date(syncRaw).getTime() : 0;
    const latest = Math.max(signIn, sync);
    return latest > 0 ? new Date(latest).toISOString() : null;
  });

  const activeSubs = (subs ?? []).filter((s) => s.status === 'active');
  const subsByTier = new Map<string, number>();
  for (const s of activeSubs) {
    subsByTier.set(s.plan_tier, (subsByTier.get(s.plan_tier) ?? 0) + 1);
  }

  return {
    totalUsers: authUsers.length,
    signups: countWithin(authUsers.map((u) => u.created_at), now),
    actives: countWithin(activityDates, now),
    totalBookmarks: (profiles ?? []).reduce((sum, p) => sum + (p.bookmarks_count ?? 0), 0),
    activeSubsTotal: activeSubs.length,
    subsByTier: [...subsByTier.entries()].sort(),
    newSubs: countWithin((subs ?? []).map((s) => s.created_at), now),
    generatedAt: new Date().toISOString(),
  };
}

interface ContactMessage {
  id: string;
  email: string;
  message: string;
  source: string;
  created_at: string;
}

/**
 * Newest contact-form submissions. `contact_messages` has RLS on with no
 * policies, so this admin client is the only thing that can read it.
 */
async function loadMessages(): Promise<ContactMessage[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from('contact_messages')
    .select('id, email, message, source, created_at')
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) {
    console.error('[ops] Failed to load contact messages:', error.message);
    return [];
  }
  return (data ?? []) as ContactMessage[];
}

function Row({ label, day, week, month }: { label: string } & WindowCounts) {
  return (
    <tr className="border-b border-neutral-800">
      <td className="py-2 pr-6 text-neutral-400">{label}</td>
      <td className="py-2 pr-6 text-right tabular-nums">{day}</td>
      <td className="py-2 pr-6 text-right tabular-nums">{week}</td>
      <td className="py-2 text-right tabular-nums">{month}</td>
    </tr>
  );
}

export default async function OpsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const params = await searchParams;
  if (!keyMatches(params.key, process.env.OPS_DASH_KEY)) notFound();

  const [s, messages, creditsFlag] = await Promise.all([
    loadStats(),
    loadMessages(),
    readOpsFlag(X_CREDITS_FLAG),
  ]);

  return (
    <main className="mx-auto max-w-xl px-6 py-10 font-mono text-sm text-neutral-200 bg-neutral-950 min-h-screen">
      <h1 className="text-base font-bold mb-1">xDigests ops</h1>
      <p className="text-neutral-500 mb-8">{s.generatedAt}</p>

      {creditsFlag && (
        <div className="mb-8 rounded border border-red-800 bg-red-950/50 px-4 py-3">
          <div className="font-bold text-red-300">X API credits depleted</div>
          <p className="mt-1 text-red-200/80">
            A sync failed with &ldquo;credits depleted&rdquo; at{' '}
            {new Date(creditsFlag.updated_at).toISOString().slice(0, 16).replace('T', ' ')} UTC
            {typeof creditsFlag.detail.posts_read_this_run === 'number' &&
              ` (${creditsFlag.detail.posts_read_this_run} posts read on the failing run)`}
            . Every API sync fails until credits are topped up at{' '}
            <a className="underline text-red-200" href="https://console.x.com">
              console.x.com
            </a>
            . Clears on the next successful sync.
          </p>
        </div>
      )}

      <div className="grid grid-cols-3 gap-4 mb-8">
        <div>
          <div className="text-2xl font-bold tabular-nums">{s.totalUsers}</div>
          <div className="text-neutral-400">users</div>
        </div>
        <div>
          <div className="text-2xl font-bold tabular-nums">{s.activeSubsTotal}</div>
          <div className="text-neutral-400">paid subs</div>
        </div>
        <div>
          <div className="text-2xl font-bold tabular-nums">{s.totalBookmarks.toLocaleString()}</div>
          <div className="text-neutral-400">bookmarks</div>
        </div>
      </div>

      <table className="w-full mb-8">
        <thead>
          <tr className="border-b border-neutral-700 text-neutral-500">
            <th className="py-2 pr-6 text-left font-normal"></th>
            <th className="py-2 pr-6 text-right font-normal">24h</th>
            <th className="py-2 pr-6 text-right font-normal">7d</th>
            <th className="py-2 text-right font-normal">30d</th>
          </tr>
        </thead>
        <tbody>
          <Row label="signups" {...s.signups} />
          <Row label="active users" {...s.actives} />
          <Row label="new subscriptions" {...s.newSubs} />
        </tbody>
      </table>

      {s.subsByTier.length > 0 && (
        <div className="mb-8">
          <div className="text-neutral-500 mb-2">active subs by tier</div>
          {s.subsByTier.map(([tier, n]) => (
            <div key={tier} className="flex justify-between border-b border-neutral-800 py-1.5">
              <span className="text-neutral-400">{tier}</span>
              <span className="tabular-nums">{n}</span>
            </div>
          ))}
        </div>
      )}

      <div className="mb-8">
        <div className="text-neutral-500 mb-2">
          contact messages {messages.length > 0 && `(${messages.length})`}
        </div>
        {messages.length === 0 ? (
          <div className="text-neutral-600">none yet</div>
        ) : (
          <div className="space-y-3">
            {messages.map((m) => (
              <div key={m.id} className="border-b border-neutral-800 pb-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  {/* Selectable so the address can be copied straight into a reply. */}
                  <span className="select-all text-neutral-200">{m.email}</span>
                  <span className="text-neutral-600">
                    {m.source} · {new Date(m.created_at).toISOString().slice(0, 16).replace('T', ' ')}
                  </span>
                </div>
                {/* whitespace-pre-wrap keeps the sender's line breaks; break-words
                    stops an unbroken URL from blowing out the layout. */}
                <p className="mt-1 whitespace-pre-wrap break-words text-neutral-400">{m.message}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="text-neutral-500">
        errors → Railway logs, search <code>&quot;level&quot;:&quot;error&quot;</code>
      </div>
    </main>
  );
}

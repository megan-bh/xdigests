import { createAdminClient } from '@/lib/supabase/server';
import { aiRowAllowance, resolveTier } from '@/lib/plans';

/**
 * Backstop on AI spend: AI work for a user never covers more bookmarks than the
 * user's plan can hold — `aiRowAllowance(tier)`, the library limit plus the
 * hidden overflow buffer (src/lib/plans.ts).
 *
 * The sync engine and extension ingest already keep a library inside that, so
 * for a real library this is one extra count and nothing changes. It exists for
 * rows that arrive some other way — written straight through the database API
 * — which the categorize/embed jobs and the scheduler's backlog sweep would
 * otherwise pay to process, however many there are. Over the allowance, a job
 * may still process `allowance - alreadyDone` rows; the rest are left exactly
 * as they are, and one log line (`ai_allowance_capped`) says so.
 */

export type AiWork = 'categorize' | 'embed' | 'entities';

/** The column that is non-null once a row has had this work done. */
const DONE_COLUMN: Record<AiWork, string> = {
  categorize: 'category',
  embed: 'embedding',
  entities: 'entities_extracted_at',
};

/**
 * How many more rows this kind of AI work may cover for the user right now:
 * `Infinity` when the library fits the plan (the normal case), otherwise what is
 * left of the allowance after the rows already done (possibly 0).
 *
 * Throws when the plan or the library size can't be read: guessing Free would
 * cap a Pro library, and guessing "no cap" would defeat the backstop. The job
 * runner logs the failure and the backlog sweep retries later.
 */
export async function aiRowBudget(userId: string, work: AiWork): Promise<number> {
  const admin = createAdminClient();
  const [subscriptionRes, totalRes] = await Promise.all([
    admin.from('subscriptions').select('plan_tier, status').eq('user_id', userId).maybeSingle(),
    admin.from('bookmarks').select('id', { count: 'exact', head: true }).eq('user_id', userId),
  ]);
  if (subscriptionRes.error) {
    throw new Error(`AI allowance: plan lookup failed: ${subscriptionRes.error.message}`);
  }
  if (totalRes.error || totalRes.count == null) {
    throw new Error(`AI allowance: library count failed: ${totalRes.error?.message ?? 'no count returned'}`);
  }

  const tier = resolveTier(subscriptionRes.data);
  const allowance = aiRowAllowance(tier);
  const library = totalRes.count;
  if (library <= allowance) return Infinity;

  const doneRes = await admin
    .from('bookmarks')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .not(DONE_COLUMN[work], 'is', null);
  if (doneRes.error || doneRes.count == null) {
    throw new Error(`AI allowance: done count failed: ${doneRes.error?.message ?? 'no count returned'}`);
  }

  const done = doneRes.count;
  const budget = Math.max(0, allowance - done);
  console.log(
    JSON.stringify({
      evt: 'ai_allowance_capped',
      ts: new Date().toISOString(),
      work,
      userId,
      tier,
      allowance,
      library,
      done,
      budget,
      message: `library of ${library} exceeds the ${tier} allowance of ${allowance}; ${work} limited to ${budget} more row(s), the rest left unprocessed`,
    })
  );
  return budget;
}

// One-shot: re-run classification for a user. Run:
//   npx tsx --env-file=.env.local scripts/reclassify-once.mts <user-id>
import { categorizeUncategorized } from '../src/lib/ai/categorize';

const userId = process.argv[2];
if (!userId) throw new Error('usage: reclassify-once.mts <user-id>');
const res = await categorizeUncategorized(userId);
console.log('done:', JSON.stringify(res));

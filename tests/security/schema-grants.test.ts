import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every SECURITY DEFINER function runs with its owner's rights and skips
 * row-level security. A Supabase database grants anon and authenticated
 * EXECUTE on every new function in `public` by default, so a migration that
 * creates one without revoking those grants lets anyone holding the public
 * anon key call it. A database built from supabase/migrations must not end up
 * that way: each such function needs a matching REVOKE somewhere in the
 * migrations.
 */
const MIGRATIONS = path.join(process.cwd(), 'supabase', 'migrations');

function migrationsSql(): string {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => readFileSync(path.join(MIGRATIONS, f), 'utf8'))
    .join('\n');
}

/** Names of functions in `public` declared SECURITY DEFINER. */
function securityDefinerFunctions(sql: string): string[] {
  const names = new Set<string>();
  // One CREATE FUNCTION statement runs up to its dollar-quoted body.
  const re = /CREATE (?:OR REPLACE )?FUNCTION\s+"?public"?\."?(\w+)"?\s*\(([\s\S]*?)\bAS\s+\$/gi;
  for (const match of sql.matchAll(re)) {
    if (/SECURITY\s+DEFINER/i.test(match[2])) names.add(match[1]);
  }
  return [...names].sort();
}

describe('schema grants', () => {
  const sql = migrationsSql();
  const functions = securityDefinerFunctions(sql);

  it('finds the SECURITY DEFINER functions (the parser still works)', () => {
    expect(functions).toContain('upsert_bookmarks');
    expect(functions).toContain('evict_overflow_bookmarks');
    expect(functions.length).toBeGreaterThanOrEqual(8);
  });

  it.each(functions)('%s is not callable by anon or authenticated', (name) => {
    const revoke = new RegExp(
      `REVOKE ALL ON FUNCTION\\s+"?public"?\\."?${name}"?\\s*\\([^;]*\\)\\s+FROM\\s+PUBLIC,\\s*"?anon"?,\\s*"?authenticated"?\\s*;`,
      'i'
    );
    expect(revoke.test(sql), `add: REVOKE ALL ON FUNCTION public.${name}(...) FROM PUBLIC, anon, authenticated;`).toBe(true);
  });
});

/**
 * Bookmarks are written only by the server (the `upsert_bookmarks` function,
 * called with the service role), which is where plan limits are enforced. A
 * policy that lets a signed-in user INSERT into `bookmarks` would let them add
 * rows straight through the public API and skip those limits.
 */
describe('bookmarks write path', () => {
  const sql = migrationsSql();

  it('has no policy that lets users insert bookmarks directly', () => {
    const insertPolicy = /CREATE POLICY\s+"[^"]*"\s+ON\s+"?public"?\."?bookmarks"?\s+(?:AS\s+\w+\s+)?FOR\s+(?:INSERT|ALL)\b/i;
    expect(insertPolicy.test(sql)).toBe(false);
  });

  it('still lets users read their own bookmarks (the parser still works)', () => {
    expect(/CREATE POLICY\s+"[^"]*"\s+ON\s+"?public"?\."?bookmarks"?\s+FOR\s+SELECT\b/i.test(sql)).toBe(true);
  });
});

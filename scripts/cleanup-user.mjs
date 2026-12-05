#!/usr/bin/env node

/**
 * Interactive script to clean up all data for a selected user.
 * Deletes: bookmarks, categories, sync_jobs, extension_api_keys,
 *          studio conversations, category_briefs, sync_usage,
 *          profile, and Supabase auth user.
 *
 * Usage: node scripts/cleanup-user.mjs
 */

import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { createInterface } from 'readline';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load env
const envPath = join(__dirname, '..', '.env.local');
const envContent = readFileSync(envPath, 'utf-8');
const env = Object.fromEntries(
  envContent.split('\n')
    .filter(line => line && !line.startsWith('#') && line.includes('='))
    .map(line => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
    })
);

const supabase = createClient(
  env.NEXT_PUBLIC_SUPABASE_URL,
  env.SUPABASE_SERVICE_ROLE_KEY
);

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise(resolve => rl.question(q, resolve));

async function main() {
  console.log('\n🔍 Fetching users...\n');

  const { data: profiles, error } = await supabase
    .from('profiles')
    .select('id, x_username, x_name, x_user_id, bookmarks_count, created_at')
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Failed to fetch profiles:', error.message);
    process.exit(1);
  }

  if (!profiles || profiles.length === 0) {
    console.log('No users found.');
    process.exit(0);
  }

  // Display user list
  console.log('  #  │ Username            │ Name                │ Bookmarks │ Created');
  console.log('─────┼─────────────────────┼─────────────────────┼───────────┼─────────────');

  profiles.forEach((p, i) => {
    const num = String(i + 1).padStart(3);
    const username = (p.x_username || '—').padEnd(19).slice(0, 19);
    const name = (p.x_name || '—').padEnd(19).slice(0, 19);
    const count = String(p.bookmarks_count || 0).padStart(9);
    const created = new Date(p.created_at).toLocaleDateString();
    console.log(`  ${num} │ ${username} │ ${name} │ ${count} │ ${created}`);
  });

  console.log('');

  // Ask user to select
  const selection = await ask('Enter user # to delete (or "q" to quit): ');

  if (selection.toLowerCase() === 'q') {
    console.log('Cancelled.');
    rl.close();
    process.exit(0);
  }

  const idx = parseInt(selection, 10) - 1;
  if (isNaN(idx) || idx < 0 || idx >= profiles.length) {
    console.error('Invalid selection.');
    rl.close();
    process.exit(1);
  }

  const user = profiles[idx];
  console.log(`\n⚠️  You are about to DELETE ALL DATA for @${user.x_username || user.x_user_id}:`);
  console.log(`   User ID: ${user.id}`);
  console.log(`   Bookmarks: ${user.bookmarks_count || 0}`);

  const confirm = await ask('\nType "DELETE" to confirm: ');

  if (confirm !== 'DELETE') {
    console.log('Cancelled.');
    rl.close();
    process.exit(0);
  }

  console.log('\n🗑️  Deleting user data...\n');

  const userId = user.id;

  // Delete in order (respecting foreign keys)
  const tables = [
    { name: 'bookmarks', column: 'user_id' },
    { name: 'categories', column: 'user_id' },
    { name: 'category_briefs', column: 'user_id' },
    { name: 'sync_jobs', column: 'user_id' },
    { name: 'sync_usage', column: 'user_id' },
    { name: 'extension_api_keys', column: 'user_id' },
    { name: 'studio_conversations', column: 'user_id' },
    { name: 'studio_briefs', column: 'user_id' },
    { name: 'auth_audit_logs', column: 'user_id' },
    { name: 'subscriptions', column: 'user_id' },
  ];

  for (const { name, column } of tables) {
    const { error, count } = await supabase
      .from(name)
      .delete({ count: 'exact' })
      .eq(column, userId);

    if (error) {
      // Table might not exist — skip silently
      if (error.code === '42P01') continue;
      console.log(`   ⚠️  ${name}: ${error.message}`);
    } else {
      console.log(`   ✓ ${name}: ${count ?? 0} rows deleted`);
    }
  }

  // Delete profile
  const { error: profileErr } = await supabase
    .from('profiles')
    .delete()
    .eq('id', userId);

  if (profileErr) {
    console.log(`   ⚠️  profiles: ${profileErr.message}`);
  } else {
    console.log('   ✓ profiles: deleted');
  }

  // Delete Supabase auth user
  const { error: authErr } = await supabase.auth.admin.deleteUser(userId);

  if (authErr) {
    console.log(`   ⚠️  auth user: ${authErr.message}`);
  } else {
    console.log('   ✓ auth user: deleted');
  }

  console.log(`\n✅ All data for @${user.x_username || user.x_user_id} has been deleted.\n`);

  rl.close();
}

main().catch(err => {
  console.error('Fatal error:', err);
  rl.close();
  process.exit(1);
});

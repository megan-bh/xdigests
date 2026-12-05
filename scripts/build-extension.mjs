#!/usr/bin/env node
/**
 * Builds the Chrome Web Store package from `extension/`.
 *
 * The source tree stays dev-friendly — `extension/manifest.json` keeps
 * `http://localhost/*` and `https://dev.xdigests.com/*` so the unpacked
 * extension can talk to a local or staging app. Neither belongs in a published
 * build: a plain-HTTP host permission with no user-facing purpose is a known
 * review rejection, and every host in the manifest has to be justified on the
 * store's privacy tab. So the strip happens here, on a copy, rather than by
 * mutating the tree developers load unpacked.
 *
 * Usage: npm run build:extension
 * Output: dist/xdigests-extension-<version>.zip
 *
 * Self-hosted build: the extension talks to https://xdigests.com by default.
 * To point it at your own server instead:
 *
 *   npm run build:extension -- --server=http://localhost:3000
 *   npm run build:extension -- --server=https://bookmarks.example.com
 *
 * That writes an unpacked copy to dist/extension-selfhosted/ (load it from
 * chrome://extensions → Developer mode → Load unpacked) with the server
 * address swapped in. It is never a store package and skips the store checks.
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'extension');
const distDir = join(root, 'dist');
const stageDir = join(distDir, 'extension');

/** Host patterns that exist only for local/staging development. */
const DEV_HOSTS = ['http://localhost/*', 'https://dev.xdigests.com/*'];

/** Junk that must never reach the store package. */
const EXCLUDE = ['.DS_Store', '**/.DS_Store', '*.map', '**/*.map'];

/** The hosted service's origin, as written in the extension sources. */
const HOSTED_ORIGIN = 'https://xdigests.com';

/** `--server=<url>` → that URL's origin, or null for the normal store build. */
function selfHostedOrigin() {
  const arg = process.argv.slice(2).find((a) => a.startsWith('--server='));
  if (!arg) return null;
  let url;
  try {
    url = new URL(arg.slice('--server='.length));
  } catch {
    console.error('✗ --server needs a full URL, for example --server=http://localhost:3000');
    process.exit(1);
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !local) {
    console.error('✗ --server must be https (plain http is accepted only for localhost)');
    process.exit(1);
  }
  return url;
}

/**
 * An unpacked copy of the extension that talks to `server` instead of the
 * hosted service: the origin constant in the scripts and the host patterns in
 * the manifest are swapped. Match patterns cannot carry a port, so the pattern
 * is scheme + hostname.
 */
async function buildSelfHosted(server) {
  const outDir = join(distDir, 'extension-selfhosted');
  await rm(outDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });
  await cp(srcDir, outDir, {
    recursive: true,
    filter: (src) => !src.endsWith('.DS_Store') && !src.endsWith('.map'),
  });

  const origin = server.origin;
  const pattern = `${server.protocol}//${server.hostname}/*`;

  let swapped = 0;
  for (const file of ['popup/popup.js', 'lib/api.js', 'service-worker.js']) {
    const path = join(outDir, file);
    const before = await readFile(path, 'utf8');
    const after = before.replaceAll(`'${HOSTED_ORIGIN}'`, `'${origin}'`);
    if (after !== before) swapped += 1;
    await writeFile(path, after);
  }
  if (swapped !== 3) {
    console.error(`✗ Expected the server address in 3 extension scripts, replaced it in ${swapped}.`);
    console.error('  The sources changed; update buildSelfHosted() in this script.');
    process.exit(1);
  }

  const manifestPath = join(outDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const isHostedPattern = (h) => h.includes('xdigests.com');
  manifest.name = `${manifest.name} (self-hosted)`;
  manifest.host_permissions = [
    ...new Set([...(manifest.host_permissions ?? []).filter((h) => !isHostedPattern(h)), pattern]),
  ];
  for (const cs of manifest.content_scripts ?? []) {
    if ((cs.matches ?? []).some(isHostedPattern)) cs.matches = [pattern];
  }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  console.log(`\n✓ dist/extension-selfhosted/ (unpacked)`);
  console.log(`  server:  ${origin}`);
  console.log(`  hosts:   ${manifest.host_permissions.join(', ')}`);
  console.log('  Load it: chrome://extensions → Developer mode → Load unpacked\n');
}

async function main() {
  const server = selfHostedOrigin();
  if (server) return buildSelfHosted(server);

  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });

  await cp(srcDir, stageDir, {
    recursive: true,
    filter: (src) => !src.endsWith('.DS_Store') && !src.endsWith('.map'),
  });

  const manifestPath = join(stageDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  const before = manifest.host_permissions ?? [];
  manifest.host_permissions = before.filter((h) => !DEV_HOSTS.includes(h));
  const stripped = before.filter((h) => DEV_HOSTS.includes(h));

  // A dev host that isn't in DEV_HOSTS would ship silently. Fail loudly instead.
  // content_scripts matches are checked too — they grant injection just as
  // host_permissions grant access, and the strip above never touches them.
  const isDevHost = (h) =>
    h.startsWith('http://') || h.includes('localhost') || h.includes('dev.');

  const suspicious = [
    ...manifest.host_permissions.filter(isDevHost),
    ...(manifest.content_scripts ?? []).flatMap((cs) => (cs.matches ?? []).filter(isDevHost)),
  ];
  if (suspicious.length > 0) {
    console.error(`\n✗ Non-production host would ship: ${[...new Set(suspicious)].join(', ')}`);
    console.error('  Add it to DEV_HOSTS in this script, or remove it from the manifest.\n');
    process.exit(1);
  }

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  const zipName = `xdigests-extension-${manifest.version}.zip`;
  // -r recurse, -q quiet, -X drop macOS extended attributes. Run from stageDir
  // so manifest.json lands at the archive root, which the store requires.
  execFileSync('zip', ['-rqX', join(distDir, zipName), '.', '-x', ...EXCLUDE], { cwd: stageDir });

  await rm(stageDir, { recursive: true, force: true });

  console.log(`\n✓ dist/${zipName}`);
  console.log(`  version:        ${manifest.version}`);
  console.log(`  name:           ${manifest.name}`);
  console.log(`  stripped hosts: ${stripped.length ? stripped.join(', ') : 'none'}`);
  console.log(`  ships hosts:    ${manifest.host_permissions.join(', ')}`);
  console.log(`  permissions:    ${(manifest.permissions ?? []).join(', ')}\n`);
}

if (!existsSync(srcDir)) {
  console.error(`✗ No extension/ directory at ${srcDir}`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

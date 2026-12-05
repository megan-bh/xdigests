import type { NextConfig } from "next";
import path from "node:path";

// Self-hosted installs have no billing (src/lib/plans.ts): the landing,
// pricing and billing pages have nothing to sell there, so they lead into the app.
const SELF_HOSTED = ['1', 'true'].includes(
  (process.env.NEXT_PUBLIC_SELF_HOSTED ?? '').trim().toLowerCase()
);

const nextConfig: NextConfig = {
  // The Docker image runs the standalone server (docker/Dockerfile sets
  // NEXT_OUTPUT=standalone). Everywhere else this stays unset and `next start`
  // behaves as it always has.
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,
  // Pin Turbopack's workspace root to the app directory so Next never infers a
  // parent folder from a stray lockfile higher up the tree.
  turbopack: {
    root: path.resolve(__dirname),
  },
  // Type errors fail the build. This was previously disabled, which let a
  // ReferenceError ship in studio-chat.tsx (dead references to a removed model
  // selector). Keep it on so `npm run build` is a real gate.
  typescript: {
    ignoreBuildErrors: false,
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'pbs.twimg.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'abs.twimg.com',
        pathname: '/**',
      },
    ],
  },
  // The signed-in app is Library (/bookmarks), Read and Ask. Search lives in
  // the Library now and topic summaries on each topic's page; the old Studio
  // (/briefs) is Ask. Temporary redirects, so old links and bookmarks keep
  // working without browsers caching the move forever.
  async redirects() {
    return [
      { source: '/search', destination: '/bookmarks', permanent: false },
      { source: '/briefs', destination: '/ask', permanent: false },
      { source: '/briefs/:id', destination: '/bookmarks/:id', permanent: false },
      ...(SELF_HOSTED
        ? [
            // The landing page sells the hosted service; a self-hosted
            // install starts at sign-in instead.
            { source: '/', destination: '/login', permanent: false },
            { source: '/pricing', destination: '/bookmarks', permanent: false },
            { source: '/billing', destination: '/bookmarks', permanent: false },
          ]
        : []),
    ];
  },
  async headers() {
    return [
      // CORS is scoped to the two routes the extension actually calls, and both
      // authenticate with a bearer ext_ key rather than cookies. Notably absent:
      // /api/extension/keys (list/create), which is cookie-authenticated and has
      // no business advertising a wildcard origin.
      {
        source: '/api/extension/ingest',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'POST, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Authorization, Content-Type, X-Final-Batch' },
        ],
      },
      {
        source: '/api/extension/keys/revoke',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'POST, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Authorization, Content-Type' },
        ],
      },
      {
        // The brand font (present only where the licensed file is installed,
        // see src/lib/brand-font.ts) never changes: let browsers keep it
        // instead of revalidating it on every page load.
        source: '/fonts/:path*',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
      },
      {
        // Apply security headers to all routes
        source: '/(.*)',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
        ],
      },
    ];
  },
};

export default nextConfig;

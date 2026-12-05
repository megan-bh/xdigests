# Deploying

The app is one Node server plus a Supabase project. This page describes how
the hosted service at xdigests.com is deployed; any host that runs a container
or a Node process works the same way. For a first run, start with the README.

## The hosted setup

One always-on container on Railway, behind Cloudflare, with Supabase for data
and sessions. Railway runs `next build` and `next start` on every push to
`main` and switches traffic once `/api/health` answers 200 (`railway.json`).
The hosted build does not use `docker/Dockerfile`; that file is for running the
app yourself. It lives in `docker/` on purpose: Railway builds from any
Dockerfile it finds at the repository root.

Run exactly one instance. Rate limits and the background scheduler live in the
server's memory.

## Environment

The full list with comments is in `.env.example`; the source of truth is
`src/lib/env.ts`.

- Supabase: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- X OAuth: `NEXT_PUBLIC_APP_URL`, `X_CLIENT_ID`, `X_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`, `SUPABASE_AUTH_SECRET`
- AI: `AI_API_KEY` (or `OPENAI_API_KEY`)
- Billing, only when `NEXT_PUBLIC_SELF_HOSTED` is not `1`: `DODO_PAYMENTS_API_KEY`,
  `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_ENVIRONMENT`, `DODO_PAYMENTS_RETURN_URL`,
  `DODO_PRODUCT_PRO_MONTHLY`, `DODO_PRODUCT_PRO_ANNUAL`

Optional: `AI_BASE_URL`, `AI_CHAT_MODEL`, `AI_EMBED_MODEL`, `OPS_DASH_KEY`,
`DISABLE_SCHEDULER`, and `DODO_PRODUCT_PREMIUM_{MONTHLY,ANNUAL}` (retired
products; set them only while an old Premium subscription could still send a
webhook, so it resolves to Pro).

A missing required variable is named in one `[env] MISSING ...` line at start.
The `NEXT_PUBLIC_*` values are compiled in at build time.

## Verify

```bash
curl -s "https://<your-host>/api/health?deep=1"
# {"ok":true,"db":true,"ai":true,"x_oauth":true,"payments":true}
```

`db` is a real query; the others mean "every required variable for it is set".
`payments` is left out when billing is off. The status is 503 if any is false.
Errors are JSON lines on stdout: search the logs for `"level":"error"`.

## Background work (in the same process)

- Every 10 minutes: find users with bookmarks still to categorize or embed,
  and run those jobs.
- Every 6 hours: one trivial query, so a Supabase free-plan project is never
  paused for inactivity.
- There is no scheduled X sync; syncs start when a user asks for one.

## Database changes

New installs load `supabase/migrations` (see the README). On a database that
already holds data, apply only the migration files that are newer than the one
you installed from.

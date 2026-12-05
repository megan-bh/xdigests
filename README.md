# xDigests

Your X (Twitter) bookmarks, sorted into topics, five a day to actually read,
and answers that cite the exact posts you saved.

This is the full source of the app that runs at [xdigests.com](https://xdigests.com).
You can use the hosted version, or run your own copy with the steps below.

- **Library**: every bookmark, grouped into topics by AI, with one search box
  that finds posts by keyword and by meaning.
- **Read**: five unread bookmarks a day, so the pile gets smaller.
- **Ask**: questions answered from your own bookmarks, with links to the posts
  each answer came from.
- **Import**: sign in with X to bring in your newest bookmarks, or use the
  Chrome extension to bring in your whole history.

## Contents

- [What you need](#what-you-need)
- [Run with Docker](#run-with-docker)
- [Run for development](#run-for-development)
- [Database options](#database-options)
- [Set up the X app](#set-up-the-x-app)
- [Environment variables](#environment-variables)
- [Chrome extension](#chrome-extension)
- [Billing](#billing)
- [Tests](#tests)
- [How it is built](#how-it-is-built)
- [Deploying](#deploying)
- [Contributing, security, license](#contributing-security-license)

## What you need

| | Why | Cost |
|---|---|---|
| [Supabase](https://supabase.com) project | Database and sign-in sessions | The free plan is enough to start |
| [X developer app](https://console.x.com) | "Sign in with X" and reading bookmarks | Sign-in needs an app; reading bookmarks through X's API is pay-per-use |
| OpenAI API key (or any OpenAI-compatible provider) | Topics, search, Ask | Pay-per-use |
| Docker, or Node.js 20.9+ | To run the app | Free |

Reading bookmarks through X's API is billed by X per post read. The Chrome
extension imports through your own browser session instead, so it has no API
cost and it reaches bookmarks older than the roughly 800 that X's API returns.

## Run with Docker

One container runs the whole app. The database lives in your Supabase project.

**1. Get the code**

```bash
git clone https://github.com/megan-bh/xdigests.git
cd xdigests
```

**2. Create the database**

Create a project at [supabase.com](https://supabase.com), then load the schema
into it with the Supabase CLI (the project ref is the id in your project's URL):

```bash
npx supabase login
npx supabase link --project-ref <your-project-ref>
npx supabase db push
```

In the Supabase dashboard, open **Authentication → Sign In / Providers → Email**:
keep the Email provider **on** and turn **Confirm email off**. Nobody types an
email into xDigests; the app creates the account behind "Sign in with X" and
this setting lets that account sign in straight away.

**3. Create the X app**

Follow [Set up the X app](#set-up-the-x-app). The callback URL for a local run is
`http://localhost:3000/api/auth/x/callback`.

**4. Fill in the settings**

```bash
cp .env.example .env
```

Open `.env` and fill in every line under **Required**. The Supabase values are
in your project's **Settings → API**. Generate the two secret keys with:

```bash
openssl rand -base64 32   # TOKEN_ENCRYPTION_KEY
openssl rand -base64 32   # SUPABASE_AUTH_SECRET
```

**5. Start it**

```bash
docker compose up --build
```

Open <http://localhost:3000> and sign in with X.

**6. Check it**

```bash
curl -s "http://localhost:3000/api/health?deep=1"
# {"ok":true,"db":true,"ai":true,"x_oauth":true}
```

`db` is a real database query. The other fields mean "every setting for this
part is filled in". If one is `false`, the container log names the missing
variable in a line that starts with `[env] MISSING`.

Good to know:

- The values that start with `NEXT_PUBLIC_` are compiled into the browser
  code. After changing one, run `docker compose up --build` again.
- To use another port, set `APP_PORT` in `.env`, and change
  `NEXT_PUBLIC_APP_URL` and the X callback URL to match.
- To run without Compose:

  ```bash
  docker build -f docker/Dockerfile -t xdigests \
    --build-arg NEXT_PUBLIC_SUPABASE_URL=https://<ref>.supabase.co \
    --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon-key> \
    --build-arg NEXT_PUBLIC_APP_URL=http://localhost:3000 .
  docker run --env-file .env -p 3000:3000 xdigests
  ```

## Run for development

```bash
git clone https://github.com/megan-bh/xdigests.git
cd xdigests
npm install
cp .env.example .env        # fill in the Required section
npm run dev
```

Open <http://localhost:3000>. You need the same database and X app as in the
Docker steps (steps 2 and 3 above).

In development the background scheduler is off, so AI work (topics,
embeddings) runs right after a sync rather than also every ten minutes. `npm run build && npm start` runs the production server, scheduler
included.

## Database options

**Hosted Supabase** (used in the steps above) works with both Docker and
`npm run dev`.

**Local Supabase**, for development without a cloud project:

```bash
npx supabase start     # needs Docker; creates the database from supabase/migrations
npx supabase status    # prints the API URL and the two keys for .env
npm run dev
```

The local stack is reachable at `http://127.0.0.1:54321` from your machine, but
not from inside another container, so pair it with `npm run dev` rather than
with `docker compose`.

**The schema** is one file, `supabase/migrations/20261205000000_baseline.sql`:
tables, indexes, functions, row-level-security policies and grants. You can
also load it with `psql "<connection string>" -f <that file>`. It expects a
Supabase database (the `auth` schema, the `anon` / `authenticated` /
`service_role` roles and the `vector` extension). `supabase/archive` holds the
older step-by-step changes for reference; do not run those.

## Set up the X app

1. Go to [console.x.com](https://console.x.com) and create a project and an app.
2. In the app's **User authentication settings**:
   - App permissions: **Read**
   - Type of app: **Web App, Automated App or Bot**
   - Callback URL: `<NEXT_PUBLIC_APP_URL>/api/auth/x/callback`
     (for example `http://localhost:3000/api/auth/x/callback`)
   - Website URL: your app's address
3. Copy the **OAuth 2.0 Client ID and Client Secret** into `X_CLIENT_ID` and
   `X_CLIENT_SECRET`.

The app asks each user for these scopes: `users.read`, `tweet.read`,
`bookmark.read`, `offline.access`. It only ever reads.

## Environment variables

`.env.example` lists all of them with comments. `src/lib/env.ts` is the source
of truth.

| Variable | Required | What it is |
|---|---|---|
| `NEXT_PUBLIC_SELF_HOSTED` | recommended | `1` turns billing off and gives every user the full feature set. Build-time. |
| `NEXT_PUBLIC_SUPABASE_URL` | yes | Your Supabase project URL. Build-time. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | yes | Supabase anon (public) key. Build-time. |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Supabase service role key. Secret, server only. |
| `NEXT_PUBLIC_APP_URL` | yes | Where people open the app, no trailing slash. Build-time. |
| `X_CLIENT_ID`, `X_CLIENT_SECRET` | yes | From your X app. |
| `TOKEN_ENCRYPTION_KEY` | yes | Encrypts stored X tokens (AES-256-GCM). `openssl rand -base64 32` |
| `SUPABASE_AUTH_SECRET` | yes | Derives each account's internal password. `openssl rand -base64 32` |
| `AI_API_KEY` | yes | Key for the AI provider. `OPENAI_API_KEY` also works. |
| `AI_BASE_URL` | no | Another OpenAI-compatible endpoint. Default: OpenAI. |
| `AI_CHAT_MODEL`, `AI_EMBED_MODEL` | no | Default: `gpt-5.6-luna` and `text-embedding-3-small`. The embedding model must accept a `dimensions` setting (vectors are stored at 768). |
| `OPS_DASH_KEY` | no | Turns on the operator stats page at `/ops?key=<value>`. |
| `DISABLE_SCHEDULER` | no | `1` keeps the background scheduler off. |
| `APP_PORT` | no | Host port for Docker Compose. Default 3000. |
| `DODO_*` | only with billing on | See [Billing](#billing). |

Keep `TOKEN_ENCRYPTION_KEY` and `SUPABASE_AUTH_SECRET` safe and unchanged.
Changing the first makes stored X tokens unreadable (everyone signs in again);
changing the second locks existing accounts out.

## Chrome extension

The extension in `extension/` imports your full bookmark history by reading
your bookmarks page in your own browser. The published version talks to
xdigests.com. To use it with your own server, build a copy that points there:

```bash
npm run build:extension -- --server=http://localhost:3000
# or: --server=https://bookmarks.example.com
```

Then open `chrome://extensions`, turn on **Developer mode**, choose
**Load unpacked** and select `dist/extension-selfhosted`. In the app, go to
**Settings** to connect the extension and start the import.

`npm run build:extension` with no option builds the Chrome Web Store package
for the hosted service.

## Billing

The hosted service sells a Pro plan through [Dodo Payments](https://dodopayments.com).
A self-hosted copy does not need any of that: with `NEXT_PUBLIC_SELF_HOSTED=1`
(the default in `.env.example`) billing is off, the pricing and billing pages
are hidden, and every user gets the Pro limits.


With billing off, the address of the app opens the sign-in page instead of the
hosted service's landing page. The Terms and Privacy pages (`src/app/(legal)`)
describe the hosted service; replace them with your own before you let other
people use your copy.

To run it as a paid service, leave `NEXT_PUBLIC_SELF_HOSTED` unset and fill in
the six `DODO_*` variables in `.env.example`. Plans, prices and limits are all
defined in one file, `src/lib/plans.ts`.

## Tests

```bash
npm run lint         # ESLint
npm run test:run     # unit and integration tests (Vitest), no services needed
npm run build        # type-check and production build
npm run test:e2e     # browser tests (Playwright), against a mock X API
```

`scripts/category-db-e2e.sh` runs the topic-filing code against a real local
Postgres and PostgREST (macOS with Homebrew `postgresql@16`).

## How it is built

- **Next.js** (App Router) with React, Tailwind CSS and shadcn/ui. One Node
  server; there is no separate backend.
- **Supabase** for Postgres, row-level security and sessions. Search combines
  Postgres full-text search with `pgvector` embeddings.
- **X OAuth 2.0 with PKCE** for sign-in. X tokens are encrypted before they
  are stored.
- **One AI provider** behind an OpenAI-compatible client, for topics,
  summaries, search and Ask.
- **Background work runs inside the same process**: every 10 minutes it
  finishes any topics or embeddings still pending. There is no queue or cron
  service to set up.

```
src/app/            pages and API routes
  (dashboard)/      Library, Read, Ask
  api/              sign-in, sync, extension import, search, Ask, billing
src/components/     UI, grouped by feature
src/lib/            x-api (import), ai (topics, search, Ask), jobs, plans, env
docker/             Dockerfile for running your own copy
extension/          Chrome extension (Manifest V3)
supabase/           database schema and local Supabase config
tests/              unit, integration, security and browser tests
docs/               deployment notes and the extension release checklist
```

## Deploying

The Docker image runs anywhere containers do. Put it behind HTTPS, set
`NEXT_PUBLIC_APP_URL` to the public address, and register that address's
`/api/auth/x/callback` in your X app. Run **one** instance: rate limits and the
background scheduler live in the server's memory.

[`docs/DEPLOY.md`](docs/DEPLOY.md) describes how the hosted service is deployed.

## Contributing, security, license

- Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).
- Found a security problem? Please report it privately. See [SECURITY.md](SECURITY.md).
- [MIT license](LICENSE). The name "xDigests" and the logo are not covered by
  the license; please give your own deployment its own name.
- The wordmark on xdigests.com uses a commercial typeface (Gridular by CoType
  Foundry) that cannot be redistributed, so it is not in this repository. A
  self-hosted copy shows the wordmark in the body font. If you hold a license,
  place the file at `public/fonts/gridular/Gridular-Regular.woff2`.

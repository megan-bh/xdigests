# Contributing

Thanks for taking a look. Bug reports, fixes and small improvements are all
welcome.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on
  the approach before you spend time on it.
- Security problems do not go in public issues. See [SECURITY.md](SECURITY.md).

## Set up

Follow "Run for development" in the [README](README.md). The unit and
integration tests need no accounts or services:

```bash
npm install
npm run test:run
```

## Before you open a pull request

```bash
npm run lint
npm run test:run
npm run build
```

All three must pass; CI runs the same commands.

## What makes a change easy to merge

- One change per pull request, with a description of what it does and why.
- A test for the behaviour you changed. For a bug fix, a test that fails
  without the fix.
- Comments explain why, not what. Match the style of the file you are in.
- Plans and limits live in `src/lib/plans.ts`, and "what plan is this user on"
  is only ever answered by `resolveTier` there. Environment variables are
  listed in `src/lib/env.ts` and `.env.example`; a new one goes in both.
- Database changes are a new file in `supabase/migrations`, written so it can
  run on a database that already holds data.

## Where things are

The README's "How it is built" section has the map. Good first places to read:
`src/lib/x-api/sync.ts` (import), `src/lib/ai/categorize.ts` (topics),
`src/lib/ai/search.ts` (search) and `src/app/api/studio/ask/route.ts` (Ask).

By contributing you agree that your contribution is released under the
[MIT license](LICENSE).

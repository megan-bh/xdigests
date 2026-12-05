# Security

xDigests stores people's X sign-in tokens and their bookmarks, so security
reports are taken seriously and handled first.

## Reporting a problem

Please do **not** open a public issue for a security problem.

- Email **contact@xdigests.com** with "Security" in the subject, or
- use GitHub's "Report a vulnerability" button on this repository's Security tab.

Include what you found, how to reproduce it, and what an attacker could do
with it. You will get a reply within 3 working days. Please give us a
reasonable chance to fix the problem before you publish details.

## Scope

- The code in this repository.
- The hosted service at xdigests.com. Please test only against your own
  account, do not access other people's data, and do not run load or
  denial-of-service tests.

## If you run your own copy

- Keep `SUPABASE_SERVICE_ROLE_KEY`, `X_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`,
  `SUPABASE_AUTH_SECRET` and `AI_API_KEY` secret. Never commit `.env`.
- Serve the app over HTTPS.
- Row-level security is part of the schema. Do not turn it off, and never use
  the service role key in browser code.
- If you set `OPS_DASH_KEY`, use a long random value.

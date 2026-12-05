# xDigests — image for running your own copy.
#
#   docker compose up --build                     (reads .env, see README)
#   docker build -f docker/Dockerfile -t xdigests .
#
# Kept in docker/, not at the repository root: some hosts (Railway among them)
# build from a root Dockerfile automatically, and this one defaults to
# self-hosted mode with billing off.
#
# Three stages: install dependencies, build, then a small runtime image that
# holds only Next.js' standalone server. Nothing secret is baked in: the only
# build arguments are the NEXT_PUBLIC_* values, which Next.js compiles into the
# browser bundle and which are public by design. Every other variable is read
# at runtime.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Compiled into the browser bundle, so they must be known at build time.
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_APP_URL=http://localhost:3000
# 1 = billing off, every user gets the full feature set (src/lib/plans.ts).
ARG NEXT_PUBLIC_SELF_HOSTED=1

ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL \
    NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY \
    NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_SELF_HOSTED=$NEXT_PUBLIC_SELF_HOSTED \
    NEXT_OUTPUT=standalone \
    NEXT_TELEMETRY_DISABLED=1

RUN npm run build

FROM node:22-alpine AS run
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1

RUN addgroup -S app && adduser -S app -G app

COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
COPY --from=build --chown=app:app /app/public ./public

USER app
EXPOSE 3000

# "The server is up" — the same check the hosted deployment uses.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]

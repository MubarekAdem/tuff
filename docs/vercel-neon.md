# Deploying Tuff on Vercel + Neon

This fork adds a full Vercel (Node.js runtime with Fluid compute & native WebSockets) + Neon Postgres deployment path alongside the standard Docker setup.

## What changed from upstream

- **Neon compatibility (`server/src/db/directUrl.ts`, `server/src/db/migrate.ts`, `server/src/db.ts`, `server/src/realtime.ts`):**
  - Sends plaintext passwords (escaped via Postgres `format('%L')` over TLS) in `ALTER ROLE` when targeting `*.neon.tech` or when `MIGRATE_PLAIN_PASSWORDS=1`, because Neon rejects pre-hashed `SCRAM-SHA-256$...` verifiers (`SQLSTATE XX000`).
  - Uses the **direct** (non-`-pooler`) hostname for migrations (`pg_try_advisory_lock`) and `realtime.ts` (`LISTEN`/`NOTIFY`), automatically stripping `-pooler.` from Neon hostnames if `DATABASE_URL_DIRECT` / `DATABASE_URL_APP_DIRECT` are omitted.
  - Skips the `jit: 'off'` startup parameter on pooled Neon (`-pooler.`) connections and lowers default pool sizes on Vercel (`VERCEL` env) with `idle_timeout: 20`.
- **Shared app & WebSocket server (`server/src/app.ts`, `server/src/vercel.ts`, `api/index.mjs`):**
  - Exports a Node.js `http.Server` wrapping the Hono app + `@hono/node-ws` WebSocket server for Vercel Functions (Fluid compute).
  - Omits the container `watchdog` worker thread on Vercel and defers `edition.ready()` + RLS checks to cold start (memoized once per instance).
  - `scripts/vercel-build.mjs` compiles all packages, rewrites `@tracker/shared-schema` imports inside `server/dist/**/*.js` to relative paths (no `--conditions=compiled` flag needed on Vercel), and copies `web/dist` (excluding `index.html`) to `.vercel-public` so static assets hit the CDN while `/` and SPA routes receive live `<meta>` tags and CSP hashes.
- **Serverless worker passes (`server/src/workerJobs.ts`, `server/src/cronHandler.ts`, `api/cron.mjs`):**
  - Replaces the 18 always-on `while (!stopping)` loops with `runWorkerPass(mode)` behind `/api/cron`, authenticated strictly with `Authorization: Bearer <CRON_SECRET>`.

---

## 1. Create the Neon database

1. Create a Neon project (Postgres 16 or 17).
2. **Do NOT pre-create `tracker_app`, `tracker_worker`, or `tracker_auth` in the Neon Console/CLI/API.**
   - On Neon, `neondb_owner` only gets `ADMIN OPTION` on roles created via SQL, which migration `308` needs to run `grant tracker_app to tracker_auth`.
3. Copy your **direct** (non-`-pooler`) and **pooled** (`-pooler`) owner connection strings (`neondb_owner`).

## 2. Generate secrets & run migrations locally once

Generate strong alphanumeric secrets (letters & digits only for DB passwords, because they go directly into URLs):

```bash
export APP_DB_PASS=$(openssl rand -hex 24)
export WORKER_DB_PASS=$(openssl rand -hex 24)
export JWT_SECRET=$(openssl rand -hex 32)
export ENCRYPTION_KEY=$(openssl rand -hex 32)
export SETUP_TOKEN=$(openssl rand -hex 32)
export CRON_SECRET=$(openssl rand -hex 32)
```

Build the app roles' URLs using your Neon hostnames (add `?sslmode=require`):

- `DATABASE_URL` = pooled `neondb_owner` URL (or direct URL)
- `DATABASE_URL_DIRECT` = direct (non-`-pooler`) `neondb_owner` URL
- `DATABASE_URL_APP` = `postgres://tracker_app:${APP_DB_PASS}@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require`
- `DATABASE_URL_APP_DIRECT` = `postgres://tracker_app:${APP_DB_PASS}@<endpoint>.<region>.aws.neon.tech/<db>?sslmode=require`
- `DATABASE_URL_WORKER` = `postgres://tracker_worker:${WORKER_DB_PASS}@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require`

(`DATABASE_URL_AUTH` is automatically derived from `DATABASE_URL_APP` by `server/src/db/authUrl.ts` — you don't need to set it unless you want a separate password.)

Run the migrations from your machine (before your first Vercel traffic):

```bash
pnpm install --frozen-lockfile
SKIP_PRE_MIGRATION_BACKUP=1 \
  DATABASE_URL="$DATABASE_URL" \
  DATABASE_URL_DIRECT="$DATABASE_URL_DIRECT" \
  DATABASE_URL_APP="$DATABASE_URL_APP" \
  DATABASE_URL_WORKER="$DATABASE_URL_WORKER" \
  JWT_SECRET="$JWT_SECRET" \
  APP_URL="https://your-app.vercel.app" \
  pnpm migrate
```

The migration creates `tracker_app`, `tracker_worker`, and `tracker_auth` in SQL and assigns their passwords over TLS. Re-run `pnpm migrate` after pulling future upstream schema updates.

## 3. Set up S3-compatible file storage

Vercel Functions have no persistent local disk. Create a private bucket on **Cloudflare R2**, **Backblaze B2**, **AWS S3**, or **Tigris**, and save:

- `STORAGE_S3_ENDPOINT`
- `STORAGE_S3_BUCKET`
- `STORAGE_S3_KEY`
- `STORAGE_S3_SECRET`
- `STORAGE_S3_REGION` (e.g. `auto` for R2)

## 4. Deploy to Vercel

1. Import your `MubarekAdem/tuff` repo in Vercel (make sure **Fluid compute** is enabled — default for projects created since April 2025).
2. Add these **Environment Variables**:

| Variable | Required | Value |
| --- | --- | --- |
| `NODE_ENV` | Yes | `production` |
| `APP_URL` | Yes | `https://your-app.vercel.app` (or your custom domain, no trailing slash) |
| `DATABASE_URL` | Yes | Pooled `neondb_owner` URL |
| `DATABASE_URL_DIRECT` | Yes | Direct `neondb_owner` URL |
| `DATABASE_URL_APP` | Yes | Pooled `tracker_app` URL |
| `DATABASE_URL_APP_DIRECT` | Yes | Direct `tracker_app` URL (used for `LISTEN`/`NOTIFY`) |
| `DATABASE_URL_WORKER` | Yes | Pooled `tracker_worker` URL |
| `JWT_SECRET` | Yes | Random 32+ char hex secret |
| `ENCRYPTION_KEY` | Recommended | Random 32+ char hex secret |
| `SETUP_TOKEN` | First run | Random 32+ char hex token (open `/setup?token=<this>` to claim the server) |
| `OWNER_EMAIL` | Recommended | Your email address |
| `CRON_SECRET` | Yes | Random 32+ char hex secret (authenticates `/api/cron`) |
| `SKIP_PRE_MIGRATION_BACKUP` | Yes | `1` (use Neon backups/branching instead of `pg_dump`) |
| `STORAGE_S3_*` | Yes | All 4 required bucket credentials (`ENDPOINT`, `BUCKET`, `KEY`, `SECRET`) + optional `REGION` |
| `SMTP_URL` + `MAIL_FROM` or `RESEND_API_KEY` + `MAIL_FROM` | Optional | Email sending (can also be configured in Server settings) |

3. Deploy. Vercel runs `node scripts/vercel-build.mjs`, serves static assets from `.vercel-public`, and routes API/WebSocket/SPA requests through `api/index.mjs`.
4. Pin your Vercel **Function Region** to the same region as your Neon database for low query latency.
5. Open `https://your-app.vercel.app/setup?token=<SETUP_TOKEN>` to claim the server and create your owner account.

## 5. Cron schedule (background worker)

`vercel.json` ships with a **Hobby-safe daily cron**:

```json
"crons": [
  { "path": "/api/cron?mode=all", "schedule": "0 3 * * *" }
]
```

* **Vercel Pro:** Change `crons` to run every minute for fast webhooks, push, mail, and Slack delivery:

  ```json
  "crons": [
    { "path": "/api/cron?mode=fast", "schedule": "* * * * *" },
    { "path": "/api/cron?mode=slow", "schedule": "*/5 * * * *" },
    { "path": "/api/cron?mode=purge", "schedule": "0 * * * *" }
  ]
  ```

* **Vercel Hobby (free) with faster jobs:** Keep the daily cron or remove it and point a free external scheduler (e.g. `cron-job.org` or Upstash QStash) at:
  * `POST https://your-app.vercel.app/api/cron?mode=fast` every 1–5 minutes
  * `POST https://your-app.vercel.app/api/cron?mode=slow` every 15 minutes
  * `POST https://your-app.vercel.app/api/cron?mode=purge` once a day
  * Header: `Authorization: Bearer <CRON_SECRET>`

## Known tradeoffs on Vercel + Neon

- **WebSocket lifetime & cost:** Vercel Functions close WebSocket connections at `maxDuration` (`300s` default); Tuff's client (`web/src/data/socket.ts`) automatically reconnects with jitter and refreshes state. Idle WebSockets still count toward Fluid compute provisioned memory while open.
- **Neon compute hours:** Frequent `/api/cron?mode=fast` polling (e.g. every minute) keeps Neon awake and prevents scale-to-zero; lower the frequency (every 5–15 min) if you want Neon to suspend between bursts.
- **In-memory state:** Rate limits, presence throttles, and typing throttles are per-instance on serverless. Collaborative document editing (`coedit.ts`) syncs across instances via Postgres `LISTEN`/`NOTIFY` (on `DATABASE_URL_APP_DIRECT`) and persists every Yjs update to Postgres before broadcasting.
- **Updating from upstream:** Keep `server/src/main.ts` and `server/src/worker.ts` diffs small when merging from `usetuff/tuff`, and re-run `pnpm migrate` whenever upstream adds SQL migrations.

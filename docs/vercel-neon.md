# Deploying Tuff on Vercel (Services + Daemons) + Neon

This repository uses **Vercel Services + Daemons** in `vercel.json` to run Tuff's real production architecture from the root `Dockerfile` on one domain:

- **`services.app`** (`runtime: "container"`, `root: "."`, `entrypoint: "Dockerfile"`): runs `node --conditions=compiled server/dist/main.js`, serving the REST API (`/api/*`), auth (`/auth/*`), WebSockets (`/ws/*`), MCP/OAuth (`/mcp`, `/oauth/*`, `/.well-known/*`), webhooks (`/hooks/*`), `/health`, and the built Vite client (`web/dist`) with live `<meta>` tag injection and CSP hashes.
- **`daemons.worker`** (`root: "."`, `entrypoint: "Dockerfile"`): runs `node --conditions=compiled server/dist/worker.js` continuously in production (1 instance in `iad1` by default) for mail, digests, push notifications, webhooks, GitHub/Slack/Linear sync, imports/exports, scheduled wakes, and hard deletes.

No inter-service HTTP `bindings` are needed: `app` and `worker` communicate strictly through **Neon Postgres** (`LISTEN`/`NOTIFY`, job tables, `instance_setting`, and push keys). The web client uses relative same-origin URLs (`/api`, `/auth`, `/ws`), so there are no hardcoded internal hostnames or ports.

---

## 1. Create the Neon database

1. Create a Neon project (Postgres 16 or 17) — preferably in the same region as your Vercel service/daemon (`iad1` = `us-east-1`).
2. **Do NOT pre-create `tracker_app`, `tracker_worker`, or `tracker_auth` in the Neon Console/CLI/API.**
   - On Neon, `neondb_owner` only gets `ADMIN OPTION` on roles created via SQL, which migration `308` needs to run `grant tracker_app to tracker_auth`.
3. Copy both your **direct** (non-`-pooler`) and **pooled** (`-pooler`) `neondb_owner` connection strings.

## 2. Generate secrets & run migrations locally once

Use letters and digits only for DB passwords (they are embedded directly in URLs):

```bash
export APP_DB_PASS=$(openssl rand -hex 24)
export WORKER_DB_PASS=$(openssl rand -hex 24)
export JWT_SECRET=$(openssl rand -hex 32)
export ENCRYPTION_KEY=$(openssl rand -hex 32)
export SETUP_TOKEN=$(openssl rand -hex 32)
```

Build the connection URLs (append `?sslmode=require`):

- `DATABASE_URL` — pooled `neondb_owner` URL (or direct URL)
- `DATABASE_URL_DIRECT` — direct (non-`-pooler`) `neondb_owner` URL
- `DATABASE_URL_APP` — `postgres://tracker_app:${APP_DB_PASS}@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require`
- `DATABASE_URL_APP_DIRECT` — `postgres://tracker_app:${APP_DB_PASS}@<endpoint>.<region>.aws.neon.tech/<db>?sslmode=require`
- `DATABASE_URL_WORKER` — `postgres://tracker_worker:${WORKER_DB_PASS}@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require`

(`DATABASE_URL_AUTH` is automatically derived from `DATABASE_URL_APP` by `server/src/db/authUrl.ts`.)

Run migrations once before your first deploy:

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

## 3. Set up S3-compatible storage

Vercel containers have ephemeral disks. Create a private bucket on **Cloudflare R2**, **Backblaze B2**, **AWS S3**, or **Tigris** and note `STORAGE_S3_ENDPOINT`, `STORAGE_S3_BUCKET`, `STORAGE_S3_KEY`, `STORAGE_S3_SECRET`, and `STORAGE_S3_REGION`.

## 4. Deploy to Vercel

1. Import `MubarekAdem/tuff` in Vercel (Fluid compute enabled).
2. Add these **Environment Variables**:

| Variable | Required | Value |
| --- | --- | --- |
| `PORT` | **Yes** | `8787` (container runs as non-root `node`, so it cannot bind port `80` without extra caps) |
| `NODE_ENV` | Yes | `production` |
| `APP_URL` | Yes | `https://your-app.vercel.app` (or custom domain, no trailing slash) |
| `DATABASE_URL` | Yes | Pooled `neondb_owner` URL |
| `DATABASE_URL_DIRECT` | Yes | Direct `neondb_owner` URL |
| `DATABASE_URL_APP` | Yes | Pooled `tracker_app` URL |
| `DATABASE_URL_APP_DIRECT` | Yes | Direct `tracker_app` URL (used for `LISTEN`/`NOTIFY`) |
| `DATABASE_URL_WORKER` | Yes | Pooled `tracker_worker` URL |
| `JWT_SECRET` | Yes | Random 32+ char hex secret |
| `ENCRYPTION_KEY` | Recommended | Random 32+ char hex secret |
| `SETUP_TOKEN` | First run | Random 32+ char hex token (`/setup?token=<this>`) |
| `OWNER_EMAIL` | Recommended | Your email address |
| `SKIP_PRE_MIGRATION_BACKUP` | Yes | `1` (use Neon backups/branching instead of `pg_dump`) |
| `STORAGE_S3_*` | Yes | `ENDPOINT`, `BUCKET`, `KEY`, `SECRET` (+ optional `REGION`) |
| `SMTP_URL` + `MAIL_FROM` or `RESEND_API_KEY` + `MAIL_FROM` | Optional | Outbound email (can also be configured in Server settings) |

3. Deploy. Open `https://your-app.vercel.app/setup?token=<SETUP_TOKEN>` to claim the server.

## Local testing

- `vercel dev` runs `services.app` locally (requires Docker).
- `daemons.worker` only runs in Production (and Custom environments on Pro/Enterprise), not Preview/Development. Test it locally with:

  ```bash
  docker build -t tuff-worker .
  docker run --env-file .env.local tuff-worker node --conditions=compiled server/dist/worker.js
  ```

## Notes

- **Neon compute:** The continuous `worker` daemon polls Postgres every 1.5–2 seconds, which keeps Neon awake (no scale-to-zero).
- **WebSockets & scaling:** Keep `app` scaled appropriately; `realtime.ts` fans out events via Postgres `LISTEN`/`NOTIFY` on `DATABASE_URL_APP_DIRECT`, and `web/src/data/socket.ts` automatically reconnects with jitter when a container instance cycles or reaches `maxDuration`.
- **Region:** Change `daemons.worker.instances` in `vercel.json` if your Neon database is in a region other than `iad1`.
- **Container vs pure serverless:** The earlier `api/index.mjs`, `api/cron.mjs`, and `scripts/vercel-build.mjs` files remain in the repo unused if you ever prefer a pure Vercel Functions + Cron setup instead of Services + Daemons.

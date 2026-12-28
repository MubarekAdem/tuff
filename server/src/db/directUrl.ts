import { createHmac } from 'node:crypto'

/**
 * Helpers for Neon Postgres URLs (direct vs PgBouncer `-pooler` endpoints).
 *
 * Neon routes pooled connections through PgBouncer in transaction mode at
 * `<endpoint>-pooler.<region>.aws.neon.tech`. Session-level features that
 * Tuff relies on — `LISTEN`/`NOTIFY` (`realtime.ts`) and `pg_try_advisory_lock`
 * (`db/migrate.ts`) — require the direct (non-pooled) hostname instead.
 */

export function isNeonUrl(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host.endsWith('.neon.tech') || host.includes('.neon.tech')
  } catch {
    return false
  }
}

export function isPooledNeonUrl(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host.endsWith('.neon.tech') && host.includes('-pooler.')
  } catch {
    return false
  }
}

/**
 * Returns the explicit direct URL when set, otherwise strips `-pooler.` from
 * a Neon hostname so `LISTEN`/`NOTIFY` and migrations reach Postgres directly.
 * Non-Neon URLs are returned unchanged.
 */
export function directUrlFor(url: string, explicitDirect?: string): string {
  const said = (explicitDirect ?? '').trim()
  if (said) return said
  if (!url) return ''
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase()
    if (host.endsWith('.neon.tech') && host.includes('-pooler.')) {
      u.hostname = u.hostname.replace(/-pooler\./i, '.')
      return u.toString()
    }
    return url
  } catch {
    return url
  }
}

/**
 * Returns `explicit` when set; otherwise on Neon (or when `AUTO_DERIVE_DB_URLS=1`),
 * derives a least-privilege role URL (`tracker_app` or `tracker_worker`) from the
 * owner `DATABASE_URL` using HMAC-SHA256 — matching the pattern `db/authUrl.ts`
 * uses for `tracker_auth`. This makes Vercel's Neon Marketplace integration
 * (which only injects `DATABASE_URL` and `DATABASE_URL_UNPOOLED`) work with full
 * 4-role Row-Level Security without manually creating extra URL env vars.
 */
export function deriveRoleUrl(
  role: 'tracker_app' | 'tracker_worker',
  ownerUrl: string | undefined,
  explicit?: string,
  envFlag = process.env.AUTO_DERIVE_DB_URLS,
): string {
  const said = (explicit ?? '').trim()
  if (said) return said
  if (!ownerUrl) return ''
  const flag = (envFlag ?? '').trim().toLowerCase()
  const enabled = ['1', 'true', 'yes', 'on'].includes(flag) || (!['0', 'false', 'no', 'off'].includes(flag) && isNeonUrl(ownerUrl))
  if (!enabled) return ''
  try {
    const u = new URL(ownerUrl)
    const secret = decodeURIComponent(u.password)
    if (!secret) return ''
    u.username = role
    u.password = createHmac('sha256', secret).update(role).digest('hex')
    return u.toString()
  } catch {
    return ''
  }
}

/**
 * Whether `letTheAppIn()` should send a plaintext password instead of a
 * client-computed SCRAM-SHA-256 verifier. Neon explicitly rejects pre-hashed
 * SCRAM verifiers (`SQLSTATE XX000`, `SendDeltasToControlPlane`).
 */
export function shouldUsePlainRolePasswords(targetDbUrl: string, envFlag = process.env.MIGRATE_PLAIN_PASSWORDS): boolean {
  const flag = (envFlag ?? '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(flag)) return true
  if (['0', 'false', 'no', 'off'].includes(flag)) return false
  return isNeonUrl(targetDbUrl)
}

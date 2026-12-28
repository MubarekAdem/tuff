import { timingSafeEqual } from 'node:crypto'
import { env } from './env.js'
import { runWorkerPass, type WorkerPassMode } from './workerJobs.js'

const VALID_MODES = new Set<WorkerPassMode>(['fast', 'slow', 'purge', 'all'])

function bearerAuthorized(header: string | null | undefined, secret: string): boolean {
  if (!secret || !header || !header.startsWith('Bearer ')) return false
  const got = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8')
  const want = Buffer.from(secret, 'utf8')
  if (got.length !== want.length) return false
  return timingSafeEqual(got, want)
}

export async function handleCronRequest(request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return Response.json({ error: { code: 'method_not_allowed' } }, { status: 405 })
  }
  const secret = env.cronSecret
  if (!secret) {
    return Response.json({ error: { code: 'cron_not_configured' } }, { status: 503 })
  }
  if (!bearerAuthorized(request.headers.get('authorization'), secret)) {
    return Response.json({ error: { code: 'unauthorized' } }, { status: 401 })
  }
  const rawMode = new URL(request.url).searchParams.get('mode') ?? 'all'
  const mode: WorkerPassMode = VALID_MODES.has(rawMode as WorkerPassMode) ? (rawMode as WorkerPassMode) : 'all'
  try {
    const result = await runWorkerPass(mode, { budgetMs: 240_000 })
    return Response.json({ ok: true, ...result })
  } catch (err) {
    console.error('[cron] worker pass failed', err)
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 })
  }
}

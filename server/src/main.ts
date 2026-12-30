import { serve } from '@hono/node-server'
import { app, checkRuntimeConfig, ensureInstanceReady, markServerReady, mountClient, registerWebSockets } from './app.js'
import { whereBytesGo } from './storage.js'
import { storageEnvStatus } from './s3.js'
import { env } from './env.js'
import * as coedit from './coedit.js'
import { BackupFailed, migrateWithBackup } from './backup.js'
import { edition } from './edition.js'
import { readMarkdown } from './mcp/markdownPool.js'
import { startWatchdog } from './watchdog.js'

/* Every error line to where somebody is told — the edition's to say where. */
edition.watchErrors('server')
/* A stalled loop said once past two seconds, and the process ended past
   thirty so the container host starts another. */
startWatchdog('server')

const injectWebSocket = registerWebSockets(app)

/* Migrations before the first request, when the deployment asks for it. */
if (process.env.MIGRATE_ON_START === '1') {
  const { applied } = await migrateWithBackup(env.databaseUrlDirect, edition).catch((e: unknown) => {
    if (e instanceof BackupFailed) process.exit(1)
    throw e
  })
  console.log(applied.length ? `migrated: ${applied.join(', ')}` : 'schema already current')
}

await ensureInstanceReady()

const client = mountClient(app)

await checkRuntimeConfig().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
markServerReady()

/* Once, before listening — on the service, IndexNow told of the pages that
   changed while the live site is still the deployment before this one. */
edition.starting({ client: client ?? '', appUrl: env.appUrl })

const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`server: http://localhost:${info.port}`)
  if (env.tryLocalhost) console.log(`try mode: for this computer only, at ${env.appUrl}, not for a server`)
  readMarkdown('').catch((e: unknown) => console.error('[markdown]', e))
  const status = storageEnvStatus()
  console.log(
    whereBytesGo()
      ? `storage: bucket ${whereBytesGo()}`
      : `storage: the disk, ${process.env.STORAGE_DIR ?? '.storage'} — uploads are lost with it unless it is a volume (missing: ${status.missing.join(', ') || 'none'})`,
  )
})
injectWebSocket(server)

process.once('SIGTERM', () => {
  const out = () => process.exit(0)
  setTimeout(out, 5000).unref()
  void Promise.allSettled([coedit.settleAll(), edition.usedFlush()]).finally(out)
})

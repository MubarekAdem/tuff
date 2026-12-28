import { closeDb, sql, withoutActor } from './db.js'
import { guardRls } from './rlsGuard.js'
import { webPushConfigured } from './push.js'
import { compareWithApp, freshPushKey, pushKeyLine, vapidPair } from './pushKey.js'
import { apnsConfigured } from './apns.js'
import { edition } from './edition.js'
import { mailFrom } from './mail.js'
import { missingMigration } from './db/migrate.js'
import { EVENT_REMIND_EVERY_MS } from './eventReminders.js'
import { begin, startWatchdog } from './watchdog.js'
import {
  agentsGone,
  chosen,
  clock,
  deliver,
  eventsSoon,
  exportsJob,
  github,
  hookedRuns,
  linear,
  lostRuns,
  purge,
  pushes,
  scheduledLoop,
  schedules,
  settled,
  slackLoop,
  workerState,
} from './workerJobs.js'

const DELIVER_EVERY_MS = 2_000
const PURGE_EVERY_MS = 60 * 60 * 1000

edition.watchErrors('worker')
startWatchdog('worker')
mailFrom()

let stopping = false

async function every(ms: number, fn: () => Promise<void>): Promise<void> {
  while (!stopping) {
    const done = begin(`job ${fn.name || 'unnamed'}`)
    await fn().finally(done)
    await new Promise((r) => setTimeout(r, ms))
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopping = true
  })
}

await guardRls(sql, 'worker', process.env.NODE_ENV === 'production' && edition.rlsFailClosed)

const cap = edition.backups ? Number.POSITIVE_INFINITY : 300_000
for (let waited = 0; waited < cap && !stopping; waited += 5_000) {
  const missing = await withoutActor((tx) => tx<{ name: string }[]>`select name from schema_migration`).then(
    (rows) => missingMigration(rows.map((r) => r.name)),
    () => 'its list of migrations',
  )
  if (!missing) break
  if (waited > 0 && waited % 60_000 === 0) console.log(`[worker] Waiting for the database to be migrated to ${missing}…`)
  await new Promise((r) => setTimeout(r, 5_000))
}

await freshPushKey()
console.log(
  `worker: delivering every ${DELIVER_EVERY_MS}ms, clearing out every hour` +
    (webPushConfigured()
      ? ''
      : vapidPair()
        ? ' — no VAPID_SUBJECT, no https APP_URL and no mail sender to give the push services, so nothing is pushed to a browser: set VAPID_SUBJECT'
        : ' — no VAPID keys, so nothing is pushed to a browser') +
    (apnsConfigured() ? '' : ' — no APNs key, so nothing is pushed to the apps'),
)
{
  const line = pushKeyLine('worker')
  if (line) console.log(line)
}
await compareWithApp()

await Promise.all([
  every(DELIVER_EVERY_MS, deliver),
  every(DELIVER_EVERY_MS, pushes),
  every(DELIVER_EVERY_MS, github),
  every(5_000, linear),
  every(10_000, exportsJob),
  every(1_500, slackLoop),
  every(PURGE_EVERY_MS, purge),
  every(5 * 60_000, clock),
  every(20_000, chosen),
  every(EVENT_REMIND_EVERY_MS, eventsSoon),
  every(5_000, scheduledLoop),
  every(60_000, lostRuns),
  every(60_000, hookedRuns),
  every(30_000, schedules),
  every(5_000, settled),
  every(30_000, agentsGone),
  ...edition.jobs(workerState).map((j) => every(j.every, j.run)),
])
await closeDb()

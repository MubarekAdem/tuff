import { asWorker, sql } from './db.js'
import { guardRls } from './rlsGuard.js'
import { purgeAfterDays } from './env.js'
import { PRESET, remove } from './storage.js'
import { deliverDue } from './webhooks.js'
import { pushDue, recountDue } from './push.js'
import { compareWithApp, freshPushKey } from './pushKey.js'
import { edition } from './edition.js'
import { mailFrom } from './mail.js'
import { remindChosenDue, remindDue, sendDigests } from './digest.js'
import { remindEventsDue } from './eventReminders.js'
import { githubWork } from './githubWork.js'
import { forgeWork } from './forgeWork.js'
import { githubOut } from './githubIssues.js'
import { importWork } from './importWork.js'
import { exportWork } from './workspaceExport.js'
import { slackOut, slackUnfurl } from './slackWork.js'
import { sendScheduledDue } from './http/scheduled.js'
import { publish } from './realtime.js'
import { schedulePass } from './schedule.js'
import { openBeforeClearing, openOnDates } from './repeat.js'
import { releaseSettled } from './settle.js'
import { sweepCalendarLinks } from './calendarNotice.js'
import { expireAgentConnections, tellAgentsGone } from './agentGone.js'

const PURGE_AFTER_DAYS = purgeAfterDays()
const SWEEP_BATCH = 5_000
const SWEEP_BATCHES = 20

let turned = Date.now()
let clearedAt: number | null = null

export const workerState = {
  turned: () => turned,
  cleared: () => clearedAt,
}

export async function deliver(): Promise<void> {
  try {
    const sent = await deliverDue(50)
    if (sent > 0) console.log(`worker: delivered ${sent}`)
  } catch (e) {
    console.error('worker: delivery failed', e)
  }
  turned = Date.now()
}

export async function pushes(): Promise<void> {
  try {
    const pushed = await pushDue(50)
    if (pushed > 0) console.log(`worker: pushed ${pushed}`)
    await compareWithApp()
    const counted = await recountDue(50)
    if (counted > 0) console.log(`worker: told ${counted} phones their number`)
  } catch (e) {
    console.error('worker: delivery failed', e)
  }
}

export async function purge(): Promise<void> {
  try {
    const out = await expireAgentConnections()
    if (out > 0) console.log(`worker: ${out} agents' connections ran out`)
  } catch (e) {
    console.error('worker: noticing agents’ connections that ran out failed', e)
  }
  try {
    const opened = await openBeforeClearing(PURGE_AFTER_DAYS)
    if (opened > 0) console.log(`worker: opened ${opened} repeating tasks before clearing them`)
  } catch (e) {
    console.error('worker: opening repeating tasks before the clear-out failed', e)
  }
  try {
    const removed = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select purge_deleted(${PURGE_AFTER_DAYS}) as n`
      return r?.n ?? 0
    })
    if (removed > 0) console.log(`worker: cleared ${removed} rows past ${PURGE_AFTER_DAYS} days`)
  } catch (e) {
    console.error('worker: purge failed', e)
  }
  try {
    const gone = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select purge_deleted_workspaces(${PURGE_AFTER_DAYS}) as n`
      return r?.n ?? 0
    })
    if (gone > 0) console.log(`worker: cleared ${gone} deleted workspaces`)
  } catch (e) {
    console.error('worker: clearing deleted workspaces failed', e)
  }
  try {
    const gone = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select feedback_pending_sweep() as n`
      return r?.n ?? 0
    })
    if (gone > 0) console.log(`worker: cleared ${gone} unconfirmed feedback requests`)
  } catch (e) {
    console.error('worker: clearing feedback requests failed', e)
  }
  try {
    const gone = await sweepCalendarLinks()
    if (gone > 0) console.log(`worker: turned off ${gone} calendar links nothing read for ninety days`)
  } catch (e) {
    console.error('worker: turning off unread calendar links failed', e)
  }
  try {
    const cleared = await asWorker(async (tx) => {
      const [r] = await tx<
        { n: number }[]
      >`select purge_queues() + github_events_clear() + forge_events_clear() + linear_imports_clear() + slack_clear() + workspace_exports_expire() as n`
      return r?.n ?? 0
    })
    if (cleared > 0) console.log(`worker: cleared ${cleared} old notifications and deliveries`)
  } catch (e) {
    console.error('worker: clearing the queues failed', e)
  }
  try {
    const gone = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select hook_deliveries_clear() as n`
      return r?.n ?? 0
    })
    if (gone > 0) console.log(`worker: cleared ${gone} incoming webhooks’ deliveries`)
  } catch (e) {
    console.error('worker: clearing incoming webhooks’ deliveries failed', e)
  }
  try {
    const gone = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select agent_run_steps_clear() as n`
      return r?.n ?? 0
    })
    if (gone > 0) console.log(`worker: cleared ${gone} steps of agents' runs`)
  } catch (e) {
    console.error('worker: clearing runs’ steps failed', e)
  }
  try {
    const gone = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select oauth_clients_clear() as n`
      return r?.n ?? 0
    })
    if (gone > 0) console.log(`worker: cleared ${gone} unused OAuth clients`)
  } catch (e) {
    console.error('worker: clearing OAuth clients failed', e)
  }
  try {
    const off = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select push_sweep() as n`
      return r?.n ?? 0
    })
    if (off > 0) console.log(`worker: took ${off} devices signed in nowhere off push`)
  } catch (e) {
    console.error('worker: taking signed-out devices off push failed', e)
  }
  try {
    const left = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select sign_in_push_sweep() as n`
      return r?.n ?? 0
    })
    if (left > 0) console.log(`worker: cleared ${left} copied sign-in push targets`)
  } catch (e) {
    console.error('worker: clearing copied sign-in push targets failed', e)
  }
  try {
    let swept = 0
    for (let i = 0; i < SWEEP_BATCHES; i++) {
      const n = await asWorker(async (tx) => {
        const [r] = await tx<{ n: number }[]>`select refresh_session_sweep(${SWEEP_BATCH}) as n`
        return r?.n ?? 0
      })
      swept += n
      if (n < SWEEP_BATCH) break
    }
    if (swept > 0) console.log(`worker: cleared ${swept} spent sessions`)
  } catch (e) {
    console.error('worker: clearing spent sessions failed', e)
  }
  try {
    const challenges = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select auth_app_start_clear() as n`
      return r?.n ?? 0
    })
    if (challenges > 0) console.log(`worker: cleared ${challenges} sign-in challenges`)
  } catch (e) {
    console.error('worker: clearing sign-in challenges failed', e)
  }
  try {
    const keys = await asWorker((tx) => tx<{ key: string }[]>`select storage_orphans(2000) as key`)
    const gone: string[] = []
    for (const { key } of keys) {
      try {
        if (!key.startsWith(PRESET)) await remove(key)
        gone.push(key)
      } catch (e) {
        console.error('worker: could not remove', key, e)
      }
    }
    if (gone.length) {
      await asWorker((tx) => tx`select storage_orphans_gone(${gone})`)
      console.log(`worker: removed ${gone.length} files' bytes`)
    }
  } catch (e) {
    console.error('worker: removing files failed', e)
  }
  clearedAt = Date.now()
}

export async function github(): Promise<void> {
  try {
    const applied = await githubWork(20)
    if (applied > 0) console.log(`worker: applied ${applied} GitHub events`)
    const sent = await githubOut(10)
    if (sent > 0) console.log(`worker: sent ${sent} changes to GitHub`)
  } catch (e) {
    console.error('worker: GitHub events failed', e)
  }
  try {
    const applied = await forgeWork(20)
    if (applied > 0) console.log(`worker: applied ${applied} GitLab and Gitea events`)
  } catch (e) {
    console.error('worker: GitLab and Gitea events failed', e)
  }
}

export async function slackLoop(): Promise<void> {
  try {
    const sent = await slackOut(20)
    if (sent > 0) console.log(`worker: posted ${sent} to Slack`)
  } catch (e) {
    console.error('worker: Slack failed', e)
  }
  try {
    await slackUnfurl(20)
  } catch (e) {
    console.error('worker: Slack previews failed', e)
  }
}

export async function linear(): Promise<void> {
  try {
    const pages = await importWork()
    if (pages > 0) console.log(`worker: brought ${pages} pages of an import`)
  } catch (e) {
    console.error('worker: an import failed', e)
  }
}

export async function exportsJob(): Promise<void> {
  try {
    const built = await exportWork()
    if (built > 0) console.log('worker: built a workspace export')
  } catch (e) {
    console.error('worker: an export failed', e)
  }
}

export async function clock(): Promise<void> {
  try {
    const reminded = await remindDue()
    if (reminded > 0) console.log(`worker: reminded ${reminded}`)
    const mailed = await sendDigests()
    if (mailed > 0) console.log(`worker: mailed ${mailed} digests`)
  } catch (e) {
    console.error('worker: the clock failed', e)
  }
}

export async function chosen(): Promise<void> {
  try {
    const reminded = await remindChosenDue()
    if (reminded > 0) console.log(`worker: sent ${reminded} chosen reminders`)
  } catch (e) {
    console.error('worker: chosen reminders failed', e)
  }
}

export async function eventsSoon(): Promise<void> {
  try {
    const reminded = await remindEventsDue()
    if (reminded > 0) console.log(`worker: reminded ${reminded} people of events`)
  } catch (e) {
    console.error('worker: event reminders failed', e)
  }
}

export async function scheduledLoop(): Promise<void> {
  try {
    const sent = await sendScheduledDue()
    if (sent > 0) console.log(`worker: sent ${sent} scheduled messages`)
  } catch (e) {
    console.error('worker: scheduled messages failed', e)
  }
}

export async function lostRuns(): Promise<void> {
  try {
    const lost = await asWorker(async (tx) => {
      const rows = await tx<{ id: string; agent_id: string; project_id: string | null; object_type: string; object_id: string }[]>`
        select * from agent_runs_lost()`
      for (const r of rows) {
        if (r.object_type === 'task' && r.project_id)
          await publish(`project:${r.project_id}`, 'agent.run', { run_id: r.id, task_id: r.object_id, agent_id: r.agent_id }, tx)
      }
      return rows.length
    })
    if (lost > 0) console.log(`worker: closed ${lost} runs whose runner went quiet`)
  } catch (e) {
    console.error('worker: closing lost runs failed', e)
  }
}

export async function hookedRuns(): Promise<void> {
  try {
    const quiet = await asWorker(async (tx) => {
      const rows = await tx<{ id: string; agent_id: string; project_id: string | null; object_type: string; object_id: string }[]>`
        select * from agent_hook_runs_stale()`
      for (const r of rows) {
        if (r.object_type === 'task' && r.project_id)
          await publish(`project:${r.project_id}`, 'agent.run', { run_id: r.id, task_id: r.object_id, agent_id: r.agent_id }, tx)
      }
      return rows.length
    })
    if (quiet > 0) console.log(`worker: closed ${quiet} runs whose terminal went quiet`)
    const gone = await asWorker(async (tx) => {
      const [r] = await tx<{ n: number }[]>`select agent_hook_clear() as n`
      return r?.n ?? 0
    })
    if (gone > 0) console.log(`worker: cleared ${gone} steps and sessions no run took`)
  } catch (e) {
    console.error('worker: closing quiet hooked runs failed', e)
  }
}

export async function schedules(): Promise<void> {
  try {
    const { woke, missed } = await schedulePass()
    if (missed > 0) console.log(`worker: ${missed} scheduled runs were missed`)
    if (woke > 0) console.log(`worker: woke ${woke} agents on their schedules`)
  } catch (e) {
    console.error('worker: schedules failed', e)
  }
  try {
    const opened = await openOnDates()
    if (opened > 0) console.log(`worker: opened ${opened} repeating tasks on their dates`)
  } catch (e) {
    console.error('worker: opening repeating tasks on their dates failed', e)
  }
}

export async function settled(): Promise<void> {
  try {
    const woke = await releaseSettled()
    if (woke > 0) console.log(`worker: woke ${woke} agents on tasks that were done being written`)
  } catch (e) {
    console.error('worker: held wakes failed', e)
  }
}

export async function agentsGone(): Promise<void> {
  try {
    const told = await tellAgentsGone()
    if (told > 0) console.log(`worker: told of ${told} disconnected agents`)
  } catch (e) {
    console.error('worker: telling of disconnected agents failed', e)
  }
}

export type WorkerPassMode = 'fast' | 'slow' | 'purge' | 'all'

let cronReady: Promise<void> | null = null

async function ensureCronReady(): Promise<void> {
  if (!cronReady) {
    cronReady = (async () => {
      mailFrom()
      await guardRls(sql, 'worker', process.env.NODE_ENV === 'production' && edition.rlsFailClosed)
      await freshPushKey()
      await compareWithApp()
    })().catch((err) => {
      cronReady = null
      throw err
    })
  }
  return cronReady
}

async function beat(): Promise<void> {
  if (!edition.instance) return
  const ago = clearedAt === null ? null : Math.max(0, Math.round((Date.now() - clearedAt) / 1000))
  try {
    await asWorker((tx) => tx`select instance_worker_beat(${ago}::integer)`)
  } catch (e) {
    console.error('worker: could not say it is alive', e)
  }
}

/**
 * Runs one finite pass of the background worker for serverless cron schedulers
 * (e.g. Vercel Cron Jobs or an external HTTP scheduler hitting `/api/cron`).
 */
export async function runWorkerPass(
  mode: WorkerPassMode = 'all',
  opts: { budgetMs?: number } = {},
): Promise<{ mode: WorkerPassMode; ran: string[]; skipped: string[]; durationMs: number }> {
  const started = Date.now()
  const deadline = started + (opts.budgetMs ?? 240_000)
  await ensureCronReady()

  const jobs: Array<[string, () => Promise<void>]> = []
  if (mode === 'fast' || mode === 'all') {
    jobs.push(
      ['deliver', deliver],
      ['pushes', pushes],
      ['github', github],
      ['slack', slackLoop],
      ['scheduledMessages', scheduledLoop],
      ['settled', settled],
      ['chosen', chosen],
      ['eventsSoon', eventsSoon],
      ['agentsGone', agentsGone],
      ['schedules', schedules],
      ['lostRuns', lostRuns],
      ['hookedRuns', hookedRuns],
      ['imports', linear],
      ['exports', exportsJob],
    )
  }
  if (mode === 'slow' || mode === 'all') {
    jobs.push(['clock', clock])
    for (const j of edition.jobs(workerState)) {
      jobs.push(['editionJob', j.run])
    }
  }
  if (mode === 'purge' || mode === 'all') {
    jobs.push(['purge', purge])
  }

  const ran: string[] = []
  const skipped: string[] = []
  for (const [name, fn] of jobs) {
    if (Date.now() >= deadline) {
      skipped.push(name)
      continue
    }
    await fn()
    ran.push(name)
  }
  await beat()

  return {
    mode,
    ran,
    skipped,
    durationMs: Date.now() - started,
  }
}

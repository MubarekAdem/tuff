import postgres from 'postgres'
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inlineScripts, pageHeaders } from '@tracker/shared-schema'
import { serveFiles } from './http/statics.js'
import { createNodeWebSocket } from '@hono/node-ws'
import type { WSContext } from 'hono/ws'
import type { Context } from 'hono'
import { app } from './http/routes.js'
import { offeredProviders, providersMeta, providersNow } from './http/access.js'
import { env } from './env.js'
import { mailFrom, mailOn } from './mail.js'
import { webPushConfigured } from './push.js'
import { pushKeyLine, vapidPair } from './pushKey.js'
import { alive, authenticate, type AuthContext } from './auth/context.js'
import { subscribe } from './realtime.js'
import { authSql, sql } from './db.js'
import { guardRls } from './rlsGuard.js'
import { needSiteUrl } from './publicUrl.js'
import { hostHears, mayListen, mayWatch, tokenHears } from './listening.js'
import { here } from './presence.js'
import { typed } from './typing.js'
import * as coedit from './coedit.js'
import { noteVersion } from './backup.js'
import { running } from './updates.js'
import { edition } from './edition.js'
import { serverClaimed, signUpOpen } from './instance.js'
import { hostOf, hostPage, usableHere } from './host.js'

export { app }

const DEFAULT_WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')

/*
 * Sixty sockets open at once for one person, whatever opened them.
 *
 * A socket is a timer, a subscription and a file descriptor for as long as
 * it is held, and holding one cost nothing: a script with one token could
 * open them until the process ran out. Sixty is three a tab across twenty
 * tabs, past anybody's day.
 */
const SOCKETS_EACH = 60
const sockets = new Map<string, number>()

function holding() {
  let gone = false
  let release: (() => void) | null = null
  let seat: string | null = null
  const take = (ws: WSContext, actorId: string): boolean => {
    if (seat !== null) return true
    const open = sockets.get(actorId) ?? 0
    if (open >= SOCKETS_EACH) {
      ws.close(4429, 'too many sockets')
      return false
    }
    sockets.set(actorId, open + 1)
    seat = actorId
    return true
  }
  const counted = () => {
    if (seat === null) return
    const n = (sockets.get(seat) ?? 1) - 1
    if (n > 0) sockets.set(seat, n)
    else sockets.delete(seat)
    seat = null
  }
  return {
    reserve(ws: WSContext, actorId: string): boolean {
      if (gone) return false
      return take(ws, actorId)
    },
    async on(
      ws: WSContext,
      topic: string | null,
      actorId: string,
      still: () => Promise<boolean>,
      hears?: (e: { kind: string; payload: unknown }) => Promise<boolean>,
    ): Promise<void> {
      if (gone) return
      if (!take(ws, actorId)) return
      let beat = 0
      const tick = setInterval(() => {
        try {
          ws.send('tick')
        } catch {
          // Closing; onClose clears this.
        }
        if (++beat % 2 === 0) {
          still()
            .then((ok) => {
              if (!ok) ws.close(4401, 'ended')
            })
            .catch(() => {})
        }
      }, 25_000)
      let off: () => void = () => {}
      try {
        if (topic !== null)
          off = await subscribe(topic, (e) => {
            if (e.kind === 'again') return ws.close(1012, 'again')
            if (!hears) return ws.send(JSON.stringify(e))
            void hears(e)
              .then((yes) => {
                if (yes) ws.send(JSON.stringify(e))
              })
              .catch(() => {})
          })
      } catch {
        clearInterval(tick)
        counted()
        ws.close(1011, 'unavailable')
        return
      }
      release = () => {
        clearInterval(tick)
        counted()
        off()
      }
      if (gone) release()
    },
    off(): void {
      gone = true
      if (release) release()
      else counted()
    },
  }
}

type Signed = {
  open: (ctx: AuthContext, ws: WSContext) => void
  message?: (ctx: AuthContext, ws: WSContext, frame: string) => void
  close: () => void
}

async function signedSocket(c: Context, then: Signed) {
  if (process.env.VERCEL) await ensureServerlessReady()
  const said = c.req.header('authorization') ?? (c.req.query('token') ? `Bearer ${c.req.query('token')}` : undefined)
  const hereFn = (who: AuthContext | null) => (who && usableHere(c, who) ? who : null)
  let ctx: AuthContext | null = said ? hereFn(await authenticate(said)) : null
  let told = Boolean(said)
  let waiting: ReturnType<typeof setTimeout> | undefined
  const begin = (ws: WSContext) => {
    if (!ctx) {
      ws.close(4401, 'unauthorized')
      return
    }
    then.open(ctx, ws)
  }
  return {
    onOpen(_evt: Event, ws: WSContext) {
      if (told) return begin(ws)
      waiting = setTimeout(() => ws.close(4401, 'unauthorized'), 10_000)
    },
    onMessage(evt: MessageEvent, ws: WSContext) {
      if (!told) {
        told = true
        clearTimeout(waiting)
        const frame = typeof evt.data === 'string' ? evt.data : ''
        void (frame.startsWith('auth ') ? authenticate(`Bearer ${frame.slice(5)}`) : Promise.resolve(null))
          .then((who) => {
            ctx = hereFn(who)
            begin(ws)
          })
          .catch(() => ws.close(1011, 'unavailable'))
        return
      }
      if (ctx) then.message?.(ctx, ws, typeof evt.data === 'string' ? evt.data : '')
    },
    onClose() {
      clearTimeout(waiting)
      then.close()
    },
  }
}

let socketsRegistered = false
let injectWsRef: ReturnType<typeof createNodeWebSocket>['injectWebSocket'] | null = null

export function registerWebSockets(target: typeof app = app) {
  if (socketsRegistered && injectWsRef) return injectWsRef
  socketsRegistered = true
  const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app: target })
  wss.options.maxPayload = coedit.MAX_FRAME
  injectWsRef = injectWebSocket

  target.get(
    '/ws/projects/:id',
    upgradeWebSocket(async (c) => {
      const projectId = c.req.param('id') ?? ''
      const held = holding()
      return signedSocket(c, {
        open(ctx, ws) {
          void (async () => {
            if (!(await mayWatch(ctx, projectId))) {
              ws.close(4404, 'not found')
              return
            }
            await held.on(ws, `project:${projectId}`, ctx.actorId, async () => (await alive(ctx)) && (await mayWatch(ctx, projectId)))
          })().catch(() => ws.close(1011, 'unavailable'))
        },
        close() {
          held.off()
        },
      })
    }),
  )

  target.get(
    '/ws/me',
    upgradeWebSocket(async (c) => {
      const held = holding()
      return signedSocket(c, {
        open(ctx, ws) {
          const hears = ctx.tokenId
            ? (e: { kind: string; payload: unknown }) => tokenHears(ctx, e)
            : ctx.host
              ? async (e: { kind: string; payload: unknown }) => hostHears(ctx, e)
              : undefined
          void held.on(ws, `actor:${ctx.actorId}`, ctx.actorId, () => alive(ctx), hears)
          void here(ctx.actorId, ctx.workspaceId)
        },
        message(ctx) {
          void here(ctx.actorId, ctx.workspaceId)
        },
        close() {
          held.off()
        },
      })
    }),
  )

  target.get(
    '/ws/conversations/:id',
    upgradeWebSocket(async (c) => {
      const conversationId = c.req.param('id') ?? ''
      const held = holding()
      let listening = false
      return signedSocket(c, {
        open(ctx, ws) {
          void (async () => {
            const allowed = await mayListen(ctx, conversationId)
            if (!allowed) {
              ws.close(4404, 'not found')
              return
            }
            await held.on(
              ws,
              `conversation:${conversationId}`,
              ctx.actorId,
              async () => (await alive(ctx)) && (await mayListen(ctx, conversationId)),
            )
            listening = true
          })().catch(() => ws.close(1011, 'unavailable'))
        },
        message(ctx, _ws, frame) {
          if (!listening) return
          void typed(ctx, conversationId, frame).catch(() => {})
        },
        close() {
          held.off()
        },
      })
    }),
  )

  target.get(
    '/ws/docs/:id',
    upgradeWebSocket(async (c) => {
      const fileId = c.req.param('id') ?? ''
      const held = holding()
      let seat: coedit.Seat | null = null
      let gone = false
      return signedSocket(c, {
        open(ctx, ws) {
          if (!held.reserve(ws, ctx.actorId)) return
          void (async () => {
            const s = await coedit.join(ctx, fileId, ws)
            if (!s) {
              ws.close(4404, 'not found')
              return
            }
            if (gone) return void coedit.leave(s)
            seat = s
            await held.on(ws, null, ctx.actorId, async () => (await alive(s.ctx)) && (await coedit.recheck(s)))
          })().catch(() => ws.close(1011, 'unavailable'))
        },
        message(_ctx, _ws, frame) {
          if (seat) coedit.heard(seat, frame)
        },
        close() {
          gone = true
          held.off()
          if (seat) void coedit.leave(seat)
        },
      })
    }),
  )

  edition.sockets({ app: target, upgradeWebSocket, holding })
  return injectWebSocket
}

let clientMounted = false

export function resolveClientDir(): string {
  if (process.env.WEB_DIR) return resolve(process.env.WEB_DIR)
  const fromCwd = resolve('web/dist')
  if (existsSync(join(fromCwd, 'index.html'))) return fromCwd
  return DEFAULT_WEB_DIR
}

export function mountClient(target: typeof app = app, opts: { clientDir?: string; serveStaticFiles?: boolean } = {}): string | null {
  const client = opts.clientDir ?? resolveClientDir()
  const indexPath = join(client, 'index.html')
  if (!existsSync(indexPath)) return null
  if (clientMounted) return client
  clientMounted = true

  const page = readFileSync(indexPath, 'utf8')
  const hashes = inlineScripts(page).map((s) => `sha256-${createHash('sha256').update(s).digest('base64')}`)
  const production = process.env.NODE_ENV === 'production' && !env.tryLocalhost
  const guarded = pageHeaders({ scriptHashes: hashes, production })
  const counted = pageHeaders({ scriptHashes: hashes, production, counted: true })
  const asking = pageHeaders({ scriptHashes: hashes, production, turnstile: true })
  const bare = /^\/(api|auth|ws)(\/|$)/
  const onAHost = (h: Record<string, string>): Record<string, string> => {
    const sts = h['strict-transport-security']
    return sts ? { ...h, 'strict-transport-security': sts.replace(/;\s*includeSubDomains/i, '') } : h
  }
  const hostGuarded = onAHost(guarded)

  target.use('*', async (c, next) => {
    await next()
    if (bare.test(c.req.path)) return
    const headers = hostOf(c)
      ? hostGuarded
      : c.res.headers.get('x-tuff-written')
        ? counted
        : c.req.path.startsWith('/f/')
          ? asking
          : guarded
    for (const [k, v] of Object.entries(headers)) c.header(k, v)
  })
  target.use('/assets/*', async (c, next) => {
    await next()
    if (c.res.status === 200) c.header('cache-control', 'public, max-age=31536000, immutable')
  })
  const unhashed = /\.(svg|png|webp|jpe?g|ico|txt|xml|webmanifest)$/
  target.use('/*', async (c, next) => {
    await next()
    if (c.res.status === 200 && unhashed.test(c.req.path) && !c.req.path.startsWith('/api/') && !c.req.path.startsWith('/assets/')) {
      c.header('cache-control', 'public, max-age=300')
    }
  })

  const waysOf = providersMeta
  const ways = waysOf(offeredProviders())
  const withWays = (html: string, said = ways) => html.replace('</head>', () => `${said}</head>`)
  const hostHtml = withWays(page)
  hostPage.html = () => hostHtml
  hostPage.headers = hostGuarded

  edition.site({ app: target, client, withWays })

  if (opts.serveStaticFiles !== false) {
    serveFiles(target, relative(process.cwd(), client), (c) => (hostOf(c) ? hostGuarded : guarded))
  }

  target.notFound(async (c) => {
    if (c.req.path.startsWith('/api/')) return c.json({ error: { code: 'not_found' } }, 404)
    c.header('x-robots-tag', 'noindex')
    for (const [k, v] of Object.entries(guarded)) c.header(k, v)
    let html = withWays(readFileSync(indexPath, 'utf8'), edition.instance ? waysOf(await providersNow()) : ways)
    if (edition.instance) {
      const said: string[] = []
      if (!(await mailOn().catch(() => true))) said.push('<meta name="tuff-mail" content="off" />')
      if (env.setupToken && !(await serverClaimed().catch(() => true))) said.push('<meta name="tuff-setup" content="open" />')
      if (said.length) html = html.replace('</head>', () => `${said.join('')}</head>`)
    }
    if (edition.instance && !(await signUpOpen().catch(() => true))) {
      return c.html(html.replace('</head>', '<meta name="tuff-sign-up" content="closed" /></head>'))
    }
    return c.html(html)
  })

  return client
}

export async function ensureInstanceReady(): Promise<void> {
  const owner = postgres(env.databaseUrlDirect, { max: 1, onnotice: () => {} })
  try {
    await edition.ready(owner)
    await noteVersion(owner, edition, running.version)
  } finally {
    await owner.end()
  }
}

export async function checkRuntimeConfig(): Promise<void> {
  await guardRls(sql, 'app', process.env.NODE_ENV === 'production' && edition.rlsFailClosed)
  if (env.databaseUrlAuth) {
    await guardRls(authSql(), 'app’s sign-in connection', process.env.NODE_ENV === 'production' && edition.rlsFailClosed)
  } else if (process.env.NODE_ENV === 'production' && env.databaseUrlApp !== env.databaseUrl) {
    const msg =
      '\n!!! DATABASE_URL_AUTH is not set, and it cannot be made from DATABASE_URL_APP (that needs the user tracker_app and a password).\n' +
      '!!! Set DATABASE_URL_AUTH to the tracker_auth role (docs/self-hosting.md). Refusing to start.\n'
    console.error(msg)
    throw new Error(msg)
  }

  needSiteUrl({ appUrl: env.appUrl, vendorSite: edition.vendor?.site ?? null, live: process.env.NODE_ENV === 'production' })
  mailFrom()

  if (!webPushConfigured()) {
    if (Boolean(env.vapidPublicKey) !== Boolean(env.vapidPrivateKey)) {
      console.error(
        '[push] Only one of VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY is set, so browser push is off. Set both' +
          (edition.instance ? ', or neither and this server keeps a key of its own.' : '.'),
      )
    } else if (vapidPair() && edition.instance) {
      console.error(
        '[push] Browser push is off: no VAPID_SUBJECT, APP_URL is not https, and no mail sender is set up to give the push services. Set VAPID_SUBJECT=mailto:you@example.com.',
      )
    } else if (vapidPair()) {
      console.error('[push] VAPID_SUBJECT is not set, so browser push is off. Set it to mailto:you@example.com — see .env.example.')
    }
  }
  const line = pushKeyLine('app')
  if (line) console.log(line)
}

let serverlessReady: Promise<void> | null = null

export function markServerReady(): void {
  serverlessReady = Promise.resolve()
}

export function ensureServerlessReady(): Promise<void> {
  if (!serverlessReady) {
    serverlessReady = (async () => {
      await ensureInstanceReady()
      await checkRuntimeConfig()
    })().catch((err) => {
      serverlessReady = null
      throw err
    })
  }
  return serverlessReady
}

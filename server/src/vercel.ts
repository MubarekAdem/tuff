import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { app, ensureServerlessReady, mountClient, registerWebSockets } from './app.js'

// Serve static assets from Vercel's CDN (`.vercel-public`), while `app.notFound`
// renders `web/dist/index.html` with live `<meta>` flags and CSP script hashes.
mountClient(app, { serveStaticFiles: false })

const injectWebSocket = registerWebSockets(app)

const listener = getRequestListener(async (request) => {
  const path = new URL(request.url).pathname
  if (path !== '/health') {
    await ensureServerlessReady()
  }
  return app.fetch(request)
})

const server = createServer((req, res) => {
  void listener(req, res)
})

injectWebSocket(server)

export default server

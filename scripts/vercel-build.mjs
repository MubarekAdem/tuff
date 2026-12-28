import { execSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const serverDist = join(root, 'server', 'dist')
const sharedDist = join(root, 'shared-schema', 'dist')
const webDist = join(root, 'web', 'dist')
const vercelPublic = join(root, '.vercel-public')

// 1. Build all workspace packages (`shared-schema`, `server`, `web`).
execSync('pnpm build', { cwd: root, stdio: 'inherit' })

// 2. Rewrite `@tracker/shared-schema` imports inside `server/dist/**/*.js` to
//    relative paths into `shared-schema/dist/` so Vercel Functions and Node
//    Worker threads run without requiring `--conditions=compiled`.
function toPosixRelative(fromFile, targetFile) {
  let rel = relative(dirname(fromFile), targetFile).replace(/\\/g, '/')
  if (!rel.startsWith('.')) rel = `./${rel}`
  return rel
}

function rewriteDir(dir) {
  let rewritten = 0
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      rewritten += rewriteDir(full)
      continue
    }
    if (!full.endsWith('.js')) continue
    const original = readFileSync(full, 'utf8')
    const schemaEntry = toPosixRelative(full, join(sharedDist, 'index.js'))
    const markdownEntry = toPosixRelative(full, join(sharedDist, 'markdown.js'))
    const next = original
      .replace(/(['"])@tracker\/shared-schema\/markdown\1/g, `$1${markdownEntry}$1`)
      .replace(/(['"])@tracker\/shared-schema\1/g, `$1${schemaEntry}$1`)
    if (next !== original) {
      writeFileSync(full, next, 'utf8')
      rewritten++
    }
  }
  return rewritten
}

const count = rewriteDir(serverDist)
console.log(`[vercel-build] Rewrote @tracker/shared-schema imports in ${count} compiled server file(s)`)

// 3. Copy `web/dist` into `.vercel-public`, excluding `index.html` so Vercel's
//    CDN serves static assets directly while `/` and SPA routes hit `api/index.mjs`
//    to inject live `<meta>` flags (`tuff-mail`, `tuff-setup`, `tuff-sign-up`,
//    OAuth providers) and CSP script hashes.
if (!existsSync(webDist)) {
  throw new Error(`[vercel-build] Missing built web client at ${webDist}`)
}
rmSync(vercelPublic, { recursive: true, force: true })
mkdirSync(vercelPublic, { recursive: true })
for (const entry of readdirSync(webDist)) {
  if (entry === 'index.html') continue
  cpSync(join(webDist, entry), join(vercelPublic, entry), { recursive: true })
}
console.log(`[vercel-build] Prepared CDN assets in ${vercelPublic} (without index.html)`)

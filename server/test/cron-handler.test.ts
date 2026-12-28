import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgres://tracker:tracker@localhost:5455/tracker'
process.env.DATABASE_URL_APP ??= 'postgres://tracker_app:tracker_app@localhost:5455/tracker'
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234'

const { handleCronRequest } = await import('../src/cronHandler.js')

describe('Vercel cron handler auth', () => {
  const prev = process.env.CRON_SECRET

  afterEach(() => {
    if (prev === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = prev
  })

  it('rejects unsupported HTTP methods', async () => {
    const res = await handleCronRequest(new Request('https://example.com/api/cron', { method: 'DELETE' }))
    assert.equal(res.status, 405)
  })

  it('fails closed with 503 when CRON_SECRET is unset', async () => {
    delete process.env.CRON_SECRET
    const res = await handleCronRequest(new Request('https://example.com/api/cron'))
    assert.equal(res.status, 503)
  })

  it('rejects missing or wrong Bearer token with 401', async () => {
    process.env.CRON_SECRET = 'super-secret-cron-token-123456'
    const missing = await handleCronRequest(new Request('https://example.com/api/cron'))
    assert.equal(missing.status, 401)
    const wrong = await handleCronRequest(
      new Request('https://example.com/api/cron', {
        headers: { authorization: 'Bearer wrong-token' },
      }),
    )
    assert.equal(wrong.status, 401)
  })
})

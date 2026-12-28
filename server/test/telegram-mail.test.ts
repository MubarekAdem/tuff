import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgres://tracker:tracker@localhost:5455/tracker'
process.env.DATABASE_URL_APP ??= 'postgres://tracker_app:tracker_app@localhost:5455/tracker'
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234'

const { formatTelegramMail, mailOn, mailSetup, send, splitTelegramText, telegramConfigured } = await import('../src/mail.js')

describe('Telegram mail transport', () => {
  const prevToken = process.env.TELEGRAM_BOT_TOKEN
  const prevChat = process.env.TELEGRAM_CHAT_ID
  const origFetch = globalThis.fetch

  afterEach(() => {
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN
    else process.env.TELEGRAM_BOT_TOKEN = prevToken
    if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID
    else process.env.TELEGRAM_CHAT_ID = prevChat
    globalThis.fetch = origFetch
  })

  it('formats mail cleanly with subject, recipient, sender, and links', () => {
    const out = formatTelegramMail({
      to: 'user@example.com',
      subject: 'Reset your password',
      fromName: 'Ana',
      text: 'Open https://example.com/reset?token=abc',
      html: '<p>ignored</p>',
    })
    assert.match(out, /Reset your password/)
    assert.match(out, /To: user@example\.com/)
    assert.match(out, /From: Ana via Tuff/)
    assert.match(out, /https:\/\/example\.com\/reset\?token=abc/)
  })

  it('splits long messages safely below Telegram 4096-char limit', () => {
    const big = Array.from({ length: 120 }, (_, i) => `Line ${i}: ${'x'.repeat(50)}`).join('\n')
    const chunks = splitTelegramText(big, 1000)
    assert.ok(chunks.length > 1)
    for (const c of chunks) assert.ok(c.length <= 1000)
  })

  it('sends via Telegram Bot API with link previews disabled when configured', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:fake-token'
    process.env.TELEGRAM_CHAT_ID = '111, 222'
    assert.equal(telegramConfigured(), true)
    assert.equal(await mailOn(), true)
    assert.equal((await mailSetup()).source, 'env')

    const calls: Array<{ url: string; body: { chat_id: string; text: string; link_preview_options?: { is_disabled?: boolean } } }> = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const ok = await send({
      to: 'me@gmail.com',
      subject: 'Verify email',
      text: 'Click https://example.com/verify?t=secret',
      html: '<p>Verify</p>',
    })
    assert.equal(ok, true)
    assert.equal(calls.length, 2)
    assert.equal(calls[0]!.url, 'https://api.telegram.org/bot123456:fake-token/sendMessage')
    assert.deepEqual(
      calls.map((c) => c.body.chat_id),
      ['111', '222'],
    )
    assert.equal(calls[0]!.body.link_preview_options?.is_disabled, true)
    assert.match(calls[0]!.body.text, /https:\/\/example\.com\/verify\?t=secret/)
  })

  it('requires both token and chat ID to report telegramConfigured', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:fake-token'
    delete process.env.TELEGRAM_CHAT_ID
    assert.equal(telegramConfigured(), false)
  })
})

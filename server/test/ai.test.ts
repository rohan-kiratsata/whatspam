import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { AiError, parseAiResponse, type LlmTransport } from '../src/ai/gemini.js'
import { redact } from '../src/ai/redact.js'
import { AiService } from '../src/ai/service.js'
import { msg, setup } from './helpers.js'

describe('redaction', () => {
  it('removes phone numbers, accounts, OTPs, emails and URL paths', () => {
    const out = redact('Call +91 98765 43210 or 9876543210. A/c XX1234 debited. OTP 482910. Mail me@x.com. UPI asha@okhdfc. https://shop.in/p?id=abc123')
    expect(out).not.toMatch(/98765|9876543210|1234|482910|me@x\.com|asha@okhdfc|abc123/)
    expect(out).toContain('https://shop.in/…')
  })
})

describe('response validation', () => {
  const ids = new Set(['m0', 'm1'])
  it('accepts valid items and drops malformed ones', () => {
    const out = parseAiResponse(JSON.stringify({ results: [
      { messageId: 'm0', category: 'PROMOTIONAL', confidence: 0.98, brand: 'GIVA', reason: 'ad', recommendedAction: 'ARCHIVE' },
      { messageId: 'm1', category: 'NONSENSE', confidence: 0.9, reason: 'x', recommendedAction: 'ARCHIVE' },
      { messageId: 'zz', category: 'SPAM', confidence: 0.9, reason: 'x', recommendedAction: 'ARCHIVE' },
    ] }), ids)
    expect(out.size).toBe(1)
    expect(out.get('m0')).toMatchObject({ category: 'PROMOTIONAL', brand: 'GIVA' })
  })
  it('rejects invalid JSON', () => expect(() => parseAiResponse('not json', ids)).toThrow(AiError))
  it('rejects out-of-range confidence', () => {
    const out = parseAiResponse(JSON.stringify({ results: [{ messageId: 'm0', category: 'SPAM', confidence: 7, reason: '', recommendedAction: 'ARCHIVE' }] }), ids)
    expect(out.size).toBe(0)
  })
})

function mockTransport(reply: (user: string) => string | Error) {
  const calls: string[] = []
  const t: LlmTransport = {
    async generate(_model, _sys, user) {
      calls.push(user)
      const r = reply(user)
      if (r instanceof Error) throw r
      return { text: r, inputTokens: 100, outputTokens: 20 }
    },
    async checkModel() {},
  }
  return { t, calls }
}

function aiSetup(reply: (user: string) => string | Error) {
  const s = setup()
  const cfg = loadConfig({ GEMINI_API_KEY: 'test-key-0123456789abcdef', AI_BATCH_SIZE: '20' } as NodeJS.ProcessEnv)
  const mock = mockTransport(reply)
  const ai = new AiService(s.db, s.settings, cfg, s.engine, () => mock.t, 1)
  s.engine.hooks.aiActive = () => ai.effective().active
  s.settings.update({ ai: { enabled: true, consent: true, model: '', apiKey: '' } })
  return { ...s, ai, mock }
}

const allPromo = (user: string) => {
  const items = JSON.parse(user.slice(user.indexOf('['))) as { messageId: string }[]
  return JSON.stringify({ results: items.map((i) => ({ messageId: i.messageId, category: 'PROMOTIONAL', confidence: 0.99, brand: '', reason: 'ad', recommendedAction: 'ARCHIVE' })) })
}

describe('AI service', () => {
  it('requires explicit consent', () => {
    const s = setup()
    const ai = new AiService(s.db, s.settings, loadConfig({ GEMINI_API_KEY: 'k'.repeat(30) } as NodeJS.ProcessEnv), s.engine)
    s.settings.update({ ai: { enabled: true, consent: false, model: '', apiKey: '' } })
    expect(ai.effective().active).toBe(false)
  })

  it('batches, dedupes identical texts, caches, tracks usage and redacts', async () => {
    const t = aiSetup(allPromo)
    t.settings.update({ mode: 'archive' })
    const text = 'Hi! Exclusive collection for you, call 9876543210'
    t.engine.ingestMessages([msg('911000000001@s.whatsapp.net', text), msg('911000000002@s.whatsapp.net', text), msg('911000000003@s.whatsapp.net', 'Hello')], true)
    await t.ai.runOnce()
    expect(t.mock.calls).toHaveLength(1)
    expect(t.mock.calls[0]).not.toContain('9876543210')
    const items = JSON.parse(t.mock.calls[0].slice(t.mock.calls[0].indexOf('[')))
    expect(items).toHaveLength(2) // deduplicated
    expect(t.ai.stats()).toMatchObject({ requests: 1, inputTokens: 100, outputTokens: 20, messagesClassified: 3 })
    expect(t.ai.stats().costUsd).toBeGreaterThan(0)
    // AI-confirmed promotions now trigger automation through the local engine
    expect(t.pendingActions().length).toBe(3)

    // same text again → served from cache, no API call
    t.engine.ingestMessages([msg('911000000004@s.whatsapp.net', text)], true)
    await t.ai.runOnce()
    expect(t.mock.calls).toHaveLength(1)
    expect(t.ai.stats().cacheHits).toBe(1)
  })

  it('never sends locally-important or protected messages', async () => {
    const t = aiSetup(allPromo)
    t.engine.ingestContacts([{ id: '912000000000@s.whatsapp.net', name: 'Dad' }], false)
    t.engine.ingestMessages([msg('912000000000@s.whatsapp.net', 'hello'), msg('912000000000@s.whatsapp.net', 'how are you')], true)
    t.engine.ingestMessages([msg('913000000000@s.whatsapp.net', 'Your OTP is 123456')], true)
    await t.ai.runOnce()
    expect(t.mock.calls).toHaveLength(0)
  })

  it('AI cannot override local important protection', async () => {
    const t = aiSetup(allPromo)
    t.settings.update({ mode: 'archive' })
    const jid = '914000000000@s.whatsapp.net'
    t.engine.ingestMessages([msg(jid, 'Your EMI of Rs 2000 is due tomorrow', { ts: Date.now() - 5000 })], false)
    t.engine.ingestMessages([msg(jid, 'hey there')], true)
    await t.ai.runOnce()
    expect(t.store.getChat(jid)?.category).toBe('important')
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('preserves conversations when the API fails (bounded retries)', async () => {
    const t = aiSetup(() => new AiError('quota exceeded', true, 429))
    t.settings.update({ mode: 'archive' })
    const jid = '915000000000@s.whatsapp.net'
    t.engine.ingestMessages([msg(jid, 'Black Friday sale! Flat 50% off. Shop now')], true)
    await t.ai.runOnce()
    expect(t.mock.calls).toHaveLength(3)
    expect(t.pendingActions()).toHaveLength(0)
    expect(t.store.getChat(jid)?.auto_eligible).toBe(0)
    expect(t.ai.stats().errors).toBe(3)
  })

  it('preserves conversations on invalid JSON', async () => {
    const t = aiSetup(() => '{"oops":')
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg('916000000000@s.whatsapp.net', 'Black Friday sale! Flat 50% off. Shop now')], true)
    await t.ai.runOnce()
    expect(t.pendingActions()).toHaveLength(0)
  })
})

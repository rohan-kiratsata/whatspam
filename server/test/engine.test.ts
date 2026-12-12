import { beforeEach, describe, expect, it } from 'vitest'
import { msg, setup } from './helpers.js'

const SPAM = '911234500001@s.whatsapp.net'
const PROMO = 'Black Friday sale! Flat 50% off on all jewellery. Shop now'

describe('ingestion', () => {
  it('processes duplicate messages only once', () => {
    const t = setup()
    t.settings.update({ mode: 'archive' })
    const m = msg(SPAM, PROMO)
    expect(t.engine.ingestMessages([m], true)).toBe(1)
    expect(t.engine.ingestMessages([m], true)).toBe(0)
    expect(t.engine.ingestMessages([{ ...m }, { ...m }], true)).toBe(0)
    expect(t.pendingActions()).toHaveLength(1)
    expect(t.queue.enqueue(t.store.resolve([SPAM])!, 'archive', 'auto', 'x').status).toBe('duplicate')
  })

  it('maps LID and phone-number identities to one chat', () => {
    const t = setup()
    t.engine.ingestChats([{ id: '555000111@lid', pnJid: '919900000002@s.whatsapp.net', name: 'Shop' }])
    t.engine.ingestMessages([msg('919900000002@s.whatsapp.net', 'hello')], false)
    t.engine.ingestMessages([msg('555000111@lid', 'hello again', { remoteJidAlt: '919900000002@s.whatsapp.net' })], false)
    const n = (t.db.prepare('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n
    expect(n).toBe(1)
    expect(t.store.getChat('555000111@lid')?.msg_count).toBe(2)
  })

  it('outgoing messages mark the chat as replied (personal)', () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO), msg(SPAM, 'ok thanks', { fromMe: true })], false)
    expect(t.store.getChat(SPAM)).toMatchObject({ category: 'personal', is_protected: 1 })
  })

  it('saved contacts from live contact sync are protected', () => {
    const t = setup()
    t.engine.ingestContacts([{ id: SPAM, name: 'Mom' }], false)
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    expect(t.store.getChat(SPAM)).toMatchObject({ category: 'personal', is_protected: 1 })
  })

  it('verified business name equal to contact name is not treated as a saved contact', () => {
    const t = setup()
    t.engine.ingestContacts([{ id: SPAM, name: 'GIVA' }], true)
    t.engine.ingestMessages([msg(SPAM, PROMO, { bizName: 'GIVA' })], false)
    expect(t.store.getChat(SPAM)?.category).toBe('promotional')
  })
})

describe('automatic cleanup rules', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('Off mode classifies without modifying chats', () => {
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.store.getChat(SPAM)?.category).toBe('promotional')
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('Auto Archive queues an archive for a new live promotional message', () => {
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.pendingActions()).toMatchObject([{ action: 'archive', source: 'auto' }])
  })

  it('history sync never triggers automation', () => {
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('messages older than automation enablement never trigger it', () => {
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, PROMO, { ts: Date.now() - 3600_000 })], true)
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('emergency pause stops automation', () => {
    t.settings.update({ mode: 'archive', paused: true })
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('does not touch protected chats', () => {
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg('120363000000@g.us', PROMO, { participant: '911@s.whatsapp.net' })], true)
    t.engine.ingestContacts([{ id: '919999999999@s.whatsapp.net', name: 'Friend' }], false)
    t.engine.ingestMessages([msg('919999999999@s.whatsapp.net', PROMO)], true)
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('never removes conversations containing important messages', () => {
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, 'Your credit card payment is overdue. Pay now', { ts: Date.now() - 1000 })], false)
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.store.getChat(SPAM)?.category).toBe('important')
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('preserves uncertain conversations', () => {
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, 'Hi, is this Asha?')], true)
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('Auto Delete requires explicit opt-in', () => {
    expect(() => t.settings.update({ mode: 'delete' })).toThrow(/opt-in/)
    t.settings.update({ deleteOptIn: true, mode: 'delete' })
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.pendingActions()).toMatchObject([{ action: 'delete' }])
  })

  it('re-evaluates when a new message arrives', () => {
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, 'Hello')], true)
    expect(t.pendingActions()).toHaveLength(0)
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.pendingActions()).toHaveLength(1)
  })

  it('with AI active, waits for classification before acting', () => {
    t.setAi(true)
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.pendingActions()).toHaveLength(0)
    const m = t.db.prepare('SELECT * FROM messages').get() as { chat_jid: string; id: string; ai_status: string; ts: number }
    expect(m.ai_status).toBe('pending')
  })
})

describe('scan', () => {
  it('proposes cleanup without modifying anything', () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO), msg('912222222222@s.whatsapp.net', 'Your OTP is 123456')], false)
    const s = t.engine.scan({ queueAi: false })
    expect(s.proposals).toBe(1)
    expect(s.important).toBe(1)
    expect(t.pendingActions()).toHaveLength(0)
  })

  it('applies new custom promo keywords on rescan', () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, 'Hello from Zorbo store')], false)
    expect(t.store.getChat(SPAM)?.category).toBe('unknown')
    t.settings.update({ promoKeywords: ['zorbo'] })
    t.engine.scan({ queueAi: false })
    expect(t.store.getChat(SPAM)?.category).toBe('promotional')
  })
})

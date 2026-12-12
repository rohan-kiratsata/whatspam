import { describe, expect, it } from 'vitest'
import { MAX_ATTEMPTS } from '../src/queue.js'
import { msg, setup } from './helpers.js'

const SPAM = '911234500009@s.whatsapp.net'
const PROMO = 'Black Friday sale! Flat 50% off on all jewellery. Shop now'

const status = (t: ReturnType<typeof setup>, id: number) =>
  t.db.prepare('SELECT status, attempts, error FROM actions WHERE id = ?').get(id) as { status: string; attempts: number; error: string | null }

describe('action queue (mocked WhatsApp)', () => {
  it('archives with a validated last-message anchor and updates state', async () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO, { id: 'ABC', ts: 1_700_000_000_000 })], false)
    const r = t.queue.enqueue(SPAM, 'archive', 'manual', 'test')
    await t.queue.tick()
    expect(t.wa.calls).toEqual([{ op: 'archive', jid: SPAM, arg: { key: { remoteJid: SPAM, id: 'ABC', fromMe: false }, messageTimestamp: 1_700_000_000 } }])
    expect(status(t, r.id!).status).toBe('done')
    expect(t.store.getChat(SPAM)).toMatchObject({ archived: 1, archived_by_app: 1 })
  })

  it('does nothing while WhatsApp is disconnected', async () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    t.wa.ready = false
    const r = t.queue.enqueue(SPAM, 'archive', 'manual', 'test')
    await t.queue.tick()
    expect(t.wa.calls).toHaveLength(0)
    expect(status(t, r.id!).status).toBe('pending')
  })

  it('fails permanently when required metadata is missing', async () => {
    const t = setup()
    t.engine.ingestChats([{ id: SPAM, name: 'No messages' }])
    const r = t.queue.enqueue(SPAM, 'archive', 'manual', 'test')
    await t.queue.tick()
    expect(t.wa.calls).toHaveLength(0)
    expect(status(t, r.id!)).toMatchObject({ status: 'failed' })
  })

  it('refuses when the latest message is not synced', async () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO, { ts: 1_000_000 })], false)
    t.engine.ingestChats([{ id: SPAM, conversationTs: 9_000_000 }])
    const r = t.queue.enqueue(SPAM, 'archive', 'manual', 'test')
    await t.queue.tick()
    expect(status(t, r.id!).status).toBe('failed')
    expect(status(t, r.id!).error).toMatch(/not synced/)
  })

  it('bounds retries on transient errors', async () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    t.wa.fail = new Error('socket hiccup')
    const r = t.queue.enqueue(SPAM, 'archive', 'manual', 'test')
    for (let i = 0; i < 10; i++) {
      t.db.prepare('UPDATE actions SET next_attempt_at = 0').run()
      await t.queue.tick()
    }
    expect(t.wa.calls).toHaveLength(MAX_ATTEMPTS)
    expect(status(t, r.id!)).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS })
  })

  it('deduplicates identical pending operations', () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    expect(t.queue.enqueue(SPAM, 'archive', 'manual', 'a').status).toBe('queued')
    expect(t.queue.enqueue(SPAM, 'archive', 'scan', 'b').status).toBe('duplicate')
  })

  it('skips archive for already archived chats', () => {
    const t = setup()
    t.engine.ingestChats([{ id: SPAM, archived: true }])
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    expect(t.queue.enqueue(SPAM, 'archive', 'manual', 'a')).toMatchObject({ status: 'skipped', reason: 'Already archived' })
  })

  it('requires opt-in for deletion and never deletes important chats', async () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    expect(t.queue.enqueue(SPAM, 'delete', 'manual', 'x').status).toBe('skipped')
    t.settings.update({ deleteOptIn: true })
    const bank = '915555555555@s.whatsapp.net'
    t.engine.ingestMessages([msg(bank, 'Rs 500 debited from A/c XX1234')], false)
    expect(t.queue.enqueue(bank, 'delete', 'manual', 'x').status).toBe('skipped')
    expect(t.queue.enqueue(SPAM, 'delete', 'manual', 'x').status).toBe('queued')
    await t.queue.tick()
    expect(t.wa.calls.map((c) => c.op)).toEqual(['delete'])
    expect(t.store.getChat(SPAM)?.deleted).toBe(1)
  })

  it('re-validates automatic actions: a chat that became important is skipped', async () => {
    const t = setup()
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    expect(t.pendingActions()).toHaveLength(1)
    t.engine.ingestMessages([msg(SPAM, 'Your order #A1 has been shipped')], false)
    await t.queue.tick()
    expect(t.wa.calls).toHaveLength(0)
    const row = t.db.prepare('SELECT status, error FROM actions').get() as { status: string; error: string }
    expect(row.status).toBe('skipped')
  })

  it('pause holds automatic actions but not manual ones', async () => {
    const t = setup()
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(SPAM, PROMO)], true)
    t.settings.update({ paused: true })
    await t.queue.tick()
    expect(t.wa.calls).toHaveLength(0)
    const other = '917777777777@s.whatsapp.net'
    t.engine.ingestMessages([msg(other, PROMO)], false)
    t.queue.enqueue(other, 'archive', 'manual', 'x')
    await t.queue.tick()
    expect(t.wa.calls.map((c) => c.jid)).toEqual([other])
  })

  it('mutes archived promotional chats when enabled, and restore unarchives + unmutes', async () => {
    const t = setup()
    t.settings.update({ muteArchived: true })
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    t.queue.enqueue(SPAM, 'archive', 'scan', 'x')
    await t.queue.tick()
    await t.queue.tick()
    expect(t.wa.calls.map((c) => c.op)).toEqual(['archive', 'mute'])
    t.queue.enqueue(SPAM, 'unarchive', 'manual', 'restore')
    await t.queue.tick()
    await t.queue.tick()
    expect(t.wa.calls.map((c) => c.op)).toEqual(['archive', 'mute', 'unarchive', 'unmute'])
    expect(t.store.getChat(SPAM)).toMatchObject({ archived: 0, muted_by_app: 0 })
  })

  it('recovers interrupted operations after restart', () => {
    const t = setup()
    t.engine.ingestMessages([msg(SPAM, PROMO)], false)
    const r = t.queue.enqueue(SPAM, 'archive', 'manual', 'x')
    t.db.prepare(`UPDATE actions SET status = 'running'`).run()
    // eslint-disable-next-line no-new
    new (t.queue.constructor as new (...a: unknown[]) => unknown)(t.store, t.settings, t.engine, t.wa)
    expect(status(t, r.id!).status).toBe('pending')
  })
})

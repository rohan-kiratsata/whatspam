import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { proto } from 'baileys'
import Database from 'better-sqlite3'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { AiService } from '../src/ai/service.js'
import { createApi, type ApiDeps } from '../src/api.js'
import { DashboardAuth } from '../src/auth.js'
import { loadConfig } from '../src/config.js'
import { openDb } from '../src/db.js'
import { fetchBusinessNames, parseBusinessNode } from '../src/whatsapp/businessNames.js'
import { extractContent } from '../src/whatsapp/text.js'
import { msg, setup } from './helpers.js'

const LID = '86132163350754@lid'
const PN = '919812345678@s.whatsapp.net'
const PROMO = 'Black Friday sale! Flat 50% off on all jewellery. Shop now'

describe('names for LID chats', () => {
  it('applies a LID mapping that arrives before the chat exists', () => {
    const t = setup()
    t.engine.linkIdentities([{ lid: LID, pn: PN }])
    t.engine.ingestMessages([msg(LID, 'hello')], false)
    expect(t.store.label(t.store.getChat(LID)!)).toBe('+919812345678')
  })

  it('a contact saved under the phone number protects the LID chat', () => {
    const t = setup()
    t.engine.ingestContacts([{ id: PN, name: 'Asha' }], false)
    t.engine.ingestMessages([msg(LID, PROMO)], false)
    expect(t.store.getChat(LID)?.category).toBe('promotional')
    t.engine.linkIdentities([{ lid: LID, pn: PN }])
    expect(t.store.getChat(LID)).toMatchObject({ category: 'personal', is_protected: 1 })
    expect(t.store.label(t.store.getChat(LID)!)).toBe('Asha')
  })

  it('merges two rows of one conversation without losing protection', () => {
    const t = setup()
    t.engine.ingestMessages([msg(PN, 'Your EMI of Rs 2000 is due tomorrow')], false)
    t.engine.ingestChats([{ id: LID, conversationTs: Date.now() }])
    t.engine.ingestMessages([msg(LID, PROMO)], false)
    t.engine.linkIdentities([{ lid: LID, pn: PN }])
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 1 })
    expect(t.store.getChat(LID)).toMatchObject({ category: 'important', msg_count: 2 })
  })

  it('reads verified business names from the lookup response and feeds name rules', async () => {
    const details = proto.VerifiedNameCertificate.Details.encode({ verifiedName: 'GIVA' }).finish()
    const content = proto.VerifiedNameCertificate.encode({ details }).finish()
    const node = { tag: 'business', attrs: {}, content: [{ tag: 'verified_name', attrs: {}, content }] }
    expect(parseBusinessNode(node)).toBe('GIVA')
    expect(parseBusinessNode({ tag: 'business', attrs: {} })).toBeNull()

    const sock = { executeUSyncQuery: async (q: { protocols: { parser: (n: never) => unknown }[] }) => ({ list: [{ id: PN, business: q.protocols[0].parser(node as never) }], sideList: [] }) }
    const t = setup()
    t.db.prepare(`INSERT INTO rules(kind, pattern, action, created_at) VALUES('name', 'giva', 'archive', 0)`).run()
    t.engine.linkIdentities([{ lid: LID, pn: PN }])
    t.engine.ingestMessages([msg(LID, 'See what is new')], false)
    expect(t.store.chatsNeedingNames(10, Date.now())).toEqual([{ jid: LID, lookup: PN }])
    t.engine.applyBusinessNames([LID], await fetchBusinessNames(sock as never, [PN]))
    expect(t.store.label(t.store.getChat(LID)!)).toBe('GIVA')
    expect(t.store.getChat(LID)?.category).toBe('promotional')
    expect(t.store.chatsNeedingNames(10, Date.now() - 1000)).toEqual([])
  })
})

describe('business message formats', () => {
  it.each([
    ['hydratedFourRowTemplate', { templateMessage: { hydratedFourRowTemplate: { hydratedContentText: PROMO } } }],
    ['interactiveMessageTemplate', { templateMessage: { interactiveMessageTemplate: { body: { text: PROMO } } } }],
    ['carousel', { interactiveMessage: { carouselMessage: { cards: [{ body: { text: PROMO } }] } } }],
    ['hydratedHsm', { highlyStructuredMessage: { hydratedHsm: { hydratedTemplate: { hydratedContentText: PROMO } } } }],
    ['with key distribution', { senderKeyDistributionMessage: { groupId: 'x' }, conversation: PROMO }],
  ])('%s', (_n, message) => {
    const decoded = proto.Message.decode(proto.Message.encode(message as proto.IMessage).finish())
    expect(extractContent({ message: decoded })).toMatchObject({ text: PROMO, meaningful: true })
  })

  it('ignores quoted text, link previews and reactions', () => {
    const r = extractContent({ message: { extendedTextMessage: { text: 'look', title: '50% off', contextInfo: { quotedMessage: { conversation: 'quoted' } } } } })
    expect(r.text).toBe('look')
    expect(extractContent({ message: { reactionMessage: { text: '👍' } } }).meaningful).toBe(false)
  })

  it('fills in text when an unreadable message is synced again, without triggering automation', () => {
    const t = setup()
    t.settings.update({ mode: 'archive' })
    const m = msg(LID, null)
    t.engine.ingestMessages([m], false)
    expect(t.store.getChat(LID)?.category).toBe('unknown')
    expect(t.engine.ingestMessages([{ ...m, text: PROMO }], true)).toBe(0)
    expect(t.store.getChat(LID)?.category).toBe('promotional')
    expect(t.pendingActions()).toHaveLength(0)
  })
})

describe('marketing flag and unreadable messages', () => {
  it('proposes but never auto-cleans, and refuses to delete what it could not read', () => {
    const t = setup()
    t.settings.update({ deleteOptIn: true, mode: 'delete' })
    t.engine.ingestChats([{ id: LID, marketingThread: true }])
    t.engine.ingestMessages([msg(LID, null, { msgType: 'templateMessage' })], true)
    expect(t.store.getChat(LID)).toMatchObject({ category: 'promotional', auto_eligible: 0 })
    expect(t.pendingActions()).toHaveLength(0)
    expect(t.engine.summary().proposals).toBe(1)
    expect(t.queue.enqueue(LID, 'delete', 'manual', 'x')).toMatchObject({ status: 'skipped' })
  })

  it('a hidden message blocks automatic cleanup', () => {
    const t = setup()
    t.settings.update({ mode: 'archive' })
    t.engine.ingestMessages([msg(LID, null, { msgType: 'placeholderMessage' }), msg(LID, PROMO)], true)
    expect(t.pendingActions()).toHaveLength(0)
  })
})

it('anchors archive on the newest message even when it is a system message', async () => {
  const t = setup()
  t.engine.ingestMessages([msg(LID, PROMO, { ts: 1_000_000 }), msg(LID, null, { id: 'SYS', ts: 9_000_000, meaningful: false })], false)
  t.engine.ingestChats([{ id: LID, conversationTs: 9_000_000 }])
  t.queue.enqueue(LID, 'archive', 'manual', 'x')
  await t.queue.tick()
  expect(t.wa.calls[0]).toMatchObject({ op: 'archive', arg: { key: { id: 'SYS' } } })
})

it('upgrades a database created by the first release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatspam-'))
  const file = path.join(dir, 'x.db')
  openDb(file).close()
  const old = new Database(file)
  old.exec('ALTER TABLE messages DROP COLUMN msg_type; ALTER TABLE chats DROP COLUMN anchor_id; DROP TABLE lid_map')
  old.close()
  const db = openDb(file)
  expect(() => db.prepare('SELECT msg_type FROM messages').all()).not.toThrow()
  expect(() => db.prepare('SELECT anchor_id FROM chats').all()).not.toThrow()
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('Gemini key entry', () => {
  let close: () => void = () => {}
  afterEach(() => close())

  async function server() {
    const t = setup()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatspam-'))
    const transport = { checkModel: async () => {}, generate: async () => ({ text: '', inputTokens: 0, outputTokens: 0 }) }
    const ai = new AiService(t.db, t.settings, loadConfig({} as NodeJS.ProcessEnv), t.engine, () => transport)
    const app = express().use('/api', createApi({ ...t, ai, auth: new DashboardAuth('unit-test-only', dir), aiAllowed: true } as unknown as ApiDeps))
    const srv = app.listen(0, '127.0.0.1')
    await new Promise((r) => srv.once('listening', r))
    close = () => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }) }
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api`
    const json = { 'Content-Type': 'application/json' }
    const login = await fetch(`${base}/login`, { method: 'POST', headers: json, body: '{"password":"unit-test-only"}' })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    return { t, put: (apiKey: string) => fetch(`${base}/ai`, { method: 'PUT', headers: { ...json, cookie }, body: JSON.stringify({ apiKey }) }) }
  }

  it.each([
    ['classic', `AIza${'x'.repeat(35)}`],
    ['new dotted format', `AQ.Ab8${'x_-'.repeat(20)}`],
  ])('accepts the %s format and never returns the key', async (_n, key) => {
    const { t, put } = await server()
    const res = await put(` ${key}\n`)
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain(key)
    expect(t.settings.get().ai.apiKey).toBe(key)
  })

  it('rejects text with spaces', async () => {
    const { put } = await server()
    expect((await put('this is clearly not a key')).status).toBe(400)
  })
})

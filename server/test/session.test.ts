import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { useSqliteAuthState } from 'baileys'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { openDb } from '../src/db.js'
import { runMaintenance } from '../src/maintenance.js'
import { SettingsStore } from '../src/settings.js'
import { WhatsAppManager } from '../src/whatsapp/manager.js'
import { msg, setup } from './helpers.js'

describe('session persistence', () => {
  it('paired credentials survive a restart, so no QR rescan is needed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatspam-'))
    const cfg = loadConfig({ DATA_DIR: dir } as NodeJS.ProcessEnv)
    fs.mkdirSync(path.dirname(cfg.authDbPath), { recursive: true })

    const t = setup()
    const fresh = new WhatsAppManager(cfg, t.engine)
    expect(await fresh.hasSession()).toBe(false)

    // Simulate a completed pairing
    const a = await useSqliteAuthState({ dbPath: cfg.authDbPath })
    a.state.creds.me = { id: '919800000000:5@s.whatsapp.net', name: 'Test' }
    await a.saveCreds()
    a.close()

    // "Restart": a new manager instance reading the same volume
    const restarted = new WhatsAppManager(cfg, t.engine)
    expect(await restarted.hasSession()).toBe(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('app settings persist across restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatspam-'))
    const file = path.join(dir, 'x.db')
    const db1 = openDb(file)
    new SettingsStore(db1).update({ mode: 'archive', muteArchived: true })
    db1.close()
    const s = new SettingsStore(openDb(file)).get()
    expect(s).toMatchObject({ mode: 'archive', muteArchived: true })
    expect(s.automationEnabledAt).toBeGreaterThan(0)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('data retention', () => {
  it('wipes message text after the retention window but keeps classification and important rows', () => {
    const t = setup()
    const jid = '919100000000@s.whatsapp.net'
    t.engine.ingestMessages([msg(jid, 'Your EMI of Rs 100 is due', { ts: 1000 })], false)
    for (let i = 0; i < 5; i++) t.engine.ingestMessages([msg(jid, `Sale ${i}! Flat 50% off. Shop now`, { ts: 2000 + i })], false)
    const later = Date.now() + 31 * 24 * 3600 * 1000
    const r = runMaintenance(t.db, { retentionDays: 30, maxMessagesPerChat: 2 }, later)
    expect(r.wiped).toBe(6)
    const rows = t.db.prepare('SELECT text, category FROM messages').all() as { text: string | null; category: string }[]
    expect(rows.every((x) => x.text === null)).toBe(true)
    expect(rows.filter((x) => x.category === 'important')).toHaveLength(1)
    expect(rows).toHaveLength(3)
    t.engine.evaluateChat(t.store.resolve([jid])!)
    expect(t.store.getChat(jid)?.category).toBe('important')
  })
})

import { openDb } from '../src/db.js'
import { Engine } from '../src/engine.js'
import { ActionQueue, type LastMessageRef, type WaOps } from '../src/queue.js'
import { SettingsStore } from '../src/settings.js'
import { Store, type IncomingMessage } from '../src/store.js'

export class MockWa implements WaOps {
  ready = true
  calls: { op: string; jid: string; arg?: unknown }[] = []
  fail: Error | null = null
  isReady() {
    return this.ready
  }
  async archive(jid: string, archive: boolean, last: LastMessageRef) {
    this.calls.push({ op: archive ? 'archive' : 'unarchive', jid, arg: last })
    if (this.fail) throw this.fail
  }
  async mute(jid: string, until: number | null) {
    this.calls.push({ op: until ? 'mute' : 'unmute', jid, arg: until })
    if (this.fail) throw this.fail
  }
  async deleteChat(jid: string, last: LastMessageRef) {
    this.calls.push({ op: 'delete', jid, arg: last })
    if (this.fail) throw this.fail
  }
}

export function setup() {
  const db = openDb(':memory:')
  const settings = new SettingsStore(db)
  const store = new Store(db)
  const engine = new Engine(store, settings)
  const wa = new MockWa()
  const queue = new ActionQueue(store, settings, engine, wa, 10)
  let aiActive = false
  engine.hooks = {
    enqueue: (jid, action, source, reason) => void queue.enqueue(jid, action, source, reason),
    aiActive: () => aiActive,
    aiThreshold: () => 0.95,
    pokeAi: () => {},
  }
  return {
    db, settings, store, engine, wa, queue,
    setAi(v: boolean) { aiActive = v },
    pendingActions: () => db.prepare(`SELECT * FROM actions WHERE status = 'pending'`).all() as { chat_jid: string; action: string; source: string }[],
  }
}

let n = 0
export function msg(remoteJid: string, text: string | null, over: Partial<IncomingMessage> = {}): IncomingMessage {
  n++
  return { remoteJid, id: `MSG${n}`, fromMe: false, ts: Date.now(), text, meaningful: true, ...over }
}

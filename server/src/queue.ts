import crypto from 'node:crypto'
import type { ActionType } from './automation.js'
import type { ActionSource, Engine } from './engine.js'
import { logger } from './logger.js'
import type { SettingsStore } from './settings.js'
import type { ChatRow, MessageKeyRow, Store } from './store.js'

/** The minimal key + timestamp WhatsApp needs to anchor an app-state patch to a chat. */
export interface LastMessageRef {
  key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }
  messageTimestamp: number
}

/** WhatsApp operations used by the queue. Mocked in tests. Never sends messages. */
export interface WaOps {
  isReady(): boolean
  archive(waJid: string, archive: boolean, last: LastMessageRef): Promise<void>
  mute(waJid: string, until: number | null): Promise<void>
  deleteChat(waJid: string, last: LastMessageRef): Promise<void>
}

export interface ActionRow {
  id: number
  chat_jid: string
  chat_name: string | null
  action: ActionType
  source: ActionSource
  reason: string | null
  batch_id: string | null
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  attempts: number
  next_attempt_at: number
  error: string | null
  created_at: number
  updated_at: number
}

export interface EnqueueResult {
  id?: number
  status: 'queued' | 'duplicate' | 'skipped'
  reason?: string
}

export const MAX_ATTEMPTS = 3
const OP_TIMEOUT_MS = 30_000

class PermanentError extends Error {}

/** Validate and build the last-message reference required by archive/delete patches. */
export function buildLastMessage(chat: ChatRow, last: MessageKeyRow | undefined): LastMessageRef {
  if (!last) throw new PermanentError('No synced messages for this chat; cannot anchor the operation safely')
  if (!last.id || !last.remote_jid) throw new PermanentError('Latest message has an incomplete key')
  if (!last.ts || last.ts <= 0) throw new PermanentError('Latest message has no timestamp')
  if (chat.is_group && !last.from_me && !last.participant) throw new PermanentError('Group message is missing its participant')
  // If WhatsApp reports a newer message than we have, the patch would reference the wrong range.
  if (chat.conversation_ts && last.ts + 5_000 < chat.conversation_ts) {
    throw new PermanentError('Latest message in this chat is not synced yet; try again after sync')
  }
  return {
    key: { remoteJid: last.remote_jid, id: last.id, fromMe: !!last.from_me, ...(last.participant ? { participant: last.participant } : {}) },
    messageTimestamp: Math.floor(last.ts / 1000),
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000}s`)), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

export class ActionQueue {
  private timer: NodeJS.Timeout | null = null
  private busy = false

  constructor(
    private store: Store,
    private settings: SettingsStore,
    private engine: Engine,
    private ops: WaOps,
    private intervalMs = 1500,
  ) {
    // Anything interrupted by a crash/restart goes back to pending (attempt already counted).
    this.store.db.prepare(`UPDATE actions SET status = 'pending', updated_at = ? WHERE status = 'running'`).run(Date.now())
  }

  start() {
    if (!this.timer) this.timer = setInterval(() => void this.tick(), this.intervalMs)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  newBatchId() {
    return crypto.randomUUID()
  }

  private record(jid: string, name: string | null, action: ActionType, source: ActionSource, reason: string, status: ActionRow['status'], batchId?: string, error?: string): number {
    const now = Date.now()
    const r = this.store.db
      .prepare(`INSERT INTO actions(chat_jid, chat_name, action, source, reason, batch_id, status, error, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(jid, name, action, source, reason, batchId ?? null, status, error ?? null, now, now)
    return Number(r.lastInsertRowid) && r.changes ? Number(r.lastInsertRowid) : 0
  }

  /** Check whether an action may run against the chat's current state. Returns a skip reason or null. */
  private precheck(chat: ChatRow | undefined, action: ActionType, source: ActionSource): string | null {
    if (!chat) return 'Chat not found'
    if (chat.deleted) return 'Chat already deleted'
    const s = this.settings.get()
    switch (action) {
      case 'archive':
        return chat.archived ? 'Already archived' : null
      case 'unarchive':
        return chat.archived ? null : 'Not archived'
      case 'mute':
        return chat.muted_until && (chat.muted_until < 0 || chat.muted_until > Date.now()) ? 'Already muted' : null
      case 'unmute':
        return chat.muted_until ? null : 'Not muted'
      case 'delete':
        if (!s.deleteOptIn) return 'Permanent deletion is not enabled in settings'
        if (chat.is_protected) return `Protected: ${chat.reason ?? 'protected chat'}`
        if (chat.category === 'important') return 'Contains important messages'
        if (this.store.unreadableCount(chat.jid)) return 'Some messages could not be read, so important content cannot be ruled out. Archive instead.'
        if (source === 'auto' && (!chat.auto_eligible || chat.category !== 'promotional')) return 'Not confirmed promotional'
        return null
    }
  }

  enqueue(jid: string, action: ActionType, source: ActionSource, reason: string, batchId?: string): EnqueueResult {
    const chat = this.store.getChat(jid)
    const name = chat ? this.store.label(chat) : null
    const skip = this.precheck(chat, action, source)
    if (skip) {
      // Automatic evaluations happen often; only log user-initiated skips.
      if (source !== 'auto') return { id: this.record(jid, name, action, source, reason, 'skipped', batchId, skip), status: 'skipped', reason: skip }
      return { status: 'skipped', reason: skip }
    }
    const id = this.record(jid, name, action, source, reason, 'pending', batchId)
    if (!id) {
      if (source !== 'auto') this.record(jid, name, action, source, reason, 'skipped', batchId, 'Duplicate: same action already queued')
      return { status: 'duplicate', reason: 'Same action already queued' }
    }
    return { id, status: 'queued' }
  }

  /** Process at most one action. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.busy || !this.ops.isReady()) return
    this.busy = true
    try {
      const paused = this.settings.get().paused
      const row = this.store.db
        .prepare(`SELECT * FROM actions WHERE status = 'pending' AND next_attempt_at <= ? ${paused ? "AND source != 'auto'" : ''} ORDER BY id LIMIT 1`)
        .get(Date.now()) as ActionRow | undefined
      if (row) await this.run(row)
    } finally {
      this.busy = false
    }
  }

  private setStatus(id: number, status: ActionRow['status'], error: string | null, extra: { nextAt?: number } = {}) {
    this.store.db
      .prepare('UPDATE actions SET status = ?, error = ?, next_attempt_at = COALESCE(?, next_attempt_at), updated_at = ? WHERE id = ?')
      .run(status, error, extra.nextAt ?? null, Date.now(), id)
  }

  private async run(row: ActionRow) {
    const db = this.store.db
    db.prepare(`UPDATE actions SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?`).run(Date.now(), row.id)
    const attempts = row.attempts + 1

    // Re-validate against current state: things may have changed since enqueue.
    if (row.source === 'auto') {
      const s = this.settings.get()
      const decision = this.engine.evaluateChat(row.chat_jid)
      const modeOk = (row.action === 'archive' && s.mode === 'archive') || (row.action === 'delete' && s.mode === 'delete') || row.action === 'mute'
      if (!decision || decision.isProtected || !decision.autoEligible || !modeOk) {
        return this.setStatus(row.id, 'skipped', decision?.isProtected ? `Protected: ${decision.reason}` : 'No longer eligible for automatic cleanup')
      }
    }
    const chat = this.store.getChat(row.chat_jid)
    const skip = this.precheck(chat, row.action, row.source)
    if (skip || !chat) return this.setStatus(row.id, 'skipped', skip ?? 'Chat not found')

    try {
      await withTimeout(this.execute(chat, row.action), OP_TIMEOUT_MS)
      this.setStatus(row.id, 'done', null)
      this.afterSuccess(chat, row)
      logger.info({ action: row.action, id: row.id, source: row.source }, 'action done')
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300)
      const permanent = e instanceof PermanentError || (e as { output?: { statusCode?: number } })?.output?.statusCode === 400
      if (permanent || attempts >= MAX_ATTEMPTS) {
        this.setStatus(row.id, 'failed', msg)
        logger.warn({ action: row.action, id: row.id, attempts }, 'action failed')
      } else {
        this.setStatus(row.id, 'pending', msg, { nextAt: Date.now() + 15_000 * 2 ** (attempts - 1) })
      }
    }
  }

  private async execute(chat: ChatRow, action: ActionType) {
    switch (action) {
      case 'archive':
      case 'unarchive':
        return this.ops.archive(chat.wa_jid, action === 'archive', buildLastMessage(chat, this.store.lastMessageKey(chat.jid)))
      case 'mute':
        return this.ops.mute(chat.wa_jid, -1)
      case 'unmute':
        return this.ops.mute(chat.wa_jid, null)
      case 'delete':
        return this.ops.deleteChat(chat.wa_jid, buildLastMessage(chat, this.store.lastMessageKey(chat.jid)))
    }
  }

  private afterSuccess(chat: ChatRow, row: ActionRow) {
    const db = this.store.db
    const now = Date.now()
    switch (row.action) {
      case 'archive':
        db.prepare('UPDATE chats SET archived = 1, archived_by_app = 1, updated_at = ? WHERE jid = ?').run(now, chat.jid)
        if (this.settings.get().muteArchived && chat.category === 'promotional') {
          this.enqueue(chat.jid, 'mute', row.source, 'Mute archived promotional chat', row.batch_id ?? undefined)
        }
        break
      case 'unarchive':
        db.prepare('UPDATE chats SET archived = 0, archived_by_app = 0, updated_at = ? WHERE jid = ?').run(now, chat.jid)
        if (chat.muted_by_app) this.enqueue(chat.jid, 'unmute', row.source, 'Restore: unmute', row.batch_id ?? undefined)
        break
      case 'mute':
        db.prepare('UPDATE chats SET muted_until = -1, muted_by_app = 1, updated_at = ? WHERE jid = ?').run(now, chat.jid)
        break
      case 'unmute':
        db.prepare('UPDATE chats SET muted_until = NULL, muted_by_app = 0, updated_at = ? WHERE jid = ?').run(now, chat.jid)
        break
      case 'delete':
        db.prepare('UPDATE chats SET deleted = 1, updated_at = ? WHERE jid = ?').run(now, chat.jid)
        break
    }
  }

  // ---------- reporting ----------
  recent(limit = 100, batchId?: string): ActionRow[] {
    if (batchId) return this.store.db.prepare('SELECT * FROM actions WHERE batch_id = ? ORDER BY id DESC').all(batchId) as ActionRow[]
    return this.store.db.prepare('SELECT * FROM actions ORDER BY id DESC LIMIT ?').all(limit) as ActionRow[]
  }

  counts(): Record<string, number> {
    const rows = this.store.db.prepare('SELECT status, COUNT(*) AS n FROM actions GROUP BY status').all() as { status: string; n: number }[]
    return Object.fromEntries(rows.map((r) => [r.status, r.n]))
  }

  cancelPending(): number {
    return this.store.db.prepare(`UPDATE actions SET status = 'skipped', error = 'Cancelled by user', updated_at = ? WHERE status = 'pending'`).run(Date.now()).changes
  }
}

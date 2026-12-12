import express, { type Request, type Response, type NextFunction } from 'express'
import type { AiService } from './ai/service.js'
import { KNOWN_MODELS } from './ai/gemini.js'
import type { DashboardAuth } from './auth.js'
import type { ActionType } from './automation.js'
import { maskOtp } from './classifier/rules.js'
import type { Engine } from './engine.js'
import type { ActionQueue } from './queue.js'
import type { Settings, SettingsStore } from './settings.js'
import type { ChatRow, Store } from './store.js'
import type { WhatsAppManager } from './whatsapp/manager.js'

export interface ApiDeps {
  store: Store
  engine: Engine
  settings: SettingsStore
  queue: ActionQueue
  wa: WhatsAppManager
  ai: AiService
  auth: DashboardAuth
  aiAllowed: boolean
}

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(fn(req, res)).catch(next)
}

class BadRequest extends Error {}

const TABS: Record<string, string> = {
  all: 'deleted = 0',
  promotional: "deleted = 0 AND archived = 0 AND category = 'promotional'",
  important: "deleted = 0 AND archived = 0 AND category = 'important'",
  personal: "deleted = 0 AND archived = 0 AND category = 'personal'",
  unknown: "deleted = 0 AND archived = 0 AND (category = 'unknown' OR category IS NULL)",
  archived: 'deleted = 0 AND archived = 1',
  proposals: "deleted = 0 AND archived = 0 AND category = 'promotional' AND is_protected = 0 AND history_incomplete = 0",
}

const ACTIONS: ActionType[] = ['archive', 'unarchive', 'mute', 'unmute', 'delete']

function strList(v: unknown, max = 200): string[] {
  if (!Array.isArray(v)) throw new BadRequest('Expected a list')
  return v.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean).slice(0, max).map((s) => s.slice(0, 100))
}

export function createApi(d: ApiDeps) {
  const r = express.Router()
  r.use(express.json({ limit: '200kb' }))

  // ---------- auth ----------
  r.post('/login', (req, res) => {
    const ip = req.ip ?? 'unknown'
    if (d.auth.throttled(ip)) return res.status(429).json({ error: 'Too many attempts. Try again later.' })
    if (!d.auth.checkPassword(req.body?.password)) {
      d.auth.recordFailure(ip)
      return res.status(401).json({ error: 'Wrong password' })
    }
    d.auth.recordSuccess(ip)
    d.auth.issue(res, req.secure)
    res.json({ ok: true })
  })
  r.post('/logout', (_req, res) => {
    d.auth.clear(res)
    res.json({ ok: true })
  })
  r.get('/me', (req, res) => res.json({ authenticated: d.auth.valid(req) }))

  r.use(d.auth.middleware())

  // ---------- status ----------
  const stats = () => {
    const db = d.store.db
    const one = (sql: string) => (db.prepare(sql).get() as { n: number | null }).n ?? 0
    return {
      messagesScanned: one(`SELECT COUNT(*) AS n FROM messages WHERE from_me = 0 AND category IS NOT NULL`),
      promotionsDetected: one(`SELECT COUNT(*) AS n FROM chats WHERE deleted = 0 AND category = 'promotional'`),
      chatsCleaned: one(`SELECT COUNT(DISTINCT chat_jid) AS n FROM actions WHERE status = 'done' AND action IN ('archive','delete')`),
      importantProtected: one(`SELECT COUNT(*) AS n FROM messages WHERE from_me = 0 AND category = 'important'`),
    }
  }

  r.get('/status', (_req, res) => {
    const tabCounts: Record<string, number> = {}
    for (const [k, where] of Object.entries(TABS)) {
      tabCounts[k] = (d.store.db.prepare(`SELECT COUNT(*) AS n FROM chats WHERE ${where}`).get() as { n: number }).n
    }
    res.json({
      whatsapp: d.wa.status(),
      settings: d.settings.public(),
      stats: stats(),
      tabCounts,
      queue: d.queue.counts(),
      ai: { ...d.ai.effective(), apiKey: undefined, pending: d.ai.pending() },
    })
  })

  // ---------- WhatsApp connection ----------
  r.post('/wa/connect', h(async (_req, res) => {
    await d.wa.connect()
    res.json(d.wa.status())
  }))
  r.post('/wa/disconnect', h(async (_req, res) => {
    await d.wa.disconnect()
    res.json(d.wa.status())
  }))
  r.post('/wa/logout', h(async (req, res) => {
    if (req.body?.confirm !== true) throw new BadRequest('Confirmation required')
    await d.wa.logout()
    res.json(d.wa.status())
  }))

  // ---------- chats ----------
  const pendingStmt = () => d.store.db.prepare(`SELECT action FROM actions WHERE chat_jid = ? AND status IN ('pending','running') ORDER BY id LIMIT 1`)
  const latestStmt = () => d.store.db.prepare(`SELECT text, category, from_me, ts FROM messages WHERE chat_jid = ? ORDER BY ts DESC LIMIT 1`)
  const serializeChat = (c: ChatRow, pending = pendingStmt(), latest = latestStmt()) => {
    const msg = latest.get(c.jid) as { text: string | null; category: string | null; from_me: number; ts: number } | undefined
    let preview = msg?.text ?? null
    if (preview && (msg?.category === 'important' || c.category === 'important')) preview = maskOtp(preview)
    if (preview && msg?.from_me) preview = `You: ${preview}`
    const p = pending.get(c.jid) as { action: string } | undefined
    return {
      jid: c.jid,
      name: d.store.label(c),
      phone: c.is_group ? null : d.store.phoneOf(c.jid),
      preview: preview ? preview.slice(0, 160) : msg ? '(no text / content expired)' : null,
      category: c.category ?? 'unknown',
      reason: c.reason,
      confidence: c.confidence,
      lastTs: c.last_msg_ts ?? c.conversation_ts,
      isGroup: !!c.is_group,
      archived: !!c.archived,
      archivedByApp: !!c.archived_by_app,
      muted: !!c.muted_until,
      isProtected: !!c.is_protected,
      autoEligible: !!c.auto_eligible,
      historyIncomplete: !!c.history_incomplete,
      msgCount: c.msg_count,
      pendingAction: p?.action ?? null,
    }
  }

  r.get('/chats', (req, res) => {
    const tab = typeof req.query.tab === 'string' && TABS[req.query.tab] ? req.query.tab : 'all'
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : ''
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    let where = TABS[tab]
    const params: Record<string, unknown> = { limit, offset }
    if (q) {
      where += ` AND (name LIKE @q OR jid LIKE @q OR jid IN (SELECT a.jid FROM jid_alias a JOIN contacts c ON c.jid = a.alias WHERE c.name LIKE @q OR c.notify LIKE @q OR c.verified_name LIKE @q)
        OR jid IN (SELECT chat_jid FROM messages WHERE text LIKE @q) OR (@digits != '' AND jid IN (SELECT jid FROM jid_alias WHERE alias LIKE '%' || @digits || '%')))`
      params.q = `%${q.replace(/[%_]/g, '')}%`
      params.digits = /^[+\d\s()-]{4,}$/.test(q) ? q.replace(/\D/g, '') : ''
    }
    const total = (d.store.db.prepare(`SELECT COUNT(*) AS n FROM chats WHERE ${where}`).get(params) as { n: number }).n
    const rows = d.store.db
      .prepare(`SELECT * FROM chats WHERE ${where} ORDER BY COALESCE(last_msg_ts, conversation_ts, 0) DESC LIMIT @limit OFFSET @offset`)
      .all(params) as ChatRow[]
    const pending = pendingStmt()
    const latest = latestStmt()
    res.json({ total, chats: rows.map((c) => serializeChat(c, pending, latest)) })
  })

  r.post('/chats/:jid/keep', h((req, res) => {
    const jid = String(req.params.jid)
    const chat = d.store.getChat(jid)
    if (!chat) return res.status(404).json({ error: 'Chat not found' })
    d.store.db.prepare(`INSERT OR REPLACE INTO rules(kind, pattern, action, created_at) VALUES('sender', ?, 'keep', ?)`).run(d.store.phoneOf(jid) ? `+${d.store.phoneOf(jid)}` : chat.wa_jid, Date.now())
    d.engine.evaluateChat(jid)
    let restore = null
    if (chat.archived && chat.archived_by_app) restore = d.queue.enqueue(jid, 'unarchive', 'manual', 'Always keep sender: restore')
    res.json({ ok: true, restore, chat: serializeChat(d.store.getChat(jid)!) })
  }))

  // ---------- scan ----------
  r.post('/scan', h((_req, res) => {
    const summary = d.engine.scan({ queueAi: true })
    res.json({ summary, sync: d.wa.status().sync })
  }))

  // ---------- actions ----------
  r.post('/actions', h((req, res) => {
    const action = req.body?.action as ActionType
    if (!ACTIONS.includes(action)) throw new BadRequest('Unknown action')
    const jids = strList(req.body?.jids, 1000)
    if (!jids.length) throw new BadRequest('No chats selected')
    if (action === 'delete') {
      if (!d.settings.get().deleteOptIn) throw new BadRequest('Permanent deletion is disabled. Enable it in Settings first.')
      if (req.body?.confirm !== 'DELETE') throw new BadRequest('Type DELETE to confirm permanent deletion')
    }
    const source = req.body?.source === 'scan' ? 'scan' : 'manual'
    const batchId = d.queue.newBatchId()
    const results = jids.map((jid) => ({ jid, ...d.queue.enqueue(jid, action, source, `${source === 'scan' ? 'Inbox scan' : 'Manual'} ${action}`, batchId) }))
    res.json({ batchId, results })
  }))

  r.get('/actions', (req, res) => {
    const batch = typeof req.query.batch === 'string' ? req.query.batch : undefined
    const limit = Math.min(Number(req.query.limit) || 100, 500)
    res.json({ actions: d.queue.recent(limit, batch), counts: d.queue.counts() })
  })

  r.post('/actions/cancel-pending', (_req, res) => res.json({ cancelled: d.queue.cancelPending() }))

  // ---------- settings ----------
  r.get('/settings', (_req, res) => res.json(d.settings.public()))
  r.put('/settings', h((req, res) => {
    const b = req.body ?? {}
    const patch: Partial<Settings> = {}
    if (b.mode !== undefined) {
      if (!['off', 'archive', 'delete'].includes(b.mode)) throw new BadRequest('Invalid mode')
      patch.mode = b.mode
    }
    for (const k of ['paused', 'muteArchived', 'protectContacts', 'protectGroups'] as const) {
      if (b[k] !== undefined) patch[k] = !!b[k]
    }
    if (b.deleteOptIn !== undefined) {
      if (b.deleteOptIn === true && b.confirm !== 'DELETE') throw new BadRequest('Type DELETE to enable permanent deletion')
      patch.deleteOptIn = !!b.deleteOptIn
      if (!b.deleteOptIn && d.settings.get().mode === 'delete') patch.mode = 'off'
    }
    const kwChanged = b.promoKeywords !== undefined || b.protectedKeywords !== undefined
    if (b.promoKeywords !== undefined) patch.promoKeywords = strList(b.promoKeywords)
    if (b.protectedKeywords !== undefined) patch.protectedKeywords = strList(b.protectedKeywords)
    try {
      d.settings.update(patch)
    } catch (e) {
      throw new BadRequest(e instanceof Error ? e.message : String(e))
    }
    if (kwChanged) d.engine.scan({ queueAi: false })
    else if (b.protectContacts !== undefined || b.protectGroups !== undefined) d.engine.evaluateAll()
    res.json(d.settings.public())
  }))

  // ---------- sender rules ----------
  r.get('/rules', (_req, res) => res.json({ rules: d.store.db.prepare('SELECT * FROM rules ORDER BY id DESC').all() }))
  r.post('/rules', h((req, res) => {
    const { kind, pattern, action } = req.body ?? {}
    if (!['sender', 'name', 'keyword'].includes(kind)) throw new BadRequest('Invalid rule type')
    if (!['keep', 'archive', 'review'].includes(action)) throw new BadRequest('Invalid rule action')
    if (typeof pattern !== 'string' || pattern.trim().length < 2 || pattern.length > 100) throw new BadRequest('Pattern must be 2-100 characters')
    d.store.db
      .prepare(`INSERT INTO rules(kind, pattern, action, created_at) VALUES(?, ?, ?, ?) ON CONFLICT(kind, pattern) DO UPDATE SET action = excluded.action`)
      .run(kind, pattern.trim(), action, Date.now())
    d.engine.evaluateAll()
    res.json({ ok: true })
  }))
  r.delete('/rules/:id', (req, res) => {
    d.store.db.prepare('DELETE FROM rules WHERE id = ?').run(Number(req.params.id))
    d.engine.evaluateAll()
    res.json({ ok: true })
  })

  // ---------- AI ----------
  const aiInfo = () => ({
    allowedByEnv: d.aiAllowed,
    effective: { ...d.ai.effective(), apiKey: undefined },
    settings: d.settings.public().ai,
    models: KNOWN_MODELS,
    stats: d.ai.stats(),
    pending: d.ai.pending(),
  })
  r.get('/ai', (_req, res) => res.json(aiInfo()))
  r.put('/ai', h(async (req, res) => {
    const b = req.body ?? {}
    const cur = d.settings.get().ai
    const next = { ...cur }
    if (b.consent !== undefined) next.consent = !!b.consent
    if (b.enabled !== undefined) next.enabled = !!b.enabled
    if (next.enabled && !next.consent) throw new BadRequest('Consent is required before enabling external AI classification')
    if (!next.consent) next.enabled = false
    if (typeof b.model === 'string') {
      if (b.model && !/^[\w.-]{3,64}$/.test(b.model)) throw new BadRequest('Invalid model name')
      next.model = b.model
    }
    if (typeof b.apiKey === 'string') {
      // Google has several key formats (AIza…, AQ.…), so only reject obvious paste mistakes. Gemini itself is the real check.
      const key = b.apiKey.trim().replace(/^(?:GEMINI_API_KEY\s*=\s*)?["']?|["']$/g, '')
      if (b.apiKey && !/^[\x21-\x7e]{16,512}$/.test(key)) throw new BadRequest('That does not look like an API key: it must be one line with no spaces')
      next.apiKey = key
    }
    d.settings.update({ ai: next })
    if (typeof b.apiKey === 'string' || typeof b.model === 'string') await d.ai.verify()
    res.json(aiInfo())
  }))
  r.post('/ai/test', h(async (_req, res) => res.json(await d.ai.test())))
  r.post('/ai/reset-stats', (_req, res) => {
    d.ai.resetStats()
    res.json(aiInfo())
  })

  // ---------- errors ----------
  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof BadRequest) return res.status(400).json({ error: err.message })
    const msg = err instanceof Error ? err.message : 'Internal error'
    res.status(500).json({ error: msg.slice(0, 300) })
  })

  return r
}

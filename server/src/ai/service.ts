import type { AppConfig } from '../config.js'
import { type DB, getJson, setJson } from '../db.js'
import type { Engine } from '../engine.js'
import { logger } from '../logger.js'
import type { SettingsStore } from '../settings.js'
import type { MessageRow } from '../store.js'
import { AiError, type AiInput, type AiOutput, buildUserPrompt, geminiTransport, type LlmTransport, parseAiResponse, priceFor, SYSTEM_PROMPT } from './gemini.js'
import { redact } from './redact.js'

export interface AiStats {
  requests: number
  inputTokens: number
  outputTokens: number
  messagesClassified: number
  cacheHits: number
  errors: number
  costUsd: number
  pricingKnown: boolean
  lastError: string | null
  lastErrorAt: number | null
  check: { ok: boolean; at: number; message: string } | null
}

const EMPTY: AiStats = {
  requests: 0, inputTokens: 0, outputTokens: 0, messagesClassified: 0, cacheHits: 0, errors: 0,
  costUsd: 0, pricingKnown: true, lastError: null, lastErrorAt: null, check: null,
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface AiEffective {
  active: boolean
  reason: string
  model: string
  apiKey: string
}

export class AiService {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private transportCache: { key: string; t: LlmTransport } | null = null
  /** Backoff after quota/rate-limit errors. */
  private pausedUntil = 0

  constructor(
    private db: DB,
    private settings: SettingsStore,
    private cfg: AppConfig,
    private engine: Engine,
    private makeTransport: (apiKey: string) => LlmTransport = geminiTransport,
    private retryDelayMs = 2000,
  ) {}

  effective(): AiEffective {
    const s = this.settings.get().ai
    const apiKey = s.apiKey || this.cfg.ai.envApiKey
    const model = s.model || this.cfg.ai.envModel
    const base = { model, apiKey }
    if (!this.cfg.ai.allowed) return { ...base, active: false, reason: 'Disabled by AI_CLASSIFICATION_ENABLED=false' }
    if (!apiKey) return { ...base, active: false, reason: 'No Gemini API key configured' }
    if (!s.consent) return { ...base, active: false, reason: 'Consent to external AI classification not given' }
    if (!s.enabled) return { ...base, active: false, reason: 'AI classification is turned off' }
    return { ...base, active: true, reason: 'Active' }
  }

  stats(): AiStats {
    return { ...EMPTY, ...getJson<Partial<AiStats>>(this.db, 'ai_stats', {}) }
  }

  private bump(patch: (s: AiStats) => void) {
    const s = this.stats()
    patch(s)
    setJson(this.db, 'ai_stats', s)
  }

  resetStats() {
    setJson(this.db, 'ai_stats', { ...EMPTY, check: this.stats().check })
  }

  private transport(apiKey: string): LlmTransport {
    if (this.transportCache?.key !== apiKey) this.transportCache = { key: apiKey, t: this.makeTransport(apiKey) }
    return this.transportCache.t
  }

  pending(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ai_status IN ('pending','error')`).get() as { n: number }).n
  }

  /** Verify model access (no tokens consumed). Called at startup and on settings change. */
  async verify(): Promise<{ ok: boolean; message: string }> {
    const e = this.effective()
    if (!e.apiKey) return { ok: false, message: 'No API key' }
    try {
      await this.transport(e.apiKey).checkModel(e.model)
      const res = { ok: true, message: `Model ${e.model} is accessible` }
      this.bump((s) => { s.check = { ...res, at: Date.now() } })
      return res
    } catch (err) {
      const res = { ok: false, message: err instanceof Error ? err.message : String(err) }
      this.bump((s) => { s.check = { ...res, at: Date.now() } })
      return res
    }
  }

  /** Classify fixed sample messages end-to-end to test the connection. */
  async test(): Promise<{ ok: boolean; message: string; results?: { text: string; category: string; confidence: number; reason: string }[]; latencyMs?: number }> {
    const e = this.effective()
    if (!e.apiKey) return { ok: false, message: 'No API key configured' }
    const samples = ['Black Friday sale! Flat 50% off on all jewellery. Shop now', 'Your EMI of Rs 4,500 for loan a/c XX1234 is due on 05-Dec. Please keep sufficient balance.']
    const t0 = Date.now()
    try {
      const out = await this.callModel(e, samples.map((text, i) => ({ messageId: `t${i}`, text: redact(text) })))
      const results = samples.map((text, i) => {
        const r = out.get(`t${i}`)
        return { text, category: r?.category ?? 'INVALID', confidence: r?.confidence ?? 0, reason: r?.reason ?? 'missing from response' }
      })
      return { ok: results.every((r) => r.category !== 'INVALID'), message: 'Connection OK', results, latencyMs: Date.now() - t0 }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  private async callModel(e: AiEffective, items: AiInput[]): Promise<Map<string, AiOutput>> {
    const t = this.transport(e.apiKey)
    const ids = new Set(items.map((i) => i.messageId))
    const maxTokens = Math.min(16_384, 500 + items.length * 220)
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await t.generate(e.model, SYSTEM_PROMPT, buildUserPrompt(items), maxTokens)
        const price = priceFor(e.model, { input: this.cfg.ai.inputPricePerM, output: this.cfg.ai.outputPricePerM })
        this.bump((s) => {
          s.requests++
          s.inputTokens += res.inputTokens
          s.outputTokens += res.outputTokens
          if (price) s.costUsd += (res.inputTokens * price[0] + res.outputTokens * price[1]) / 1e6
          else s.pricingKnown = false
        })
        return parseAiResponse(res.text, ids)
      } catch (err) {
        lastErr = err
        const retryable = err instanceof AiError ? err.retryable : true
        const status = err instanceof AiError ? err.status : undefined
        this.bump((s) => {
          s.errors++
          s.lastError = err instanceof Error ? err.message : String(err)
          s.lastErrorAt = Date.now()
        })
        if (!retryable || attempt === 3) break
        await sleep(this.retryDelayMs * 2 ** (attempt - 1) * (status === 429 ? 3 : 1))
      }
    }
    if (lastErr instanceof AiError && lastErr.status === 429) this.pausedUntil = Date.now() + 5 * 60_000
    throw lastErr
  }

  start(intervalMs = 3000) {
    if (!this.timer) this.timer = setInterval(() => void this.runOnce(), intervalMs)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Classify one batch of pending messages. Returns number of messages processed. */
  async runOnce(): Promise<number> {
    if (this.running) return 0
    const e = this.effective()
    if (!e.active || Date.now() < this.pausedUntil) return 0
    this.running = true
    try {
      const rows = this.db
        .prepare(`SELECT m.*, c.name AS chat_name FROM messages m JOIN chats c ON c.jid = m.chat_jid
          WHERE m.ai_status IN ('pending','error') AND m.text IS NOT NULL
          ORDER BY m.live DESC, m.ts DESC LIMIT ?`)
        .all(this.cfg.ai.batchSize * 3) as (MessageRow & { chat_name: string | null })[]
      if (!rows.length) return 0

      const cacheGet = this.db.prepare('SELECT * FROM ai_cache WHERE text_hash = ?')
      const affected = new Map<string, { live: boolean; ts: number }>()
      const touch = (m: MessageRow) => {
        const p = affected.get(m.chat_jid)
        affected.set(m.chat_jid, { live: (p?.live ?? false) || !!m.live, ts: Math.max(p?.ts ?? 0, m.ts) })
      }

      // 1) Serve from cache; 2) dedupe identical texts into one request item.
      const byHash = new Map<string, (MessageRow & { chat_name: string | null })[]>()
      let cacheHits = 0
      for (const m of rows) {
        const hash = m.text_hash ?? ''
        const c = cacheGet.get(hash) as { category: string; confidence: number; reason: string; brand: string | null } | undefined
        if (c) {
          this.engine.applyAi(m.chat_jid, m.id, { category: c.category as AiOutput['category'], confidence: c.confidence, reason: c.reason ?? '', brand: c.brand })
          touch(m)
          cacheHits++
          continue
        }
        if (!byHash.has(hash) && byHash.size >= this.cfg.ai.batchSize) continue
        byHash.set(hash, [...(byHash.get(hash) ?? []), m])
      }
      if (cacheHits) this.bump((s) => { s.cacheHits += cacheHits; s.messagesClassified += cacheHits })

      if (byHash.size) {
        const groups = [...byHash.values()]
        const items: AiInput[] = groups.map((g, i) => ({
          messageId: `m${i}`,
          // Business names help; personal names and numbers are not sent.
          sender: g[0].biz_name ?? undefined,
          text: redact(g[0].text ?? ''),
        }))
        try {
          const out = await this.callModel(e, items)
          const ins = this.db.prepare(`INSERT OR REPLACE INTO ai_cache(text_hash, category, confidence, brand, reason, recommended_action, model, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`)
          let classified = 0
          groups.forEach((g, i) => {
            const r = out.get(`m${i}`)
            for (const m of g) {
              this.engine.applyAi(m.chat_jid, m.id, r ?? null, r ? undefined : 'Missing or invalid item in model response')
              touch(m)
            }
            if (r) {
              classified += g.length
              ins.run(g[0].text_hash, r.category, r.confidence, r.brand ?? null, r.reason, r.recommendedAction, e.model, Date.now())
            }
          })
          this.bump((s) => { s.messagesClassified += classified })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          logger.warn({ err: msg }, 'AI classification failed; conversations preserved')
          this.pausedUntil = Math.max(this.pausedUntil, Date.now() + 60_000)
          for (const g of groups) for (const m of g) { this.engine.applyAi(m.chat_jid, m.id, null, msg); touch(m) }
        }
      }

      // Re-evaluate affected chats; live messages may now trigger automation via the local decision engine.
      for (const [jid, t] of affected) {
        const stillPending = (this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE chat_jid = ? AND ai_status = 'pending'`).get(jid) as { n: number }).n
        this.engine.evaluateChat(jid, stillPending ? undefined : { live: t.live, messageTs: t.ts })
      }
      return rows.length
    } finally {
      this.running = false
    }
  }
}

import { classifyText, type RuleResult } from './classifier/rules.js'
import { combineMessage, decideChat, type AiResult, type AiStatus, type ChatDecision } from './classifier/decision.js'
import { planAutomation, type ActionType, type AutomationTrigger } from './automation.js'
import type { SettingsStore } from './settings.js'
import { hashText, type ChatInput, type ContactInput, type IncomingMessage, type MessageRow, type Store } from './store.js'

export type ActionSource = 'auto' | 'manual' | 'scan'

export interface EngineHooks {
  enqueue(jid: string, action: ActionType, source: ActionSource, reason: string): void
  aiActive(): boolean
  aiThreshold(): number
  pokeAi(): void
}

export interface ScanSummary {
  chats: number
  promotional: number
  important: number
  personal: number
  unknown: number
  proposals: number
  historyIncomplete: number
  aiQueued: number
}

const MAX_AI_PER_CHAT_ON_SCAN = 3

export class Engine {
  hooks: EngineHooks = {
    enqueue: () => {},
    aiActive: () => false,
    aiThreshold: () => 0.95,
    pokeAi: () => {},
  }

  constructor(public readonly store: Store, public readonly settings: SettingsStore) {}

  private localResult(text: string | null, isBusiness: boolean, msgType?: string | null): RuleResult {
    const s = this.settings.get()
    if (!text && msgType === 'placeholderMessage') {
      return { category: 'unknown', confidence: 0, reason: 'WhatsApp hides this message on linked devices (open it on your phone)', promoScore: 0, otp: false }
    }
    return classifyText(text, { isBusiness, promoKeywords: s.promoKeywords, protectedKeywords: s.protectedKeywords })
  }

  private storedLocal(m: MessageRow): RuleResult {
    return {
      category: m.rule_category ?? 'unknown',
      confidence: m.rule_score ?? 0,
      reason: m.rule_reason ?? '',
      promoScore: 0,
      otp: false,
    }
  }

  private storedAi(m: MessageRow): AiResult | null {
    if (m.ai_status !== 'done' || !m.ai_category) return null
    return { category: m.ai_category as AiResult['category'], confidence: m.ai_confidence ?? 0, reason: m.ai_reason ?? '', brand: m.ai_brand }
  }

  // ---------- WhatsApp event ingestion ----------
  ingestChats(chats: ChatInput[]) {
    const touched = new Set<string>()
    const tx = this.store.db.transaction(() => {
      for (const c of chats) {
        const jid = this.store.upsertChat(c)
        if (jid) touched.add(jid)
      }
      for (const jid of touched) this.evaluateChat(jid)
    })
    tx()
  }

  ingestContacts(contacts: ContactInput[], fromHistory: boolean) {
    const tx = this.store.db.transaction(() => {
      // Live contact sync (app-state contact actions) carries saved names; history display names are only hints.
      const touched = new Set<string>()
      for (const c of contacts) {
        const jid = this.store.upsertContact(c, !fromHistory || !/^[+\d\s()-]+$/.test(c.name ?? ''))
        if (jid) touched.add(jid)
      }
      for (const jid of touched) this.evaluateChat(jid)
    })
    tx()
  }

  /** LID <-> phone pairs from WhatsApp. Contacts known under either identity then protect the chat. */
  linkIdentities(pairs: { lid: string; pn: string }[]) {
    const tx = this.store.db.transaction(() => {
      const touched = new Set<string>()
      for (const p of pairs) {
        const jid = this.store.linkLidPn(p.lid, p.pn)
        if (jid) touched.add(jid)
      }
      for (const jid of touched) this.evaluateChat(jid)
    })
    tx()
  }

  /** Store verified business names and reclassify, since a business sender is a classification signal. */
  applyBusinessNames(checked: string[], names: Map<string, string>) {
    const tx = this.store.db.transaction(() => {
      this.store.markNameChecked(checked)
      for (const [id, verifiedName] of names) {
        const jid = this.store.upsertContact({ id, verifiedName }, false)
        if (jid) this.reclassify(jid)
      }
    })
    tx()
  }

  deleteChats(ids: string[]) {
    for (const id of ids) this.store.markChatDeleted(id)
  }

  /**
   * Store and classify messages. Duplicates are ignored, so re-delivered or re-synced
   * messages never trigger processing twice.
   * @param live true for messages received in real time (Baileys "notify" upserts)
   * @returns number of newly stored messages
   */
  ingestMessages(msgs: IncomingMessage[], live: boolean): number {
    const aiOn = this.hooks.aiActive()
    const affected = new Map<string, AutomationTrigger & { pending: boolean }>()
    let inserted = 0
    const tx = this.store.db.transaction(() => {
      for (const m of msgs) {
        const chatJid = this.store.chatForMessage(m)
        if (!chatJid) continue
        if (m.fromMe && m.meaningful) this.store.markReplied(chatJid)
        if (!m.meaningful) continue
        const senderJid = m.participant || m.remoteJid
        if (m.bizName && !m.fromMe) this.store.upsertContact({ id: senderJid, verifiedName: m.bizName }, false)
        if (m.pushName && !m.fromMe) this.store.upsertContact({ id: senderJid, notify: m.pushName }, false)

        const isBusiness = !!m.bizName || this.store.contactsFor(chatJid).some((c) => !!c.verified_name)
        const local = m.fromMe ? null : this.localResult(m.text, isBusiness, m.msgType)
        let aiStatus: AiStatus = 'off'
        if (local) {
          if (!m.text || local.category === 'important') aiStatus = 'skipped'
          else if (aiOn && live) aiStatus = this.isProtectedNow(chatJid) ? 'skipped' : 'pending'
        }
        const row = {
          chat_jid: chatJid,
          id: m.id,
          remote_jid: m.remoteJid,
          participant: m.participant ?? null,
          from_me: m.fromMe ? 1 : 0,
          ts: m.ts,
          text: m.text,
          text_hash: m.text ? hashText(m.text) : null,
          biz_name: m.bizName ?? null,
          live: live ? 1 : 0,
          rule_category: local?.category ?? null,
          rule_score: local?.confidence ?? null,
          rule_reason: local?.reason ?? null,
          ai_status: aiStatus,
          msg_type: m.msgType ?? null,
        }
        if (this.store.insertMessage(row)) inserted++
        else {
          // Duplicate. Only useful if it brings text we failed to read last time; never triggers automation.
          if (!local || !this.store.fillMissingText(row)) continue
          this.store.setMessageVerdict(chatJid, m.id, combineMessage(local, null, this.hooks.aiThreshold()))
          if (!affected.has(chatJid)) affected.set(chatJid, { live: false, messageTs: 0, pending: false })
          continue
        }
        if (local) this.store.setMessageVerdict(chatJid, m.id, combineMessage(local, null, this.hooks.aiThreshold()))
        const prev = affected.get(chatJid)
        affected.set(chatJid, {
          live: (prev?.live ?? false) || (live && !m.fromMe),
          messageTs: Math.max(prev?.messageTs ?? 0, m.ts),
          pending: (prev?.pending ?? false) || aiStatus === 'pending',
        })
      }
    })
    tx()
    for (const [jid, t] of affected) {
      this.store.refreshChatCounters(jid)
      // Wait for AI before acting when a message is still being classified.
      this.evaluateChat(jid, t.pending ? undefined : t)
    }
    if ([...affected.values()].some((t) => t.pending)) this.hooks.pokeAi()
    return inserted
  }

  /** Fresh protection check (contacts/groups/rules may have changed since the last evaluation). */
  private isProtectedNow(jid: string): boolean {
    const chat = this.store.getChat(jid)
    if (!chat) return false
    const { facts, messages } = this.store.chatFacts(chat)
    return decideChat(facts, messages, this.store.rules(), this.settings.get()).isProtected
  }

  // ---------- decisions ----------
  evaluateChat(jid: string, trigger?: AutomationTrigger): ChatDecision | null {
    const chat = this.store.getChat(jid)
    if (!chat || chat.deleted) return null
    const settings = this.settings.get()
    const { facts, messages } = this.store.chatFacts(chat)
    const decision = decideChat(facts, messages, this.store.rules(), settings)
    this.store.db
      .prepare(`UPDATE chats SET category = ?, reason = ?, confidence = ?, is_protected = ?, auto_eligible = ?, history_incomplete = ?, classified_at = ? WHERE jid = ?`)
      .run(decision.category, decision.reason, decision.confidence, decision.isProtected ? 1 : 0, decision.autoEligible ? 1 : 0, decision.historyIncomplete ? 1 : 0, Date.now(), jid)
    if (trigger) {
      const action = planAutomation(settings, { archived: !!chat.archived, deleted: !!chat.deleted, isGroup: !!chat.is_group }, decision, trigger)
      if (action) this.hooks.enqueue(jid, action, 'auto', decision.reason)
    }
    return decision
  }

  evaluateAll() {
    const jids = this.store.db.prepare('SELECT jid FROM chats WHERE deleted = 0').all() as { jid: string }[]
    const tx = this.store.db.transaction(() => {
      for (const { jid } of jids) this.evaluateChat(jid)
    })
    tx()
  }

  /** Apply an AI result (or failure) to a stored message and recompute its verdict. */
  applyAi(chatJid: string, id: string, result: AiResult | null, error?: string) {
    const m = this.store.db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(chatJid, id) as MessageRow | undefined
    if (!m) return
    if (result) {
      this.store.db
        .prepare(`UPDATE messages SET ai_status = 'done', ai_category = ?, ai_confidence = ?, ai_reason = ?, ai_brand = ? WHERE chat_jid = ? AND id = ?`)
        .run(result.category, result.confidence, result.reason, result.brand ?? null, chatJid, id)
    } else {
      this.store.db
        .prepare(`UPDATE messages SET ai_attempts = ai_attempts + 1, ai_status = CASE WHEN ai_attempts + 1 >= 3 THEN 'failed' ELSE 'error' END, ai_reason = ? WHERE chat_jid = ? AND id = ?`)
        .run((error ?? 'AI error').slice(0, 200), chatJid, id)
    }
    const local = this.storedLocal(m)
    this.store.setMessageVerdict(chatJid, id, combineMessage(local, result, this.hooks.aiThreshold()))
  }

  /** Re-run local rules on stored messages that still have text. */
  private recomputeMessages(msgs: MessageRow[]) {
    const db = this.store.db
    const threshold = this.hooks.aiThreshold()
    const bizChats = new Set(
      (db.prepare(`SELECT DISTINCT a.jid FROM jid_alias a JOIN contacts c ON c.jid = a.alias WHERE c.verified_name IS NOT NULL`).all() as { jid: string }[]).map((r) => r.jid),
    )
    const setRule = db.prepare('UPDATE messages SET rule_category = ?, rule_score = ?, rule_reason = ? WHERE chat_jid = ? AND id = ?')
    const skipAi = db.prepare(`UPDATE messages SET ai_status = 'skipped' WHERE chat_jid = ? AND id = ? AND ai_status != 'done'`)
    const tx = db.transaction(() => {
      for (const m of msgs) {
        // Content past retention has been wiped; keep its previous classification.
        if (!m.text) continue
        const local = this.localResult(m.text, !!m.biz_name || bizChats.has(m.chat_jid))
        setRule.run(local.category, local.confidence, local.reason, m.chat_jid, m.id)
        if (local.category === 'important') skipAi.run(m.chat_jid, m.id)
        this.store.setMessageVerdict(m.chat_jid, m.id, combineMessage(local, this.storedAi(m), threshold))
      }
    })
    tx()
  }

  private reclassify(jid: string) {
    this.recomputeMessages(this.store.messagesFor(jid).filter((m) => !m.from_me))
    this.evaluateChat(jid)
  }

  // ---------- scan ----------
  /**
   * Reclassify everything from stored data. Never modifies WhatsApp; only produces proposals.
   * With AI active, queues the latest few messages of each unprotected chat for AI classification.
   */
  scan(opts: { queueAi: boolean }): ScanSummary {
    const db = this.store.db
    this.recomputeMessages(db.prepare('SELECT * FROM messages WHERE from_me = 0').all() as MessageRow[])
    this.evaluateAll()

    let aiQueued = 0
    if (opts.queueAi && this.hooks.aiActive()) {
      const chats = db.prepare(`SELECT jid FROM chats WHERE deleted = 0 AND is_protected = 0`).all() as { jid: string }[]
      const pick = db.prepare(`SELECT id FROM messages WHERE chat_jid = ? AND from_me = 0 AND text IS NOT NULL AND rule_category != 'important'
        ORDER BY ts DESC LIMIT ?`)
      const mark = db.prepare(`UPDATE messages SET ai_status = 'pending', ai_attempts = 0 WHERE chat_jid = ? AND id = ? AND ai_status IN ('off','skipped','error','failed')`)
      const tx2 = db.transaction(() => {
        for (const { jid } of chats) {
          for (const { id } of pick.all(jid, MAX_AI_PER_CHAT_ON_SCAN) as { id: string }[]) aiQueued += mark.run(jid, id).changes
        }
      })
      tx2()
      if (aiQueued) {
        for (const { jid } of chats) this.evaluateChat(jid)
        this.hooks.pokeAi()
      }
    }
    return this.summary(aiQueued)
  }

  summary(aiQueued = 0): ScanSummary {
    const row = this.store.db
      .prepare(`SELECT COUNT(*) AS chats,
        SUM(category = 'promotional') AS promotional,
        SUM(category = 'important') AS important,
        SUM(category = 'personal') AS personal,
        SUM(category = 'unknown' OR category IS NULL) AS unknown,
        SUM(category = 'promotional' AND archived = 0 AND is_protected = 0 AND history_incomplete = 0) AS proposals,
        SUM(history_incomplete) AS historyIncomplete
        FROM chats WHERE deleted = 0`)
      .get() as Record<string, number | null>
    return {
      chats: row.chats ?? 0,
      promotional: row.promotional ?? 0,
      important: row.important ?? 0,
      personal: row.personal ?? 0,
      unknown: row.unknown ?? 0,
      proposals: row.proposals ?? 0,
      historyIncomplete: row.historyIncomplete ?? 0,
      aiQueued,
    }
  }
}

import crypto from 'node:crypto'
import type { DB } from './db.js'
import type { AiStatus, ChatFacts, MessageFacts, SenderRule } from './classifier/decision.js'
import type { Category } from './classifier/rules.js'

export interface ChatRow {
  jid: string
  wa_jid: string
  name: string | null
  is_group: number
  archived: number
  archived_by_app: number
  muted_until: number | null
  muted_by_app: number
  deleted: number
  unread_count: number
  conversation_ts: number | null
  last_msg_ts: number | null
  i_replied: number
  marketing_thread: number
  msg_count: number
  category: Category | null
  reason: string | null
  confidence: number | null
  is_protected: number
  auto_eligible: number
  history_incomplete: number
  classified_at: number | null
  updated_at: number
  name_checked_at: number | null
  /** Newest message key seen in the chat, including system messages that are not stored. */
  anchor_id: string | null
  anchor_remote_jid: string | null
  anchor_participant: string | null
  anchor_from_me: number | null
  anchor_ts: number | null
}

export type MessageKeyRow = Pick<MessageRow, 'id' | 'remote_jid' | 'participant' | 'from_me' | 'ts'>

export interface MessageRow {
  chat_jid: string
  id: string
  remote_jid: string
  participant: string | null
  from_me: number
  ts: number
  text: string | null
  text_hash: string | null
  biz_name: string | null
  live: number
  rule_category: Category | null
  rule_score: number | null
  rule_reason: string | null
  ai_status: AiStatus
  ai_attempts: number
  ai_category: string | null
  ai_confidence: number | null
  ai_reason: string | null
  ai_brand: string | null
  category: Category | null
  confidence: number | null
  reason: string | null
  confirmed: number
  stored_at: number
  msg_type: string | null
}

/** Normalized chat info, decoupled from Baileys types. */
export interface ChatInput {
  id: string
  name?: string | null
  archived?: boolean | null
  mutedUntil?: number | null
  unreadCount?: number | null
  conversationTs?: number | null
  pnJid?: string | null
  lidJid?: string | null
  marketingThread?: boolean | null
}

export interface ContactInput {
  id: string
  lid?: string | null
  phoneNumber?: string | null
  name?: string | null
  notify?: string | null
  verifiedName?: string | null
}

export interface IncomingMessage {
  remoteJid: string
  remoteJidAlt?: string | null
  id: string
  participant?: string | null
  fromMe: boolean
  ts: number
  text: string | null
  meaningful: boolean
  msgType?: string | null
  bizName?: string | null
  pushName?: string | null
}

export const isGroupJid = (jid: string) => jid.endsWith('@g.us')
export const isIgnoredJid = (jid: string) =>
  jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast') || jid.endsWith('@bot')

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 32)
}

/** Strip device suffix: 9199...:12@s.whatsapp.net -> 9199...@s.whatsapp.net */
export function normalizeJid(jid: string | null | undefined): string | null {
  if (!jid) return null
  const [user, server] = jid.split('@')
  if (!server) return null
  return `${user.split(':')[0]}@${server}`
}

export class Store {
  constructor(public readonly db: DB) {}

  now() {
    return Date.now()
  }

  // ---------- identity / aliases ----------
  resolve(cands: (string | null | undefined)[]): string | null {
    const q = this.db.prepare('SELECT jid FROM jid_alias WHERE alias = ?')
    for (const c of cands) {
      const j = normalizeJid(c)
      if (!j) continue
      const row = q.get(j) as { jid: string } | undefined
      if (row) return row.jid
    }
    return null
  }

  addAliases(jid: string, aliases: (string | null | undefined)[]) {
    const ins = this.db.prepare('INSERT OR IGNORE INTO jid_alias(alias, jid) VALUES(?, ?)')
    for (const a of aliases) {
      const j = normalizeJid(a)
      if (j) ins.run(j, jid)
    }
  }

  /** Add the known LID/phone counterpart of each identifier. */
  private expand(cands: (string | null | undefined)[]): string[] {
    const ids = cands.map(normalizeJid).filter((x): x is string => !!x)
    const byLid = this.db.prepare('SELECT pn AS j FROM lid_map WHERE lid = ?')
    const byPn = this.db.prepare('SELECT lid AS j FROM lid_map WHERE pn = ?')
    const extra = ids.map((i) => ((i.endsWith('@lid') ? byLid : byPn).get(i) as { j: string } | undefined)?.j).filter((x): x is string => !!x)
    return [...new Set([...ids, ...extra])]
  }

  /** Phone number digits for a chat, if known. */
  phoneOf(jid: string): string | null {
    const pn = [jid, ...this.aliasesOf(jid)].find((a) => a.endsWith('@s.whatsapp.net'))
    return pn ? pn.split('@')[0] : null
  }

  /** Best available label: name, else +phone, else raw ID. */
  label(chat: ChatRow): string {
    const name = this.displayName(chat)
    if (name) return name
    const phone = this.phoneOf(chat.jid)
    return phone ? `+${phone}` : chat.jid.split('@')[0]
  }

  aliasesOf(jid: string): string[] {
    return (this.db.prepare('SELECT alias FROM jid_alias WHERE jid = ?').all(jid) as { alias: string }[]).map((r) => r.alias)
  }

  // ---------- chats ----------
  getChat(jid: string): ChatRow | undefined {
    return this.db.prepare('SELECT * FROM chats WHERE jid = ?').get(jid) as ChatRow | undefined
  }

  private createChat(jid: string, waJid: string) {
    this.db
      .prepare('INSERT OR IGNORE INTO chats(jid, wa_jid, is_group, updated_at) VALUES(?, ?, ?, ?)')
      .run(jid, waJid, isGroupJid(jid) ? 1 : 0, this.now())
    this.addAliases(jid, [jid, waJid])
  }

  /** Upsert from WhatsApp chat events. Returns canonical jid or null if ignored. */
  upsertChat(c: ChatInput): string | null {
    const id = normalizeJid(c.id)
    if (!id || isIgnoredJid(id)) return null
    const ids = this.expand([id, c.pnJid, c.lidJid])
    const jid = this.resolve(ids) ?? id
    this.createChat(jid, id)
    this.addAliases(jid, ids)
    const sets: string[] = ['wa_jid = @waJid', 'updated_at = @now']
    const p: Record<string, unknown> = { jid, waJid: id, now: this.now() }
    if (c.name) { sets.push('name = @name'); p.name = c.name }
    if (c.archived !== undefined && c.archived !== null) {
      sets.push('archived = @archived'); p.archived = c.archived ? 1 : 0
      if (!c.archived) sets.push('archived_by_app = 0')
    }
    if (c.mutedUntil !== undefined) {
      sets.push('muted_until = @muted'); p.muted = c.mutedUntil
      if (!c.mutedUntil) sets.push('muted_by_app = 0')
    }
    if (typeof c.unreadCount === 'number') { sets.push('unread_count = @unread'); p.unread = c.unreadCount }
    if (c.conversationTs) { sets.push('conversation_ts = MAX(COALESCE(conversation_ts, 0), @cts)'); p.cts = c.conversationTs }
    if (c.marketingThread) sets.push('marketing_thread = 1')
    sets.push('deleted = 0')
    this.db.prepare(`UPDATE chats SET ${sets.join(', ')} WHERE jid = @jid`).run(p)
    return jid
  }

  markChatDeleted(waJid: string) {
    const jid = this.resolve([waJid])
    if (jid) this.db.prepare('UPDATE chats SET deleted = 1, updated_at = ? WHERE jid = ?').run(this.now(), jid)
  }

  /** Chat for an incoming message; creates it if unknown. */
  chatForMessage(m: IncomingMessage): string | null {
    const remote = normalizeJid(m.remoteJid)
    if (!remote || isIgnoredJid(remote)) return null
    const ids = this.expand([remote, m.remoteJidAlt])
    const jid = this.resolve(ids) ?? remote
    this.createChat(jid, remote)
    this.addAliases(jid, ids)
    this.db
      .prepare(`UPDATE chats SET anchor_id = @id, anchor_remote_jid = @remoteJid, anchor_participant = @participant, anchor_from_me = @fromMe, anchor_ts = @ts
        WHERE jid = @jid AND COALESCE(anchor_ts, 0) <= @ts`)
      .run({ jid, id: m.id, remoteJid: m.remoteJid, participant: m.participant ?? null, fromMe: m.fromMe ? 1 : 0, ts: m.ts })
    return jid
  }

  /** Record that a LID and a phone number are the same person. Returns the affected chat, if any. */
  linkLidPn(lidRaw: string, pnRaw: string): string | null {
    const lid = normalizeJid(lidRaw)
    const pn = normalizeJid(pnRaw)
    if (!lid?.endsWith('@lid') || !pn?.endsWith('@s.whatsapp.net')) return null
    this.db.prepare('INSERT INTO lid_map(lid, pn) VALUES(?, ?) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn').run(lid, pn)
    const a = this.resolve([lid])
    const b = this.resolve([pn])
    if (a && b && a !== b) return this.mergeChats(a, b)
    const jid = a ?? b
    if (jid) this.addAliases(jid, [lid, pn])
    return jid
  }

  /** Two chat rows turned out to be one conversation. Keeps the more recent one and all protection flags. */
  private mergeChats(a: string, b: string): string {
    const A = this.getChat(a)
    const B = this.getChat(b)
    const keep = (A?.conversation_ts ?? 0) >= (B?.conversation_ts ?? 0) ? a : b
    const drop = keep === a ? b : a
    const d = keep === a ? B : A
    this.db.prepare('UPDATE OR IGNORE messages SET chat_jid = ? WHERE chat_jid = ?').run(keep, drop)
    this.db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(drop)
    this.db.prepare(`UPDATE actions SET status = 'skipped', error = 'Chat merged with its other identity' WHERE chat_jid = ? AND status = 'pending'`).run(drop)
    this.db.prepare('UPDATE jid_alias SET jid = ? WHERE jid = ?').run(keep, drop)
    if (d) {
      this.db
        .prepare('UPDATE chats SET i_replied = MAX(i_replied, ?), marketing_thread = MAX(marketing_thread, ?), name = COALESCE(name, ?) WHERE jid = ?')
        .run(d.i_replied, d.marketing_thread, d.name, keep)
    }
    this.db.prepare('DELETE FROM chats WHERE jid = ?').run(drop)
    this.refreshChatCounters(keep)
    return keep
  }

  // ---------- business names ----------
  /** 1:1 chats whose business name was never looked up (or not recently). */
  chatsNeedingNames(limit: number, staleBefore: number): { jid: string; lookup: string }[] {
    const rows = this.db
      .prepare(`SELECT * FROM chats WHERE is_group = 0 AND deleted = 0 AND COALESCE(name_checked_at, 0) < ?
        ORDER BY COALESCE(last_msg_ts, conversation_ts, 0) DESC LIMIT ?`)
      .all(staleBefore, limit) as ChatRow[]
    return rows.map((c) => {
      const phone = this.phoneOf(c.jid)
      return { jid: c.jid, lookup: phone ? `${phone}@s.whatsapp.net` : c.jid }
    })
  }

  markNameChecked(jids: string[]) {
    const s = this.db.prepare('UPDATE chats SET name_checked_at = ? WHERE jid = ?')
    for (const j of jids) s.run(this.now(), j)
  }

  // ---------- contacts ----------
  upsertContact(c: ContactInput, saved: boolean): string | null {
    const ids = [c.id, c.lid, c.phoneNumber].map(normalizeJid).filter((x): x is string => !!x && !isGroupJid(x))
    if (!ids.length) return null
    const now = this.now()
    const stmt = this.db.prepare(`INSERT INTO contacts(jid, name, notify, verified_name, saved, updated_at) VALUES(@jid, @name, @notify, @verified, @saved, @now)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(excluded.name, contacts.name),
        notify = COALESCE(excluded.notify, contacts.notify),
        verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
        saved = MAX(contacts.saved, excluded.saved),
        updated_at = excluded.updated_at`)
    for (const jid of ids) {
      stmt.run({ jid, name: c.name || null, notify: c.notify || null, verified: c.verifiedName || null, saved: saved && c.name ? 1 : 0, now })
    }
    const chat = this.resolve(ids)
    if (chat) this.addAliases(chat, ids)
    return chat
  }

  contactsFor(jid: string): { name: string | null; notify: string | null; verified_name: string | null; saved: number }[] {
    const ids = [jid, ...this.aliasesOf(jid)]
    const q = this.db.prepare('SELECT name, notify, verified_name, saved FROM contacts WHERE jid = ?')
    return ids.map((i) => q.get(i) as { name: string | null; notify: string | null; verified_name: string | null; saved: number } | undefined).filter((x) => !!x)
  }

  // ---------- messages ----------
  insertMessage(row: Omit<MessageRow, 'stored_at' | 'ai_attempts' | 'confirmed' | 'category' | 'confidence' | 'reason' | 'ai_category' | 'ai_confidence' | 'ai_reason' | 'ai_brand'>): boolean {
    const r = this.db
      .prepare(`INSERT OR IGNORE INTO messages(chat_jid, id, remote_jid, participant, from_me, ts, text, text_hash, biz_name, live, rule_category, rule_score, rule_reason, ai_status, msg_type, stored_at)
        VALUES(@chat_jid, @id, @remote_jid, @participant, @from_me, @ts, @text, @text_hash, @biz_name, @live, @rule_category, @rule_score, @rule_reason, @ai_status, @msg_type, @stored_at)`)
      .run({ ...row, stored_at: this.now() })
    return r.changes > 0
  }

  /** A re-synced message brings text (or at least a type) we could not read before. Returns true if the row changed. */
  fillMissingText(row: Pick<MessageRow, 'chat_jid' | 'id' | 'text' | 'text_hash' | 'msg_type' | 'rule_category' | 'rule_score' | 'rule_reason'>): boolean {
    if (!row.text && !row.msg_type) return false
    return this.db
      .prepare(`UPDATE messages SET text = @text, text_hash = @text_hash, msg_type = @msg_type, rule_category = @rule_category, rule_score = @rule_score, rule_reason = @rule_reason, stored_at = @now
        WHERE chat_jid = @chat_jid AND id = @id AND text IS NULL AND text_hash IS NULL AND (@text IS NOT NULL OR msg_type IS NULL)`)
      .run({ ...row, now: this.now() }).changes > 0
  }

  setMessageVerdict(chatJid: string, id: string, v: { category: Category; confidence: number; reason: string; confirmed: boolean }) {
    this.db
      .prepare('UPDATE messages SET category = ?, confidence = ?, reason = ?, confirmed = ? WHERE chat_jid = ? AND id = ?')
      .run(v.category, v.confidence, v.reason, v.confirmed ? 1 : 0, chatJid, id)
  }

  messagesFor(jid: string, limit = 50): MessageRow[] {
    return this.db.prepare('SELECT * FROM messages WHERE chat_jid = ? ORDER BY ts DESC LIMIT ?').all(jid, limit) as MessageRow[]
  }

  refreshChatCounters(jid: string) {
    this.db
      .prepare(`UPDATE chats SET
        msg_count = (SELECT COUNT(*) FROM messages WHERE chat_jid = @jid),
        last_msg_ts = MAX(COALESCE(last_msg_ts, 0), COALESCE((SELECT MAX(ts) FROM messages WHERE chat_jid = @jid), 0)),
        updated_at = @now
        WHERE jid = @jid`)
      .run({ jid, now: this.now() })
  }

  markReplied(jid: string) {
    this.db.prepare('UPDATE chats SET i_replied = 1 WHERE jid = ?').run(jid)
  }

  /** Most recent message with a complete key, for WhatsApp app-state patches. */
  lastMessageKey(jid: string): MessageKeyRow | undefined {
    const c = this.getChat(jid)
    const stored = this.db.prepare('SELECT id, remote_jid, participant, from_me, ts FROM messages WHERE chat_jid = ? ORDER BY ts DESC LIMIT 1').get(jid) as MessageKeyRow | undefined
    if (c?.anchor_id && c.anchor_remote_jid && c.anchor_ts && c.anchor_ts > (stored?.ts ?? 0)) {
      return { id: c.anchor_id, remote_jid: c.anchor_remote_jid, participant: c.anchor_participant, from_me: c.anchor_from_me ?? 0, ts: c.anchor_ts }
    }
    return stored
  }

  /** Incoming messages whose text could not be read, so important content cannot be ruled out. */
  unreadableCount(jid: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_jid = ? AND from_me = 0 AND text IS NULL AND text_hash IS NULL').get(jid) as { n: number }).n
  }

  // ---------- rules ----------
  rules(): SenderRule[] {
    return this.db.prepare('SELECT id, kind, pattern, action FROM rules ORDER BY id').all() as SenderRule[]
  }

  // ---------- decision facts ----------
  chatFacts(chat: ChatRow): { facts: ChatFacts; messages: MessageFacts[] } {
    const contacts = this.contactsFor(chat.jid)
    const verified = contacts.find((c) => c.verified_name)?.verified_name ?? null
    const savedContact = contacts.find(
      (c) => c.saved && c.name && !(verified && c.name.toLowerCase() === verified.toLowerCase()),
    )
    const rows = this.messagesFor(chat.jid)
    const facts: ChatFacts = {
      jid: chat.jid,
      name: this.displayName(chat, contacts),
      isGroup: !!chat.is_group,
      isSavedContact: !!savedContact && !chat.marketing_thread,
      iReplied: !!chat.i_replied,
      marketingThread: !!chat.marketing_thread,
      identifiers: [chat.jid, chat.wa_jid, ...this.aliasesOf(chat.jid)],
    }
    const messages: MessageFacts[] = rows.map((m) => ({
      fromMe: !!m.from_me,
      text: m.text,
      category: m.category,
      confidence: m.confidence,
      reason: m.reason,
      confirmed: !!m.confirmed,
      aiStatus: m.ai_status,
      hidden: m.msg_type === 'placeholderMessage',
    }))
    // Business names also feed name rules.
    const biz = verified ?? rows.find((m) => m.biz_name)?.biz_name
    if (biz && facts.name && !facts.name.toLowerCase().includes(biz.toLowerCase())) facts.name = `${facts.name} ${biz}`
    else if (biz && !facts.name) facts.name = biz
    return { facts, messages }
  }

  displayName(chat: ChatRow, contacts = this.contactsFor(chat.jid)): string | null {
    const saved = contacts.find((c) => c.saved && c.name)
    if (saved?.name) return saved.name
    if (chat.name) return chat.name
    const c = contacts.find((x) => x.verified_name) ?? contacts.find((x) => x.name) ?? contacts.find((x) => x.notify)
    return c?.verified_name || c?.name || c?.notify || null
  }
}

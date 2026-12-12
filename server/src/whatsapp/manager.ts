import fs from 'node:fs'
import path from 'node:path'
import type { Boom } from '@hapi/boom'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  proto,
  toNumber,
  useSqliteAuthState,
  type AuthenticationState,
  type WAMessage,
  type WASocket,
} from 'baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import type { AppConfig } from '../config.js'
import type { Engine } from '../engine.js'
import { logger } from '../logger.js'
import type { LastMessageRef, WaOps } from '../queue.js'
import { isIgnoredJid, normalizeJid, type ChatInput, type ContactInput, type IncomingMessage } from '../store.js'
import { fetchBusinessNames } from './businessNames.js'
import { extractContent } from './text.js'

export type WaState = 'idle' | 'connecting' | 'qr' | 'open' | 'reconnecting' | 'logged_out'

const FIRST_KEY_BATCH = 50
const NAME_BATCH = 40
const NAME_GAP_MS = 5_000
const NAME_IDLE_MS = 60_000
const NAME_BACKOFF_MS = 10 * 60_000
const NAME_RECHECK_MS = 7 * 24 * 3600_000

export interface SyncStatus {
  phase: 'idle' | 'syncing' | 'complete'
  progress: number | null
  chats: number
  messages: number
  lastEventAt: number | null
}

export function toIncoming(msg: WAMessage): IncomingMessage | null {
  const key = msg.key
  if (!key?.remoteJid || !key.id) return null
  const { text, meaningful, type } = extractContent(msg)
  const tsSec = toNumber(msg.messageTimestamp as number)
  return {
    remoteJid: key.remoteJid,
    remoteJidAlt: key.remoteJidAlt ?? null,
    id: key.id,
    participant: normalizeJid(key.participant) ?? null,
    fromMe: !!key.fromMe,
    ts: tsSec > 0 ? tsSec * 1000 : Date.now(),
    text,
    meaningful: meaningful && !msg.messageStubType,
    msgType: type,
    bizName: msg.verifiedBizName || null,
    pushName: msg.pushName || null,
  }
}

function toChatInput(c: Partial<proto.IConversation> & { id?: string | null }): ChatInput | null {
  if (!c.id) return null
  const mute = c.muteEndTime === undefined || c.muteEndTime === null ? undefined : toNumber(c.muteEndTime as number)
  return {
    id: c.id,
    name: c.name || c.displayName || undefined,
    archived: c.archived ?? undefined,
    mutedUntil: mute === undefined ? undefined : mute || null,
    unreadCount: c.unreadCount ?? undefined,
    conversationTs: c.conversationTimestamp ? toNumber(c.conversationTimestamp as number) * 1000 : undefined,
    pnJid: c.pnJid ?? undefined,
    lidJid: c.lidJid ?? undefined,
    marketingThread: c.isMarketingMessageThread ?? undefined,
  }
}

export class WhatsAppManager implements WaOps {
  state: WaState = 'idle'
  qr: string | null = null
  me: { id: string; name: string | null } | null = null
  lastError: string | null = null
  sync: SyncStatus = { phase: 'idle', progress: null, chats: 0, messages: 0, lastEventAt: null }

  private sock: WASocket | null = null
  private auth: { state: AuthenticationState; saveCreds: () => Promise<void>; close: () => void } | null = null
  private manualStop = false
  private attempts = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private nameTimer: NodeJS.Timeout | null = null
  private baileysLogger: pino.Logger

  constructor(private cfg: AppConfig, private engine: Engine) {
    this.baileysLogger = pino({ level: cfg.baileysLogLevel })
  }

  /** A persisted, paired session exists, so connecting will not need a QR scan. */
  async hasSession(): Promise<boolean> {
    if (!fs.existsSync(this.cfg.authDbPath)) return false
    const auth = await this.openAuth()
    return !!auth.state.creds.me?.id
  }

  private async openAuth() {
    if (!this.auth) {
      fs.mkdirSync(path.dirname(this.cfg.authDbPath), { recursive: true, mode: 0o700 })
      this.auth = await useSqliteAuthState({ dbPath: this.cfg.authDbPath })
    }
    return this.auth
  }

  /** Reconnect automatically on startup only if already paired. Never shows a QR on its own. */
  async init() {
    if (await this.hasSession()) await this.connect()
  }

  async connect() {
    if (this.sock) return
    this.manualStop = false
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.state = this.attempts ? 'reconnecting' : 'connecting'
    this.lastError = null
    const auth = await this.openAuth()

    let version: [number, number, number] | undefined
    try {
      const v = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(5000) })
      version = v.version as [number, number, number]
    } catch {
      version = undefined // fall back to Baileys' bundled version
    }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, this.baileysLogger) },
      logger: this.baileysLogger,
      browser: Browsers.macOS('Desktop'),
      markOnlineOnConnect: false, // keep phone notifications working
      syncFullHistory: this.cfg.syncFullHistory,
      shouldSyncHistoryMessage: ({ syncType }) => this.cfg.syncFullHistory || syncType !== proto.HistorySync.HistorySyncType.FULL,
      shouldIgnoreJid: (jid) => isIgnoredJid(jid),
      generateHighQualityLinkPreview: false,
      // We never send messages, so there is nothing to re-send on retry requests.
      getMessage: async () => undefined,
    })
    this.sock = sock

    // On a new login Baileys uploads 812 keys in one 40 KB frame. On some networks the connection drops
    // during that frame, on every retry, and login never completes. Starting a small upload first makes
    // Baileys wait for it instead of sending its own; WhatsApp asks for more keys when they run low.
    if (auth.state.creds.firstUnuploadedPreKeyId === 1) {
      sock.ws.on('CB:success', () => {
        sock.uploadPreKeys(FIRST_KEY_BATCH).then(
          () => logger.info({ keys: FIRST_KEY_BATCH }, 'uploaded first key batch'),
          (e) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'first key batch failed'),
        )
      })
    }

    sock.ev.on('creds.update', () => void auth.saveCreds())
    sock.ev.process(async (events) => {
      try {
        if (events['connection.update']) await this.onConnection(sock, events['connection.update'])
        if (events['messaging-history.set']) this.onHistory(events['messaging-history.set'])
        if (events['messaging-history.status']) {
          if (events['messaging-history.status'].status === 'complete') this.sync.phase = 'complete'
        }
        if (events['chats.upsert']) this.engine.ingestChats(events['chats.upsert'].map(toChatInput).filter((c): c is ChatInput => !!c))
        if (events['chats.update']) this.engine.ingestChats(events['chats.update'].map((c) => toChatInput(c as proto.IConversation)).filter((c): c is ChatInput => !!c))
        if (events['chats.delete']) this.engine.deleteChats(events['chats.delete'])
        if (events['contacts.upsert']) this.engine.ingestContacts(events['contacts.upsert'] as ContactInput[], false)
        if (events['contacts.update']) {
          const updates = events['contacts.update'].filter((c) => !!c.id).map((c) => ({ ...c, id: c.id! }) as ContactInput)
          this.engine.ingestContacts(updates, false)
        }
        if (events['lid-mapping.update']) {
          this.engine.linkIdentities([events['lid-mapping.update']])
        }
        if (events['groups.upsert']) this.engine.ingestChats(events['groups.upsert'].map((g) => ({ id: g.id, name: g.subject })))
        if (events['groups.update']) this.engine.ingestChats(events['groups.update'].filter((g) => g.id && g.subject).map((g) => ({ id: g.id!, name: g.subject })))
        if (events['messages.upsert']) {
          const { messages, type } = events['messages.upsert']
          const incoming = messages.map(toIncoming).filter((m): m is IncomingMessage => !!m)
          this.engine.ingestMessages(incoming, type === 'notify')
        }
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'error processing WhatsApp events')
      }
    })
  }

  private onHistory(h: { chats: proto.IConversation[]; contacts: ContactInput[]; messages: WAMessage[]; lidPnMappings?: { lid: string; pn: string }[]; progress?: number | null; isLatest?: boolean }) {
    this.sync.phase = 'syncing'
    this.sync.lastEventAt = Date.now()
    if (typeof h.progress === 'number') this.sync.progress = h.progress
    this.engine.linkIdentities(h.lidPnMappings ?? [])
    this.engine.ingestChats(h.chats.map(toChatInput).filter((c): c is ChatInput => !!c))
    this.engine.ingestContacts(h.contacts, true)
    const incoming = h.messages.map(toIncoming).filter((m): m is IncomingMessage => !!m)
    this.sync.messages += this.engine.ingestMessages(incoming, false)
    this.sync.chats += h.chats.length
    if (h.progress === 100) this.sync.phase = 'complete'
    // Chats that came without messages still need a verdict ("history incomplete").
    for (const c of h.chats) {
      const jid = c.id ? this.engine.store.resolve([c.id]) : null
      if (jid) this.engine.evaluateChat(jid)
    }
  }

  private async onConnection(sock: WASocket, u: Partial<import('baileys').ConnectionState>) {
    if (u.qr) {
      this.state = 'qr'
      this.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 280 })
    }
    if (u.connection === 'open') {
      this.state = 'open'
      this.qr = null
      this.attempts = 0
      this.me = sock.user ? { id: sock.user.id, name: sock.user.name ?? sock.user.notify ?? null } : null
      logger.info('WhatsApp connected')
      void this.linkKnownLids(sock)
      this.startNameLookups(sock)
    }
    if (u.connection === 'close') {
      if (this.sock === sock) this.sock = null
      this.stopNameLookups()
      this.qr = null
      const code = (u.lastDisconnect?.error as Boom | undefined)?.output?.statusCode
      const registered = !!this.auth?.state.creds.me?.id
      this.lastError = u.lastDisconnect?.error?.message ?? null
      logger.info({ code }, 'WhatsApp connection closed')
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden) {
        await this.wipeAuth()
        this.state = 'logged_out'
        this.lastError = 'Session ended (logged out from phone or expired). Scan the QR code again.'
        return
      }
      if (this.manualStop) {
        this.state = 'idle'
        return
      }
      if (code === DisconnectReason.connectionReplaced) {
        this.state = 'idle'
        this.lastError = 'Connection replaced by another session. Click Connect to resume.'
        return
      }
      if (!registered && code !== DisconnectReason.restartRequired) {
        // QR expired without a scan: wait for the user instead of looping QR codes forever.
        this.state = 'idle'
        this.lastError = 'QR code expired. Click Connect to get a new one.'
        return
      }
      const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(60_000, 1000 * 2 ** this.attempts)
      this.attempts++
      this.state = 'reconnecting'
      this.reconnectTimer = setTimeout(() => void this.connect().catch((e) => {
        this.lastError = e instanceof Error ? e.message : String(e)
        this.state = 'idle'
      }), delay)
    }
  }

  /** Baileys keeps its own LID -> phone table; apply it to chats we only know by LID. */
  private async linkKnownLids(sock: WASocket) {
    try {
      const lids = (this.engine.store.db.prepare(`SELECT jid FROM chats WHERE jid LIKE '%@lid'`).all() as { jid: string }[])
        .map((r) => r.jid)
        .filter((jid) => !this.engine.store.phoneOf(jid))
      if (!lids.length) return
      const pairs = (await sock.signalRepository.lidMapping.getPNsForLIDs(lids)) ?? []
      this.engine.linkIdentities(pairs)
      logger.info({ requested: lids.length, linked: pairs.length }, 'linked private IDs to phone numbers')
    } catch (e) {
      logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'linking private IDs failed')
    }
  }

  private stopNameLookups() {
    if (this.nameTimer) clearTimeout(this.nameTimer)
    this.nameTimer = null
  }

  /** Look up business names in small, spaced batches. Idle when every chat has been checked. */
  private startNameLookups(sock: WASocket) {
    this.stopNameLookups()
    const run = async () => {
      let next = NAME_IDLE_MS
      try {
        await this.linkKnownLids(sock)
        const batch = this.engine.store.chatsNeedingNames(NAME_BATCH, Date.now() - NAME_RECHECK_MS)
        if (batch.length) {
          const names = await fetchBusinessNames(sock, batch.map((b) => b.lookup))
          this.engine.applyBusinessNames(batch.map((b) => b.jid), names)
          logger.info({ checked: batch.length, found: names.size }, 'business name lookup')
          next = NAME_GAP_MS
        }
      } catch (e) {
        logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'business name lookup failed; retrying later')
        next = NAME_BACKOFF_MS
      }
      if (this.sock === sock && this.state === 'open') this.nameTimer = setTimeout(() => void run(), next)
    }
    this.nameTimer = setTimeout(() => void run(), NAME_GAP_MS)
  }

  /** Close the connection but keep the session (no QR needed to reconnect). */
  async disconnect() {
    this.manualStop = true
    this.stopNameLookups()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    const s = this.sock
    this.sock = null
    this.state = 'idle'
    this.qr = null
    if (s) await s.end(undefined)
  }

  /** Unlink this device from WhatsApp and delete local credentials. */
  async logout() {
    this.manualStop = true
    const s = this.sock
    this.sock = null
    try {
      if (s) await s.logout()
    } catch {
      /* already closed */
    }
    await this.wipeAuth()
    this.state = 'logged_out'
    this.me = null
  }

  private async wipeAuth() {
    try {
      this.auth?.close()
    } catch {
      /* ignore */
    }
    this.auth = null
    for (const f of [this.cfg.authDbPath, `${this.cfg.authDbPath}-wal`, `${this.cfg.authDbPath}-shm`]) fs.rmSync(f, { force: true })
  }

  // ---------- WaOps ----------
  isReady() {
    return this.state === 'open' && !!this.sock
  }

  private requireSock(): WASocket {
    if (!this.sock || this.state !== 'open') throw new Error('WhatsApp is not connected')
    return this.sock
  }

  async archive(waJid: string, archive: boolean, last: LastMessageRef) {
    await this.requireSock().chatModify({ archive, lastMessages: [last] }, waJid)
  }

  async mute(waJid: string, until: number | null) {
    await this.requireSock().chatModify({ mute: until }, waJid)
  }

  async deleteChat(waJid: string, last: LastMessageRef) {
    // Deletes the chat for this account only ("delete chat" on the phone). Never "delete for everyone".
    await this.requireSock().chatModify({ delete: true, lastMessages: [last] }, waJid)
  }

  status() {
    return { state: this.state, qr: this.qr, me: this.me, lastError: this.lastError, sync: this.sync }
  }
}

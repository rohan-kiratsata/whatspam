export type Category = 'personal' | 'important' | 'promotional' | 'unknown'
export type Mode = 'off' | 'archive' | 'delete'
export type ActionType = 'archive' | 'unarchive' | 'mute' | 'unmute' | 'delete'

export interface Settings {
  mode: Mode
  paused: boolean
  muteArchived: boolean
  protectContacts: boolean
  protectGroups: boolean
  promoKeywords: string[]
  protectedKeywords: string[]
  deleteOptIn: boolean
  automationEnabledAt: number | null
  ai: { enabled: boolean; consent: boolean; model: string; apiKeySet: boolean; apiKeyHint: string }
}

export interface Status {
  whatsapp: {
    state: 'idle' | 'connecting' | 'qr' | 'open' | 'reconnecting' | 'logged_out'
    qr: string | null
    me: { id: string; name: string | null } | null
    lastError: string | null
    sync: { phase: 'idle' | 'syncing' | 'complete'; progress: number | null; chats: number; messages: number; lastEventAt: number | null }
  }
  settings: Settings
  stats: { messagesScanned: number; promotionsDetected: number; chatsCleaned: number; importantProtected: number }
  tabCounts: Record<string, number>
  queue: Record<string, number>
  ai: { active: boolean; reason: string; model: string; pending: number }
}

export interface Chat {
  jid: string
  name: string
  phone: string | null
  preview: string | null
  category: Category
  reason: string | null
  confidence: number | null
  lastTs: number | null
  isGroup: boolean
  archived: boolean
  archivedByApp: boolean
  muted: boolean
  isProtected: boolean
  autoEligible: boolean
  historyIncomplete: boolean
  msgCount: number
  pendingAction: string | null
}

export interface ActionRow {
  id: number
  chat_jid: string
  chat_name: string | null
  action: ActionType
  source: 'auto' | 'manual' | 'scan'
  reason: string | null
  batch_id: string | null
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  attempts: number
  error: string | null
  created_at: number
  updated_at: number
}

export interface Rule {
  id: number
  kind: 'sender' | 'name' | 'keyword'
  pattern: string
  action: 'keep' | 'archive' | 'review'
  created_at: number
}

export interface AiInfo {
  allowedByEnv: boolean
  effective: { active: boolean; reason: string; model: string }
  settings: Settings['ai']
  models: string[]
  stats: {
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
  pending: number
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

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
}

export let onUnauthorized: () => void = () => {}
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401 && path !== '/login') onUnauthorized()
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status)
  return data as T
}

export function timeAgo(ts: number | null | undefined): string {
  if (!ts) return '—'
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  const d = new Date(ts)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })
}

export function fullTime(ts: number | null | undefined): string {
  return ts ? new Date(ts).toLocaleString() : ''
}

import { type DB, getJson, setJson } from './db.js'

export type AutomationMode = 'off' | 'archive' | 'delete'

export interface Settings {
  mode: AutomationMode
  paused: boolean
  muteArchived: boolean
  protectContacts: boolean
  protectGroups: boolean
  promoKeywords: string[]
  protectedKeywords: string[]
  /** Explicit opt-in required before any permanent deletion (manual or automatic). */
  deleteOptIn: boolean
  /** Messages received before this moment never trigger automation. */
  automationEnabledAt: number | null
  ai: {
    enabled: boolean
    consent: boolean
    model: string
    apiKey: string
  }
}

export const DEFAULT_SETTINGS: Settings = {
  mode: 'off',
  paused: false,
  muteArchived: false,
  protectContacts: true,
  protectGroups: true,
  promoKeywords: [],
  protectedKeywords: [],
  deleteOptIn: false,
  automationEnabledAt: null,
  ai: { enabled: false, consent: false, model: '', apiKey: '' },
}

export class SettingsStore {
  private cache: Settings | null = null
  constructor(private db: DB) {}

  get(): Settings {
    if (!this.cache) {
      const stored = getJson<Partial<Settings>>(this.db, 'settings', {})
      this.cache = { ...DEFAULT_SETTINGS, ...stored, ai: { ...DEFAULT_SETTINGS.ai, ...(stored.ai || {}) } }
    }
    return this.cache
  }

  update(patch: Partial<Settings>): Settings {
    const cur = this.get()
    const next: Settings = { ...cur, ...patch, ai: { ...cur.ai, ...(patch.ai || {}) } }
    // Record when automation starts so pre-existing conversations are never auto-modified.
    if (cur.mode === 'off' && next.mode !== 'off') next.automationEnabledAt = Date.now()
    if (next.mode === 'off') next.automationEnabledAt = null
    if (next.mode === 'delete' && !next.deleteOptIn) throw new Error('Auto Delete requires explicit permanent-deletion opt-in')
    if (!next.deleteOptIn && next.mode === 'delete') next.mode = 'off'
    setJson(this.db, 'settings', next)
    this.cache = next
    return next
  }

  /** Settings safe to send to the browser (API key masked). */
  public(): Omit<Settings, 'ai'> & { ai: Omit<Settings['ai'], 'apiKey'> & { apiKeySet: boolean; apiKeyHint: string } } {
    const s = this.get()
    const { apiKey, ...ai } = s.ai
    return { ...s, ai: { ...ai, apiKeySet: !!apiKey, apiKeyHint: apiKey ? `…${apiKey.slice(-4)}` : '' } }
  }
}

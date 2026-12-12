import type { ChatDecision } from './classifier/decision.js'
import type { Settings } from './settings.js'

export type ActionType = 'archive' | 'unarchive' | 'mute' | 'unmute' | 'delete'

export interface ChatState {
  archived: boolean
  deleted: boolean
  isGroup: boolean
}

export interface AutomationTrigger {
  /** A newly received (live) message triggered this evaluation. */
  live: boolean
  /** Timestamp (ms) of the newest triggering message. */
  messageTs: number
}

/**
 * Decide whether automation should act on a chat. Pure.
 * Only live messages received after automation was enabled can trigger actions; history sync,
 * scans and reconnect catch-up of old messages never do.
 */
export function planAutomation(settings: Settings, chat: ChatState, decision: ChatDecision, trigger: AutomationTrigger): ActionType | null {
  if (settings.mode === 'off' || settings.paused) return null
  if (!trigger.live) return null
  if (!settings.automationEnabledAt || trigger.messageTs < settings.automationEnabledAt) return null
  if (chat.deleted) return null
  if (decision.isProtected || !decision.autoEligible || decision.category !== 'promotional') return null
  if (chat.isGroup && settings.protectGroups) return null
  if (settings.mode === 'delete') return settings.deleteOptIn ? 'delete' : null
  if (settings.mode === 'archive') return chat.archived ? null : 'archive'
  return null
}

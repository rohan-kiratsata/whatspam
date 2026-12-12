/**
 * Local decision engine. Combines per-message classifications, sender context,
 * user rules and settings into a chat-level verdict. Pure; no I/O.
 *
 * The AI model never decides actions directly: its output is just another input here,
 * and every protection rule below runs after it.
 */
import { type Category, type RuleResult, LOCAL_CONFIRM_CONFIDENCE } from './rules.js'

export type AiCategory = 'PERSONAL' | 'WORK' | 'TRANSACTIONAL' | 'PROMOTIONAL' | 'SPAM' | 'SCAM' | 'UNKNOWN'
export type AiStatus = 'off' | 'skipped' | 'pending' | 'done' | 'error' | 'failed'

export interface AiResult {
  category: AiCategory
  confidence: number
  reason: string
  brand?: string | null
}

export interface MessageVerdict {
  category: Category
  confidence: number
  reason: string
  /** Strong enough to justify automatic cleanup on its own. */
  confirmed: boolean
}

/** Combine the local rule result with an optional AI result. Local "important" always wins. */
export function combineMessage(local: RuleResult, ai: AiResult | null, aiThreshold: number): MessageVerdict {
  const localConfirmed = local.category === 'promotional' && local.confidence >= LOCAL_CONFIRM_CONFIDENCE
  if (local.category === 'important') return { category: 'important', confidence: local.confidence, reason: local.reason, confirmed: false }
  if (!ai || ai.category === 'UNKNOWN') {
    return { category: local.category, confidence: local.confidence, reason: local.reason, confirmed: localConfirmed }
  }
  const aiReason = `AI: ${ai.reason}`.slice(0, 200)
  switch (ai.category) {
    case 'TRANSACTIONAL':
      return { category: 'important', confidence: ai.confidence, reason: aiReason, confirmed: false }
    case 'PERSONAL':
    case 'WORK':
      return { category: 'personal', confidence: ai.confidence, reason: aiReason, confirmed: false }
    case 'PROMOTIONAL':
    case 'SPAM':
    case 'SCAM': {
      const label = ai.category === 'PROMOTIONAL' ? '' : ` [${ai.category.toLowerCase()}]`
      if (ai.confidence >= aiThreshold) {
        return { category: 'promotional', confidence: ai.confidence, reason: aiReason + label, confirmed: true }
      }
      if (local.category === 'promotional') {
        return { category: 'promotional', confidence: Math.max(local.confidence, ai.confidence), reason: `${local.reason}; AI agrees (low confidence)`, confirmed: localConfirmed }
      }
      return { category: 'unknown', confidence: ai.confidence, reason: `${aiReason} (below confidence threshold)`, confirmed: false }
    }
  }
  return { category: local.category, confidence: local.confidence, reason: local.reason, confirmed: localConfirmed }
}

export interface ChatFacts {
  jid: string
  name: string | null
  isGroup: boolean
  isSavedContact: boolean
  iReplied: boolean
  /** WhatsApp itself flags this conversation as a marketing thread. */
  marketingThread?: boolean
  /** Alternate identifiers (PN/LID) and phone digits used for sender rules. */
  identifiers: string[]
}

export interface MessageFacts {
  fromMe: boolean
  text: string | null
  category: Category | null
  confidence: number | null
  reason: string | null
  confirmed: boolean
  aiStatus: AiStatus
  /** WhatsApp withheld the text from linked devices. */
  hidden?: boolean
}

export interface SenderRule {
  id: number
  kind: 'sender' | 'name' | 'keyword'
  pattern: string
  action: 'keep' | 'archive' | 'review'
}

export interface DecisionSettings {
  protectContacts: boolean
  protectGroups: boolean
}

export interface ChatDecision {
  category: Category
  reason: string
  confidence: number
  /** Protected chats are never modified automatically. */
  isProtected: boolean
  /** Safe to clean automatically when automation is on. */
  autoEligible: boolean
  historyIncomplete: boolean
}

const digits = (s: string) => s.replace(/\D/g, '')

export function ruleMatches(rule: SenderRule, chat: ChatFacts, messages: MessageFacts[]): boolean {
  const p = rule.pattern.trim().toLowerCase()
  if (!p) return false
  if (rule.kind === 'sender') {
    const pd = digits(p)
    return chat.identifiers.some((id) => {
      const l = id.toLowerCase()
      if (l === p) return true
      const user = l.split('@')[0].split(':')[0]
      return pd.length >= 6 && (digits(user) === pd || (pd.length >= 10 && digits(user).endsWith(pd)))
    })
  }
  if (rule.kind === 'name') return !!chat.name && chat.name.toLowerCase().includes(p)
  return messages.some((m) => !m.fromMe && !!m.text && m.text.toLowerCase().includes(p))
}

export function decideChat(
  chat: ChatFacts,
  messages: MessageFacts[],
  rules: SenderRule[],
  settings: DecisionSettings,
): ChatDecision {
  const incoming = messages.filter((m) => !m.fromMe && m.category)
  const historyIncomplete = incoming.length === 0
  const matched = rules.filter((r) => ruleMatches(r, chat, messages))
  const senderRule = (a: SenderRule['action']) => matched.find((r) => r.kind === 'sender' && r.action === a)
  const anyRule = (a: SenderRule['action']) => matched.find((r) => r.action === a)
  const base = { historyIncomplete }
  const keep = (category: Category, reason: string): ChatDecision => ({ ...base, category, reason, confidence: 1, isProtected: true, autoEligible: false })

  const keepRule = anyRule('keep')
  if (keepRule) return keep('personal', `Rule: always keep (${keepRule.kind} "${keepRule.pattern}")`)
  if (chat.isGroup && settings.protectGroups) return keep('personal', 'Group chat (protected)')

  const important = incoming.find((m) => m.category === 'important')
  // An explicit sender-identifier archive rule may override contact/replied protection, never important protection.
  const explicitArchive = senderRule('archive')
  if (!explicitArchive) {
    if (chat.isSavedContact && settings.protectContacts) return keep('personal', 'Saved contact (protected)')
    if (chat.iReplied) return keep('personal', 'You have replied in this chat')
  }
  if (important) return keep('important', `Contains important message: ${important.reason ?? 'transactional'}`)

  const reviewRule = anyRule('review')
  if (reviewRule) {
    return { ...base, category: 'unknown', reason: `Rule: always review (${reviewRule.kind} "${reviewRule.pattern}")`, confidence: 0.5, isProtected: true, autoEligible: false }
  }

  const aiBusy = incoming.some((m) => m.aiStatus === 'pending')
  const aiFailed = incoming.some((m) => m.aiStatus === 'error' || m.aiStatus === 'failed')

  const archiveRule = explicitArchive ?? anyRule('archive')
  if (archiveRule) {
    // Rules mark promotions; never archive on a rule while a message is still being classified.
    return {
      ...base,
      category: 'promotional',
      reason: `Rule: always archive promotions (${archiveRule.kind} "${archiveRule.pattern}")`,
      confidence: 1,
      isProtected: false,
      autoEligible: incoming.length > 0 && !aiBusy,
    }
  }

  // WhatsApp's own marketing flag is enough to propose a chat for review, never to clean it automatically:
  // the thread may contain messages we could not read or recognise.
  const flagged = (detail: string): ChatDecision => ({
    ...base, category: 'promotional', reason: `WhatsApp marks this as a marketing chat (${detail})`, confidence: 0.6, isProtected: false, autoEligible: false,
  })

  if (incoming.length === 0) {
    if (chat.marketingThread) return flagged('no messages synced')
    return { ...base, category: 'unknown', reason: 'No message history synced for this chat', confidence: 0, isProtected: false, autoEligible: false }
  }

  const personal = incoming.find((m) => m.category === 'personal')
  if (personal) return keep('personal', personal.reason ?? 'Personal conversation')

  const promos = incoming.filter((m) => m.category === 'promotional')
  const unknowns = incoming.filter((m) => m.category === 'unknown')
  if (promos.length > 0 && promos.length >= unknowns.length) {
    const best = promos.reduce((a, b) => ((b.confidence ?? 0) > (a.confidence ?? 0) ? b : a))
    const confirmed = promos.some((m) => m.confirmed)
    let reason = best.reason ?? 'Promotional content'
    if (aiBusy) reason += ' (AI classification pending)'
    else if (aiFailed) reason += ' (AI unavailable — preserved)'
    return {
      ...base,
      category: 'promotional',
      reason,
      confidence: best.confidence ?? 0,
      isProtected: false,
      autoEligible: confirmed && !aiBusy && !aiFailed && !incoming.some((m) => m.hidden),
    }
  }
  if (chat.marketingThread && !aiBusy) return flagged(incoming.some((m) => m.text) ? 'text alone is not conclusive' : 'message text unavailable')
  const sample = unknowns[0]
  return {
    ...base,
    category: 'unknown',
    reason: aiBusy ? 'Awaiting AI classification' : (sample?.reason ?? 'Not enough signals to classify'),
    confidence: sample?.confidence ?? 0,
    isProtected: false,
    autoEligible: false,
  }
}

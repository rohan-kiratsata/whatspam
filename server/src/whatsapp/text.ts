import { normalizeMessageContent, type WAMessage } from 'baileys'

const MAX_TEXT = 2000

/** WhatsApp replaces some business messages with this on linked devices; the text is only on the phone. */
export const HIDDEN_TYPE = 'placeholderMessage'

export interface ExtractedContent {
  /** Text (body or caption) or null if none. */
  text: string | null
  /** True when the message is a real user-visible message (not protocol/reaction/etc). */
  meaningful: boolean
  /** Baileys content type, e.g. "templateMessage". No content; used for diagnostics. */
  type: string | null
}

/** Wrappers that can accompany real content and carry nothing user-visible themselves. */
const ENVELOPE = new Set(['messageContextInfo', 'senderKeyDistributionMessage', 'fastRatchetKeySenderKeyDistributionMessage'])
const NON_CONTENT = new Set([
  'protocolMessage', 'reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage',
  'deviceSentMessage', 'encEventResponseMessage', 'encCommentMessage',
])

/** Fields that hold user-visible text across template, interactive, list, button, product and media messages. */
const TEXT_KEYS = new Set([
  'conversation', 'text', 'caption', 'title', 'subtitle', 'description', 'contentText', 'footerText', 'hydratedTitleText',
  'hydratedContentText', 'hydratedFooterText', 'displayText', 'message', 'params',
])
/** Never descend here: quoted messages are somebody else's text, the rest is binary or tracking data. */
const SKIP_KEYS = new Set(['contextInfo', 'messageContextInfo', 'quotedMessage', 'urlTrackingMap', 'senderKeyDistributionMessage', 'bloksWidget'])

function collect(node: unknown, out: string[], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 9 || ArrayBuffer.isView(node)) return
  if (Array.isArray(node)) {
    for (const v of node) collect(v, out, depth + 1)
    return
  }
  for (const [k, v] of Object.entries(node)) {
    if (SKIP_KEYS.has(k) || v === null || v === undefined) continue
    if (typeof v === 'string') {
      if (TEXT_KEYS.has(k)) out.push(v)
      else if (k === 'buttonParamsJson') {
        try {
          const label = (JSON.parse(v) as { display_text?: unknown }).display_text
          if (typeof label === 'string') out.push(label)
        } catch {
          /* malformed button; ignore */
        }
      }
    } else if (k === 'params' && Array.isArray(v)) out.push(...v.filter((x): x is string => typeof x === 'string'))
    else collect(v, out, depth + 1)
  }
}

/** Extract classifiable text from a Baileys message without downloading any media. */
export function extractContent(msg: Pick<WAMessage, 'message'>): ExtractedContent {
  const m = normalizeMessageContent(msg.message)
  if (!m) return { text: null, meaningful: false, type: null }
  const entries = Object.entries(m).filter(([k, v]) => v !== null && v !== undefined && !ENVELOPE.has(k))
  const type = entries[0]?.[0] ?? null
  if (!type || entries.some(([k]) => NON_CONTENT.has(k))) return { text: null, meaningful: false, type }

  const parts: string[] = []
  for (const [k, v] of entries) {
    if (k === 'conversation') parts.push(String(v))
    // Only the typed text: title/description here are the linked page's preview.
    else if (k === 'extendedTextMessage') parts.push(m.extendedTextMessage?.text ?? '')
    else {
      if (k.startsWith('pollCreationMessage')) parts.push((v as { name?: string }).name ?? '')
      collect(v, parts)
    }
  }
  const text = [...new Set(parts.map((p) => p.trim()).filter(Boolean))].join('\n')
  return { text: text ? text.slice(0, MAX_TEXT) : null, meaningful: true, type }
}

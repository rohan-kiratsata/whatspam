import { describe, expect, it } from 'vitest'
import { combineMessage, decideChat, type ChatFacts, type MessageFacts, type SenderRule } from '../src/classifier/decision.js'
import { classifyText } from '../src/classifier/rules.js'

const S = { protectContacts: true, protectGroups: true }
const chat = (over: Partial<ChatFacts> = {}): ChatFacts => ({
  jid: '919800000001@s.whatsapp.net', name: 'GIVA Jewellery', isGroup: false, isSavedContact: false, iReplied: false,
  identifiers: ['919800000001@s.whatsapp.net', '1234567@lid'], ...over,
})
const m = (text: string, over: Partial<MessageFacts> = {}): MessageFacts => {
  const v = combineMessage(classifyText(text), null, 0.95)
  return { fromMe: false, text, category: v.category, confidence: v.confidence, reason: v.reason, confirmed: v.confirmed, aiStatus: 'off', ...over }
}
const PROMO = 'Black Friday sale! Flat 50% off on all jewellery. Shop now'
const EMI = 'Your EMI of Rs 4,500 is due on 05-Dec.'

describe('decideChat', () => {
  it('confirmed promotional chat is auto-eligible', () => {
    const d = decideChat(chat(), [m(PROMO)], [], S)
    expect(d.category).toBe('promotional')
    expect(d.autoEligible).toBe(true)
    expect(d.isProtected).toBe(false)
  })

  it('saved contact is protected even with promo text', () => {
    const d = decideChat(chat({ isSavedContact: true }), [m(PROMO)], [], S)
    expect(d.category).toBe('personal')
    expect(d.isProtected).toBe(true)
    expect(d.autoEligible).toBe(false)
  })

  it('saved contact protection can be turned off', () => {
    const d = decideChat(chat({ isSavedContact: true }), [m(PROMO)], [], { ...S, protectContacts: false })
    expect(d.category).toBe('promotional')
  })

  it('groups are protected', () => {
    const d = decideChat(chat({ isGroup: true }), [m(PROMO)], [], S)
    expect(d.isProtected).toBe(true)
  })

  it('chats I replied in are protected', () => {
    const d = decideChat(chat({ iReplied: true }), [m(PROMO), m('ok thanks', { fromMe: true })], [], S)
    expect(d.category).toBe('personal')
    expect(d.isProtected).toBe(true)
  })

  it('mixed promotional + important conversation is preserved', () => {
    const d = decideChat(chat(), [m(PROMO), m(PROMO), m(EMI)], [], S)
    expect(d.category).toBe('important')
    expect(d.isProtected).toBe(true)
    expect(d.autoEligible).toBe(false)
  })

  it('unknown sender with neutral message is not spam', () => {
    const d = decideChat(chat({ name: null }), [m('Hi, is this Asha? Got your number from Priya')], [], S)
    expect(d.category).toBe('unknown')
    expect(d.autoEligible).toBe(false)
  })

  it('chat with no synced messages is unknown and flagged incomplete', () => {
    const d = decideChat(chat(), [], [], S)
    expect(d.category).toBe('unknown')
    expect(d.historyIncomplete).toBe(true)
    expect(d.autoEligible).toBe(false)
  })

  it('weak single promo message is not auto-eligible', () => {
    const d = decideChat(chat(), [m('Special offer for you, check our store')], [], S)
    expect(d.autoEligible).toBe(false)
  })
})

describe('sender rules', () => {
  const rule = (kind: SenderRule['kind'], pattern: string, action: SenderRule['action']): SenderRule => ({ id: 1, kind, pattern, action })

  it('name rule archives promotions from different numbers', () => {
    const r = [rule('name', 'giva', 'archive')]
    const a = decideChat(chat({ jid: '911111111111@s.whatsapp.net', identifiers: ['911111111111@s.whatsapp.net'] }), [m('New collection is here')], r, S)
    const b = decideChat(chat({ jid: '922222222222@s.whatsapp.net', identifiers: ['922222222222@s.whatsapp.net'] }), [m('Hello!')], r, S)
    expect(a.category).toBe('promotional')
    expect(a.autoEligible).toBe(true)
    expect(b.category).toBe('promotional')
  })

  it('name rule never overrides important-message protection', () => {
    const d = decideChat(chat(), [m(PROMO), m('Your order #A123 has been shipped')], [rule('name', 'giva', 'archive')], S)
    expect(d.category).toBe('important')
    expect(d.isProtected).toBe(true)
  })

  it('name rule does not override saved-contact protection', () => {
    const d = decideChat(chat({ isSavedContact: true }), [m(PROMO)], [rule('name', 'giva', 'archive')], S)
    expect(d.isProtected).toBe(true)
  })

  it('explicit sender (number) rule overrides replied protection but not important', () => {
    const r = [rule('sender', '+91 98000 00001', 'archive')]
    expect(decideChat(chat({ iReplied: true }), [m(PROMO)], r, S).category).toBe('promotional')
    expect(decideChat(chat({ iReplied: true }), [m(EMI)], r, S).category).toBe('important')
  })

  it('sender rule matches LID identifier', () => {
    const d = decideChat(chat(), [m('hello')], [rule('sender', '1234567@lid', 'keep')], S)
    expect(d.isProtected).toBe(true)
  })

  it('keep rule protects', () => {
    const d = decideChat(chat(), [m(PROMO)], [rule('name', 'giva', 'keep')], S)
    expect(d.category).toBe('personal')
    expect(d.autoEligible).toBe(false)
  })

  it('review rule prevents automation', () => {
    const d = decideChat(chat(), [m(PROMO)], [rule('keyword', 'jewellery', 'review')], S)
    expect(d.autoEligible).toBe(false)
    expect(d.isProtected).toBe(true)
  })
})

describe('AI combination', () => {
  const local = (t: string) => classifyText(t)
  it('local important always wins over AI promotional', () => {
    const v = combineMessage(local(EMI), { category: 'PROMOTIONAL', confidence: 0.99, reason: 'x' }, 0.95)
    expect(v.category).toBe('important')
  })
  it('AI transactional protects a locally-promotional message', () => {
    const v = combineMessage(local('Get 20% off. Your SIP of Rs 5000 is processed'), { category: 'TRANSACTIONAL', confidence: 0.9, reason: 'sip' }, 0.95)
    expect(v.category).toBe('important')
  })
  it('AI promo above threshold is confirmed', () => {
    const v = combineMessage(local('hello there'), { category: 'PROMOTIONAL', confidence: 0.97, reason: 'ad' }, 0.95)
    expect(v).toMatchObject({ category: 'promotional', confirmed: true })
  })
  it('AI promo below threshold on neutral text stays unknown', () => {
    const v = combineMessage(local('hello there'), { category: 'SPAM', confidence: 0.8, reason: 'maybe' }, 0.95)
    expect(v.category).toBe('unknown')
    expect(v.confirmed).toBe(false)
  })
  it('AI failure preserves the conversation', () => {
    const d = decideChat(chat(), [m(PROMO, { aiStatus: 'failed' })], [], S)
    expect(d.autoEligible).toBe(false)
  })
  it('pending AI defers automation', () => {
    const d = decideChat(chat(), [m(PROMO, { aiStatus: 'pending' })], [], S)
    expect(d.autoEligible).toBe(false)
  })
})

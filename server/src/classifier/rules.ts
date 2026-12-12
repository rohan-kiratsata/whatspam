/**
 * Local, rule-based message classifier. Pure functions, no I/O.
 *
 * Transactional ("important") signals always take priority over promotional ones:
 * a bank alert with a cashback footer is still a bank alert.
 */

export type Category = 'personal' | 'important' | 'promotional' | 'unknown'

export interface RuleResult {
  category: Category
  /** 0..1 confidence of the category. */
  confidence: number
  reason: string
  /** Raw promotional score (sum of signal weights). */
  promoScore: number
  /** True when an OTP/verification code was detected (never send to AI, mask in UI). */
  otp: boolean
}

export interface RuleContext {
  /** Sender is a verified WhatsApp Business account. */
  isBusiness?: boolean
  promoKeywords?: string[]
  protectedKeywords?: string[]
}

interface Signal {
  re: RegExp
  label: string
}

interface WeightedSignal extends Signal {
  w: number
}

// ---------- Important / transactional ----------
const AMOUNT = String.raw`(?:rs\.?|inr|₹|rupees?)\s?[\d,]+(?:\.\d+)?`

const OTP_RE = [
  /\b(?:otp|one[\s-]?time[\s-]?(?:password|passcode|pin)|verification code|security code|login code|auth(?:entication)? code|confirmation code|passcode)\b/i,
  /\b\d{4,8}\b\s+is\s+(?:your|the)\s+(?:\w+\s+){0,3}(?:code|otp|pin)\b/i,
  /\bcode\s*(?:is|:)\s*\d{4,8}\b/i,
  /ओटीपी|सत्यापन कोड/,
]

const IMPORTANT: Signal[] = [
  // Security
  { re: /\b(?:unauthori[sz]ed|suspicious (?:login|activity|transaction)|new (?:device|login|sign[\s-]?in)|password (?:was |has been )?(?:changed|reset)|account (?:is |has been )?(?:locked|blocked|frozen|suspended)|never share (?:your|this)|do not share (?:your|this|it)|if (?:this was )?not (?:done by )?you)\b/i, label: 'Security alert' },
  // Banking transactions
  { re: new RegExp(String.raw`\b(?:debited|credited|withdrawn|spent|deducted|transferred|paid)\b[^.\n]{0,60}${AMOUNT}|${AMOUNT}[^.\n]{0,60}\b(?:debited|credited|withdrawn|spent|deducted|transferred|paid)\b`, 'i'), label: 'Bank transaction' },
  { re: /\b(?:a\/c|acct|account)\s*(?:no\.?|number)?\s*[x*]+\d{2,6}\b|\b(?:avl\.?|available) (?:bal|balance|limit)\b|\b(?:upi ref|txn (?:id|no)|transaction (?:id|ref)|utr|neft|imps|rtgs)\b/i, label: 'Bank transaction' },
  // EMI / card / bill obligations
  { re: /\bemi\b[^.\n]{0,40}\b(?:due|overdue|bounced?|missed|unpaid|pending|deducted|debited|reminder|payable)\b|\b(?:due|overdue|bounced?|missed|unpaid)\b[^.\n]{0,40}\bemi\b|\bemi (?:of|amount) (?:rs\.?|inr|₹)/i, label: 'EMI reminder' },
  { re: /\b(?:credit card|card ending|card no\.?|card xx)[^.\n]{0,80}\b(?:due|overdue|statement|outstanding|minimum|payment (?:is )?(?:due|overdue|received)|bill)\b|\b(?:payment|bill|dues?|amount) (?:is |was |of [^.\n]{0,25})?(?:overdue|past due|due (?:on|by|today|tomorrow))\b|\b(?:minimum|total) (?:amount )?due\b|\boutstanding (?:amount|balance|dues?)\b|\blate (?:payment )?fee\b|\bstatement (?:is )?(?:generated|ready)\b|\bauto[\s-]?debit\b|\bnach\b|\be-?mandate\b/i, label: 'Payment due reminder' },
  { re: /\bpayment (?:of [^.\n]{0,25})?(?:is |was |has been )?(?:successful|received|confirmed|failed|declined)\b|\brecharge (?:of [^.\n]{0,25})?(?:is |was )?successful\b|\b(?:invoice|receipt) (?:no|number|#)|\bbill (?:no|number)\b/i, label: 'Payment confirmation' },
  // Orders / delivery
  { re: /\border\s*(?:#|no\.?|number|id)\s*:?\s*[\w-]*\d|\b(?:order|item|package|parcel|shipment)s?\b(?:\s+[^\s.]+){0,6}?\s+(?:has been|have been|is|was|are|were)\s+(?:successfully\s+|now\s+)?(?:placed|confirmed|shipped|dispatched|delivered|out for delivery|cancell?ed|returned|picked up|in transit)\b|\bout for delivery\b|\b(?:tracking|awb|consignment) (?:id|no|number)\b|\bdelivery (?:otp|partner|agent|executive|attempt)\b|\brefund (?:of [^.\n]{0,25})?(?:has been |is )?(?:initiated|processed|credited|completed)\b/i, label: 'Order / delivery update' },
  // Insurance
  { re: /\bpolicy\s*(?:no\.?|number|#)|\bpolicy (?:has been |is )?(?:issued|renewed|lapsed|due|expir(?:ed|ing|es))\b|\bpremium (?:of [^.\n]{0,25})?(?:is )?(?:due|paid|received|overdue)\b|\bclaim\s*(?:no\.?|number|id|status|(?:has been |is )?(?:approved|settled|registered|rejected|intimated))\b/i, label: 'Insurance update' },
  // Applications / KYC
  { re: /\bapplication\s*(?:no\.?|number|id|status|ref)\b|\b(?:your|the)\s+(?:[\w-]+\s+){0,3}application\b[^.\n]{0,50}\b(?:received|submitted|under review|approved|rejected|processed|shortlisted|on hold|in progress|pending|status)\b|\bkyc (?:is |has been )?(?:verified|pending|rejected|completed|approved|updated|due)\b|\bloan (?:has been |is )?(?:approved|disbursed|sanctioned|closed|foreclosed)\b|\b(?:loan|account) (?:a\/c )?(?:no\.?|number)\s*[x*\d]/i, label: 'Application status' },
  // Travel / bookings / appointments
  { re: /\bpnr\b|\bboarding pass\b|\bbooking (?:id|no\.?|reference|(?:is |has been )?(?:confirmed|cancell?ed))\b|\b(?:ticket|appointment|reservation) (?:is |has been )?(?:confirmed|booked|cancell?ed|rescheduled)\b|\bflight [a-z0-9]{2}\s?\d{2,4}\b/i, label: 'Booking / appointment' },
  // Hindi transactional
  { re: /डेबिट|क्रेडिट किया|खाते से|बकाया राशि|किस्त (?:देय|बाकी)|भुगतान (?:देय|बाकी|प्राप्त)|आपका ऑर्डर|डिलीवर/, label: 'Transactional (Hindi)' },
]

// ---------- Promotional ----------
const STRONG = 0.5
const WEAK = 0.25

const PROMO: WeightedSignal[] = [
  { re: /\b(?:flat|upto|up to|min(?:imum)?|extra|get|save)\s*(?:rs\.?\s?|₹\s?)?\d{1,3}\s?%\s*(?:off|discount|cashback)?|\b\d{1,3}\s?%\s*(?:off|discount|cashback)\b/i, label: 'discount', w: STRONG },
  { re: /\b(?:black friday|cyber monday|big billion|great indian|end of season|eoss|mega sale|grand sale|clearance sale|flash sale|super sale|festive sale|diwali sale|holi sale|new year sale|republic day sale|independence day sale)\b/i, label: 'sale event', w: STRONG },
  { re: /\b(?:coupon|promo ?code|voucher|use code|apply code|redeem (?:now|code))\b/i, label: 'coupon', w: STRONG },
  { re: /\b(?:pre[\s-]?approved|pre[\s-]?qualified)\b[^.\n]{0,40}\b(?:loan|credit|card|limit|offer)\b|\binstant (?:personal )?(?:loan|credit|cash)\b|\b(?:get|avail|apply for) (?:a |an |your )?(?:instant |personal |home |business |gold )?loan\b|\bloan (?:up ?to|of up ?to|at|starting|offer)\b|\b(?:low|lowest|attractive|0%|zero) interest\b|\beligible for (?:a |an )?(?:loan|credit card|credit limit|top[\s-]?up)\b|\b(?:lifetime free|ltf) credit card\b/i, label: 'loan / credit offer', w: STRONG },
  { re: /\b(?:shop now|buy now|order now|book now|grab (?:now|it|yours|the deal)|claim (?:now|your|offer)|avail (?:now|offer)|explore (?:now|the collection)|download (?:the )?app now|install now|subscribe now|upgrade now|apply now|click (?:here|the link|below)|tap (?:here|to)|visit (?:now|our store))\b/i, label: 'call to action', w: STRONG },
  { re: /\b(?:reply|send|type) stop\b|\bunsubscribe\b|\bopt[\s-]?out\b|\bt\s?&\s?c(?:s)? apply\b|\btnc apply\b|\*?conditions apply\b/i, label: 'marketing footer', w: STRONG },
  { re: /\bbuy \d+ get \d+\b|\bbogo\b|\bfree (?:gift|delivery|shipping|trial)\b|\bcashback\b|\bprice drop\b|\blowest price\b|\bbest price\b|\bnew arrivals?\b|\bnew collection\b|\bjust launched\b|\bsale (?:is )?(?:live|ends|starts)\b|\b(?:offer|deal|sale) ends\b|\blast (?:day|chance|few hours)\b|\bending (?:soon|tonight|today)\b|\blimited[\s-](?:time|period|stock|edition)\b|\bwhile stocks last\b/i, label: 'promotion', w: STRONG },
  { re: /\b(?:you(?:'ve| have)? won|lottery|lucky draw|jackpot|earn (?:rs\.?|₹|\d)[^.\n]{0,20}(?:daily|per day|from home)|work from home|part[\s-]?time job)\b/i, label: 'scam / prize bait', w: STRONG },
  // Weak signals — need corroboration
  { re: /\b(?:offers?|deals?|sale|discounts?|exclusive|hurry|don'?t miss|special price|festive|bonanza|limited|members? only|vip)\b/i, label: 'marketing language', w: WEAK },
  { re: /\bfree\b/i, label: 'free', w: WEAK },
  { re: /\d{1,3}\s?%/, label: 'percentage', w: WEAK },
  { re: /https?:\/\/\S+|\bwww\.\S+|\b(?:bit\.ly|tinyurl|amzn\.to|wa\.me)\/\S+/i, label: 'link', w: WEAK },
  // Hindi / Hinglish marketing
  { re: /छूट|छुट|ऑफर|ऑफ़र|सेल|मुफ्त|मुफ़्त|फ्री|कैशबैक|सस्ता|बचत/, label: 'Hindi offer', w: STRONG },
  { re: /अभी खरीदें|खरीदें|पाएं|जल्दी करें|धमाका|बम्पर|बंपर|मौका|इनाम|जीतें|कमाएं|तुरंत लोन|लोन पाएं|आज ही/, label: 'Hindi call to action', w: STRONG },
  { re: /\b(?:chhoot|chhut|chut|muft|abhi (?:kharido|khareedein|kharidein|order karein|order karo|apply karein|apply karo)|jaldi (?:karein|karo|kijiye)|dhamaka|dhamakedar|bumper|loot lo|mauka|sasta|sabse saste?|bachat|inaam|jeeto|jeetein|kamaye|kamaao|ghar baithe|aaj hi|sirf (?:rs\.?|₹)|turant loan|loan paayein|offer sirf|mat chooko|mat chuko|khatam hone)\b/i, label: 'Hinglish marketing', w: STRONG },
]

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function keywordHit(text: string, keywords: string[] | undefined): string | null {
  if (!keywords?.length) return null
  for (const k of keywords) {
    const kw = k.trim()
    if (!kw) continue
    const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRe(kw)}(?:$|[^\\p{L}\\p{N}])`, 'iu')
    if (re.test(text)) return kw
  }
  return null
}

export function detectOtp(text: string): boolean {
  return OTP_RE.some((re) => re.test(text))
}

export function promoConfidence(score: number): number {
  return Math.min(0.99, 0.55 + 0.2 * score)
}

/** Minimum local confidence for a promotional message to count as "confirmed". */
export const LOCAL_CONFIRM_CONFIDENCE = 0.75

export function classifyText(rawText: string | null | undefined, ctx: RuleContext = {}): RuleResult {
  const text = (rawText || '').normalize('NFKC')
  if (!text.trim()) {
    return { category: 'unknown', confidence: 0, reason: 'No text content', promoScore: 0, otp: false }
  }

  const otp = detectOtp(text)
  if (otp) return { category: 'important', confidence: 0.99, reason: 'OTP / verification code', promoScore: 0, otp: true }

  const prot = keywordHit(text, ctx.protectedKeywords)
  if (prot) return { category: 'important', confidence: 0.95, reason: `Protected keyword "${prot}"`, promoScore: 0, otp: false }

  for (const s of IMPORTANT) {
    if (s.re.test(text)) return { category: 'important', confidence: 0.9, reason: s.label, promoScore: 0, otp: false }
  }

  let score = 0
  const labels: string[] = []
  const custom = keywordHit(text, ctx.promoKeywords)
  if (custom) {
    score += 0.75
    labels.push(`keyword "${custom}"`)
  }
  for (const s of PROMO) {
    if (s.re.test(text)) {
      score += s.w
      if (!labels.includes(s.label)) labels.push(s.label)
    }
  }
  if (score > 0 && ctx.isBusiness) {
    score += WEAK
    labels.push('business sender')
  }

  if (score >= 0.6) {
    return { category: 'promotional', confidence: promoConfidence(score), reason: `Promotional: ${labels.slice(0, 4).join(', ')}`, promoScore: score, otp: false }
  }
  if (score > 0) {
    return { category: 'unknown', confidence: 0.4, reason: `Weak signals: ${labels.join(', ')}`, promoScore: score, otp: false }
  }
  return { category: 'unknown', confidence: 0.3, reason: 'No promotional or transactional signals', promoScore: 0, otp: false }
}

/** Mask OTP-like digit codes for display. */
export function maskOtp(text: string): string {
  return text.replace(/\b\d{4,8}\b/g, (m) => '•'.repeat(m.length))
}

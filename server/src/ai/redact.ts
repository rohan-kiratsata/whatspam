/**
 * Redact personal/sensitive identifiers before any text leaves the machine.
 * Order matters: specific patterns first, generic digit runs last.
 */
const RULES: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[EMAIL]'],
  [/\b[\w.-]{2,}@(?:ok)?[a-z]{2,}\b/gi, '[UPI_ID]'],
  [/\b(?:otp|code|pin|password|passcode)\b[^\d\n]{0,20}\d{3,8}\b/gi, '[OTP]'],
  [/\b\d{3,8}\b(?=\s+is\s+(?:your|the)\b)/gi, '[OTP]'],
  [/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[PAN]'],
  [/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, '[IFSC]'],
  [/\b(?:\d[ -]?){13,19}\b/g, '[CARD/ACCOUNT]'],
  [/\b\d{4}\s\d{4}\s\d{4}\b/g, '[AADHAAR]'],
  [/(?:\+|00)\d{1,3}[\s-]?\d[\d\s-]{6,14}\d/g, '[PHONE]'],
  [/\b[6-9]\d{9}\b/g, '[PHONE]'],
  [/\b(?:a\/c|acct|account|card|loan)\s*(?:no\.?|number|ending(?: with)?)?\s*[:#]?\s*[x*]*\d{3,}\b/gi, '[ACCOUNT]'],
  [/\b[x*]{2,}\d{2,6}\b/gi, '[ACCOUNT]'],
  [/\b\d{6,}\b/g, '[NUMBER]'],
  // Keep link domains (useful signal), drop paths and query strings which often carry tracking IDs.
  [/\b(https?:\/\/[^\s/?#]+)[^\s]*/gi, '$1/…'],
]

export function redact(text: string): string {
  let out = text
  for (const [re, rep] of RULES) out = out.replace(re, rep)
  return out
}

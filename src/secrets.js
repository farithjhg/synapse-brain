/**
 * Memory is shared across apps (and, online, stored on a server), so it must
 * never hold credentials. findSecret() returns what kind of secret a text
 * appears to contain, or null.
 */
const PATTERNS = [
  ['an Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{16,}/],
  ['an API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/],
  ['a Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['a Stripe key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/],
  ['a Synapse memory link', /\bsyn_[A-Za-z0-9_-]{43}\b/],
  ['a private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
  ['a JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['a password', /\b(?:password|passwd|passcode|pwd|contraseña|clave)\b\s*(?:is|was|=|:)\s*["'`]?[^\s"'`]{4,}/i],
  ['a connection string with a password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/i],
]

function luhn(digits) {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48
    if (double) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    double = !double
  }
  return sum % 10 === 0
}

export function findSecret(text) {
  const value = String(text ?? '')
  for (const [kind, pattern] of PATTERNS) if (pattern.test(value)) return kind
  for (const match of value.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const digits = match[0].replace(/\D/g, '')
    // Card-shaped only (15-16 digits, card prefixes), so order and phone numbers pass.
    if ((digits.length === 15 || digits.length === 16) && /^[3-6]/.test(digits) && luhn(digits)) return 'a card number'
  }
  return null
}

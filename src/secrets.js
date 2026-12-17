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
  ['an Azure storage key', /\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/],
  ['an Azure shared access signature', /[?&]sig=[A-Za-z0-9%+/]{30,}/],
  // A named key or secret followed by a long opaque value (Azure, Twilio and
  // other keys without a prefix of their own).
  ['an API key', /(?<![A-Za-z0-9])(?:[A-Za-z0-9]+_)*(?:api[_ -]?key|secret[_ -]?key|client[_ -]?secret|access[_ -]?key|subscription[_ -]?key|auth[_ -]?token|secret|token)(?![A-Za-z0-9])["']?\s*(?:is|=|:)\s*["'`]?[A-Za-z0-9+/_-]{24,}/i],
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

// "password: X", "the passphrase is X" or "la clave es X". In Spanish
// "clave" also means "key" as in "the key point" ("La clave: probar en
// staging"), and "the secret is consistency" is prose, so an unquoted value
// must look like a password: a digit or a symbol, or mixed case past the
// first letter. A quoted value counts whatever its shape ("correct horse
// battery staple"), except after "clave".
const PASSWORD = /\b(password|passwd|passcode|passphrase|pass phrase|pwd|secret|contraseña|clave)\b\s*(?:is|was|es|era|=|:)\s*(?:(["'`])([^"'`\n]{4,})\2|([^\s"'`]{4,}))/giu
const looksLikePassword = (word) => /\d/.test(word) || /[^\p{L}\p{N}.,;:!?)]/u.test(word) || /\p{Ll}\p{Lu}/u.test(word)
// "the PIN is 4821": digits only, so "Node pin is 22.13" (a version) passes.
const PIN = /\bpin(?:\s*code)?\b\s*(?:is|was|es|era|=|:)\s*\d{4,8}(?![\d.,])/iu

/**
 * `text` as it may be kept or shown: unchanged, or a placeholder naming the
 * kind of secret it held. For text that is logged rather than taught (feedback
 * notes, recall questions), where refusing the whole call would lose the rest.
 */
export function withoutSecret(text) {
  const value = String(text ?? '')
  const kind = findSecret(value)
  return kind ? `[removed: looked like ${kind}]` : value
}

export function findSecret(text) {
  const value = String(text ?? '')
  for (const [kind, pattern] of PATTERNS) if (pattern.test(value)) return kind
  for (const match of value.matchAll(PASSWORD)) {
    const [, keyword, , quoted, word] = match
    if (quoted !== undefined ? keyword.toLowerCase() !== 'clave' : looksLikePassword(word)) return 'a password'
  }
  if (PIN.test(value)) return 'a PIN'
  for (const match of value.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const digits = match[0].replace(/\D/g, '')
    // Card-shaped only (15-16 digits, card prefixes), so order and phone numbers pass.
    if ((digits.length === 15 || digits.length === 16) && /^[3-6]/.test(digits) && luhn(digits)) return 'a card number'
  }
  return null
}

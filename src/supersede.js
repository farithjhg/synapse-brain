import { normalizeText, wordTokens } from './embed.js'

/**
 * A newer fact, worded differently, that may replace an older one.
 *
 * "Where does Luis live?" → "New York", then later "Where did Luis move to?"
 * → "San Francisco". The questions share too few words to be merged as the
 * same fact, so without this the old answer keeps answering. The signal is a
 * change: the new fact says something moved, switched or is new, or its
 * answer names the old answer ("moved from New York"), and it is about the
 * same subject (a shared word) asked the same way (where, who, when, what)
 * unless the new answer names the old one.
 *
 * Nothing is retired on this guess. The caller warns the agent and queues a
 * proposal; recall stops treating the older fact as a sure answer meanwhile.
 */

// Whole words, also for Spanish letters (\b only knows ASCII).
const words = (pattern) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, 'iu')
// Words that say a fact changed. In a how-to, "change", "move" or "new"
// name the task ("How do I change the address?"), so only past forms and
// "no longer" count in an answer; "now" and "new" count only in a question.
const CHANGED = 'moved|relocated|switched|changed|migrated|replaced|renamed|became|no longer|not any ?more|anymore|instead|used to|se mudó|se mudaron|mudó|mudado|cambió|cambiado|cambiaron|ya no|en vez de'
const CHANGE_IN_ANSWER = words(CHANGED)
const CHANGE_IN_QUESTION = words(`${CHANGED}|now|new|currently|these days|ahora|nuev[oa]s?|actualmente`)
// "Where did Luis move to?": the past tense of the question says it happened
// (the verb itself is bare), so no change word is needed in the answer.
// "How do I change the address?" is a how-to and does not match.
const DID_CHANGE = /(?<![\p{L}\p{N}])did\b[^?.!]*?(?<![\p{L}\p{N}])(?:move|relocate|switch|migrate|change)(?![\p{L}\p{N}])/iu
const MOVE = words('mov(?:e|ed|es|ing)|relocat\\p{L}*|mud(?:ó|o|ado|amos|aron|é)')
// Word tokens that only say "it changed": not the subject of either fact.
const CHANGE_TOKENS = ['w:mov', 'w:relocat', 'w:switch', 'w:chang', 'w:migrat', 'w:replac', 'w:new', 'w:now', 'w:longer', 'w:anymor', 'w:instead', 'w:mud', 'w:cambi', 'w:ahor', 'w:nuev']
// Where someone lives or is based: what a move replaces.
const PLACE_TOKENS = ['w:liv', 'w:home', 'w:base', 'w:locat', 'w:resid', 'w:cit', 'w:address', 'w:stay', 'w:viv', 'w:ciudad', 'w:casa']

const startsWithAny = (token, prefixes) => prefixes.some((prefix) => token.startsWith(prefix))

/** Word tokens of the names in a question: capitalized words that don't start it ("Where does Luis live?" → Luis). */
function nameTokens(question) {
  const found = new Set()
  const parts = String(question ?? '').replace(/^[\s¿¡"'(]+/u, '').split(/\s+/)
  for (const part of parts.slice(1)) {
    // A name, not an acronym: "Luis", not "API".
    if (/^\p{Lu}\p{Ll}/u.test(part)) for (const token of wordTokens(part)) found.add(token)
  }
  return found
}

// Question words, in English and Spanish: how a question asks, never what it is about.
const ASKING = new Set([...wordTokens('where who whom whose when what which how', { spanish: false }), ...wordTokens('dónde donde quién quien quiénes cuándo cuando qué cuál cuáles cómo cuánto cuánta cuántos cuántas', { spanish: true })])

// "Which platform do we deploy to?" asks what "Where is the app deployed?" asks.
export const compatible = (a, b) => a === b || (a === 'what' && b === 'where') || (a === 'where' && b === 'what')

const KINDS = [
  ['where', words('where|dónde|donde')],
  ['who', words('who|whom|whose|quién|quien|quiénes')],
  // "What time is the standup?" asks what "When is the standup?" asks.
  ['when', words('when|cuándo|cuando|what time|what day|what date|a qué hora|qué día')],
  ['how-many', words('how many|how much|cuánt[oa]s?')],
  ['how', words('how|cómo')],
  ['what', words('what|which|qué|cuál|cuáles')],
]

/** How a question asks: where, who, when, how many, how, or what (which). Null if it doesn't say. */
export function questionKind(question) {
  const text = String(question ?? '')
  return KINDS.find(([, pattern]) => pattern.test(text))?.[0] ?? null
}

/**
 * The stored fact `question`/`answer` most likely replaces, among `candidates`
 * (facts of the same scope, each with question, answer and its word tokens),
 * or null when there is none or two are equally likely.
 */
export function findSuperseded({ question, answer }, candidates) {
  const changes = CHANGE_IN_QUESTION.test(question) || DID_CHANGE.test(question) || CHANGE_IN_ANSWER.test(answer)
  const moves = MOVE.test(`${question} ${answer}`)
  const asked = questionKind(question)
  const subject = [...wordTokens(question)].filter((token) => !startsWithAny(token, CHANGE_TOKENS))
  const names = nameTokens(question)
  const newAnswer = normalizeText(answer)
  const scored = []
  for (const neuron of candidates) {
    const oldAnswer = normalizeText(neuron.answer)
    if (!oldAnswer || oldAnswer === newAnswer) continue
    const oldWords = neuron.words ?? wordTokens(neuron.question)
    const shared = subject.filter((token) => oldWords.has(token))
    if (!shared.length) continue
    // Each question is about something the other isn't ("Who reviews the
    // design docs now?" against "Who reviews pull requests?"): two subjects
    // that share a word, not one subject that changed.
    const oldSubject = [...oldWords].filter((token) => !startsWithAny(token, CHANGE_TOKENS) && !ASKING.has(token))
    const newOnly = subject.filter((token) => !ASKING.has(token) && !oldWords.has(token) && !wordTokens(neuron.answer).has(token))
    const oldOnly = oldSubject.filter((token) => !subject.includes(token))
    if (newOnly.length >= 2 && oldOnly.length >= 1) continue
    // "Luis moved to San Francisco (from New York)": the new answer names the old one.
    const namesOld = oldAnswer.length >= 3 && newAnswer.includes(oldAnswer)
    if (!changes && !namesOld) continue
    const kind = questionKind(neuron.question)
    if (!namesOld && asked && kind && !compatible(asked, kind)) continue
    // A shared name says it's the same person, not the same fact: then only a
    // move replaces something, where that person lives. When the facts share
    // the thing itself ("Where did we move deploys to?" and "Where is the app
    // deployed?"), it changed.
    const place = [...oldWords].some((token) => startsWithAny(token, PLACE_TOKENS))
    const onlyNames = shared.every((token) => names.has(token) || nameTokens(neuron.question).has(token))
    if (onlyNames && !namesOld && !(moves && place)) continue
    scored.push({ neuron, score: shared.length + (namesOld ? 2 : 0) + (moves && place ? 1 : 0) })
  }
  scored.sort((a, b) => b.score - a.score)
  if (!scored.length || (scored[1] && scored[1].score === scored[0].score)) return null
  return scored[0].neuron
}

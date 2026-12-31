import { newId } from './db.js'
import { wordTokens } from './embed.js'
import { findSecret } from './secrets.js'

/**
 * Hints: what one agent leaves for the next, next to the facts.
 *
 * - idea: something possible, not yet checked ("use case: dub my courses").
 * - tip:  practical advice learned on the way ("keep each cloned voice's consent").
 * - next: where work stopped (a breadcrumb); a new one closes the one before
 *         on the same branch, so parallel worktrees don't close each other's.
 *
 * A hint never answers recall: facts do. Recall carries at most a few open
 * hints that share words with the question or its answer, labelled as
 * suggestions. Synapse needs no LLM for this: the agent writes the hints,
 * Synapse keeps them apart from facts, shows them at the right time and
 * tracks what became of them.
 */

export const HINT_KINDS = Object.freeze(['idea', 'tip', 'next'])
// open: waiting. adopted: the idea was done (it may become a fact). dropped:
// not worth it. done: a next step that was finished, or a tip no longer needed.
// replaced: a next step closed by a later one, finished or not; only Synapse sets it.
export const HINT_STATUSES = Object.freeze(['open', 'adopted', 'dropped', 'done', 'replaced'])
const RESOLVE_STATUSES = HINT_STATUSES.filter((status) => status !== 'replaced')
// An open hint shown this often and never resolved is probably stale, or used and never marked.
const SHOWN_OFTEN = 5

const MAX_SHOWN = 3
// A hint that fits the topic again and again in one long session is shown this
// many times there, then left out: the agent has it, and a reminder seen over
// and over teaches it to skip them.
const SHOWN_PER_SESSION = 2
const MAX_TEXT = 600

// Words that carry no topic, in English and Spanish, stemmed like the hints
// themselves ("Use case:" must not match every question that says "use").
// Each half stemmed in its own language.
const NO_TOPIC = new Set([
  ...wordTokens('use uses used using case cases idea ideas tip tips next step steps could would should also maybe need want make get like way thing things work works', { spanish: false }),
  ...wordTokens(
    'de la el los las un una unos unas y o u e en con para por al del mi mis tu tus su sus que qué como cómo es son se lo le les me nos este esta esto estos estas ese esa eso hay muy más mas pero sin sobre entre cuando donde dónde cual cuál ya no si sí hacer hago puedo puede caso casos uso usos idea siguiente paso pasos',
    { spanish: true },
  ),
])

const topicWords = (text) => new Set([...wordTokens(text)].filter((token) => !NO_TOPIC.has(token)))

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

/** A hint as a reply shows it. Its branch is named only when it isn't the one checked out now. */
function view(hint, ago, now, branch = '') {
  return {
    id: hint.id,
    kind: hint.kind,
    text: hint.text,
    left: ago(hint.createdAt, now),
    ...(hint.branch && hint.branch !== branch ? { branch: hint.branch } : {}),
    ...(hint.about ? { about: hint.about } : {}),
    ...(hint.status !== 'open' ? { status: hint.status } : {}),
    ...(hint.note ? { note: hint.note } : {}),
  }
}

/**
 * Leave a hint. A new `next` closes the open one before it in the same scope
 * and on the same branch; one left with no branch (by an older version, or outside git)
 * is closed by any.
 */
export function addHint(brain, input = {}, { ago, scope, branch = '' }) {
  const kind = String(input.kind ?? '').trim()
  if (!HINT_KINDS.includes(kind)) throw new Error(`hint kind must be one of ${HINT_KINDS.join(', ')}`)
  const text = clean(input.text, MAX_TEXT)
  if (!text) throw new Error('hint needs a non-empty text')
  const secret = findSecret(text)
  if (secret) throw new Error(`Not stored: this looks like ${secret}. Synapse never stores passwords, keys, tokens or card numbers.`)
  const about = input.about ? String(input.about).trim() : null
  if (about && !brain.store.getNeuron(about)) throw new Error(`no fact ${about} to attach this hint to`)
  const now = Date.now()
  return brain.store.transaction(() => {
    const closed = []
    if (kind === 'next') {
      for (const hint of brain.store.hintsIn(scope)) {
        if (hint.kind === 'next' && hint.status === 'open' && hint.scope === scope && (hint.branch === branch || hint.branch === '')) {
          brain.store.setHintStatus(hint.id, 'replaced', 'a later next step replaced it', now)
          closed.push(hint.id)
        }
      }
    }
    const hint = brain.store.addHint({ id: newId('t'), kind, text, scope, about, status: 'open', createdAt: now, branch })
    brain.emit?.({ type: 'hint', id: hint.id, kind })
    return { stored: true, hint: view(hint, ago, now, branch), ...(closed.length ? { closed } : {}) }
  })
}

/** Hints of this project and the global ones, open first unless asked otherwise. */
export function listHints(brain, input = {}, { ago, scope, branch = '' }) {
  const now = Date.now()
  const kind = input.kind ? String(input.kind) : null
  const status = input.status ? String(input.status) : 'open'
  const hints = brain.store
    .hintsIn(scope)
    .filter((hint) => (!kind || hint.kind === kind) && (status === 'all' || hint.status === status))
    .slice(0, Math.min(100, Math.max(1, Number(input.limit) || 20)))
  return { hints: hints.map((hint) => view(hint, ago, now, branch)), counts: brain.store.countHints(scope) }
}

/** Say what became of a hint: adopted, dropped, done (or open again). A hint of this project or a global one; another project's hint reads as missing. */
export function resolveHint(brain, input = {}, { ago, scope = '' }) {
  const id = String(input.id ?? '').trim()
  const hint = id && brain.store.getHint(id)
  if (!hint || (hint.scope !== '' && hint.scope !== scope)) throw new Error(`no hint ${id} in this project`)
  const status = String(input.status ?? '').trim()
  if (!RESOLVE_STATUSES.includes(status)) throw new Error(`status must be one of ${RESOLVE_STATUSES.join(', ')}`)
  const note = clean(input.note, MAX_TEXT)
  if (note && findSecret(note)) throw new Error('Not stored: the note looks like a secret.')
  const now = Date.now()
  brain.store.setHintStatus(hint.id, status, note, now)
  brain.emit?.({ type: 'hint', id: hint.id, kind: hint.kind, status })
  const after = brain.store.getHint(hint.id)
  return {
    resolved: true,
    hint: view(after, ago, now),
    ...(status === 'adopted' && hint.kind === 'idea'
      ? { hint_next: 'If the idea is now a decision or a working part of the project, remember it as a fact.' }
      : {}),
  }
}

/**
 * The open hints to carry next to a recall: those that share topic words
 * with the question or with the fact that answered it, or that were left
 * about that fact, less those already shown SHOWN_PER_SESSION times in this
 * session. With `trail`, also the latest open next step, so an agent starting
 * a session picks up where the last one stopped: this branch's, else one left
 * with no branch, else the latest on any branch (named, so the agent knows).
 */
export function hintsForRecall(brain, { query, result, scope, trail = false, session = '', client = '', branch = '', ago }) {
  const open = brain.store.hintsIn(scope).filter((hint) => hint.status === 'open')
  const facts = brain._snapshot().neurons.filter((neuron) => neuron.scope === scope).length
  const now = Date.now()
  const out = {}
  if (open.length) {
    const answeredId = result?.neuron?.id ?? null
    const words = topicWords(`${query} ${result?.neuron?.question ?? ''} ${result?.answer ?? ''}`)
    const seen = brain.store.showsInSession(session)
    const ranked = []
    for (const hint of open) {
      if ((seen.get(hint.id) ?? 0) >= SHOWN_PER_SESSION) continue
      const own = topicWords(hint.text)
      let shared = 0
      for (const word of own) if (words.has(word)) shared += 1
      const aboutAnswer = answeredId && hint.about === answeredId
      if (!shared && !aboutAnswer) continue
      ranked.push({ hint, score: shared / Math.sqrt(Math.max(1, own.size)) + (aboutAnswer ? 3 : 0) })
    }
    ranked.sort((a, b) => b.score - a.score || b.hint.createdAt - a.hint.createdAt)
    const shown = ranked.slice(0, MAX_SHOWN).map((entry) => entry.hint)
    if (trail) {
      const nexts = open.filter((hint) => hint.kind === 'next')
      const latest = nexts.find((hint) => hint.branch === branch) ?? nexts.find((hint) => hint.branch === '') ?? nexts[0]
      if (latest && !shown.some((hint) => hint.id === latest.id)) shown.unshift(latest)
    }
    if (shown.length) {
      brain.store.hintsShown(shown.map((hint) => hint.id), { session, client, now })
      out.hints = shown.map((hint) => view(hint, ago, now, branch))
      out.hintsNote =
        'Hints are not facts: ideas, tips and next steps left by earlier agents. Use one if it helps, mention ideas to the user rather than acting on them, and call hint resolve when one is adopted, dropped or done.'
    }
  }
  // A nudge, without an LLM: a project with facts of its own but no open ideas.
  if (scope && facts >= 5 && !open.some((hint) => hint.kind === 'idea')) {
    out.hintNudge = 'This project has facts but no open ideas. Once the basic flow works, leave possible use cases and improvements with hint add, kind idea.'
  }
  return out
}

/**
 * What became of the hints that recall carried, per kind, over the whole
 * memory. Hints never shown are counted apart: nobody could act on them. Of
 * the shown ones, each is in exactly one of:
 *
 * - actedOn:  resolved as adopted or done.
 * - dropped:  resolved as not worth it.
 * - replaced: a next step closed by a later one. The session may have finished
 *             it first and not said so, so it is neither a hit nor a miss.
 * - open:     never resolved; openOften of them were shown 5 times or more.
 *
 * It is a floor: a hint that helped and was never resolved counts as open.
 */
export function hintReport(brain) {
  const kinds = {}
  for (const kind of HINT_KINDS) kinds[kind] = { left: 0, neverShown: 0, shown: 0, actedOn: 0, dropped: 0, replaced: 0, open: 0, openOften: 0, timesShown: 0, multiSession: 0 }
  for (const hint of brain.store.hintUse()) {
    const row = kinds[hint.kind]
    if (!row) continue
    row.left += 1
    if (!hint.shown) {
      row.neverShown += 1
      continue
    }
    row.shown += 1
    row.timesShown += hint.shown
    if (hint.sessions > 1) row.multiSession += 1
    if (hint.status === 'adopted' || hint.status === 'done') row.actedOn += 1
    else if (hint.status === 'dropped') row.dropped += 1
    else if (hint.status === 'replaced') row.replaced += 1
    else {
      row.open += 1
      if (hint.shown >= SHOWN_OFTEN) row.openOften += 1
    }
  }
  return kinds
}

/** The report as a table for the terminal. */
export function formatHintReport(report) {
  const label = { idea: 'Ideas', tip: 'Tips', next: 'Next steps' }
  const columns = [
    ['Left', 'left'],
    ['Never shown', 'neverShown'],
    ['Shown', 'shown'],
    ['Acted on', 'actedOn'],
    ['Dropped', 'dropped'],
    ['Replaced', 'replaced'],
    ['Still open', 'open'],
    [`Open, shown ${SHOWN_OFTEN}+ times`, 'openOften'],
  ]
  const lines = [`${''.padEnd(12)}${columns.map(([title]) => title.padStart(title.length + 2)).join('')}`]
  for (const kind of HINT_KINDS) {
    lines.push(`${label[kind].padEnd(12)}${columns.map(([title, key]) => String(report[kind][key]).padStart(title.length + 2)).join('')}`)
  }
  return `${lines.join('\n')}

Acted on, dropped, replaced and still open split the hints that were shown.
"Acted on" is a floor: a hint that helped but was never resolved counts as still open.
A replaced next step may have been finished first; Synapse can't tell.

The open ones, with their text, are on the memory map: npx synapse-brain open
`
}

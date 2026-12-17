import { bounded } from './bounds.js'
import { newId } from './db.js'
import { entityKey, extractEntities, normalizeText, wordTokens } from './embed.js'
import { ruleLine } from './rules.js'
import { withoutSecret } from './secrets.js'

/**
 * The context graph around the fact neurons, modelled on AWS Context's design:
 * - entities named in facts become their own nodes, joined to facts by
 *   "mentions" edges, so agents can search and traverse across facts;
 * - every risky change goes through a curation policy (apply / review /
 *   discard), and held changes wait in a review queue;
 * - background enrichment (run by dream) resolves duplicate entities, links
 *   facts that share an entity, and flags contradictions and stale facts;
 * - recall explains where an answer came from, and agent feedback adjusts it.
 */

export const CURATION_DEFAULTS = {
  llmAnswers: 'review', // LLM fallback answers: stored unverified, held for review, or not stored
  corrections: 'apply', // the same question taught with a new answer
  lookalikes: 'review', // a look-alike question with a different answer (kept separate either way)
  contradictions: 'review',
  staleness: 'review',
  wrongFeedback: 'review',
}

/** The curation policies, shared with the settings validator. */
export const POLICY_VALUES = Object.freeze(['apply', 'review', 'discard'])
export const FEEDBACK_VERDICTS = new Set(['helpful', 'wrong', 'outdated', 'irrelevant'])

export function policy(config, kind) {
  const value = config.curation?.[kind] ?? CURATION_DEFAULTS[kind]
  return POLICY_VALUES.includes(value) ? value : CURATION_DEFAULTS[kind]
}

const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, Number.isFinite(value) ? value : low))

function preview(text, max = 160) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

// ---------------------------------------------------------------- entities

/** (Re)build the entity mentions of one fact from its question, answer and tags. */
export function indexNeuron(store, neuron, now = Date.now()) {
  store.clearMentions(neuron.id)
  const found = new Map()
  for (const entity of extractEntities(neuron.question, 8)) found.set(entity.key, entity)
  for (const entity of extractEntities(String(neuron.answer ?? '').slice(0, 2000), 8)) {
    if (found.size >= 12) break
    if (!found.has(entity.key)) found.set(entity.key, entity)
  }
  for (const tag of neuron.tags ?? []) {
    const key = entityKey(tag)
    if (key && !found.has(key) && found.size < 16) found.set(key, { name: tag, key, kind: 'tag' })
  }
  const ids = []
  for (const entity of found.values()) {
    let stored = store.getEntityByKey(entity.key)
    if (!stored) {
      stored = store.insertEntity({ id: newId('e'), ...entity, aliases: [], createdAt: now, updatedAt: now })
    }
    store.addMention(neuron.id, stored.id)
    ids.push(stored.id)
  }
  return ids
}

/** Resolve a start point: a fact id, an entity id, an entity name, or free text. */
function resolveStart(brain, snap, start) {
  const value = String(start ?? '').trim()
  if (!value) throw new Error('traverse needs a start: a fact id, an entity name, or a question')
  if (snap.byId.has(value)) return { id: value, type: 'fact' }
  if (snap.entityById.has(value)) return { id: value, type: 'entity' }
  const entity = snap.entityByKey.get(entityKey(value))
  if (entity) return { id: entity.id, type: 'entity' }
  const hit = brain.searchKeywords(value, { limit: 1 }).matches[0]
  if (hit) return { id: hit.id, type: 'fact' }
  return null
}

function nodeView(snap, id, type, depth) {
  if (type === 'entity') {
    const entity = snap.entityById.get(id)
    return {
      id,
      type,
      label: entity.name,
      kind: entity.kind,
      mentions: snap.neuronsByEntity.get(id)?.size ?? 0,
      depth,
    }
  }
  const neuron = snap.byId.get(id)
  return {
    id,
    type: 'fact',
    label: neuron.question,
    answerPreview: preview(neuron.answer),
    tags: neuron.tags,
    strength: Number(neuron.strength.toFixed(3)),
    source: neuron.source,
    verified: neuron.source !== 'llm',
    depth,
  }
}

/**
 * Breadth-first, multi-hop walk over facts and entities. Fact-to-fact steps
 * follow synapses (optionally only some relations); fact-to-entity steps
 * follow mentions. Very common entities (hubs) are not expanded past depth 0.
 */
export function traverse(brain, input = {}) {
  const snap = brain._snapshot()
  const depthLimit = bounded(input.depth, 2, 0, 4)
  const limit = bounded(input.limit, 40, 1, 200)
  const relations = Array.isArray(input.relations) && input.relations.length ? new Set(input.relations) : null
  const hubSize = Math.max(8, Math.min(200, Number(input.hubSize ?? 40)))
  const start = resolveStart(brain, snap, input.start)
  if (!start) return { start: null, nodes: [], edges: [], note: 'Nothing in memory matches that start point.' }

  const seen = new Map([[start.id, { type: start.type, depth: 0, via: null }]])
  const edges = []
  const edgeKeys = new Set()
  const queue = [start.id]
  const addEdge = (from, to, relation, weight) => {
    const key = `${from}|${to}|${relation}`
    const reverse = `${to}|${from}|${relation}`
    if (edgeKeys.has(key) || edgeKeys.has(reverse)) return
    edgeKeys.add(key)
    edges.push({ from, to, relation, weight: Number(weight.toFixed(3)) })
  }
  while (queue.length > 0) {
    const id = queue.shift()
    const current = seen.get(id)
    if (current.depth >= depthLimit) continue
    const neighbours = []
    if (current.type === 'fact') {
      for (const edge of snap.adjacency.get(id) ?? []) {
        if (relations && !relations.has(edge.synapse.relation)) continue
        neighbours.push({ id: edge.other, type: 'fact', relation: edge.synapse.relation, weight: edge.weight })
      }
      if (!relations || relations.has('mentions')) {
        for (const entityId of snap.entitiesByNeuron.get(id) ?? []) {
          neighbours.push({ id: entityId, type: 'entity', relation: 'mentions', weight: 0.5 })
        }
      }
    } else {
      const facts = snap.neuronsByEntity.get(id) ?? new Set()
      if (current.depth > 0 && facts.size > hubSize) continue
      if (!relations || relations.has('mentions')) {
        const ranked = [...facts]
          .map((factId) => snap.byId.get(factId))
          .filter(Boolean)
          .sort((a, b) => b.strength - a.strength)
        for (const neuron of ranked) neighbours.push({ id: neuron.id, type: 'fact', relation: 'mentions', weight: 0.5 })
      }
    }
    neighbours.sort((a, b) => b.weight - a.weight)
    for (const next of neighbours) {
      const from = current.type === 'entity' && next.relation === 'mentions' ? next.id : id
      const to = current.type === 'entity' && next.relation === 'mentions' ? id : next.id
      if (seen.has(next.id)) {
        addEdge(from, to, next.relation, next.weight)
        continue
      }
      if (seen.size >= limit) continue
      seen.set(next.id, { type: next.type, depth: current.depth + 1, via: { from: id, relation: next.relation } })
      addEdge(from, to, next.relation, next.weight)
      queue.push(next.id)
    }
  }
  const nodes = [...seen.entries()].map(([id, meta]) => ({ ...nodeView(snap, id, meta.type, meta.depth), via: meta.via }))
  return { start: nodeView(snap, start.id, start.type, 0), nodes, edges, truncated: seen.size >= limit }
}

/** Entities whose name contains the query, most-mentioned first. */
export function findEntities(brain, query, limit = 8) {
  const snap = brain._snapshot()
  const key = entityKey(query)
  if (!key) return []
  const words = key.split(' ').filter((word) => word.length >= 3)
  return [...snap.entityById.values()]
    .filter((entity) => entity.key === key || entity.key.includes(key) || words.some((word) => entity.key.split(' ').includes(word)))
    .map((entity) => ({ id: entity.id, name: entity.name, kind: entity.kind, mentions: snap.neuronsByEntity.get(entity.id)?.size ?? 0 }))
    .sort((a, b) => (b.name.toLowerCase() === query.toLowerCase()) - (a.name.toLowerCase() === query.toLowerCase()) || b.mentions - a.mentions)
    .slice(0, limit)
}

// ---------------------------------------------------------------- curation

/** Queue a change for review, unless the same kind is already pending for the fact. */
export function propose(store, { kind, neuronId = null, subject = '', reason = '', payload = {} }, now = Date.now()) {
  if (neuronId) {
    const existing = store.pendingProposalFor(kind, neuronId)
    if (existing) return existing
  }
  return store.insertProposal({ id: newId('p'), kind, neuronId, subject: preview(subject, 300), reason, payload, createdAt: now })
}

/** List, apply or discard queued changes. */
export function review(brain, input = {}) {
  const store = brain.store
  const action = input.action ?? 'list'
  if (action === 'list') {
    const proposals = store.listProposals(input.status ?? 'pending', input.limit ?? 50)
    return { pending: store.countProposals('pending'), proposals }
  }
  if (action !== 'apply' && action !== 'discard') throw new Error('review action must be list, apply or discard')
  const proposal = store.getProposal(String(input.id ?? ''))
  if (!proposal) throw new Error(`no proposal with id ${input.id}`)
  if (proposal.status !== 'pending') return { proposal, note: `Already ${proposal.status}.` }

  const now = Date.now()
  let outcome = {}
  if (action === 'apply') outcome = applyProposal(brain, proposal, input, now)
  else if (proposal.kind === 'stale' && proposal.neuronId && store.getNeuron(proposal.neuronId)) {
    // Keeping a fact that looked stale confirms it.
    store.updateNeuron(proposal.neuronId, { updatedAt: now, taughtAt: now })
    brain.invalidate()
    outcome = { refreshed: proposal.neuronId }
  } else if ((proposal.kind === 'outdated' || proposal.kind === 'flagged') && proposal.payload?.historyId && store.getHistory(proposal.payload.historyId)) {
    // Discarding "outdated" or "wrong" says the fact still holds: put it back.
    outcome = brain.restore(proposal.payload.historyId)
  }
  const decided = store.decideProposal(proposal.id, action === 'apply' ? 'applied' : 'discarded', now)
  brain.emit({ type: 'review', id: proposal.id, kind: proposal.kind, status: decided.status, neuronId: proposal.neuronId })
  return { proposal: decided, ...outcome }
}

function applyProposal(brain, proposal, input, now) {
  const store = brain.store
  const { payload } = proposal
  switch (proposal.kind) {
    case 'llm-answer': {
      const stored = brain.remember({ question: payload.question, answer: payload.answer, source: 'reviewed', tags: payload.tags ?? [] })
      return { stored: stored.id }
    }
    case 'correction': {
      const neuron = store.getNeuron(proposal.neuronId)
      if (!neuron) return { note: 'The fact no longer exists.' }
      brain._keepEarlierAnswer(neuron, 'corrected', now)
      const updated = store.updateNeuron(neuron.id, { answer: payload.answer, revisions: neuron.revisions + 1, source: 'reviewed', updatedAt: now, taughtAt: now })
      indexNeuron(store, updated, now)
      brain.invalidate()
      return { updated: neuron.id }
    }
    case 'lookalike': {
      // Applying says "these are the same fact": the newer answer wins and the
      // newer question becomes an alias of the existing fact.
      const keep = store.getNeuron(payload.existingId)
      const drop = store.getNeuron(payload.newId)
      if (!keep || !drop) return { note: 'One of the facts no longer exists.' }
      const aliases = [...new Set([...(keep.aliases ?? []), drop.question])].slice(-8)
      if (keep.answer !== drop.answer) brain._keepEarlierAnswer(keep, 'corrected', now)
      const updated = store.updateNeuron(keep.id, { answer: drop.answer, aliases, revisions: keep.revisions + 1, updatedAt: now, taughtAt: now })
      brain.forget(drop.id)
      indexNeuron(store, updated, now)
      brain.invalidate()
      return { merged: drop.id, into: keep.id }
    }
    case 'contradiction': {
      const keep = String(input.keep ?? '')
      if (keep !== payload.a && keep !== payload.b) {
        throw new Error(`applying a contradiction needs keep: "${payload.a}" or "${payload.b}"`)
      }
      const removed = keep === payload.a ? payload.b : payload.a
      const entry = brain._retire(removed, { reason: 'contradicted', replacedBy: keep }, now)
      return { kept: keep, removed, ...(entry ? { historyId: entry.id } : {}) }
    }
    case 'flagged':
      // Marked wrong since 0.3.0: already out of recall, so applying confirms
      // it stays in history. Older proposals still hold a live fact.
      if (proposal.payload?.historyId) return { confirmed: proposal.neuronId }
    // falls through
    case 'stale': {
      if (!proposal.neuronId || !store.getNeuron(proposal.neuronId)) return { note: 'The fact no longer exists.' }
      const entry = brain._retire(proposal.neuronId, { reason: proposal.kind === 'stale' ? 'stale' : 'wrong', note: proposal.payload?.note ?? '' }, now)
      return { removed: proposal.neuronId, historyId: entry.id }
    }
    case 'conflict': {
      // Applying says the newer fact replaces the older one.
      const older = store.getNeuron(payload.olderId ?? proposal.neuronId)
      const newer = store.getNeuron(payload.newerId)
      if (!older) return { note: 'The older fact no longer exists.' }
      if (!newer) return { note: 'The newer fact no longer exists, so the older one stays.' }
      brain._inheritQuestions(newer.id, older.id, now)
      const entry = brain._retire(older.id, { reason: 'replaced', replacedBy: newer.id }, now)
      return { replaced: older.id, by: newer.id, historyId: entry.id }
    }
    case 'promote': {
      if (!proposal.neuronId || !store.getNeuron(proposal.neuronId)) return { note: 'The fact no longer exists.' }
      // The file named when it was offered, unless that folder is gone or a
      // temporary clone; then the project's folder known now, if any.
      const neuron = store.getNeuron(proposal.neuronId)
      const file = brain._usableRulesFile(payload.file) ? payload.file : brain._promotionTarget(neuron)
      if (!file) return { manual: true, line: payload.line ?? ruleLine(neuron), note: 'No folder of this project is known outside a temporary clone. Add the line to its CLAUDE.md or AGENTS.md by hand.' }
      return brain.promote(proposal.neuronId, file)
    }
    case 'outdated':
      // Already out of recall: applying confirms it stays in history.
      return { confirmed: proposal.neuronId }
    default:
      throw new Error(`unknown proposal kind ${proposal.kind}`)
  }
}

// ---------------------------------------------------------------- feedback

/** Record an agent's verdict on a recalled fact and adjust it. */
export function feedback(brain, input = {}, { byPerson = false } = {}) {
  const store = brain.store
  const id = String(input.id ?? '')
  const verdict = String(input.verdict ?? '')
  if (!FEEDBACK_VERDICTS.has(verdict)) throw new Error('verdict must be helpful, wrong, outdated or irrelevant')
  const neuron = store.getNeuron(id)
  if (!neuron) throw new Error(`no fact with id ${id}`)
  const now = Date.now()
  // A note or query is checked whole, before it is cut, so no half of a key slips through.
  const note = withoutSecret(input.note).slice(0, 2000)
  const query = withoutSecret(input.query).slice(0, 2000)
  // "Helpful" is the agent's own word, so it only counts as a confirmation
  // from a later use: not right after the fact was taught (an agent that
  // remembers, recalls and approves its own fact confirms nothing), and once
  // per fact per window (one task recalling the same fact again is one use).
  // It is still kept, as "unconfirmed", to show the fact was used. A person's
  // click on the memory map is a confirmation and counts at once.
  const unconfirmed = verdict === 'helpful' && !byPerson ? helpfulTooSoon(brain, neuron, now) : null
  store.addFeedback({ id: newId('f'), neuronId: id, verdict: unconfirmed ? 'unconfirmed' : verdict, note, query, createdAt: now })

  // A fact marked outdated or wrong leaves recall at once (unless the policy
  // only lowers its weight). It is retired as it was, so restoring it brings
  // it back unchanged.
  const retiring = (verdict === 'outdated' && policy(brain.config, 'staleness') !== 'discard')
    || (verdict === 'wrong' && policy(brain.config, 'wrongFeedback') !== 'discard')
  let patch
  if (unconfirmed) {
    patch = null
  } else if (verdict === 'helpful') {
    patch = { strength: clamp(neuron.strength + 0.12 * (1 - neuron.strength)), confidence: clamp(neuron.confidence + 0.05) }
  } else if (verdict === 'irrelevant' || retiring) {
    // Irrelevant: the fact may well be right; it was recalled for a task that
    // did not need it. That is the recall's miss, not the fact's: nothing
    // changes, and the verdict is kept (with its query) to show which recalls miss.
    patch = null
  } else {
    patch = { strength: clamp(neuron.strength * 0.6), confidence: clamp(neuron.confidence * 0.7) }
  }
  if (patch) store.updateNeuron(id, { ...patch, updatedAt: neuron.updatedAt })
  let proposal = null
  let retired = null
  const counts = store.feedbackCounts().get(id) ?? { helpful: 0, wrong: 0, outdated: 0, irrelevant: 0 }
  if (retiring) {
    // An outdated or wrong fact must stop answering now, not just weigh less,
    // or a similar question brings it back: take it out of recall, keep it as
    // history, and (by default) let a person undo it.
    const rule = policy(brain.config, verdict === 'outdated' ? 'staleness' : 'wrongFeedback')
    retired = brain._retire(id, { reason: verdict, note }, now)
    if (rule === 'review') {
      const why = note ? `: ${preview(note, 200).replace(/[.!?]+$/u, '')}` : ''
      proposal = propose(store, {
        kind: verdict === 'outdated' ? 'outdated' : 'flagged',
        neuronId: id,
        subject: neuron.question,
        reason: `An agent marked this fact as ${verdict}${why}. It no longer answers recall. Apply to confirm; discard to restore it.`,
        payload: { note, historyId: retired.id },
      }, now)
    }
  }
  brain.invalidate()
  brain.emit({ type: 'feedback', id, verdict })
  return {
    id,
    verdict,
    feedback: counts,
    strength: Number((patch?.strength ?? neuron.strength).toFixed(3)),
    ...(unconfirmed ? { counted: false, why: unconfirmed } : {}),
    proposal,
    ...(retired ? { retired: true, historyId: retired.id, note: 'Out of recall now; kept as history.' } : {}),
  }
}

/** Why a helpful verdict does not count yet, or null when it does. */
function helpfulTooSoon(brain, neuron, now) {
  const minutes = Math.max(0, Number(brain.config.brain.helpfulAfterMinutes ?? 60))
  const window = minutes * 60_000
  if (!window) return null
  const taught = neuron.taughtAt ?? neuron.createdAt ?? 0
  if (now - taught < window) {
    return `Not counted: this fact was taught less than ${minutes} minutes ago. Helpful counts from a later use, so an agent can't confirm a fact it just taught.`
  }
  const last = brain.store.lastFeedbackAt(neuron.id, 'helpful')
  if (last && now - last < window) {
    return `Not counted: this fact was already marked helpful in the last ${minutes} minutes. It counts once per use, not once per recall.`
  }
  return null
}

/** Score multiplier from feedback: facts marked wrong more than helpful rank lower. Irrelevant does not count. */
export function feedbackFactor(counts) {
  if (!counts) return 1
  const net = counts.wrong + counts.outdated - counts.helpful
  return net > 0 ? Math.max(0.55, 1 - 0.15 * net) : 1
}

// -------------------------------------------------------------- enrichment

const answerOverlap = (a, b) => {
  const left = wordTokens(a)
  const right = wordTokens(b)
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) if (right.has(token)) shared += 1
  return (2 * shared) / (left.size + right.size)
}

const initials = (key) => key.split(' ').filter(Boolean).map((word) => word[0]).join('')
const resolutionKey = (key) => key.replace(/\s+/g, '').replace(/(?<=\w{3})s$/u, '')

/**
 * Background enrichment, run by dream(): index facts that have no entities
 * yet, resolve duplicate entities, link facts that share a specific entity,
 * reinforce frequently recalled facts, and queue contradictions and stale
 * facts for review.
 */
export function enrich(brain, { now = Date.now(), linkBudget = 200, questionsConflict } = {}) {
  const store = brain.store
  const report = { indexed: 0, entitiesMerged: 0, orphanEntitiesRemoved: 0, sharedEntityLinks: 0, frequent: 0, contradictions: 0, stale: 0, promote: 0, demoted: 0 }

  // 1. Index facts stored before the entity graph existed.
  const mentioned = new Set(store.allMentions().map((row) => row.neuronId))
  for (const neuron of store.allNeurons()) {
    if (mentioned.has(neuron.id)) continue
    if (indexNeuron(store, neuron, now).length > 0) report.indexed += 1
  }

  // 2. Entity resolution: plural/spacing variants, and acronym <-> expansion.
  const counts = new Map()
  for (const row of store.allMentions()) counts.set(row.entityId, (counts.get(row.entityId) ?? 0) + 1)
  const entities = store.allEntities().sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))
  const canonical = new Map()
  const expansions = new Map()
  for (const entity of entities) {
    if (entity.kind !== 'acronym' && entity.key.includes(' ')) {
      const code = initials(entity.key)
      if (code.length >= 2 && !expansions.has(code)) expansions.set(code, entity)
    }
  }
  const merge = (keep, drop) => {
    store.mergeEntity(keep.id, drop.id)
    store.updateEntity(keep.id, { aliases: [...new Set([...(keep.aliases ?? []), drop.name, ...(drop.aliases ?? [])])].slice(0, 12), updatedAt: now })
    report.entitiesMerged += 1
  }
  const removed = new Set()
  for (const entity of entities) {
    if (entity.kind === 'acronym') {
      const expansion = expansions.get(entity.key.replace(/s$/u, ''))
      if (expansion && !removed.has(expansion.id)) {
        merge(expansion, entity)
        removed.add(entity.id)
        continue
      }
    }
    const key = resolutionKey(entity.key)
    const keep = canonical.get(key)
    if (keep && !removed.has(keep.id)) {
      merge(keep, entity)
      removed.add(entity.id)
    } else {
      canonical.set(key, entity)
    }
  }
  report.orphanEntitiesRemoved = store.deleteOrphanEntities()
  brain.invalidate()

  // 3. Link facts that share a specific (not hub) entity.
  const snap = brain._snapshot()
  const linked = new Set(snap.synapses.map((s) => [s.fromId, s.toId].sort().join('|')))
  for (const [entityId, facts] of snap.neuronsByEntity) {
    if (report.sharedEntityLinks >= linkBudget) break
    const entity = snap.entityById.get(entityId)
    if (!entity || entity.kind === 'tag' || facts.size < 2 || facts.size > 12) continue
    const ids = [...facts]
    for (let i = 0; i < ids.length && report.sharedEntityLinks < linkBudget; i += 1) {
      for (let j = i + 1; j < ids.length && report.sharedEntityLinks < linkBudget; j += 1) {
        const pair = [ids[i], ids[j]].sort().join('|')
        if (linked.has(pair)) continue
        linked.add(pair)
        if (brain._link(ids[i], ids[j], 'shares-entity', 0.3, now)) report.sharedEntityLinks += 1
      }
    }
  }

  // 4. Frequency: facts recalled 3+ times in 30 days resist decay.
  const since = now - 30 * 86_400_000
  const rows = store.recentMatchCounts(since)
  const feedback = store.feedbackCounts()
  for (const row of rows) {
    if (row.n < 3) continue
    const neuron = store.getNeuron(row.id)
    if (!neuron) continue
    // Used a lot but judged wrong: that's a fact to check, not to strengthen.
    // It stays unboosted.
    if (feedbackFactor(feedback.get(row.id)) < 1) continue
    store.updateNeuron(row.id, { importance: clamp(neuron.importance + 0.05), updatedAt: neuron.updatedAt })
    report.frequent += 1
  }

  // 5. Contradictions among linked or entity-sharing facts: near-identical
  //    questions whose answers disagree.
  const fresh = brain._snapshot()
  if (policy(brain.config, 'contradictions') !== 'discard') {
    const checked = new Set()
    for (const synapse of fresh.synapses) {
      const a = fresh.byId.get(synapse.fromId)
      const b = fresh.byId.get(synapse.toId)
      if (!a || !b) continue
      // Different projects may answer the same question differently, and a
      // project's fact overrides a global one: neither is a contradiction.
      if ((a.scope ?? '') !== (b.scope ?? '')) continue
      const pair = [a.id, b.id].sort().join('|')
      if (checked.has(pair)) continue
      checked.add(pair)
      if (normalizeText(a.answer) === normalizeText(b.answer)) continue
      const similar = brain._mergeSimilarity(a.question, a.words, a.properNouns, a.vector, b, fresh.idf)
      if (similar.score < 0.75 || similar.entityMismatch || questionsConflict(a.question, b.question)) continue
      if (answerOverlap(a.answer, b.answer) >= 0.5) continue
      const [older, newer] = a.updatedAt <= b.updatedAt ? [a, b] : [b, a]
      const existing = store.pendingProposalFor('contradiction', older.id)
      if (existing) continue
      propose(store, {
        kind: 'contradiction',
        neuronId: older.id,
        subject: older.question,
        reason: 'Two facts ask the same thing but give different answers. Apply with keep set to the fact that is right.',
        payload: { a: older.id, b: newer.id, answerA: preview(older.answer, 240), answerB: preview(newer.answer, 240) },
      }, now)
      report.contradictions += 1
    }
  }

  // 6. Staleness. (A fact marked wrong leaves recall when it is marked, so a
  //    live fact with wrong marks is one a person restored: it is not flagged again.)
  const staleAfter = Number(brain.config.brain.staleAfterDays ?? 120) * 86_400_000
  if (policy(brain.config, 'staleness') === 'review') {
    for (const neuron of fresh.neurons) {
      const lastUsed = Math.max(neuron.taughtAt ?? neuron.createdAt ?? 0, neuron.lastFiredAt ?? 0)
      if (neuron.hits > 0 || now - lastUsed < staleAfter) continue
      if (store.pendingProposalFor('stale', neuron.id)) continue
      propose(store, { kind: 'stale', neuronId: neuron.id, subject: neuron.question, reason: `Never recalled and unchanged for ${Math.round((now - lastUsed) / 86_400_000)} days.` }, now)
      report.stale += 1
    }
  }

  // 7. A fact that keeps helping becomes a standing rule: it is offered to be
  //    written into CLAUDE.md or AGENTS.md, so it applies every time instead
  //    of depending on recall. Always a proposal: each line there costs
  //    context in every session, so a person decides. And a promoted fact
  //    whose line was deleted from the file is a plain memory again.
  report.demoted = brain._checkRules()
  const minHelpful = Math.max(1, Number(brain.config.brain.promoteAfterHelpful ?? 5))
  const minAge = Math.max(0, Number(brain.config.brain.promoteAfterDays ?? 14)) * 86_400_000
  const promoted = store.promotions()
  for (const [id, count] of fresh.feedback) {
    if (count.helpful < minHelpful || count.wrong > 0 || count.outdated > 0 || promoted.has(id)) continue
    const neuron = fresh.byId.get(id)
    if (!neuron || now - (neuron.taughtAt ?? neuron.createdAt ?? now) < minAge) continue
    // Offered once: a person who discarded it wants it kept as a memory.
    if (store.lastProposalFor('promote', id)) continue
    if (!brain.rulesFiles) continue
    const file = brain._promotionTarget(neuron)
    // No folder of the project is known outside a temporary clone (a task
    // workspace that will be deleted): the line is shown to add by hand.
    const line = file ? null : ruleLine(neuron)
    propose(store, {
      kind: 'promote',
      neuronId: id,
      subject: neuron.question,
      reason: file
        ? `Helped ${count.helpful} times and never marked wrong. Apply to write it into ${file} as a standing rule, so it applies every time without recall (recall still answers it, for other apps). If code can check it (a format, an import), ask your agent for a lint rule or a test instead. Discard to keep it as a memory.`
        : `Helped ${count.helpful} times and never marked wrong. Synapse has only seen this project in a temporary clone, so it won't write the rule there. Add this line to the project's CLAUDE.md or AGENTS.md by hand, or run Synapse once from the project's own folder and apply then: ${line}. Discard to keep it as a memory.`,
      payload: file ? { file } : { file: null, line },
    }, now)
    report.promote += 1
  }
  return report
}

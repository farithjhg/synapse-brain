import { bounded } from './bounds.js'
import { Store, newId } from './db.js'
import { findSecret, withoutSecret } from './secrets.js'
import {
  EMBEDDING_DIM,
  acronymPairs,
  extractEntities,
  embedTokens,
  hashedDot,
  isGenericWord,
  normalizeText,
  phraseKey,
  properNouns,
  toBlob,
  toSparse,
  tokenize,
  wordTokens,
} from './embed.js'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { askLLM, llmStatus } from './llm.js'
import {
  enrich,
  feedback as recordFeedback,
  feedbackFactor,
  findEntities,
  indexNeuron,
  CURATION_DEFAULTS,
  policy,
  propose,
  review as reviewQueue,
  traverse as walkGraph,
} from './context.js'
import { DEFAULTS as CONFIG_DEFAULTS, loadConfig, resolveApiKey } from './config.js'
import { EDITABLE, POLICY_VALUES, configVersion, readConfigFile, validatePatch, writeConfigFile } from './settings-store.js'
import { Embedder, VectorIndex, cosine, factText, textHash } from './embedder.js'
import { gitBranch, projectLabel, resolveProject } from './project.js'
import { dirname } from 'node:path'
import { compatible, findSuperseded, questionKind } from './supersede.js'
import { addHint, hintReport, hintsForRecall, listHints, resolveHint } from './hints.js'
import { addRule, globalRuleMirrors, globalRulesFile, hasRule, isTemporaryFolder, removeRule, rulesFileFor, temporaryRoots } from './rules.js'
import { maskKey, readSavedKey, removeSavedKey, saveKey, savedKeyVersion, validateKey, verifyKey } from './credentials.js'

const NO_PROJECT_SCOPE = 'scope "project" needs a project, and none is known here (not inside a git repository, and no project given). Pass project with the folder or git remote it belongs to, or scope "global" if it holds everywhere.'

const DAY_MS = 86_400_000

/** "today", "3 days", "2 months", "1 year": how long ago, in words. */
export function ago(then, now = Date.now()) {
  const days = Math.floor(Math.max(0, now - then) / DAY_MS)
  if (days < 1) return 'today'
  const unit = (value, name) => `${value} ${name}${value === 1 ? '' : 's'} ago`
  if (days < 60) return unit(days, 'day')
  if (days < 730) return unit(Math.floor(days / 30.44), 'month')
  return unit(Math.floor(days / 365.25), 'year')
}

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value))

function clean(value, max = 20_000) {
  return String(value ?? '').trim().slice(0, max)
}

function preview(text, max = 320) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function coverage(queryTokens, docTokens, idf) {
  if (queryTokens.size === 0 || docTokens.size === 0) return 0
  let matched = 0
  let total = 0
  for (const token of queryTokens) {
    const weight = idf.get(token) ?? 1
    total += weight
    if (docTokens.has(token)) matched += weight
  }
  return total === 0 ? 0 : matched / total
}

// Words a paraphrase may add without changing what is asked. Narrower than the
// generic-query list on purpose: "color", "size" or "date" do change the fact.
const FILLER_WORDS = new Set(
  'city town place thing things way kind type sort like want need know think make get use using used please tell say help question answer example exactly actually really'.split(' '),
)

/** Content words of `text` that `other` does not contain, ignoring filler. */
function distinctWords(text, other) {
  const otherWords = wordTokens(other)
  return [...wordTokens(text)].filter((token) => {
    const word = token.slice(2)
    return word.length >= 3 && !FILLER_WORDS.has(word) && !otherWords.has(token)
  })
}

/**
 * Two questions name different things when each has a distinctive word the
 * other lacks ("Return due to stain" vs "Return due to color"). A paraphrase
 * or elaboration ("capital of France" vs "capital city of France") does not.
 */
export function questionsConflict(a, b) {
  return distinctWords(a, b).length > 0 && distinctWords(b, a).length > 0
}

/** A question's words in order, lowercased, accents and a possessive "'s" dropped. */
function wordSequence(text) {
  return normalizeText(text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/'s\b/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

/**
 * Parallel facts: the same question about different things, one slot swapped
 * ("Who owns the billing service?" and "Who owns the search service?"). They
 * are never one fact, so they need no review. A paraphrase ("Which editor does
 * the user prefer?", "What is the user's favorite code editor?") is not parallel.
 */
export function parallelQuestions(a, b) {
  const x = wordSequence(a)
  const y = wordSequence(b)
  let prefix = 0
  while (prefix < x.length && prefix < y.length && x[prefix] === y[prefix]) prefix += 1
  let suffix = 0
  while (suffix < x.length - prefix && suffix < y.length - prefix && x[x.length - 1 - suffix] === y[y.length - 1 - suffix]) suffix += 1
  const slotX = x.length - prefix - suffix
  const slotY = y.length - prefix - suffix
  const shared = prefix + suffix
  return slotX >= 1 && slotY >= 1 && slotX <= 3 && slotY <= 3 && shared >= 2 && shared >= Math.max(x.length, y.length) / 2
}

/** The two questions ask different kinds of thing: who and which port, where and who. */
function asksOtherKind(a, b) {
  const x = questionKind(a)
  const y = questionKind(b)
  return Boolean(x && y && !compatible(x, y))
}

function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`
}

/**
 * The brain: a graph of neurons (question → answer fact units) joined by
 * weighted synapses. Recall is associative: hashed-vector cosine + IDF
 * lexical overlap, then one hop of spreading activation across synapses.
 * A successful recall potentiates the neurons that fired together.
 */
const NAME_WEIGHT = 0.3

/** Parsed text of a fact: word tokens, names, acronyms, alias keys and its sparse hashed vector. */
function textFeatures(row) {
  const words = wordTokens(row.question)
  const proper = properNouns(row.question)
  const acronyms = new Set()
  const aliasKeys = new Set()
  for (const alias of row.aliases ?? []) {
    for (const token of wordTokens(alias)) words.add(token)
    for (const noun of properNouns(alias)) proper.add(noun)
    const aliasKey = phraseKey(alias)
    if (aliasKey) aliasKeys.add(aliasKey)
  }
  for (const text of [row.question, row.answer, ...(row.aliases ?? [])]) {
    for (const [acronym, expansion] of acronymPairs(text)) {
      acronyms.add(acronym)
      proper.add(acronym)
      words.add(`w:${acronym}`)
      for (const token of wordTokens(expansion)) words.add(token)
    }
  }
  // Same vector as the one stored at write time: it only depends on the question.
  const vector = toSparse(embedTokens(tokenize(row.question), EMBEDDING_DIM))
  // Most facts have no names, acronyms or aliases: share one empty set (never mutated).
  return { words, properNouns: proper.size ? proper : EMPTY, acronyms: acronyms.size ? acronyms : EMPTY, aliasKeys: aliasKeys.size ? aliasKeys : EMPTY, vector }
}
const EMPTY = Object.freeze(new Set())

/**
 * A short question can look like a stored fact and still ask about something
 * else. Embeddings score "boiling point of tungsten" close to "boiling point
 * of water", and "who is the CEO of Microsoft" close to "who leads the mobile
 * team". Two signs, both about words memory has never seen:
 *  - the question names someone or something (a capitalised name or acronym)
 *    that appears nowhere in memory;
 *  - or it shares the fact's frame but swaps the subject: one of its words is
 *    new to memory, and the fact has a specific word the question lacks.
 * Long texts (pasted chats, tickets) are left alone: they always contain
 * unseen words. Returns { asked, stored } or null.
 */
/**
 * A question about the user, not a project: agents phrase these as "the
 * user" (as the tool guidance asks) or as a preference. "I" and "my" are not
 * enough: "How do I deploy?" is a question about a project.
 */
const ABOUT_THE_USER = /\b(the user|user's|prefer|prefers|preferred|preference|preferences|the assistant)\b|\bdoes \w+ (want|like)\b/i
// Tags an agent puts on a fact about the user, not about the project.
const USER_TAGS = new Set(['preference', 'preferences', 'user', 'personal', 'people', 'person'])

export function subjectSwap(queryWords, queryNames, neuron, idf, answerText = '') {
  const specific = (token) => token.length > 4 && !isGenericWord(token.slice(2))
  const asked = [...queryWords].filter(specific)
  if (!asked.length) return null
  const factWords = new Set([...neuron.words, ...wordTokens(answerText)])
  const unseen = (token) => !factWords.has(token) && idf.df.get(token) === undefined
  // A short question about a name memory has never seen ("CEO of Microsoft").
  if (asked.length <= 3) {
    for (const name of queryNames) {
      const token = [...wordTokens(name)][0]
      if (token && unseen(token)) return { asked: name, stored: null }
    }
  }
  // A short question that shares part of the fact's wording but whose other
  // words memory has never seen, while the fact has words the question lacks:
  // "boiling point of tungsten" vs "boiling point of water in Celsius",
  // "who invented Python" vs "which package manager do we use for Python".
  if (asked.length > 4) return null
  const extra = asked.filter((token) => !factWords.has(token))
  if (!extra.length || extra.length > 2 || extra.length === asked.length || !extra.every(unseen)) return null
  const missing = [...neuron.words].filter((token) => specific(token) && !queryWords.has(token))
  if (!missing.length) return null
  return { asked: extra[0].slice(2), stored: missing[0].slice(2) }
}

/**
 * Inverse document frequency of word tokens, kept as document counts so facts
 * can be added and removed one at a time. get() returns undefined for a token
 * no fact has, like the Map it replaces.
 */
class IdfTable {
  constructor() {
    this.df = new Map()
    this.total = 0
    this.values = new Map()
  }

  add(words) {
    this.total += 1
    for (const token of words) this.df.set(token, (this.df.get(token) ?? 0) + 1)
    this.values.clear()
  }

  remove(words) {
    this.total = Math.max(0, this.total - 1)
    for (const token of words) {
      const left = (this.df.get(token) ?? 0) - 1
      if (left > 0) this.df.set(token, left)
      else this.df.delete(token)
    }
    this.values.clear()
  }

  get(token) {
    let value = this.values.get(token)
    if (value !== undefined) return value
    const df = this.df.get(token)
    if (df === undefined) return undefined
    value = Math.log((Math.max(1, this.total) + 1) / (df + 0.5))
    this.values.set(token, value)
    return value
  }

  has(token) {
    return this.df.has(token)
  }
}

function addPostings(postings, neuron) {
  for (const token of neuron.words) {
    let ids = postings.get(token)
    if (!ids) postings.set(token, (ids = new Set()))
    ids.add(neuron.id)
  }
}

function removePostings(postings, neuron) {
  for (const token of neuron.words) {
    const ids = postings.get(token)
    if (!ids) continue
    ids.delete(neuron.id)
    if (ids.size === 0) postings.delete(token)
  }
}

function addEdges(adjacency, synapse) {
  for (const [from, to] of [[synapse.fromId, synapse.toId], [synapse.toId, synapse.fromId]]) {
    if (!adjacency.has(from)) adjacency.set(from, [])
    adjacency.get(from).push({ other: to, weight: synapse.weight, synapse })
  }
}

function addEntity(entityById, entityByKey, entity) {
  entityById.set(entity.id, entity)
  entityByKey.set(entity.key, entity)
  for (const alias of entity.aliases ?? []) {
    const key = normalizeText(alias)
    if (key && !entityByKey.has(key)) entityByKey.set(key, entity)
  }
}

function addMention(entitiesByNeuron, neuronsByEntity, neuronId, entityId) {
  if (!entitiesByNeuron.has(neuronId)) entitiesByNeuron.set(neuronId, new Set())
  if (!neuronsByEntity.has(entityId)) neuronsByEntity.set(entityId, new Set())
  entitiesByNeuron.get(neuronId).add(entityId)
  neuronsByEntity.get(entityId).add(neuronId)
}

/** Keyword mass of a fact; names count less, as in _score. */
function documentMass(neuron, idf) {
  let mass = 0
  for (const token of neuron.words) {
    const base = idf.get(token) ?? 1
    mass += neuron.properNouns.has(token.slice(2)) ? base * NAME_WEIGHT : base
  }
  return mass
}

/**
 * Pairs of facts worth comparing during consolidation. Small memories compare
 * every pair. Large ones compare only facts that share an uncommon word or a
 * small tag: pairs sharing neither almost never reach the link threshold, and
 * comparing all of them grows with the square of the memory size.
 */
export function* candidatePairs(neurons, { exhaustiveBelow = 2000 } = {}) {
  if (neurons.length < exhaustiveBelow) {
    for (let i = 0; i < neurons.length; i += 1) {
      for (let j = i + 1; j < neurons.length; j += 1) yield [neurons[i], neurons[j]]
    }
    return
  }
  const wordCap = Math.max(50, Math.round(neurons.length * 0.005))
  const tagCap = 100
  const postings = new Map()
  const post = (key, index) => {
    let list = postings.get(key)
    if (!list) postings.set(key, (list = []))
    list.push(index)
  }
  neurons.forEach((neuron, index) => {
    for (const token of neuron.words) post(token, index)
    for (const tag of neuron.tags ?? []) post(`t:${tag}`, index)
  })
  const seen = new Set()
  for (const [key, list] of postings) {
    if (list.length < 2 || list.length > (key.startsWith('t:') ? tagCap : wordCap)) continue
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const pair = list[i] * neurons.length + list[j]
        if (seen.has(pair)) continue
        seen.add(pair)
        yield [neurons[list[i]], neurons[list[j]]]
      }
    }
  }
}

export class Brain {
  constructor(options = {}) {
    this.config = options.config ?? loadConfig()
    this.store = options.store ?? new Store(this.config.paths.dbPath)
    this.startedAt = Date.now()
    this.epoch = 0
    this.snapshot = null
    this._configKey = resolveApiKey(this.config.llm)
    this._apiKeyOverride = null
    this._saved = { version: -1, key: null }
    this.embedder = options.embedder ?? new Embedder(this.config.embedding)
    this._vectors = null
    this._embedJob = null
    this._embedTimer = null
    this._configVersion = configVersion(this._configPath())
    this.lastDreamAt = Number(this.store.metaGet('last_dream_at', 0)) || null
    // Live activity for the dashboard (recall, remember, feedback, review, dream).
    this.events = new EventEmitter()
    this.events.setMaxListeners(64)
    // The project this process works in (the git repository an agent app
    // started Synapse in), or null: then every fact is global. A call can name
    // another project with `project`.
    this.project = options.project ? resolveProject(options.project) : null
    // Where the project lives on this computer, so a fact that keeps helping
    // can be written into its CLAUDE.md or AGENTS.md as a standing rule.
    // A temporary clone (an orchestrator's per-task workspace) is never
    // recorded: a rule written there would be lost with it. Each other folder
    // counts the runs seen there, so the one used most is the one written to.
    this.temporaryRoots = options.temporaryRoots ?? temporaryRoots()
    // The folder this process works in, temporary or not: hints keep the branch checked out there.
    this.projectRoot = this.project && options.projectRoot ? options.projectRoot : null
    if (this.project && options.projectRoot && !isTemporaryFolder(options.projectRoot, this.temporaryRoots)) {
      try {
        const roots = this._projectRoots(this.project)
        roots[options.projectRoot] = (roots[options.projectRoot] ?? 0) + 1
        this.store.metaSet(`project_roots:${this.project}`, JSON.stringify(roots))
        this.store.metaSet(`project_root:${this.project}`, options.projectRoot)
      } catch {
        // A read-only memory still works; it just can't offer promotions here.
      }
    }
    // A hosted memory (cloud mode) has no files of the user's to write to.
    this.rulesFiles = options.rulesFiles !== false
    // Where the user's own instructions files are (tests point it elsewhere).
    this.rulesHome = { env: options.rulesEnv ?? process.env, ...(options.rulesHome ? { home: options.rulesHome } : {}) }
  }

  /** The project of a call: the one it names ('global' for none), else this process's. */
  _projectOf(options = {}) {
    return options.project !== undefined && options.project !== null ? resolveProject(options.project) : this.project
  }

  /** The key in use: one saved from the dashboard wins over config.json and the environment. */
  get apiKey() {
    if (this._apiKeyOverride) return this._apiKeyOverride
    const saved = this._savedKey()
    return saved ?? this._configKey
  }

  set apiKey(value) {
    this._apiKeyOverride = value || null
  }

  _savedKey() {
    const dataDir = this.config.paths?.dataDir
    if (!dataDir) return null
    const version = savedKeyVersion(dataDir)
    if (version !== this._saved.version) this._saved = { version, key: version ? readSavedKey(dataDir) : null }
    return this._saved.key
  }

  _keySource() {
    if (this._apiKeyOverride) return 'runtime'
    if (this._savedKey()) return 'dashboard'
    if (!this._configKey) return null
    return this.config.llm.apiKey ? 'config.json' : `environment (${this.config.llm.apiKeyEnv || 'ANTHROPIC_API_KEY'})`
  }

  /** LLM status for the dashboard. Never includes the key itself. */
  llmSettings() {
    const key = this.apiKey
    return {
      ...llmStatus(this.config, key),
      keySource: this._keySource(),
      keyHint: maskKey(key),
      savedInDashboard: Boolean(this._savedKey()),
      fallbackAvailable: Boolean(this._configKey),
    }
  }

  /**
   * Save, test or remove the dashboard key.
   * action "save": validate, check it with Anthropic (unless verify is false), store it.
   * action "test": check the given key, or the key in use when none is given.
   * action "remove": delete the saved key; config.json or the environment applies again.
   */
  async setLlmKey({ action = 'save', apiKey, verify = true, fetchImpl } = {}) {
    const dataDir = this.config.paths.dataDir
    if (action === 'remove') {
      removeSavedKey(dataDir)
      this._saved = { version: -1, key: null }
      this.emit({ type: 'settings', what: 'llm-key', action })
      return { ok: true, settings: this.llmSettings() }
    }
    if (action !== 'save' && action !== 'test') {
      throw Object.assign(new Error('action must be save, test or remove'), { status: 400 })
    }
    let key = this.apiKey
    if (action === 'save' || apiKey) {
      const checked = validateKey(apiKey)
      if (!checked.ok) return { ok: false, error: checked.error, settings: this.llmSettings() }
      key = checked.key
    }
    if (!key) return { ok: false, error: 'No API key is set.', settings: this.llmSettings() }
    if (action === 'test' || verify) {
      const result = await verifyKey({ key, llm: this.config.llm, ...(fetchImpl ? { fetchImpl } : {}) })
      if (!result.ok) return { ok: false, error: result.error, settings: this.llmSettings() }
      if (action === 'test') return { ok: true, message: 'Anthropic accepted the key.', settings: this.llmSettings() }
    }
    saveKey(dataDir, key)
    this._saved = { version: -1, key: null }
    this.emit({ type: 'settings', what: 'llm-key', action })
    return { ok: true, message: verify ? 'Key checked and saved.' : 'Key saved.', settings: this.llmSettings() }
  }

  emit(event) {
    try {
      // Live listeners (the memory map, possibly hosted) never see a key a question carried.
      const shown = typeof event.query === 'string' ? { ...event, query: withoutSecret(event.query) } : event
      this.events.emit('event', { ...shown, at: Date.now() })
    } catch (error) {
      console.error(`[synapse] event listener failed: ${error?.message ?? error}`)
    }
  }

  /**
   * This process's dashboard, or, when another Synapse process on the same
   * memory holds the port (an agent app opened its own after `synapse serve`),
   * that one's, from the runtime file it wrote and while it is still running.
   */
  get dashboardUrl() {
    return this.config.runtime?.dashboardUrl ?? sharedDashboardUrl(this.config.paths?.runtimePath)
  }

  /**
   * What a reply says when it queued something for the user's review: where it
   * waits, so the agent can tell them. Nothing else ever points users to the
   * review queue.
   */
  _reviewNote(proposal) {
    if (!proposal) return {}
    const url = this.dashboardUrl
    return {
      review: `Queued for the user's review on the memory map (${url ? `${url}, or ` : ''}npx synapse-brain open, then Review). If you don't settle it yourself, tell the user in one line that it waits there.`,
    }
  }

  /**
   * Mark the in-memory index out of date. With no argument everything is
   * rebuilt on next use. A change this process made itself can be patched in
   * instead: { neurons: [ids] } for added, changed or deleted facts (their
   * entity mentions included) and { synapse } for a new link.
   */
  invalidate(change) {
    if (!change || !this.snapshot) {
      this.epoch += 1
      this._pending = null
      return
    }
    const pending = (this._pending ??= { neurons: new Set(), synapses: [] })
    for (const id of change.neurons ?? []) pending.neurons.add(id)
    if (change.synapse) pending.synapses.push(change.synapse)
  }

  // ---------------------------------------------------------------- snapshot

  _snapshot() {
    const version = `${this.store.dataVersion()}:${this.epoch}`
    const snap = this.snapshot
    if (snap && snap.version === version) {
      if (this._pending) {
        const pending = this._pending
        this._pending = null
        snap.patched += pending.neurons.size
        // Patches let keyword weights drift a little; rebuild once they add up.
        if (snap.patched > Math.max(500, snap.builtWith * 0.1)) this.epoch += 1
        else {
          this._patchSnapshot(snap, pending)
          return snap
        }
      } else return snap
    }
    this._pending = null
    this.snapshot = this._buildSnapshot(`${this.store.dataVersion()}:${this.epoch}`)
    return this.snapshot
  }

  /** The fact as the index holds it, with its parsed text (cached per fact). */
  _indexed(row) {
    const cache = (this._textCache ??= new Map())
    // Parsing is the expensive part, so it is redone only when the fact changes.
    const sig = `${row.updatedAt}|${row.answer?.length ?? 0}|${(row.aliases ?? []).join('\u0001')}`
    let text = cache.get(row.id)
    if (!text || text.sig !== sig) {
      text = { sig, ...textFeatures(row) }
      cache.set(row.id, text)
    }
    const { embedding, ...fields } = row
    return { ...fields, words: text.words, properNouns: text.properNouns, acronyms: text.acronyms, aliasKeys: text.aliasKeys, vector: text.vector }
  }

  _buildSnapshot(version) {
    const neurons = this.store.allNeurons().map((row) => this._indexed(row))
    const byId = new Map(neurons.map((neuron) => [neuron.id, neuron]))
    const cache = (this._textCache ??= new Map())
    if (cache.size > byId.size) for (const id of cache.keys()) if (!byId.has(id)) cache.delete(id)
    const indexById = new Map(neurons.map((neuron, index) => [neuron.id, index]))

    const idf = new IdfTable()
    // Which facts contain each word, so large memories score only those (see _recallCandidates).
    const postings = new Map()
    for (const neuron of neurons) {
      idf.add(neuron.words)
      addPostings(postings, neuron)
    }
    // A fact's own keyword mass only depends on idf, so it is computed once here.
    for (const neuron of neurons) neuron.docMass = documentMass(neuron, idf)

    const synapses = this.store.allSynapses()
    const adjacency = new Map()
    for (const synapse of synapses) addEdges(adjacency, synapse)

    // Context graph: entities and which facts mention them; feedback counts.
    const entityById = new Map()
    const entityByKey = new Map()
    for (const entity of this.store.allEntities()) addEntity(entityById, entityByKey, entity)
    const entitiesByNeuron = new Map()
    const neuronsByEntity = new Map()
    for (const { neuronId, entityId } of this.store.allMentions()) {
      if (!byId.has(neuronId) || !entityById.has(entityId)) continue
      addMention(entitiesByNeuron, neuronsByEntity, neuronId, entityId)
    }
    const feedback = this.store.feedbackCounts()
    for (const neuron of neurons) neuron.feedback = feedback.get(neuron.id) ?? null

    return {
      version,
      builtWith: neurons.length,
      patched: 0,
      neurons,
      byId,
      indexById,
      idf,
      postings,
      synapses,
      adjacency,
      entityById,
      entityByKey,
      entitiesByNeuron,
      neuronsByEntity,
      feedback,
    }
  }

  /** Apply changes this process made, without re-reading every fact. */
  _patchSnapshot(snap, pending) {
    for (const id of pending.neurons) {
      const old = snap.byId.get(id)
      const row = this.store.getNeuron(id)
      if (old) {
        snap.idf.remove(old.words)
        removePostings(snap.postings, old)
      }
      for (const entityId of snap.entitiesByNeuron.get(id) ?? []) snap.neuronsByEntity.get(entityId)?.delete(id)
      snap.entitiesByNeuron.delete(id)
      if (!row) {
        if (old) {
          const index = snap.indexById.get(id)
          const last = snap.neurons.pop()
          if (last.id !== id) {
            snap.neurons[index] = last
            snap.indexById.set(last.id, index)
          }
          snap.indexById.delete(id)
          snap.byId.delete(id)
          snap.adjacency.delete(id)
          this._textCache?.delete(id)
        }
        continue
      }
      const neuron = this._indexed(row)
      neuron.feedback = old?.feedback ?? snap.feedback.get(id) ?? null
      snap.idf.add(neuron.words)
      addPostings(snap.postings, neuron)
      if (old) snap.neurons[snap.indexById.get(id)] = neuron
      else {
        snap.indexById.set(id, snap.neurons.length)
        snap.neurons.push(neuron)
      }
      snap.byId.set(id, neuron)
      for (const entityId of this.store.mentionsOf(id)) {
        if (!snap.entityById.has(entityId)) {
          const entity = this.store.getEntity(entityId)
          if (!entity) continue
          addEntity(snap.entityById, snap.entityByKey, entity)
        }
        addMention(snap.entitiesByNeuron, snap.neuronsByEntity, id, entityId)
      }
    }
    for (const id of pending.neurons) {
      const neuron = snap.byId.get(id)
      if (neuron) neuron.docMass = documentMass(neuron, snap.idf)
    }
    for (const synapse of pending.synapses) {
      if (!snap.byId.has(synapse.fromId) || !snap.byId.has(synapse.toId)) continue
      snap.synapses.push(synapse)
      addEdges(snap.adjacency, synapse)
    }
  }

  _score(neuron, query, words, proper, vector, idf, unseenIdf, now) {
    if (query && (neuron.phraseKey === query || neuron.aliasKeys.has(query))) return 1
    for (const word of words) {
      if (neuron.acronyms.has(word.slice(2))) return 0.86
    }

    // Names count, but as a weaker word signal: a shared customer name must not
    // outweigh the words that describe the actual problem (NAME_WEIGHT).
    let matched = 0
    let queryMass = 0
    let entityMass = 0
    for (const token of words) {
      const base = idf.get(token) ?? unseenIdf
      const isName = proper.has(token.slice(2))
      if (isName) entityMass += base
      const weight = isName ? base * NAME_WEIGHT : base
      queryMass += weight
      if (neuron.words.has(token)) matched += weight
    }
    const documentMass = neuron.docMass ?? documentMass(neuron, idf)
    const coverageScore = queryMass > 0 ? matched / queryMass : 0
    const dice = queryMass + documentMass > 0 ? (2 * matched) / (queryMass + documentMass) : 0
    const lexical = 0.6 * dice + 0.4 * coverageScore

    const semantic = hashedDot(vector, neuron.vector)
    const ageDays = (now - (neuron.lastFiredAt ?? neuron.updatedAt)) / DAY_MS
    const recency = Math.exp(-Math.max(0, ageDays) / 45)
    let score = clamp(0.42 * semantic + 0.46 * lexical + 0.08 * neuron.strength + 0.04 * recency)

    // A named entity in the question should appear in the candidate fact: this
    // keeps "capital of Italy" from matching a stored "capital of France". The
    // penalty scales with how much of the question the name is, so a name that
    // is the subject ("Who is Alice's manager?") counts fully while a name the
    // user merely signs with ("... my name is Ana Lee") barely matters.
    if (proper.size > 0) {
      let present = false
      for (const noun of proper) {
        if (neuron.properNouns.has(noun) || neuron.words.has(`w:${noun}`)) {
          present = true
          break
        }
      }
      if (!present) {
        let rawMass = 0
        for (const token of words) rawMass += idf.get(token) ?? unseenIdf
        const entityShare = rawMass > 0 ? entityMass / rawMass : 0
        score *= 1 - 0.55 * Math.min(1, entityShare * 1.25)
      }
    }

    // Lowercase text carries no capitalisation signal, so an unseen content
    // word ("italy") is treated as weak evidence against a match as well.
    let unseen = 0
    for (const token of words) {
      if (idf.has(token)) continue
      const word = token.slice(2)
      if (word.length >= 4 && !isGenericWord(word)) unseen += 1
    }
    if (unseen > 0) score *= Math.max(0.45, 1 - 0.18 * unseen)
    return score * feedbackFactor(neuron.feedback)
  }

  // ------------------------------------------------------------------ recall

  /**
   * Recall an answer for `query`. Never throws for an unknown fact: it either
   * answers from the LLM (and learns the answer) or reports what is missing so
   * the calling agent can answer and teach it.
   */
  /** Recall, with the open hints that fit it (see hints.js). Hints never change the answer. */
  async recall(queryInput, options = {}) {
    const result = await this._recall(queryInput, options)
    try {
      const scope = this._projectOf(options) ?? ''
      Object.assign(result, hintsForRecall(this, { query: clean(queryInput, 4000), result, scope, trail: options.trail === true, session: clean(options.session ?? '', 64), client: clean(options.client ?? '', 120), branch: this._branchOf(scope), ago }))
    } catch (error) {
      console.error(`[synapse] could not add hints: ${error.message}`)
    }
    return result
  }

  // ------------------------------------------------------------------ hints

  /** Leave, list or resolve a hint: an idea, a tip or where work stopped. */
  hint(input = {}) {
    this._syncConfig()
    const action = String(input.action ?? 'add')
    const scope = input.scope === 'global' ? '' : (this._projectOf(input) ?? '')
    if (action === 'add' && input.scope === 'project' && !scope) throw new Error(NO_PROJECT_SCOPE)
    const branch = this._branchOf(scope)
    if (action === 'add') return addHint(this, input, { ago, scope, branch })
    if (action === 'list') return listHints(this, input, { ago, scope, branch })
    // The project's hints and the global ones: a global scope doesn't widen it.
    if (action === 'resolve') return resolveHint(this, input, { ago, scope: this._projectOf(input) ?? '' })
    throw new Error('hint action must be add, list or resolve')
  }

  /** The branch checked out where this process works, for its own project only; '' otherwise. */
  _branchOf(scope) {
    return scope && scope === this.project ? gitBranch(this.projectRoot) : ''
  }

  /** What became of the hints recall carried, per kind (see hints.js). */
  hintReport() {
    return hintReport(this)
  }

  async _recall(queryInput, options = {}) {
    this._syncConfig()
    const started = performance.now()
    const query = clean(queryInput, 4000)
    if (!query) throw new Error('recall needs a non-empty query')
    // Which MCP client asked ("claude-code 2.1.3"), as its initialize said.
    const client = clean(options.client ?? '', 120)

    const now = Date.now()
    const words = wordTokens(query)
    const proper = properNouns(query)
    const vector = embedTokens(tokenize(query), EMBEDDING_DIM)
    const qKey = phraseKey(query)
    const snap = this._snapshot()
    const { idf } = snap
    const unseenIdf = Math.log((Math.max(1, snap.neurons.length) + 1) / 0.5)

    // Semantic similarity from the embedding model, when it is configured and up.
    let semantic = null
    let qVec = null
    if (this.embedder.usable()) {
      qVec = await this.embedder.embedQuery(query)
      semantic = qVec ? await this._ensureVectors() : null
    }
    const weight = Math.min(1, Math.max(0, Number(this.embedder.options.weight ?? 0.85)))

    // Only this project's facts and global ones may answer; another
    // project's facts are scored apart, to point at them when nothing answers.
    const project = this._projectOf(options)
    const visible = (neuron) => !neuron?.scope || neuron.scope === project
    const scores = new Map()
    const elsewhere = []
    for (const neuron of this._recallCandidates(snap, words, semantic, qVec)) {
      const lexical = this._score(neuron, qKey, words, proper, vector, idf, unseenIdf, now)
      const vec = semantic?.get(neuron.id)
      const score = vec && lexical < 1
        ? weight * cosine(qVec, vec) * feedbackFactor(neuron.feedback) + (1 - weight) * lexical
        : lexical
      if (visible(neuron)) scores.set(neuron.id, score)
      else elsewhere.push({ neuron, score })
    }

    // One hop of spreading activation: a strongly matched neuron activates its
    // synaptic neighbours, which can surface a fact whose wording is different.
    const seeds = [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .filter(([, score]) => score >= 0.18)
    // Embedding scores are high across the board, so spreading at full strength
    // would lift well-linked hub facts over the real match; with embeddings it
    // is scaled by retrieval.semanticSpread (0 = shown on the dashboard only).
    const spreadGain = semantic ? Math.max(0, Number(this.config.retrieval.semanticSpread ?? 0)) : 1
    const direct = new Map(scores)
    const spreadFrom = new Map()
    const shown = new Map()
    for (const [seedId, seedScore] of seeds) {
      for (const edge of snap.adjacency.get(seedId) ?? []) {
        if (!visible(snap.byId.get(edge.other))) continue
        const spread = seedScore * edge.weight * 0.55
        const previous = scores.get(edge.other) ?? 0
        if (!shown.has(edge.other) || spread > shown.get(edge.other).spread) shown.set(edge.other, { from: seedId, relation: edge.synapse.relation, spread })
        const boosted = previous + spreadGain * spread * (1 - Math.min(0.9, previous))
        // Spreading surfaces a related fact; it never lowers a score (an exact
        // match stays at 1), and never lifts a neighbour to the score of the
        // seed it spreads from: once a well-used link is strong, "What is the
        // Guatita?" must not tie with, and then answer as, "What is the Encebollado?".
        const lifted = Math.max(previous, Math.min(boosted, 0.98, seedScore * 0.97))
        if (lifted > previous) {
          scores.set(edge.other, lifted)
          const best = spreadFrom.get(edge.other)
          if (!best || spread > best.spread) spreadFrom.set(edge.other, { from: seedId, relation: edge.synapse.relation, weight: edge.weight, spread })
        }
      }
    }
    const seedIds = seeds.map(([id]) => id)
    const spreadEdges = [...shown.entries()]
      .filter(([id]) => (scores.get(id) ?? 0) >= 0.2)
      .sort((a, b) => b[1].spread - a[1].spread)
      .slice(0, 12)
      .map(([to, info]) => ({ from: info.from, to, relation: info.relation }))

    // A project fact overrides a global fact with the same question.
    const projectKeys = new Set()
    for (const id of scores.keys()) {
      const neuron = snap.byId.get(id)
      if (!neuron?.scope) continue
      projectKeys.add(neuron.phraseKey)
      for (const alias of neuron.aliasKeys ?? []) projectKeys.add(alias)
    }
    const overridden = []
    const ranked = [...scores.entries()]
      .map(([id, score]) => ({ neuron: snap.byId.get(id), score }))
      .filter((entry) => {
        if (!entry.neuron || entry.score <= 0.05) return false
        if (!entry.neuron.scope && projectKeys.has(entry.neuron.phraseKey)) {
          overridden.push(entry.neuron.id)
          return false
        }
        return true
      })
      // On a tie, the project's own fact comes first.
      .sort((a, b) => b.score - a.score || (b.neuron.scope ? 1 : 0) - (a.neuron.scope ? 1 : 0))

    // minScore from an agent or the API (raiseOnly) can only make recall
    // stricter: below the configured bar it is ignored, and with embeddings the
    // margin check still applies. Internal callers and tests may lower it.
    const configured = Number(this.config.retrieval.answerThreshold)
    const rawMin = options.minScore
    const asked = rawMin === null || rawMin === undefined || rawMin === '' || !Number.isFinite(Number(rawMin)) ? null : bounded(rawMin, configured, 0, 1)
    const raiseOnly = options.raiseOnly === true
    const threshold = raiseOnly ? Math.max(configured, asked ?? 0) : (asked ?? configured)
    const topK = bounded(options.topK, this.config.retrieval.topK, 1, 20)
    const matches = ranked.slice(0, topK).map((entry) => this._matchView(entry))
    const best = ranked[0]

    // An answer the LLM produced is unverified until an agent or person teaches
    // it again; it needs a stronger match before it is served as memory.
    const unverified = best?.neuron.source === 'llm'
    // With embeddings the raw score is not a good confidence: the lead over the
    // best fact with a *different* answer is (precision ~80% at 60% coverage on ABCD).
    const answerKey = (neuron) => String(neuron.answer ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
    // A project's own fact is not contradicted by a global one: it overrides it.
    const rival = best
      ? ranked.find((entry) => answerKey(entry.neuron) !== answerKey(best.neuron) && !(best.neuron.scope && !entry.neuron.scope))
      : null
    const margin = best ? best.score - (rival?.score ?? 0) : 0
    const useMargin = Boolean(semantic) && (raiseOnly || asked === null)
    const retrieval = this.config.retrieval
    let confident
    if (!best) confident = false
    else if (best.score >= 0.999) confident = true
    else if (useMargin) {
      const needMargin = Number(retrieval.marginThreshold ?? 0.022) * (unverified ? 2 : 1)
      confident = best.score >= Number(retrieval.semanticFloor ?? 0.5) && margin >= needMargin && (asked === null || best.score >= asked)
    } else {
      const needed = unverified ? Math.max(threshold, Number(retrieval.highConfidence)) : threshold
      confident = best.score >= needed
    }
    // Only a would-be answer needs this check: a look-alike fact is held back
    // and the result is "uncertain" instead.
    const swap = confident && best.score < 0.999 ? subjectSwap(words, proper, best.neuron, idf, best.neuron.answer) : null
    if (swap) {
      confident = false
      // Show words as written, not as stems.
      const asWritten = (text, stemmed) =>
        String(text).match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu)?.find((word) => wordTokens(word).has(`w:${stemmed}`) || word.toLowerCase() === stemmed) ?? stemmed
      swap.asked = asWritten(query, swap.asked)
      if (swap.stored) swap.stored = asWritten(best.neuron.question, swap.stored)
    }
    // A newer fact in other words may replace the best one ("Where did Luis
    // move to?" after "Where does Luis live?"): not a sure answer until settled.
    const replacement = confident ? this._pendingReplacement(best.neuron, snap) : null
    if (replacement) confident = false
    const basis = {
      scoring: semantic ? 'embedding+keyword' : 'keyword',
      project: projectLabel(project),
      ...(overridden.length ? { overrides: overridden } : {}),
      margin: Number(margin.toFixed(3)),
      ...(rival ? { rivalId: rival.neuron.id } : {}),
      ...(swap ? { subjectSwap: swap } : {}),
      ...(replacement ? { mayBeReplacedBy: replacement.newer.id } : {}),
    }
    if (best && confident) {
      const activated = ranked
        .filter((entry) => entry.score >= Math.max(0.22, threshold * 0.55))
        .slice(0, 4)
      this._reinforce(activated, now)
      this.emit({ type: 'recall', query: preview(query, 160), source: 'memory', matchedId: best.neuron.id, score: Number(best.score.toFixed(3)), activated: activated.map((entry) => entry.neuron.id), seeds: seedIds, spread: spreadEdges })
      const latency = Math.round(performance.now() - started)
      this._recordEpisode({
        client,
        query,
        matchedId: best.neuron.id,
        score: best.score,
        source: 'memory',
        latency,
        createdAt: now,
      })
      const earlier = this.store.historyOf(best.neuron.id, 3).map((entry) => this._historyView(entry))
      const answered = this.store.getNeuron(best.neuron.id)
      return {
        known: true,
        source: 'memory',
        answer: best.neuron.answer,
        confidence: Number(best.score.toFixed(3)),
        // How old the answer is: no rule catches a change nobody wrote down.
        taught: ago(answered.taughtAt ?? answered.createdAt, now),
        basis,
        neuron: this._neuronView(answered),
        ...(earlier.length ? { earlier } : {}),
        matches,
        elapsedMs: latency,
        learned: false,
        provenance: this._provenance(best, direct, spreadFrom, query, snap),
        verified: !unverified,
        ...(unverified
          ? { note: 'This answer was generated by the LLM earlier and has not been confirmed. Check it, then call remember with the same question to confirm or correct it.' }
          : {}),
      }
    }

    // Close match but no clear winner: say so, so the agent can pick from matches.
    const uncertain = Boolean(swap) || Boolean(replacement) || (Boolean(best) && useMargin && best.score >= Number(retrieval.semanticFloor ?? 0.5))
    // The newer fact first, then the one it may replace.
    const listed = replacement
      ? [this._matchView({ neuron: replacement.newer, score: scores.get(replacement.newer.id) ?? 0 }), ...matches.filter((match) => match.id !== replacement.newer.id)]
      : matches
    // The closest matches carry their answers, so the agent can use one that
    // fits without recalling it again: the three closest when uncertain, and
    // on a miss those within reach of the best. One that a newer fact may
    // replace carries the newer fact too.
    const top = listed[0]?.score ?? 0
    const withAnswer = (match) => {
      const neuron = snap.byId.get(match.id)
      const newer = this._pendingReplacement(neuron, snap)?.newer
      return {
        ...match,
        answer: preview(neuron?.answer ?? '', 400),
        ...(newer && newer.id !== match.id ? { mayBeReplacedBy: { id: newer.id, question: newer.question, answer: preview(newer.answer, 400) } } : {}),
      }
    }
    const shownMatches = listed.map((match, index) => (index < 3 && (uncertain || (top > 0 && match.score >= 0.6 * top)) ? withAnswer(match) : match))
    const answered = shownMatches.some((match) => match.answer !== undefined)
    // Facts from other projects never answer here, but a close one is worth
    // pointing at: the agent can check whether it also holds in this project.
    const otherProjects = elsewhere
      .filter((entry) => entry.score >= Math.max(0.5, threshold * 0.8))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
      .map((entry) => ({
        id: entry.neuron.id,
        project: projectLabel(entry.neuron.scope),
        question: entry.neuron.question,
        answer: preview(entry.neuron.answer, 300),
        score: Number(entry.score.toFixed(3)),
      }))
    const otherNote = otherProjects.length
      ? { otherProjects, otherProjectsNote: 'These facts belong to other projects, so they are not answers here. If one also holds in this project, teach it here with remember (or with scope "global" if it holds everywhere).' }
      : {}
    const uncertainNote = replacement
      ? `A newer fact, "${preview(replacement.newer.question, 160)}" (${preview(replacement.newer.answer, 160)}), may replace "${preview(best.neuron.question, 160)}" (${preview(best.neuron.answer, 160)}). If it does, use the newer answer and settle it: remember the newer fact again with replaces: "${best.neuron.id}". If unsure, ask the user.`
      : swap
      ? swap.stored
        ? `The closest fact is about "${swap.stored}", but the question mentions "${swap.asked}", which memory has never seen. Use that fact only if it really answers the question.`
        : `The question names "${swap.asked}", which memory has never seen, so no fact is returned as the answer. Use a match only if it really answers the question.`
      : 'Several stored facts match about equally well, so none is returned as the answer. Check matches and pick one, or ask the user.'

    // Unknown: let the configured LLM answer, then persist what it learned.
    // A read-only caller (options.learn false) never gets an answer stored.
    // A question that carries a key never leaves this computer.
    if (this.config.llm.enabled && this.apiKey && options.learn !== false && !findSecret(query)) {
      const llm = await askLLM({
        question: query,
        apiKey: this.apiKey,
        config: this.config,
        // Pass the top nearby neurons as context so the LLM can ground its
        // answer in what is already known and produce a more consistent reply.
        context: ranked.slice(0, 3).map((entry) => entry.neuron),
      })
      const llmPolicy = policy(this.config, 'llmAnswers')
      if (llm.ok && llmPolicy !== 'apply') {
        const latency = Math.round(performance.now() - started)
        this._recordEpisode({ client, query, matchedId: null, score: best?.score ?? 0, source: 'llm', latency, createdAt: now })
        const proposal = llmPolicy === 'review'
          ? propose(this.store, {
              kind: 'llm-answer',
              subject: query,
              reason: 'An LLM answered a question memory did not know. Apply to store it as a verified fact.',
              payload: { question: query, answer: llm.answer, tags: options.tags ?? [] },
            }, now)
          : null
        this.emit({ type: 'recall', query: preview(query, 160), source: 'llm', matchedId: null, held: Boolean(proposal), seeds: seedIds, spread: spreadEdges })
        return {
          known: true,
          source: 'llm',
          answer: llm.answer,
          verified: false,
          confidence: 0.55,
          matches,
          elapsedMs: latency,
          learned: false,
          ...(proposal ? { proposalId: proposal.id } : {}),
          note: proposal
            ? 'Generated by the LLM and held for review; it is not stored in memory until the proposal is applied.'
            : 'Generated by the LLM; the curation policy discards LLM answers, so it was not stored.',
        }
      }
      if (llm.ok) {
        const stored = this.remember({
          question: query,
          answer: llm.answer,
          source: 'llm',
          confidence: 0.55,
          importance: 0.55,
          tags: options.tags ?? [],
          links: ranked.slice(0, 3).map((entry) => entry.neuron),
        })
        this.emit({ type: 'recall', query: preview(query, 160), source: 'llm', matchedId: stored.id, seeds: seedIds, spread: spreadEdges })
        const latency = Math.round(performance.now() - started)
        this._recordEpisode({
          client,
          query,
          matchedId: stored.id,
          score: best?.score ?? 0,
          source: 'llm',
          latency,
          createdAt: now,
        })
        return {
          known: true,
          source: 'llm',
          answer: llm.answer,
          verified: false,
          confidence: 0.55,
          neuron: this._neuronView(this.store.getNeuron(stored.id)),
          matches,
          elapsedMs: latency,
          learned: stored.created,
          note: stored.created
            ? 'The answer was unknown, generated by the LLM, and stored as a new neuron for next time.'
            : 'The answer was merged into an existing neuron with the same meaning.',
        }
      }

      const latency = Math.round(performance.now() - started)
      this._recordEpisode({ client, query, matchedId: null, score: best?.score ?? 0, source: 'miss', latency, createdAt: now })
      this.emit({ type: 'recall', query: preview(query, 160), source: 'miss', matchedId: null, seeds: seedIds, spread: spreadEdges })
      return {
        known: false,
        source: 'none',
        matches: shownMatches,
        basis,
        ...(uncertain ? { uncertain: true, note: uncertainNote } : {}),
        ...otherNote,
        elapsedMs: latency,
        llmError: llm.error,
        hint: 'The brain does not know this and the LLM fallback failed. Answer with your own knowledge, then call remember with the question and answer.',
      }
    }

    const latency = Math.round(performance.now() - started)
    this._recordEpisode({ client, query, matchedId: null, score: best?.score ?? 0, source: 'miss', latency, createdAt: now })
    this.emit({ type: 'recall', query: preview(query, 160), source: 'miss', matchedId: null, seeds: seedIds, spread: spreadEdges })
    return {
      known: false,
      source: 'none',
      matches: shownMatches,
      basis,
      ...(uncertain ? { uncertain: true, note: uncertainNote } : {}),
      ...otherNote,
      elapsedMs: latency,
      llmConfigured: Boolean(this.config.llm.enabled && this.apiKey),
      hint: replacement
        ? 'A newer fact may replace the closest one. Check both in matches (the newer first); use the newer one if it supersedes the older, and settle it with replaces.'
        : swap
        ? `Memory has nothing stored about "${swap.asked}". If no match really answers the question, answer from your own knowledge or ask the user.`
        : uncertain
        ? 'Memory has several close facts and none clearly wins. Look at matches; if one fits, use it, otherwise ask the user.'
        : answered
        ? 'Memory has no sure answer. The closest facts are in matches with their answers: use one only if it answers this. If a match may be replaced by a newer fact (mayBeReplacedBy) and the newer one holds, use it and settle it: remember the newer fact again with replaces set to the older id. Otherwise answer from your own knowledge or ask the user, and if the answer is a durable fact worth keeping, call remember with it.'
        : 'Memory does not know this. Answer from your own knowledge or ask the user. If the answer is a durable fact worth keeping (a preference, decision, convention or person), call remember with it.',
    }
  }

  /**
   * Facts worth scoring for a query. Small memories score every fact. Large
   * ones score the facts that share a word with the query (a fact sharing none
   * cannot reach the answer threshold on keywords) plus, with embeddings, the
   * facts closest in meaning. Falls back to every fact when the words are so
   * common that most facts qualify anyway.
   */
  _recallCandidates(snap, words, semantic, qVec, { fullScanBelow = 3000, nearest = 300 } = {}) {
    const all = snap.neurons
    if (all.length < fullScanBelow) return all
    const ids = new Set()
    for (const token of words) {
      for (const id of snap.postings.get(token) ?? []) ids.add(id)
      if (ids.size > all.length / 2) return all
    }
    if (semantic && qVec) {
      // Vectors are unit length, so a dot product is the cosine.
      const sims = semantic.scan(qVec)
      const cut = Float32Array.from(sims).sort()[Math.max(0, sims.length - nearest)]
      for (let row = 0; row < sims.length; row += 1) if (sims[row] >= cut) ids.add(semantic.ids[row])
    }
    const out = []
    for (const id of ids) {
      const neuron = snap.byId.get(id)
      if (neuron) out.push(neuron)
    }
    return out
  }

  /** Why a fact was recalled: its source, the matching path, shared entities and feedback. */
  _provenance(best, direct, spreadFrom, query, snap) {
    const neuron = best.neuron
    const directScore = direct.get(neuron.id) ?? 0
    const via = spreadFrom.get(neuron.id)
    const queryKeys = new Set(extractEntities(query).map((entity) => entity.key))
    const shared = [...(snap.entitiesByNeuron.get(neuron.id) ?? [])]
      .map((id) => snap.entityById.get(id))
      .filter((entity) => entity && queryKeys.has(entity.key))
      .map((entity) => entity.name)
    const viaSpread = via && best.score > directScore + 0.01
    return {
      factId: neuron.id,
      source: neuron.source,
      verified: neuron.source !== 'llm',
      revisions: neuron.revisions,
      updatedAt: neuron.updatedAt,
      match: viaSpread ? 'spreading activation' : neuron.phraseKey === phraseKey(query) ? 'exact question' : 'similar question',
      directScore: Number(directScore.toFixed(3)),
      path: viaSpread
        ? [
            { id: via.from, question: preview(snap.byId.get(via.from)?.question ?? '', 120) },
            { relation: via.relation, weight: Number(via.weight.toFixed(3)) },
            { id: neuron.id, question: preview(neuron.question, 120) },
          ]
        : [{ id: neuron.id, question: preview(neuron.question, 120) }],
      sharedEntities: shared,
      feedback: neuron.feedback ?? { helpful: 0, wrong: 0, outdated: 0, irrelevant: 0 },
    }
  }

  _matchView(entry) {
    const neuron = entry.neuron
    return {
      id: neuron.id,
      question: neuron.question,
      score: Number(entry.score.toFixed(3)),
      strength: Number(neuron.strength.toFixed(3)),
      tags: neuron.tags,
      source: neuron.source,
      hits: neuron.hits,
      project: projectLabel(neuron.scope),
    }
  }

  _neuronView(neuron) {
    // Explicitly pick fields — never include the binary `embedding` BLOB,
    // which serialises as a thousands-key {"0":...} object in JSON.
    return {
      id: neuron.id,
      question: neuron.question,
      answer: neuron.answer,
      tags: neuron.tags,
      aliases: neuron.aliases,
      strength: Number(neuron.strength.toFixed(3)),
      confidence: Number(neuron.confidence.toFixed(3)),
      hits: neuron.hits,
      revisions: neuron.revisions,
      source: neuron.source,
      createdAt: neuron.createdAt,
      updatedAt: neuron.updatedAt,
      lastFiredAt: neuron.lastFiredAt ?? null,
      taughtAt: neuron.taughtAt ?? neuron.createdAt,
      taught: ago(neuron.taughtAt ?? neuron.createdAt),
      project: projectLabel(neuron.scope),
      ...(neuron.scope ? { projectKey: neuron.scope } : {}),
      ...this._ruleView(neuron.id),
    }
  }

  _ruleView(id) {
    const promotion = this.store.getPromotion(id)
    return promotion ? { rule: promotion.file } : {}
  }

  // ------------------------------------------------------------ promotions

  /**
   * The instructions file a fact would be written to as a standing rule: the
   * user's CLAUDE.md for a global fact, the project's CLAUDE.md or AGENTS.md
   * for a project fact, or null when that folder is not known here.
   */
  _promotionTarget(neuron) {
    if (!this.rulesFiles || !neuron) return null
    if (!neuron.scope) return globalRulesFile(this.rulesHome)
    const root = this._projectFolder(neuron.scope)
    return root ? rulesFileFor(root) : null
  }

  /** Folders a project was seen in, with how many runs each: { path: count }. */
  _projectRoots(project) {
    let roots = {}
    try {
      const saved = JSON.parse(this.store.metaGet(`project_roots:${project}`) ?? '{}')
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) roots = saved
    } catch {}
    // Recorded by 0.3.0, before folders were counted.
    const legacy = this.store.metaGet(`project_root:${project}`)
    if (legacy && !(legacy in roots)) roots[legacy] = 1
    return roots
  }

  /** The project's folder on this computer: the one seen most that still exists and isn't a temporary clone. */
  _projectFolder(project) {
    const usable = Object.entries(this._projectRoots(project))
      .filter(([path]) => existsSync(path) && !isTemporaryFolder(path, this.temporaryRoots))
      .sort((a, b) => b[1] - a[1])
    return usable[0]?.[0] ?? null
  }

  /** Whether a rules file can still be written: its folder exists and isn't a temporary clone. */
  _usableRulesFile(file) {
    return Boolean(file) && existsSync(dirname(file)) && !isTemporaryFolder(file, this.temporaryRoots)
  }

  /** Write a fact into an instructions file as a standing rule. */
  promote(id, file) {
    const neuron = this.store.getNeuron(String(id ?? ''))
    if (!neuron) throw new Error(`no fact with id ${id}`)
    const target = file ?? this._promotionTarget(neuron)
    if (!target) throw new Error('no instructions file is known for this fact\'s project; run Synapse from that project once')
    const { line } = addRule(target, neuron)
    // A global rule also goes to Codex's and Kiro's own files, when they are installed.
    const also = []
    if (!neuron.scope && target === globalRulesFile(this.rulesHome)) {
      for (const mirror of globalRuleMirrors(this.rulesHome)) {
        try {
          addRule(mirror.file, neuron, { frontMatter: mirror.frontMatter })
          also.push(mirror.file)
        } catch (error) {
          console.error(`[synapse] could not write the rule to ${mirror.file}: ${error.message}`)
        }
      }
    }
    this.store.addPromotion(neuron.id, target)
    this.emit({ type: 'promote', id: neuron.id, file: target })
    return { promoted: neuron.id, file: target, ...(also.length ? { also } : {}), line }
  }

  /** Take a fact's line out of the other apps' global files too. */
  _dropMirrors(id) {
    if (!this.rulesFiles) return
    for (const mirror of globalRuleMirrors(this.rulesHome)) {
      try {
        removeRule(mirror.file, id)
      } catch {
        // A file that can't be changed keeps its line; the person can delete it.
      }
    }
  }

  /**
   * The fact that replaces another answers its question too: "Where does Luis
   * live?" keeps answering after "Where did Luis move to?" replaced it.
   */
  _inheritQuestions(newerId, olderId, now = Date.now()) {
    const newer = this.store.getNeuron(newerId)
    const older = this.store.getNeuron(olderId)
    if (!newer || !older) return
    const seen = new Set([normalizeText(newer.question)])
    const aliases = []
    for (const alias of [...(newer.aliases ?? []), older.question, ...(older.aliases ?? [])]) {
      const key = normalizeText(alias)
      if (!key || seen.has(key)) continue
      seen.add(key)
      aliases.push(alias)
    }
    if (aliases.length === (newer.aliases ?? []).length) return
    const updated = this.store.updateNeuron(newer.id, { aliases: aliases.slice(-8), updatedAt: now })
    indexNeuron(this.store, updated, now)
    this.invalidate({ neurons: [updated.id] })
  }

  /** A fact that may have been replaced left recall: its pending conflict is settled (applied if the newer fact replaced it). */
  _settleConflict(id, replacedBy = null, now = Date.now()) {
    const conflict = this.store.pendingProposalFor('conflict', id)
    if (conflict) this.store.decideProposal(conflict.id, replacedBy && replacedBy === conflict.payload?.newerId ? 'applied' : 'discarded', now)
  }

  /** The newer fact that may replace `neuron`, while nobody has settled it; else null. */
  _pendingReplacement(neuron, snap) {
    if (!neuron || policy(this.config, 'contradictions') === 'discard') return null
    const conflict = this.store.pendingProposalFor('conflict', neuron.id)
    const newer = conflict ? snap.byId.get(conflict.payload?.newerId) : null
    return newer ? { newer, proposalId: conflict.id } : null
  }

  /** Take a fact's standing rule out of its file, if it has one. */
  _dropRule(id) {
    const promotion = this.store.getPromotion(id)
    if (!promotion) return
    try {
      removeRule(promotion.file, id)
    } catch {
      // The file may be gone or read-only; the promotion is dropped anyway.
    }
    this._dropMirrors(id)
    this.store.deletePromotion(id)
  }

  /** Promoted facts whose line was deleted from the file become plain memories again. */
  _checkRules() {
    let demoted = 0
    for (const [id, promotion] of this.store.promotions()) {
      // A file that is not there (a drive not mounted) proves nothing.
      if (!existsSync(promotion.file) || hasRule(promotion.file, id)) continue
      // Deleted from CLAUDE.md by hand: the copies in Codex and Kiro go too.
      this._dropMirrors(id)
      this.store.deletePromotion(id)
      demoted += 1
    }
    return demoted
  }

  _historyView(entry) {
    return {
      id: entry.id,
      factId: entry.neuronId,
      question: entry.question,
      answer: preview(entry.answer, 400),
      reason: entry.reason,
      ...(entry.replacedBy && entry.replacedBy !== entry.neuronId ? { replacedBy: entry.replacedBy } : {}),
      ...(entry.note ? { note: preview(entry.note, 200) } : {}),
      taughtAt: entry.taughtAt,
      retiredAt: entry.retiredAt,
      retired: ago(entry.retiredAt),
    }
  }

  /**
   * Similarity used when teaching: a fact whose question is covered by an
   * existing fact (or vice versa) merges, unless the question names a
   * different entity or introduces an unseen specific word.
   */
  _mergeSimilarity(question, words, proper, vector, neuron, idf) {
    let matched = 0
    let mass = 0
    let unseenEntity = false
    for (const token of words) {
      const bare = token.slice(2)
      const known = idf.get(token)
      const weight = known ?? (isGenericWord(bare) ? 0.2 : 1)
      mass += weight
      if (neuron.words.has(token)) matched += weight
      if (known === undefined && bare.length >= 4 && !isGenericWord(bare)) unseenEntity = true
    }
    const coverageScore = mass > 0 ? matched / mass : 0
    let entityMismatch = unseenEntity
    if (proper.size > 0) {
      let present = false
      for (const noun of proper) {
        if (neuron.properNouns.has(noun) || neuron.words.has(`w:${noun}`)) {
          present = true
          break
        }
      }
      if (!present) entityMismatch = true
    }
    const score = Math.max(0.55 * hashedDot(vector, neuron.vector) + 0.45 * coverageScore, coverageScore * 0.95)
    return { score, coverageScore, entityMismatch }
  }

  // ---------------------------------------------------------------- remember

  /**
   * Store a fact unit. Semantically identical facts merge into the existing
   * neuron: the answer and aliases update, strength is potentiated, and the
   * neuron keeps its history. New facts synapse to their nearest neighbours.
   */
  /**
   * All of a fact's writes in one transaction: one lock instead of many, so
   * parallel agents on one memory wait for each other less, and a failure
   * halfway stores nothing.
   */
  remember(input) {
    return this.store.transaction(() => this._rememberNow(input))
  }

  _rememberNow(input) {
    this._syncConfig()
    // Resolve what this fact replaces before storing it, so a typo in
    // `replaces` stores nothing.
    const replaces = input?.replaces != null && String(input.replaces).trim() !== '' ? this._resolve(String(input.replaces).trim()) : null
    if (input?.replaces != null && String(input.replaces).trim() !== '' && !replaces) {
      throw new Error(`no fact "${preview(String(input.replaces), 80)}" to replace (give its id or its exact question)`)
    }
    const result = this._remember(input)
    if (replaces && replaces.id !== result.id && this.store.getNeuron(replaces.id)) {
      this._inheritQuestions(result.id, replaces.id)
      const entry = this._retire(replaces.id, { reason: 'replaced', replacedBy: result.id })
      this.invalidate()
      result.replaced = { id: replaces.id, question: replaces.question, historyId: entry.id }
    }
    this._kickEmbedding()
    return result
  }

  // ----------------------------------------------------------------- history

  /**
   * Take a fact out of recall and keep it readable as history. Links and
   * entity mentions go with it; restore() brings the fact back.
   */
  _retire(id, { reason, replacedBy = null, note = '' }, now = Date.now()) {
    const neuron = this.store.getNeuron(id)
    if (!neuron) return null
    const entry = this.store.addHistory({
      id: newId('h'),
      neuronId: neuron.id,
      question: neuron.question,
      answer: neuron.answer,
      reason,
      replacedBy,
      note: clean(note, 2000),
      record: {
        tags: neuron.tags,
        aliases: neuron.aliases,
        importance: neuron.importance,
        confidence: neuron.confidence,
        strength: neuron.strength,
        hits: neuron.hits,
        revisions: neuron.revisions,
        source: neuron.source,
        createdAt: neuron.createdAt,
        scope: neuron.scope ?? '',
      },
      taughtAt: neuron.taughtAt ?? neuron.createdAt,
      retiredAt: now,
    })
    this._dropRule(id)
    this._settleConflict(id, replacedBy, now)
    this.store.deleteNeuron(id)
    this.store.deleteOrphanEntities()
    this.invalidate()
    this.emit({ type: 'retire', id, reason, replacedBy })
    return entry
  }

  /** Record an answer that a correction is about to overwrite. */
  _keepEarlierAnswer(neuron, reason = 'corrected', now = Date.now()) {
    return this.store.addHistory({
      id: newId('h'),
      neuronId: neuron.id,
      question: neuron.question,
      answer: neuron.answer,
      reason,
      replacedBy: neuron.id,
      record: { source: neuron.source, revisions: neuron.revisions },
      taughtAt: neuron.taughtAt ?? neuron.createdAt,
      retiredAt: now,
    })
  }

  /** Earlier answers of a fact and the facts it replaced, newest first. */
  history(id, limit = 20) {
    return this.store.historyOf(String(id ?? ''), limit).map((entry) => this._historyView(entry))
  }

  /** Put a retired fact back into recall, under its old id. */
  restore(historyId) {
    const entry = this.store.getHistory(String(historyId ?? ''))
    if (!entry) throw new Error(`no history entry ${historyId}`)
    if (entry.reason === 'corrected') throw new Error('an earlier answer cannot be restored on its own; teach it again with remember')
    if (this.store.getNeuron(entry.neuronId)) throw new Error(`fact ${entry.neuronId} is already in memory`)
    const key = phraseKey(entry.question)
    const record = entry.record ?? {}
    const scope = typeof record.scope === 'string' ? record.scope : ''
    const clash = this._snapshot().neurons.find((neuron) => neuron.phraseKey === key && (neuron.scope ?? '') === scope)
    if (clash) throw new Error(`fact ${clash.id} now answers the same question; forget or correct it first`)
    const now = Date.now()
    const vector = embedTokens(tokenize(entry.question), EMBEDDING_DIM)
    const neuron = {
      id: entry.neuronId,
      question: entry.question,
      normalizedQuestion: normalizeText(entry.question),
      phraseKey: key,
      answer: entry.answer,
      tags: Array.isArray(record.tags) ? record.tags : [],
      aliases: Array.isArray(record.aliases) ? record.aliases : [],
      embedding: toBlob(vector),
      dim: EMBEDDING_DIM,
      strength: clamp(Number(record.strength ?? 0.55)),
      importance: clamp(Number(record.importance ?? 0.5)),
      confidence: clamp(Number(record.confidence ?? 0.6)),
      hits: Number(record.hits ?? 0),
      misses: 0,
      revisions: Number(record.revisions ?? 1),
      source: record.source ?? 'agent',
      createdAt: Number(record.createdAt ?? entry.taughtAt),
      updatedAt: now,
      lastFiredAt: null,
      taughtAt: entry.taughtAt,
      scope,
    }
    this.store.insertNeuron(neuron)
    indexNeuron(this.store, neuron, now)
    this.store.deleteHistory(entry.id)
    this.invalidate({ neurons: [neuron.id] })
    this._linkNeighbours(neuron.id, vector, wordTokens(entry.question), now)
    this._kickEmbedding()
    this.emit({ type: 'restore', id: neuron.id })
    return { restored: neuron.id, neuron: this._neuronView(this.store.getNeuron(neuron.id)) }
  }

  // ------------------------------------------------------------ embeddings

  /** Embed new or changed facts soon, off the caller's path. */
  _kickEmbedding() {
    if (!this.embedder.usable() || this._embedTimer) return
    this._embedTimer = setTimeout(() => {
      this._embedTimer = null
      this._ensureVectors().catch(() => {})
    }, 150)
    this._embedTimer.unref?.()
  }

  /**
   * Make sure every fact has a vector for the current model and text.
   * Returns Map neuronId -> Float32Array, or null when embeddings are off or unavailable.
   * Concurrent callers share one job.
   */
  async _ensureVectors() {
    if (!this.embedder.usable()) return null
    while (this._embedJob) await this._embedJob.catch(() => {})
    const job = this._embedMissing()
    this._embedJob = job
    try {
      return await job
    } finally {
      if (this._embedJob === job) this._embedJob = null
    }
  }

  async _embedMissing() {
    const model = this.embedder.modelId
    if (!this._vectors || this._vectors.model !== model) {
      const index = new VectorIndex()
      for (const [id, entry] of this.store.vectorsFor(model)) index.set(id, entry.hash, entry.vec)
      this._vectors = { model, index }
    }
    const { index } = this._vectors
    const { text: mode, maxChars } = this.embedder.options
    const textKey = `${mode}|${maxChars}`
    const snap = this._snapshot()
    const todo = []
    for (const neuron of snap.neurons) {
      // The text hash is cached with the fact's parsed text, so an unchanged
      // fact costs a lookup, not a hash, on every recall.
      const cached = this._textCache?.get(neuron.id)
      let hash = cached?.embedKey === textKey ? cached.embedHash : undefined
      let text
      if (hash === undefined) {
        text = factText(neuron, mode, maxChars)
        hash = textHash(text)
        if (cached) Object.assign(cached, { embedKey: textKey, embedHash: hash })
      }
      if (index.hash(neuron.id) !== hash) todo.push({ id: neuron.id, text: text ?? factText(neuron, mode, maxChars), hash })
    }
    if (todo.length) {
      const vectors = await this.embedder.embedDocuments(todo.map((item) => item.text))
      if (!vectors) return null
      const now = Date.now()
      todo.forEach((item, position) => {
        try {
          this.store.putVector(item.id, model, item.hash, vectors[position], now)
          index.set(item.id, item.hash, vectors[position])
        } catch {
          // the fact was deleted while it was being embedded
        }
      })
    }
    // Rows of deleted facts may remain; callers only look up facts in the snapshot.
    return index
  }

  embeddingStatus() {
    const status = this.embedder.status()
    return this.embedder.enabled
      ? { ...status, vectors: this.store.countVectors(this.embedder.modelId), facts: this.store.countNeurons() }
      : status
  }

  /** Check the embedding model now (ignoring the retry wait) and embed any facts that lack a vector. */
  async testEmbedding() {
    if (!this.embedder.enabled) {
      return { ok: false, error: 'Embeddings are off. Set embedding.provider to "ollama" in config.json.', embedding: this.embeddingStatus() }
    }
    this.embedder.available = null
    this.embedder.retryAt = 0
    const started = performance.now()
    const probe = await this.embedder.embedQuery('connection check')
    if (!probe) return { ok: false, error: this.embedder.lastError ?? 'The embedding model did not answer.', embedding: this.embeddingStatus() }
    const vectors = await this._ensureVectors()
    const embedding = this.embeddingStatus()
    this.emit({ type: 'settings', what: 'embedding' })
    return {
      ok: Boolean(vectors),
      message: `${this.embedder.options.model} answered in ${Math.round(performance.now() - started)} ms; ${embedding.vectors} of ${embedding.facts} facts have vectors.`,
      embedding,
    }
  }

  /**
   * Everything the Config & Security page shows. Read-only and secret-free:
   * the API key appears only as a masked hint.
   */
  _configPath() {
    return this.config.paths?.configPath ?? this.config.configPath ?? null
  }

  /**
   * Another Synapse process (or the dashboard of one) may have saved new recall
   * or curation settings to config.json; pick them up without a restart.
   */
  _syncConfig() {
    const path = this._configPath()
    if (!path) return
    const version = configVersion(path)
    if (version === this._configVersion) return
    this._configVersion = version
    try {
      const file = readConfigFile(path)
      this.config.retrieval = { ...CONFIG_DEFAULTS.retrieval, ...(file.retrieval ?? {}) }
      this.config.curation = { ...(file.curation ?? {}) }
    } catch (error) {
      console.error(`[synapse] kept the current settings; could not read ${path}: ${error.message}`)
    }
  }

  /**
   * Change recall and curation settings from the dashboard. Validates every
   * value, writes config.json (keeping the rest of it), and applies at once.
   * input: { retrieval?: {...}, curation?: {...}, reset?: ['retrieval' | 'curation'] }
   */
  updateConfig(input = {}) {
    this._syncConfig()
    const reset = Array.isArray(input.reset) ? input.reset.filter((section) => EDITABLE[section]) : []
    // Every other key is passed on so the validator can name what may not be changed here.
    const patch = Object.fromEntries(Object.entries(input ?? {}).filter(([key]) => key !== 'reset'))
    const current = { retrieval: { ...this.config.retrieval } }
    for (const section of reset) {
      if (section === 'retrieval') for (const field of Object.keys(EDITABLE.retrieval)) current.retrieval[field] = CONFIG_DEFAULTS.retrieval[field]
    }
    const { values, errors } = validatePatch(patch, current)
    if (Object.keys(errors).length) return { ok: false, error: 'Some values are not valid.', errors, settings: this.settingsOverview() }
    if (!reset.length && !Object.keys(values).length) return { ok: false, error: 'Nothing to change.', settings: this.settingsOverview() }
    const path = this._configPath()
    if (!path) throw Object.assign(new Error('No config file to save to.'), { status: 409 })
    writeConfigFile(path, values, reset)
    this._configVersion = -1
    this._syncConfig()
    this.emit({ type: 'settings', what: 'config', sections: [...new Set([...reset, ...Object.keys(values)])] })
    return { ok: true, message: reset.length && !Object.keys(values).length ? 'Restored the defaults.' : 'Saved to config.json and applied.', settings: this.settingsOverview() }
  }

  settingsOverview() {
    this._syncConfig()
    const paths = this.config.paths ?? {}
    const sizeOf = (file) => {
      try {
        return statSync(file).size
      } catch {
        return 0
      }
    }
    const dbBytes = paths.dbPath ? sizeOf(paths.dbPath) + sizeOf(`${paths.dbPath}-wal`) : 0
    const retrieval = this.config.retrieval
    const { port, host } = this.config.http
    return {
      llm: this.llmSettings(),
      embedding: { ...this.embeddingStatus(), url: this.embedder.enabled ? this.embedder.options.url : null, weight: this.embedder.options.weight },
      retrieval: {
        mode: this.embedder.enabled ? 'embedding + keyword' : 'keyword',
        marginThreshold: retrieval.marginThreshold,
        semanticFloor: retrieval.semanticFloor,
        answerThreshold: retrieval.answerThreshold,
        highConfidence: retrieval.highConfidence,
        topK: retrieval.topK,
      },
      curation: Object.fromEntries(Object.keys(CURATION_DEFAULTS).map((kind) => [kind, policy(this.config, kind)])),
      editing: {
        configPath: this._configPath(),
        rules: EDITABLE,
        policyValues: POLICY_VALUES,
        defaults: {
          retrieval: Object.fromEntries(Object.keys(EDITABLE.retrieval).map((field) => [field, CONFIG_DEFAULTS.retrieval[field]])),
          curation: { ...CURATION_DEFAULTS },
        },
      },
      security: {
        listen: `${host}:${port}`,
        allowedHosts: [...new Set(['127.0.0.1', 'localhost', '[::1]', host])],
        protections: [
          'Only answers requests addressed to this computer (Host check blocks DNS rebinding).',
          'Refuses requests from other websites (Origin and Sec-Fetch-Site checks, no CORS headers).',
          'Accepts only JSON posts, so ordinary web forms cannot write to it.',
          'The API key is never sent to the browser, only a masked hint.',
          'A key saved here is stored in credentials.json, readable only by your user account.',
        ],
        openToLocalProcesses: true,
      },
      storage: {
        dataDir: paths.dataDir ?? null,
        dbPath: paths.dbPath ?? null,
        configPath: paths.configPath ?? this.config.configPath ?? null,
        credentialsSaved: Boolean(this._savedKey()),
        dbBytes,
        counts: {
          facts: this.store.countNeurons(),
          synapses: this.store.countSynapses(),
          pendingReviews: this.store.countProposals('pending'),
        },
      },
      maintenance: { lastDreamAt: this.lastDreamAt },
    }
  }

  /**
   * Where a new fact goes: global, or the project of the call. An agent can say
   * so with scope; otherwise a fact about the user ("the user", a preference)
   * is global and any other fact taught inside a project belongs to it. A fact
   * kept to its project and missing elsewhere only makes recall say it does not
   * know; a project fact made global would answer in every other project.
   */
  _scopeFor(input, question) {
    const project = this._projectOf(input)
    const asked = String(input.scope ?? '').trim().toLowerCase()
    if (asked && asked !== 'global' && asked !== 'project') throw new Error('scope must be "global" or "project"')
    // Asked to keep a fact to its project with no project to keep it to: storing
    // it as global would let it answer everywhere, so it is refused.
    if (asked === 'project' && !project) throw new Error(NO_PROJECT_SCOPE)
    if (asked === 'global' || !project) return { scope: '', scopeNote: null }
    if (asked === 'project') return { scope: project, scopeNote: null }
    // A fact about the user (asked about them by name too: "How does Ana want
    // the assistant to ...?", or tagged as a preference) holds everywhere.
    const tags = Array.isArray(input.tags) ? input.tags : []
    if (ABOUT_THE_USER.test(question) || tags.some((tag) => USER_TAGS.has(String(tag).trim().toLowerCase()))) return { scope: '', scopeNote: null }
    return {
      scope: project,
      scopeNote: `Stored for project ${projectLabel(project)}: it will not answer in other projects. If it holds everywhere, remember it again with scope "global" and replaces set to this fact's id.`,
    }
  }

  _remember(input) {
    const question = clean(input.question, 4000)
    const answer = clean(input.answer, 20_000)
    if (!question) throw new Error('remember needs a non-empty question')
    if (!answer) throw new Error('remember needs a non-empty answer')
    const secret = findSecret([question, answer, ...(Array.isArray(input.aliases) ? input.aliases : []), ...(Array.isArray(input.tags) ? input.tags : [])].join('\n'))
    if (secret) {
      throw new Error(`Not stored: this looks like ${secret}. Synapse never stores passwords, keys, tokens or card numbers. Store where the secret lives instead (for example "in 1Password, item Staging DB").`)
    }

    const now = Date.now()
    const tags = Array.isArray(input.tags)
      ? [...new Set(input.tags.map((tag) => clean(tag, 48)).filter(Boolean))].slice(0, 12)
      : []
    const inputAliases = Array.isArray(input.aliases)
      ? [...new Set(input.aliases.map((alias) => clean(alias, 500)).filter(Boolean))].slice(0, 8)
      : []
    const importance = clamp(Number(input.importance ?? 0.5))
    const confidence = clamp(Number(input.confidence ?? (input.source === 'llm' ? 0.55 : 0.7)))
    const source = clean(input.source ?? 'agent', 32) || 'agent'
    const words = wordTokens(question)
    const vector = embedTokens(tokenize(question), EMBEDDING_DIM)
    const key = phraseKey(question)
    const snap = this._snapshot()
    const { scope, scopeNote } = this._scopeFor(input, question)

    const proper = properNouns(question)
    let best = null
    let bestScore = 0
    let bestCoverage = 0
    let bestEntityMismatch = false
    for (const neuron of snap.neurons) {
      // A fact is merged, corrected or flagged as a look-alike only within its
      // own scope. One exception: a project fact that repeats a global fact
      // word for word confirms the global one instead of copying it.
      if ((neuron.scope ?? '') !== scope) {
        if (!(scope && !neuron.scope && neuron.phraseKey === key && normalizeText(neuron.answer) === normalizeText(answer))) continue
      }
      if (neuron.phraseKey === key) {
        best = neuron
        bestScore = 1
        bestCoverage = 1
        bestEntityMismatch = false
        break
      }
      const candidate = this._mergeSimilarity(question, words, proper, vector, neuron, snap.idf)
      if (candidate.score > bestScore) {
        best = neuron
        bestScore = candidate.score
        bestCoverage = candidate.coverageScore
        bestEntityMismatch = candidate.entityMismatch
      }
    }

    const dedupe = Number(this.config.brain.dedupeThreshold)
    const mergeCoverage = Number(this.config.brain.mergeCoverage)
    const looksSame =
      best && (bestScore >= dedupe || (!bestEntityMismatch && bestCoverage >= mergeCoverage))
    const answersMatch = Boolean(best) && normalizeText(best.answer) === normalizeText(answer)
    // Never let a look-alike question overwrite a different fact's answer: only
    // the same question (or a paraphrase that adds no new distinctive word) may
    // replace an answer. Otherwise store a separate neuron linked to it.
    const distinctFact =
      looksSame && !answersMatch && bestScore < 1 && !best.aliasKeys.has(key) && questionsConflict(question, best.question)
    const shouldMerge = looksSame && !distinctFact
    if (shouldMerge && !answersMatch && policy(this.config, 'corrections') !== 'apply') {
      // Corrections are held (or dropped) by policy: keep the current answer.
      const rule = policy(this.config, 'corrections')
      const proposal = rule === 'review'
        ? propose(this.store, {
            kind: 'correction',
            neuronId: best.id,
            subject: best.question,
            reason: 'A new answer was taught for this fact. Apply to replace the current answer.',
            payload: { answer, previous: preview(best.answer, 400), source },
          }, now)
        : null
      return {
        id: best.id,
        created: false,
        updated: false,
        held: Boolean(proposal),
        ...(proposal ? { proposalId: proposal.id } : {}),
        note: proposal ? 'The new answer is held for review.' : 'The curation policy discards corrections.',
        ...this._reviewNote(proposal),
        neuron: this._neuronView(this.store.getNeuron(best.id)),
      }
    }
    if (shouldMerge) {
      const sameAnswer = answersMatch
      const aliases = [...(best.aliases ?? [])]
      for (const candidate of [question, ...inputAliases]) {
        if (normalizeText(best.question) === normalizeText(candidate)) continue
        if (aliases.some((alias) => normalizeText(alias) === normalizeText(candidate))) continue
        aliases.push(candidate)
      }
      const mergedTags = [...new Set([...(best.tags ?? []), ...tags])].slice(0, 12)
      const strength = sameAnswer
        ? clamp(best.strength + 0.04 * (1 - best.strength))
        : clamp(best.strength + 0.10 * (1 - best.strength))
      if (!sameAnswer) this._keepEarlierAnswer(this.store.getNeuron(best.id), 'corrected', now)
      const updated = this.store.updateNeuron(best.id, {
        answer: sameAnswer ? best.answer : answer,
        aliases: aliases.slice(-8),
        tags: mergedTags,
        importance: Math.max(best.importance, importance),
        confidence: Math.max(best.confidence, confidence),
        strength,
        revisions: sameAnswer ? best.revisions : best.revisions + 1,
        // Teaching an LLM-generated fact again from another source confirms it.
        source: best.source === 'llm' && source !== 'llm' ? source : best.source,
        updatedAt: now,
        // Teaching the same answer again confirms it is still true.
        taughtAt: now,
      })
      indexNeuron(this.store, updated, now)
      this.invalidate({ neurons: [updated.id] })
      this.emit({ type: 'remember', id: updated.id, created: false, updated: !sameAnswer })
      return {
        id: updated.id,
        created: false,
        updated: !sameAnswer,
        unchanged: sameAnswer,
        mergedInto: best.id,
        score: Number(bestScore.toFixed(3)),
        neuron: this._neuronView(updated),
        ...(scopeNote && (updated.scope ?? '') === scope ? { note: scopeNote } : {}),
      }
    }

    const maxFacts = Number(this.config.limits?.maxFacts ?? 0)
    if (maxFacts > 0 && this.store.countNeurons() >= maxFacts) {
      throw new Error(`This memory is full (${maxFacts} facts). Forget facts you no longer need, then try again.`)
    }
    const neuron = {
      id: newId('n'),
      question,
      normalizedQuestion: normalizeText(question),
      phraseKey: key,
      answer,
      tags,
      aliases: inputAliases,
      embedding: toBlob(vector),
      dim: EMBEDDING_DIM,
      strength: clamp(0.35 + 0.55 * importance + (source === 'llm' ? -0.08 : 0.05)),
      importance,
      confidence,
      hits: 0,
      misses: 0,
      revisions: 1,
      source,
      createdAt: now,
      updatedAt: now,
      lastFiredAt: null,
      taughtAt: now,
      scope,
    }
    this.store.insertNeuron(neuron)
    indexNeuron(this.store, neuron, now)
    this.invalidate({ neurons: [neuron.id] })

    const links = []
    let lookalike = null
    // The same question about something else, or another question about the
    // same thing ("Who owns it?", "Which port does it use?"), is a fact of its
    // own: linked, with no review or note.
    const parallel = distinctFact && (parallelQuestions(question, best.question) || asksOtherKind(question, best.question))
    if (distinctFact) {
      const synapse = this._link(neuron.id, best.id, 'similar-to', 0.5, now)
      if (synapse) links.push({ toId: best.id, weight: Number(synapse.weight.toFixed(3)), relation: 'similar-to' })
      if (!parallel && policy(this.config, 'lookalikes') === 'review') {
        lookalike = propose(this.store, {
          kind: 'lookalike',
          neuronId: neuron.id,
          subject: question,
          reason: 'This question looks like an existing fact but has a different answer, so both were kept. Apply only if they are the same fact (the newer answer wins); discard to keep both.',
          payload: { existingId: best.id, newId: neuron.id, existingQuestion: preview(best.question, 200) },
        }, now)
      }
    }
    // A newer fact in other words ("Where did Luis move to?") may replace an
    // older one ("Where does Luis live?"). Nothing is retired on a guess: the
    // agent is told, a proposal is queued, and recall stops serving the older
    // fact as a sure answer until someone settles it.
    let mayReplace = null
    if (!distinctFact && !input.replaces && source !== 'llm' && policy(this.config, 'contradictions') !== 'discard') {
      const older = findSuperseded({ question, answer }, snap.neurons.filter((entry) => (entry.scope ?? '') === scope))
      if (older) {
        const conflict = propose(this.store, {
          kind: 'conflict',
          neuronId: older.id,
          subject: older.question,
          reason: `A newer fact may replace this one: "${preview(question, 160)}" says "${preview(answer, 160)}", this one says "${preview(older.answer, 160)}". Apply to move this one to history, replaced by the newer (which then also answers this question); discard to keep both.`,
          payload: { olderId: older.id, newerId: neuron.id, olderAnswer: preview(older.answer, 240), newerQuestion: preview(question, 200), newerAnswer: preview(answer, 240) },
        }, now)
        mayReplace = { id: older.id, question: older.question, answer: preview(older.answer, 240), proposalId: conflict.id }
      }
    }
    if (input.links?.length) {
      for (const existing of input.links.slice(0, 3)) {
        const synapse = this._link(neuron.id, existing.id, 'associates', 0.2 + 0.4 * clamp(bestScore), now)
        if (synapse) links.push({ toId: existing.id, weight: synapse.weight })
      }
    } else {
      links.push(...this._linkNeighbours(neuron.id, vector, words, now, snap))
    }

    this.emit({ type: 'remember', id: neuron.id, created: true, links: links.map((link) => link.toId) })
    return {
      id: neuron.id,
      created: true,
      updated: false,
      ...(scopeNote ? { note: scopeNote } : {}),
      ...(mayReplace
        ? {
            mayReplace,
            note: `This may replace "${preview(mayReplace.question, 160)}" (${mayReplace.answer}). If it does, call remember again with replaces: "${mayReplace.id}"; until then recall treats the older fact as uncertain. If both hold, leave them.`,
            ...this._reviewNote(mayReplace),
          }
        : {}),
      ...(distinctFact && parallel ? { similarTo: best.id } : {}),
      ...(distinctFact && !parallel
        ? {
            similarTo: best.id,
            note: 'A similar question with a different answer exists; it was kept as a separate fact instead of being overwritten.',
            ...(lookalike ? { proposalId: lookalike.id } : {}),
            ...this._reviewNote(lookalike),
          }
        : {}),
      links,
      neuron: this._neuronView(this.store.getNeuron(neuron.id)),
    }
  }

  // ------------------------------------------------------------------- links

  /** Join a fact to its nearest neighbours by question similarity. */
  _linkNeighbours(id, vector, words, now, snap = this._snapshot()) {
    const links = []
    const neighbours = snap.neurons
      .filter((existing) => existing.id !== id)
      .map((existing) => {
        const score = 0.55 * hashedDot(vector, existing.vector) + 0.45 * coverage(words, existing.words, snap.idf)
        return { neuron: existing, score }
      })
      .filter((entry) => entry.score >= this.config.brain.linkThreshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
    for (const neighbour of neighbours) {
      const synapse = this._link(id, neighbour.neuron.id, 'associates', 0.2 + 0.55 * neighbour.score, now)
      if (synapse) links.push({ toId: neighbour.neuron.id, weight: Number(synapse.weight.toFixed(3)) })
    }
    return links
  }

  _link(fromId, toId, relation, weight, now, retried = false) {
    if (!fromId || !toId || fromId === toId) return null
    const existing = this.store.getSynapse(fromId, toId, relation)
    const nextWeight = clamp(weight)
    if (existing) {
      const updated = clamp(existing.weight + 0.08 * (1 - existing.weight))
      this.store.touchSynapse(existing.id, updated, existing.coActivations + 1, now)
      return { ...existing, weight: updated }
    }
    const synapse = {
      id: newId('s'),
      fromId,
      toId,
      relation,
      weight: nextWeight,
      coActivations: 1,
      createdAt: now,
      updatedAt: now,
    }
    try {
      this.store.insertSynapse(synapse)
    } catch (error) {
      // Another Synapse process on this memory (each app and parallel agent
      // starts its own) made the same link between our read and this write:
      // strengthen theirs instead.
      if (retried || !/UNIQUE constraint failed: synapses/.test(String(error?.message))) throw error
      return this._link(fromId, toId, relation, weight, now, true)
    }
    this.invalidate({ synapse })
    return synapse
  }

  _reinforce(activated, now) {
    if (activated.length === 0) return
    this.store.transaction(() => this._reinforceNow(activated, now))
  }

  _reinforceNow(activated, now) {
    for (let index = 0; index < activated.length; index += 1) {
      const { neuron, score } = activated[index]
      const strength = clamp(neuron.strength + (0.07 + 0.05 * score) * (1 - neuron.strength))
      this.store.updateNeuron(neuron.id, {
        strength,
        hits: index === 0 ? neuron.hits + 1 : neuron.hits,
        lastFiredAt: now,
        updatedAt: now,
      })
    }
    if (activated.length >= 2) {
      for (let i = 0; i < activated.length; i += 1) {
        for (let j = i + 1; j < activated.length; j += 1) {
          const a = activated[i]
          const b = activated[j]
          if (a.score < 0.45 || b.score < 0.45) continue
          this._link(a.neuron.id, b.neuron.id, 'co-activates', 0.2 + 0.25 * (a.score + b.score), now)
        }
      }
    }
    this.invalidate({ neurons: activated.map((entry) => entry.neuron.id) })
  }

  // -------------------------------------------------------------- read-side

  /**
   * Browse facts. Matches question words, answer words and, when embeddings
   * are up, meaning. Use searchKeywords for a synchronous, words-only lookup.
   */
  async search(queryInput, options = {}) {
    const query = clean(queryInput, 4000)
    let qVec = null
    let semantic = null
    if (query && this.embedder.usable()) {
      qVec = await this.embedder.embedQuery(query)
      semantic = qVec ? await this._ensureVectors() : null
    }
    return this.searchKeywords(queryInput, { ...options, qVec, semantic })
  }

  searchKeywords(queryInput, options = {}) {
    const query = clean(queryInput, 4000)
    const limited = bounded(options.limit, 10, 1, 50)
    if (!query) return { query: '', matches: [] }
    const now = Date.now()
    const words = wordTokens(query)
    const proper = properNouns(query)
    const vector = embedTokens(tokenize(query), EMBEDDING_DIM)
    const snap = this._snapshot()
    const unseenIdf = Math.log((Math.max(1, snap.neurons.length) + 1) / 0.5)
    const tags = Array.isArray(options.tags) ? options.tags : []
    const { qVec, semantic } = options
    const project = options.allProjects ? undefined : this._projectOf(options)
    const key = phraseKey(query)
    const results = []
    for (const neuron of snap.neurons) {
      if (tags.length > 0 && !tags.some((tag) => neuron.tags.includes(tag))) continue
      if (project !== undefined && neuron.scope && neuron.scope !== project) continue
      const lexical = this._score(neuron, key, words, proper, vector, snap.idf, unseenIdf, now)
      // Words that appear only in the answer still count, a little less.
      const inAnswer = 0.6 * coverage(words, this._answerWords(neuron), snap.idf)
      const vec = semantic?.get(neuron.id)
      const meaning = vec ? cosine(qVec, vec) : 0
      const score = Math.max(lexical, inAnswer, vec ? 0.85 * meaning + 0.15 * lexical : 0)
      if (score < (vec ? 0.45 : 0.12)) continue
      results.push({
        id: neuron.id,
        question: neuron.question,
        answerPreview: preview(neuron.answer),
        score: Number(score.toFixed(3)),
        strength: Number(neuron.strength.toFixed(3)),
        tags: neuron.tags,
        hits: neuron.hits,
        source: neuron.source,
        project: projectLabel(neuron.scope),
      })
    }
    results.sort((a, b) => b.score - a.score)
    const out = { query, matches: results.slice(0, limited), entities: findEntities(this, query, 6) }
    if (options.history) out.history = this.searchHistory(query, limited)
    return out
  }

  /** Retired facts and earlier answers whose words match the query. */
  searchHistory(queryInput, limit = 10) {
    const query = clean(queryInput, 4000)
    if (!query) return []
    const words = wordTokens(query)
    const snap = this._snapshot()
    return this.store
      .allHistory()
      .map((entry) => ({ entry, score: Math.max(coverage(words, wordTokens(entry.question), snap.idf), 0.6 * coverage(words, wordTokens(entry.answer), snap.idf)) }))
      .filter((hit) => hit.score >= 0.12)
      .sort((a, b) => b.score - a.score || b.entry.retiredAt - a.entry.retiredAt)
      .slice(0, Math.max(1, Math.min(50, limit)))
      .map((hit) => ({ ...this._historyView(hit.entry), score: Number(hit.score.toFixed(3)) }))
  }

  /** Answer words of a fact, cached on the snapshot entry (rebuilt when the fact changes). */
  _answerWords(neuron) {
    if (!neuron._answerWords || neuron._answerWordsOf !== neuron.answer) {
      neuron._answerWords = wordTokens(neuron.answer ?? '')
      neuron._answerWordsOf = neuron.answer
    }
    return neuron._answerWords
  }

  neuronDetail(id) {
    const neuron = this.store.getNeuron(id)
    if (!neuron) return null
    const synapses = this.store.synapsesOf(id).map((synapse) => {
      const otherId = synapse.fromId === id ? synapse.toId : synapse.fromId
      const other = this.store.getNeuron(otherId)
      return {
        id: synapse.id,
        relation: synapse.relation,
        weight: Number(synapse.weight.toFixed(3)),
        coActivations: synapse.coActivations,
        direction: synapse.fromId === id ? 'out' : 'in',
        other: other
          ? { id: other.id, question: other.question, strength: Number(other.strength.toFixed(3)) }
          : null,
      }
    })
    const episodes = this.store
      .recentEpisodes(50)
      .filter((episode) => episode.matchedId === id)
      .slice(0, 10)
    return { ...this._neuronView(neuron), synapses, episodes, history: this.history(id, 10) }
  }

  episodes(limit = 20) {
    return this.store.recentEpisodes(limit).map((episode) => ({
      ...episode,
      query: preview(episode.query, 160),
    }))
  }

  graph(options = {}) {
    const limit = bounded(options.limit, 400, 1, 2000)
    const snap = this._snapshot()
    const neurons = [...snap.neurons]
      .sort((a, b) => b.strength + b.hits * 0.02 - (a.strength + a.hits * 0.02))
      .slice(0, limit)
    const ids = new Set(neurons.map((neuron) => neuron.id))
    const nodes = neurons.map((neuron) => ({
      id: neuron.id,
      type: 'fact',
      question: neuron.question,
      answerPreview: preview(neuron.answer, 220),
      tags: neuron.tags,
      strength: Number(neuron.strength.toFixed(3)),
      hits: neuron.hits,
      source: neuron.source,
      lastFiredAt: neuron.lastFiredAt,
      createdAt: neuron.createdAt,
    }))
    const links = snap.synapses
      .filter((synapse) => ids.has(synapse.fromId) && ids.has(synapse.toId))
      .map((synapse) => ({
        id: synapse.id,
        source: synapse.fromId,
        target: synapse.toId,
        relation: synapse.relation,
        weight: Number(synapse.weight.toFixed(3)),
      }))
    // Optional entity layer: entities that tie together two or more shown facts.
    if (options.entities) {
      let added = 0
      for (const [entityId, facts] of snap.neuronsByEntity) {
        const shown = [...facts].filter((id) => ids.has(id))
        const entity = snap.entityById.get(entityId)
        if (!entity || entity.kind === 'tag' || shown.length < 2 || shown.length > 40 || added >= 150) continue
        added += 1
        nodes.push({ id: entity.id, type: 'entity', question: entity.name, kind: entity.kind, mentions: facts.size, tags: [], strength: 0.5, hits: 0 })
        for (const factId of shown) links.push({ id: `${factId}|${entity.id}`, source: factId, target: entity.id, relation: 'mentions', weight: 0.3 })
      }
    }
    return { nodes, links, total: snap.neurons.length, entities: snap.entityById.size }
  }

  stats() {
    const snap = this._snapshot()
    const tagCounts = new Map()
    let strongest = null
    const projectCounts = new Map()
    for (const neuron of snap.neurons) {
      for (const tag of neuron.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
      if (!strongest || neuron.strength > strongest.strength) strongest = neuron
      const label = projectLabel(neuron.scope)
      projectCounts.set(label, (projectCounts.get(label) ?? 0) + 1)
    }
    const recent = this.store.recentEpisodes(200)
    const dayAgo = Date.now() - DAY_MS
    return {
      brain: {
        name: this.config.brain.name,
        // The project recall uses here, and how many facts each project holds.
        project: projectLabel(this.project),
        projects: [...projectCounts.entries()].sort((x, y) => y[1] - x[1]).map(([project, facts]) => ({ project, facts })),
        dashboardUrl: this.dashboardUrl,
        dbPath: this.config.paths.dbPath,
        uptimeMs: Date.now() - this.startedAt,
      },
      counts: {
        neurons: this.store.countNeurons(),
        synapses: this.store.countSynapses(),
        episodes: this.store.countEpisodes(),
        covered: this.store.coveredNeurons(),
        entities: this.store.countEntities(),
        pendingReviews: this.store.countProposals('pending'),
        history: this.store.countHistory(),
        hints: this.store.countHints(this.project ?? ''),
      },
      strength: {
        average: Number(this.store.averageStrength().toFixed(3)),
        strongest: strongest
          ? { id: strongest.id, question: preview(strongest.question, 120), strength: Number(strongest.strength.toFixed(3)) }
          : null,
      },
      activity: {
        last24h: recent.filter((episode) => episode.createdAt >= dayAgo).length,
        bySource: recent.reduce((acc, episode) => {
          acc[episode.source] = (acc[episode.source] ?? 0) + 1
          return acc
        }, {}),
        // Every recall so far, per MCP client: who uses memory, and how often it answers.
        byClient: this.store.episodesByClient(),
      },
      tags: [...tagCounts.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 12),
      llm: this.llmSettings(),
      embedding: this.embeddingStatus(),
      lastDreamAt: this.lastDreamAt,
      recentEpisodes: recent.slice(0, 8).map((episode) => ({
        ...episode,
        query: preview(episode.query, 120),
      })),
    }
  }

  // --------------------------------------------------------------- mutations

  relate(input) {
    const from = this._resolve(input.from)
    const to = this._resolve(input.to)
    if (!from) throw new Error(`unknown source neuron: ${input.from}`)
    if (!to) throw new Error(`unknown target neuron: ${input.to}`)
    if (from.id === to.id) throw new Error('a neuron cannot synapse to itself')
    const relation = clean(input.relation ?? 'associates', 32) || 'associates'
    const weight = clamp(Number(input.weight ?? 0.6))
    const synapse = this._link(from.id, to.id, relation, weight, Date.now())
    this.invalidate()
    return {
      created: synapse.coActivations === 1,
      synapse: {
        id: synapse.id,
        fromId: from.id,
        toId: to.id,
        relation,
        weight: Number(synapse.weight.toFixed(3)),
      },
    }
  }

  _resolve(value) {
    if (!value) return null
    const direct = this.store.getNeuron(String(value))
    if (direct) return direct
    const key = phraseKey(String(value))
    if (!key) return null
    const snap = this._snapshot()
    return snap.neurons.find((neuron) => neuron.phraseKey === key) ?? null
  }

  forget(id) {
    const entry = String(id ?? '').startsWith('h_') ? this.store.getHistory(String(id)) : null
    if (entry) {
      this.store.deleteHistory(entry.id)
      this.emit({ type: 'forget', id: entry.id })
      return { deleted: true, id: entry.id, history: true }
    }
    const neuron = this.store.getNeuron(id)
    if (!neuron) return { deleted: false, id }
    const synapses = this.store.synapsesOf(id).length
    // Forgetting means gone: its earlier answers go too, and its standing rule.
    this._dropRule(id)
    this._settleConflict(id)
    this.store.deleteHistoryOf(id)
    this.store.deleteNeuron(id)
    this.store.deleteOrphanEntities()
    this.invalidate()
    this.emit({ type: 'forget', id })
    return { deleted: true, id, removedSynapses: synapses }
  }

  /** Consolidation: decay, prune, and grow new associative synapses. */
  dream() {
    const now = Date.now()
    const started = now
    const snap = this._snapshot()
    const config = this.config.brain
    let decayed = 0
    let prunedNeurons = 0
    let prunedSynapses = 0
    let newSynapses = 0

    // One transaction: thousands of small writes are much faster together.
    this.store.transaction(() => {
      for (const neuron of snap.neurons) {
        // Facts people marked wrong or outdated more than helpful fade faster.
        const net = neuron.feedback ? neuron.feedback.wrong + neuron.feedback.outdated - neuron.feedback.helpful : 0
        const decayedStrength = clamp(neuron.strength * config.decay ** (net > 0 ? 1 + 2 * net : 1))
        const ageDays = (now - neuron.updatedAt) / DAY_MS
        const isStale =
          decayedStrength < config.pruneNeuronBelow &&
          neuron.hits === 0 &&
          ageDays > config.pruneAfterDays
        if (isStale) {
          // Kept as history, reason "pruned": it can be found and restored.
          this._retire(neuron.id, { reason: 'pruned' }, now)
          prunedNeurons += 1
          continue
        }
        if (decayedStrength !== neuron.strength) {
          // Decay is not a change to the fact: keep updatedAt, or every fact
          // looks freshly changed after each dream.
          this.store.updateNeuron(neuron.id, { strength: decayedStrength, updatedAt: neuron.updatedAt })
          decayed += 1
        }
      }

      for (const synapse of snap.synapses) {
        if (synapse.weight < config.pruneSynapseBelow && synapse.coActivations <= 1) {
          this.store.deleteSynapse(synapse.id)
          prunedSynapses += 1
        }
      }
    })

    this.invalidate()
    const after = this._snapshot()
    const existing = new Set(after.synapses.map((synapse) => pairKey(synapse.fromId, synapse.toId)))
    const candidates = []
    const consider = (a, b) => {
      if (existing.has(pairKey(a.id, b.id))) return
      const textSimilarity = 0.55 * hashedDot(a.vector, b.vector) + 0.45 * coverage(a.words, b.words, after.idf)
      const sharedTag = a.tags.some((tag) => b.tags.includes(tag))
      const similarity = sharedTag ? Math.max(textSimilarity, 0.58) : textSimilarity
      if (similarity >= 0.55) candidates.push({ a, b, similarity, sharedTag })
    }
    for (const [a, b] of candidatePairs(after.neurons)) consider(a, b)
    candidates.sort((x, y) => y.similarity - x.similarity)
    for (const candidate of candidates.slice(0, config.maxAutoLinksPerDream)) {
      this._link(candidate.a.id, candidate.b.id, 'consolidates', 0.25 + 0.45 * candidate.similarity, now)
      newSynapses += 1
    }

    this.invalidate()
    const enrichment = enrich(this, {
      now,
      linkBudget: Math.max(0, config.maxAutoLinksPerDream - newSynapses),
      questionsConflict,
    })

    this.lastDreamAt = Date.now()
    this.store.metaSet('last_dream_at', this.lastDreamAt)
    this.invalidate()
    this.emit({ type: 'dream', newSynapses: newSynapses + enrichment.sharedEntityLinks })
    return {
      decayed,
      prunedNeurons,
      prunedSynapses,
      newSynapses,
      enrichment,
      durationMs: Date.now() - started,
      counts: { neurons: this.store.countNeurons(), synapses: this.store.countSynapses() },
    }
  }

  _recordEpisode(episode) {
    try {
      this.store.addEpisode({
        id: newId('e'),
        ...episode,
        query: withoutSecret(episode.query),
        latencyMs: episode.latencyMs ?? episode.latency ?? 0,
      })
    } catch (error) {
      console.error(`[synapse] could not record episode: ${error.message}`)
    }
  }

  /** Multi-hop walk over facts and entities from a fact, entity or question. */
  traverse(input = {}) {
    return walkGraph(this, input)
  }

  /** List, apply or discard changes held by the curation policy. */
  review(input = {}) {
    const result = reviewQueue(this, input)
    if (input.action === 'apply') this._kickEmbedding()
    return result
  }

  /**
   * Record helpful / wrong / outdated / irrelevant feedback on a fact.
   * byPerson: from the memory map, where a person clicked it, so helpful
   * counts at once (an agent's helpful waits for a later use).
   */
  feedback(input = {}, { byPerson = false } = {}) {
    return recordFeedback(this, input, { byPerson })
  }

  close() {
    this.store.close()
  }
}

export function createBrain(options = {}) {
  return new Brain(options)
}

function sharedDashboardUrl(runtimePath) {
  if (!runtimePath) return null
  let runtime
  try {
    runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
  } catch {
    return null
  }
  if (typeof runtime?.url !== 'string' || !/^http:\/\/[^/\s]+$/.test(runtime.url)) return null
  if (!Number.isInteger(runtime.pid) || runtime.pid <= 0) return null
  try {
    process.kill(runtime.pid, 0)
  } catch (error) {
    // EPERM: it runs under another user, but it runs.
    if (error?.code !== 'EPERM') return null
  }
  return runtime.url
}

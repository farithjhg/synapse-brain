import { bounded } from './bounds.js'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, closeSync, existsSync, openSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { phraseKey } from './embed.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS neurons (
  id                  TEXT PRIMARY KEY,
  question            TEXT NOT NULL,
  normalized_question TEXT NOT NULL,
  phrase_key          TEXT NOT NULL,
  answer              TEXT NOT NULL,
  tags                TEXT NOT NULL DEFAULT '[]',
  aliases             TEXT NOT NULL DEFAULT '[]',
  embedding           BLOB NOT NULL,
  dim                 INTEGER NOT NULL,
  strength            REAL NOT NULL DEFAULT 0.55,
  importance          REAL NOT NULL DEFAULT 0.5,
  confidence          REAL NOT NULL DEFAULT 0.6,
  hits                INTEGER NOT NULL DEFAULT 0,
  misses              INTEGER NOT NULL DEFAULT 0,
  revisions           INTEGER NOT NULL DEFAULT 1,
  source              TEXT NOT NULL DEFAULT 'agent',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  last_fired_at       INTEGER,
  taught_at           INTEGER,
  scope               TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_neurons_phrase ON neurons(phrase_key);
CREATE INDEX IF NOT EXISTS idx_neurons_updated ON neurons(updated_at);

CREATE TABLE IF NOT EXISTS synapses (
  id             TEXT PRIMARY KEY,
  from_id        TEXT NOT NULL REFERENCES neurons(id) ON DELETE CASCADE,
  to_id          TEXT NOT NULL REFERENCES neurons(id) ON DELETE CASCADE,
  relation       TEXT NOT NULL DEFAULT 'associates',
  weight         REAL NOT NULL DEFAULT 0.5,
  co_activations INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (from_id, to_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_synapses_from ON synapses(from_id);
CREATE INDEX IF NOT EXISTS idx_synapses_to ON synapses(to_id);

CREATE TABLE IF NOT EXISTS episodes (
  id         TEXT PRIMARY KEY,
  query      TEXT NOT NULL,
  matched_id TEXT REFERENCES neurons(id) ON DELETE SET NULL,
  score      REAL,
  source     TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  client     TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_episodes_created ON episodes(created_at);

-- Hints: ideas, tips and where work stopped, left by agents for later ones.
-- Never facts: they don't answer recall, they travel next to it.
CREATE TABLE IF NOT EXISTS hints (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT '',
  about      TEXT REFERENCES neurons(id) ON DELETE SET NULL,
  status     TEXT NOT NULL DEFAULT 'open',
  note       TEXT NOT NULL DEFAULT '',
  shown      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  branch     TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_hints_scope ON hints(scope, status);

-- Each time a recall carried a hint: when, to which client, in which session
-- (a hash or a random id, never the app's own session id). hints.shown is the
-- total, and also counts what was shown before this table existed.
CREATE TABLE IF NOT EXISTS hint_shows (
  hint_id  TEXT NOT NULL REFERENCES hints(id) ON DELETE CASCADE,
  session  TEXT NOT NULL DEFAULT '',
  client   TEXT NOT NULL DEFAULT '',
  shown_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hint_shows_hint ON hint_shows(hint_id);
CREATE INDEX IF NOT EXISTS idx_hint_shows_session ON hint_shows(session);

-- Context graph: entities named in facts, and which facts mention them.
CREATE TABLE IF NOT EXISTS entities (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  key        TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL DEFAULT 'name',
  aliases    TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mentions (
  neuron_id TEXT NOT NULL REFERENCES neurons(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  PRIMARY KEY (neuron_id, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_mentions_entity ON mentions(entity_id);

-- Curation queue: changes held for review (apply / discard).
CREATE TABLE IF NOT EXISTS proposals (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  neuron_id  TEXT,
  subject    TEXT NOT NULL DEFAULT '',
  reason     TEXT NOT NULL DEFAULT '',
  payload    TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status, created_at);

-- Agent feedback on recalled facts.
-- Facts written as standing rules into an agent app's instructions file
-- (CLAUDE.md or AGENTS.md) after they kept helping.
CREATE TABLE IF NOT EXISTS promotions (
  neuron_id   TEXT PRIMARY KEY REFERENCES neurons(id) ON DELETE CASCADE,
  file        TEXT NOT NULL,
  promoted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS feedback (
  id         TEXT PRIMARY KEY,
  neuron_id  TEXT NOT NULL REFERENCES neurons(id) ON DELETE CASCADE,
  verdict    TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  query      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_neuron ON feedback(neuron_id);

-- Earlier answers and retired facts: out of recall, still readable.
CREATE TABLE IF NOT EXISTS history (
  id          TEXT PRIMARY KEY,
  neuron_id   TEXT NOT NULL,
  question    TEXT NOT NULL,
  answer      TEXT NOT NULL,
  reason      TEXT NOT NULL,
  replaced_by TEXT,
  note        TEXT NOT NULL DEFAULT '',
  record      TEXT NOT NULL DEFAULT '{}',
  taught_at   INTEGER NOT NULL,
  retired_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_history_neuron ON history(neuron_id);
CREATE INDEX IF NOT EXISTS idx_history_replaced ON history(replaced_by);

-- Semantic embeddings from the configured model (optional).
CREATE TABLE IF NOT EXISTS vectors (
  neuron_id  TEXT PRIMARY KEY REFERENCES neurons(id) ON DELETE CASCADE,
  model      TEXT NOT NULL,
  text_hash  TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vec        BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);
`

const json = (value, fallback) => {
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

const mapEntity = (row) =>
  row && {
    id: row.id,
    name: row.name,
    key: row.key,
    kind: row.kind,
    aliases: json(row.aliases, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }

const mapProposal = (row) =>
  row && {
    id: row.id,
    kind: row.kind,
    status: row.status,
    neuronId: row.neuron_id,
    subject: row.subject,
    reason: row.reason,
    payload: json(row.payload, {}),
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  }

export function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

function parseTags(raw) {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === 'string') : []
  } catch {
    return []
  }
}

function mapNeuron(row) {
  if (!row) return null
  return {
    id: row.id,
    question: row.question,
    normalizedQuestion: row.normalized_question,
    phraseKey: row.phrase_key,
    answer: row.answer,
    tags: parseTags(row.tags),
    aliases: parseTags(row.aliases),
    embedding: row.embedding,
    dim: row.dim,
    strength: row.strength,
    importance: row.importance,
    confidence: row.confidence,
    hits: row.hits,
    misses: row.misses,
    revisions: row.revisions,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastFiredAt: row.last_fired_at,
    taughtAt: row.taught_at ?? row.created_at,
    // '' is global; otherwise the key of the project the fact belongs to.
    scope: row.scope ?? '',
  }
}

const mapHistory = (row) =>
  row && {
    id: row.id,
    neuronId: row.neuron_id,
    question: row.question,
    answer: row.answer,
    reason: row.reason,
    replacedBy: row.replaced_by ?? null,
    note: row.note,
    record: json(row.record, {}),
    taughtAt: row.taught_at,
    retiredAt: row.retired_at,
  }

function mapSynapse(row) {
  if (!row) return null
  return {
    id: row.id,
    fromId: row.from_id,
    toId: row.to_id,
    relation: row.relation,
    weight: row.weight,
    coActivations: row.co_activations,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapEpisode(row) {
  if (!row) return null
  return {
    id: row.id,
    query: row.query,
    matchedId: row.matched_id,
    score: row.score,
    source: row.source,
    latencyMs: row.latency_ms,
    createdAt: row.created_at,
    client: row.client ?? '',
  }
}

function mapHint(row) {
  if (!row) return null
  return {
    id: row.id,
    kind: row.kind,
    text: row.text,
    scope: row.scope ?? '',
    about: row.about ?? null,
    status: row.status,
    note: row.note ?? '',
    shown: row.shown ?? 0,
    branch: row.branch ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** Make a file readable and writable by its owner only (a no-op on Windows, where the profile folder is already private). */
export function ownerOnly(path) {
  if (process.platform === 'win32' || path === ':memory:') return
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      if (existsSync(file)) chmodSync(file, 0o600)
    } catch {
      // A file we don't own (a shared folder) keeps its permissions.
    }
  }
}

const SQLITE_BUSY = 5
const isLocked = (error) => (error?.errcode & 0xff) === SQLITE_BUSY || /database is locked/i.test(String(error?.message))
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** Run fn, retrying for up to waitMs while another process holds the file's lock. */
export function whileLocked(fn, waitMs = 15_000) {
  const until = Date.now() + waitMs
  for (let delay = 5; ; delay = Math.min(delay * 2, 250)) {
    try {
      return fn()
    } catch (error) {
      if (!isLocked(error) || Date.now() >= until) throw error
      pause(delay)
    }
  }
}

export class Store {
  constructor(path) {
    this.path = path
    // Memory is private: readable by its owner only, not by other accounts on
    // the computer (the default umask would make it world-readable). SQLite
    // gives its -wal and -shm files the database's permissions.
    if (path !== ':memory:' && !existsSync(path)) closeSync(openSync(path, 'a', 0o600))
    ownerOnly(path)
    this.db = new DatabaseSync(path)
    // First: every app and parallel agent starts its own Synapse on this file,
    // and switching to WAL or creating the schema while another one writes
    // must wait for it, not fail with "database is locked".
    // Wait up to 15 s for another process's write: an agent would rather
    // wait than get "database is locked" (Windows locks files slowly).
    this.db.exec('PRAGMA busy_timeout = 15000;')
    // Two processes switching a new file to WAL at the same moment is a lock
    // upgrade SQLite refuses at once, without waiting for busy_timeout: retry.
    whileLocked(() => this.db.exec('PRAGMA journal_mode = WAL;'))
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA)
    this._migrate()
    this.statements = {
      insertNeuron: this.db.prepare(`
        INSERT INTO neurons (
          id, question, normalized_question, phrase_key, answer, tags, aliases, embedding, dim,
          strength, importance, confidence, hits, misses, revisions, source,
          created_at, updated_at, last_fired_at, taught_at, scope
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getNeuron: this.db.prepare('SELECT * FROM neurons WHERE id = ?'),
      // Everything but the hashed-vector blob, which is rebuilt from the question.
      allNeurons: this.db.prepare(`
        SELECT id, question, normalized_question, phrase_key, answer, tags, aliases, dim,
          strength, importance, confidence, hits, misses, revisions, source,
          created_at, updated_at, last_fired_at, taught_at, scope
        FROM neurons
      `),
      countNeurons: this.db.prepare('SELECT COUNT(*) AS n FROM neurons'),
      deleteNeuron: this.db.prepare('DELETE FROM neurons WHERE id = ?'),
      allSynapses: this.db.prepare('SELECT * FROM synapses'),
      synapsesOf: this.db.prepare('SELECT * FROM synapses WHERE from_id = ? OR to_id = ?'),
      getSynapse: this.db.prepare(
        'SELECT * FROM synapses WHERE from_id = ? AND to_id = ? AND relation = ?',
      ),
      insertSynapse: this.db.prepare(`
        INSERT INTO synapses (
          id, from_id, to_id, relation, weight, co_activations, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      addEpisode: this.db.prepare(`
        INSERT INTO episodes (id, query, matched_id, score, source, latency_ms, created_at, client)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertHint: this.db.prepare(`
        INSERT INTO hints (id, kind, text, scope, about, status, note, shown, created_at, updated_at, branch)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `),
      getHint: this.db.prepare('SELECT * FROM hints WHERE id = ?'),
      hintsIn: this.db.prepare('SELECT * FROM hints WHERE scope IN (?, ?) ORDER BY created_at DESC LIMIT ?'),
      setHintStatus: this.db.prepare('UPDATE hints SET status = ?, note = ?, updated_at = ? WHERE id = ?'),
      hintShown: this.db.prepare('UPDATE hints SET shown = shown + 1 WHERE id = ?'),
      addHintShow: this.db.prepare('INSERT INTO hint_shows (hint_id, session, client, shown_at) VALUES (?, ?, ?, ?)'),
      showsInSession: this.db.prepare('SELECT hint_id, COUNT(*) AS n FROM hint_shows WHERE session = ? GROUP BY hint_id'),
      hintUse: this.db.prepare(`
        SELECT h.kind, h.status, h.shown,
          (SELECT COUNT(DISTINCT s.session) FROM hint_shows s WHERE s.hint_id = h.id AND s.session <> '') AS sessions
        FROM hints h`),
      countHints: this.db.prepare("SELECT kind, status, COUNT(*) AS n FROM hints WHERE scope IN (?, ?) GROUP BY kind, status"),
      episodesByClient: this.db.prepare(
        'SELECT client, source, COUNT(*) AS n FROM episodes GROUP BY client, source',
      ),
      recentEpisodes: this.db.prepare(
        'SELECT * FROM episodes ORDER BY created_at DESC LIMIT ?',
      ),
      metaGet: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      metaSet: this.db.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ),
      topNeurons: this.db.prepare(
        'SELECT * FROM neurons ORDER BY hits DESC, strength DESC LIMIT ?',
      ),
      countSynapses: this.db.prepare('SELECT COUNT(*) AS n FROM synapses'),
      countEpisodes: this.db.prepare('SELECT COUNT(*) AS n FROM episodes'),
      avgStrength: this.db.prepare('SELECT AVG(strength) AS v FROM neurons'),
      covered: this.db.prepare('SELECT COUNT(*) AS n FROM neurons WHERE hits > 0'),
      // updateNeuron is called on every neuron during dream() — prepare once,
      // not on every call, to avoid thousands of redundant sqlite3_prepare calls.
      updateNeuron: this.db.prepare(`
        UPDATE neurons SET
          question = ?, normalized_question = ?, phrase_key = ?, answer = ?,
          tags = ?, aliases = ?, embedding = ?, dim = ?,
          strength = ?, importance = ?, confidence = ?,
          hits = ?, misses = ?, revisions = ?, source = ?,
          updated_at = ?, last_fired_at = ?, taught_at = ?, scope = ?
        WHERE id = ?
      `),
      touchSynapse: this.db.prepare(
        'UPDATE synapses SET weight = ?, co_activations = ?, updated_at = ? WHERE id = ?',
      ),
      deleteSynapse: this.db.prepare('DELETE FROM synapses WHERE id = ?'),
      addHistory: this.db.prepare(`
        INSERT INTO history (id, neuron_id, question, answer, reason, replaced_by, note, record, taught_at, retired_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getHistory: this.db.prepare('SELECT * FROM history WHERE id = ?'),
      historyOf: this.db.prepare(
        'SELECT * FROM history WHERE neuron_id = ? OR replaced_by = ? ORDER BY retired_at DESC LIMIT ?',
      ),
      deleteHistory: this.db.prepare('DELETE FROM history WHERE id = ?'),
      deleteHistoryOf: this.db.prepare('DELETE FROM history WHERE neuron_id = ?'),
      countHistory: this.db.prepare('SELECT COUNT(*) AS n FROM history'),
      allHistory: this.db.prepare('SELECT * FROM history ORDER BY retired_at DESC LIMIT ?'),
    }
  }

  /** Bring a memory made by an older version up to the current schema. */
  _migrate() {
    const columns = new Set(this.db.prepare('PRAGMA table_info(neurons)').all().map((column) => column.name))
    if (!columns.has('taught_at')) {
      this.db.exec('ALTER TABLE neurons ADD COLUMN taught_at INTEGER')
      // When an answer was last taught was not recorded before; creation time
      // is the closest honest value (it can only make a fact look older).
      this.db.exec('UPDATE neurons SET taught_at = created_at WHERE taught_at IS NULL')
    }
    // Memory per project (0.3): every fact taught before it is global.
    if (!columns.has('scope')) this.db.exec("ALTER TABLE neurons ADD COLUMN scope TEXT NOT NULL DEFAULT ''")
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_neurons_scope ON neurons(scope)')
    // Which MCP client made each recall (0.3.5); earlier recalls stay ''.
    const episodeColumns = new Set(this.db.prepare('PRAGMA table_info(episodes)').all().map((column) => column.name))
    if (!episodeColumns.has('client')) this.db.exec("ALTER TABLE episodes ADD COLUMN client TEXT NOT NULL DEFAULT ''")
    // The branch a hint was left on (after 0.5.0); hints left before stay ''.
    const hintColumns = new Set(this.db.prepare('PRAGMA table_info(hints)').all().map((column) => column.name))
    if (!hintColumns.has('branch')) this.db.exec("ALTER TABLE hints ADD COLUMN branch TEXT NOT NULL DEFAULT ''")
    // A next step that a later one replaced was closed as 'done', like a
    // finished one. Checked at every start: an older Synapse on the same file
    // still writes it that way. Read first, so a start takes no write lock.
    const replaced = "kind = 'next' AND status = 'done' AND note = 'a later next step replaced it'"
    if (this.db.prepare(`SELECT 1 FROM hints WHERE ${replaced} LIMIT 1`).get()) {
      this.db.exec(`UPDATE hints SET status = 'replaced' WHERE ${replaced}`)
    }
    this._rekeyPhrases()
  }

  /**
   * A question's phrase key (exact matches, and the same question taught
   * again) depends on how text is read. When that changes (0.4.1: Spanish
   * filler words, accents folded), stored keys are recomputed once, so a
   * question asked again still meets its fact.
   */
  _rekeyPhrases() {
    const version = '2'
    const current = () => this.db.prepare("SELECT value FROM meta WHERE key = 'phrase_key_version'").get()?.value
    if (current() === version) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // Another process may have done it while this one waited for the lock.
      if (current() !== version) {
        const update = this.db.prepare('UPDATE neurons SET phrase_key = ? WHERE id = ?')
        for (const row of this.db.prepare('SELECT id, question, phrase_key FROM neurons').all()) {
          const key = phraseKey(row.question)
          if (key !== row.phrase_key) update.run(key, row.id)
        }
        this.db.prepare("INSERT INTO meta (key, value) VALUES ('phrase_key_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(version)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Run `fn` inside a BEGIN IMMEDIATE … COMMIT block, rolling back on error.
   * node:sqlite's DatabaseSync has no .transaction() helper (that is a
   * better-sqlite3 feature), so we manage the boundary manually.
   */
  transaction(fn) {
    // Nested calls join the open transaction.
    if (this.transactionDepth) {
      this.transactionDepth += 1
      try {
        return fn()
      } finally {
        this.transactionDepth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.transactionDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    } finally {
      this.transactionDepth = 0
    }
  }

  insertNeuron(neuron) {
    this.statements.insertNeuron.run(
      neuron.id,
      neuron.question,
      neuron.normalizedQuestion,
      neuron.phraseKey,
      neuron.answer,
      JSON.stringify(neuron.tags ?? []),
      JSON.stringify(neuron.aliases ?? []),
      neuron.embedding,
      neuron.dim,
      neuron.strength,
      neuron.importance,
      neuron.confidence,
      neuron.hits ?? 0,
      neuron.misses ?? 0,
      neuron.revisions ?? 1,
      neuron.source,
      neuron.createdAt,
      neuron.updatedAt,
      neuron.lastFiredAt ?? null,
      neuron.taughtAt ?? neuron.createdAt,
      neuron.scope ?? '',
    )
    return neuron
  }

  getNeuron(id) {
    return mapNeuron(this.statements.getNeuron.get(id))
  }

  allNeurons() {
    return this.statements.allNeurons.all().map(mapNeuron)
  }

  countNeurons() {
    return this.statements.countNeurons.get().n
  }

  deleteNeuron(id) {
    return this.statements.deleteNeuron.run(id).changes
  }

  updateNeuron(id, patch) {
    const current = this.getNeuron(id)
    if (!current) return null
    const next = { ...current, ...patch, updatedAt: patch.updatedAt ?? Date.now() }
    this.statements.updateNeuron.run(
      next.question,
      next.normalizedQuestion,
      next.phraseKey,
      next.answer,
      JSON.stringify(next.tags ?? []),
      JSON.stringify(next.aliases ?? []),
      next.embedding,
      next.dim,
      next.strength,
      next.importance,
      next.confidence,
      next.hits,
      next.misses,
      next.revisions,
      next.source,
      next.updatedAt,
      next.lastFiredAt ?? null,
      next.taughtAt ?? next.createdAt,
      next.scope ?? '',
      id,
    )
    return this.getNeuron(id)
  }

  addHistory(entry) {
    this.statements.addHistory.run(
      entry.id,
      entry.neuronId,
      entry.question,
      entry.answer,
      entry.reason,
      entry.replacedBy ?? null,
      entry.note ?? '',
      JSON.stringify(entry.record ?? {}),
      entry.taughtAt,
      entry.retiredAt,
    )
    return entry
  }

  getHistory(id) {
    return mapHistory(this.statements.getHistory.get(id))
  }

  /** Earlier answers of a fact, and facts it replaced; newest first. */
  historyOf(neuronId, limit = 20) {
    return this.statements.historyOf.all(neuronId, neuronId, limit).map(mapHistory)
  }

  allHistory(limit = 5000) {
    return this.statements.allHistory.all(limit).map(mapHistory)
  }

  deleteHistory(id) {
    return this.statements.deleteHistory.run(id).changes
  }

  deleteHistoryOf(neuronId) {
    return this.statements.deleteHistoryOf.run(neuronId).changes
  }

  countHistory() {
    return this.statements.countHistory.get().n
  }

  allSynapses() {
    return this.statements.allSynapses.all().map(mapSynapse)
  }

  synapsesOf(id) {
    return this.statements.synapsesOf.all(id, id).map(mapSynapse)
  }

  getSynapse(fromId, toId, relation) {
    return mapSynapse(this.statements.getSynapse.get(fromId, toId, relation))
  }

  insertSynapse(synapse) {
    this.statements.insertSynapse.run(
      synapse.id,
      synapse.fromId,
      synapse.toId,
      synapse.relation,
      synapse.weight,
      synapse.coActivations ?? 0,
      synapse.createdAt,
      synapse.updatedAt,
    )
    return synapse
  }

  touchSynapse(id, weight, coActivations, updatedAt) {
    this.statements.touchSynapse.run(weight, coActivations, updatedAt, id)
  }

  deleteSynapse(id) {
    return this.statements.deleteSynapse.run(id).changes
  }

  addEpisode(episode) {
    this.statements.addEpisode.run(
      episode.id,
      episode.query,
      episode.matchedId ?? null,
      episode.score ?? null,
      episode.source,
      episode.latencyMs,
      episode.createdAt,
      episode.client ?? '',
    )
    return episode
  }

  addHint(hint) {
    this.statements.insertHint.run(hint.id, hint.kind, hint.text, hint.scope ?? '', hint.about ?? null, hint.status ?? 'open', hint.note ?? '', hint.createdAt, hint.updatedAt ?? hint.createdAt, hint.branch ?? '')
    return hint
  }

  getHint(id) {
    return mapHint(this.statements.getHint.get(id))
  }

  /** Hints of a project and the global ones ('' twice for global only), newest first. */
  hintsIn(scope, limit = 500) {
    return this.statements.hintsIn.all(scope ?? '', '', bounded(limit, 500, 1, 5000)).map(mapHint)
  }

  setHintStatus(id, status, note, now) {
    return this.statements.setHintStatus.run(status, note ?? '', now, id).changes
  }

  /** A recall carried these hints: count it, and keep when, where and to whom. */
  hintsShown(ids, { session = '', client = '', now = Date.now() } = {}) {
    this.transaction(() => {
      for (const id of ids) {
        this.statements.hintShown.run(id)
        this.statements.addHintShow.run(id, session, client, now)
      }
    })
  }

  /** How often each hint was shown in one session: Map of hint id to count. */
  showsInSession(session) {
    if (!session) return new Map()
    return new Map(this.statements.showsInSession.all(session).map((row) => [row.hint_id, row.n]))
  }

  /** Every hint of the whole memory, without its text: kind, status, times shown and in how many known sessions. */
  hintUse() {
    return this.statements.hintUse.all().map((row) => ({ ...row }))
  }

  /** { idea: { open: 2, adopted: 1 }, ... } for a project and the global hints. */
  countHints(scope) {
    const counts = {}
    for (const row of this.statements.countHints.all(scope ?? '', '')) (counts[row.kind] ??= {})[row.status] = row.n
    return counts
  }

  /** Recalls per MCP client ('' when the client did not say who it is), split by how each ended. */
  episodesByClient() {
    const byClient = {}
    for (const row of this.statements.episodesByClient.all()) {
      const entry = (byClient[row.client || 'unknown'] ??= { recalls: 0 })
      entry.recalls += row.n
      entry[row.source] = (entry[row.source] ?? 0) + row.n
    }
    return byClient
  }

  recentEpisodes(limit = 20) {
    return this.statements.recentEpisodes.all(bounded(limit, 20, 1, 200)).map(mapEpisode)
  }

  countSynapses() {
    return this.statements.countSynapses.get().n
  }

  countEpisodes() {
    return this.statements.countEpisodes.get().n
  }

  averageStrength() {
    return this.statements.avgStrength.get().v ?? 0
  }

  coveredNeurons() {
    return this.statements.covered.get().n
  }

  topNeurons(limit = 10) {
    return this.statements.topNeurons.all(Math.max(1, Math.min(100, limit))).map(mapNeuron)
  }

  // ------------------------------------------------------------- entities

  _q(sql) {
    this._prepared ??= new Map()
    if (!this._prepared.has(sql)) this._prepared.set(sql, this.db.prepare(sql))
    return this._prepared.get(sql)
  }

  getEntityByKey(key) {
    return mapEntity(this._q('SELECT * FROM entities WHERE key = ?').get(key))
  }

  getEntity(id) {
    return mapEntity(this._q('SELECT * FROM entities WHERE id = ?').get(id))
  }

  insertEntity(entity) {
    this._q(
      'INSERT INTO entities (id, name, key, kind, aliases, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(entity.id, entity.name, entity.key, entity.kind, JSON.stringify(entity.aliases ?? []), entity.createdAt, entity.updatedAt)
    return entity
  }

  updateEntity(id, patch) {
    const current = this.getEntity(id)
    if (!current) return null
    const next = { ...current, ...patch }
    this._q('UPDATE entities SET name = ?, kind = ?, aliases = ?, updated_at = ? WHERE id = ?').run(
      next.name,
      next.kind,
      JSON.stringify(next.aliases ?? []),
      next.updatedAt ?? Date.now(),
      id,
    )
    return this.getEntity(id)
  }

  deleteEntity(id) {
    return this._q('DELETE FROM entities WHERE id = ?').run(id).changes
  }

  allEntities() {
    return this._q('SELECT * FROM entities').all().map(mapEntity)
  }

  addMention(neuronId, entityId) {
    this._q('INSERT OR IGNORE INTO mentions (neuron_id, entity_id) VALUES (?, ?)').run(neuronId, entityId)
  }

  /** Entity ids a fact mentions. */
  mentionsOf(neuronId) {
    return this._q('SELECT entity_id FROM mentions WHERE neuron_id = ?').all(neuronId).map((row) => row.entity_id)
  }

  clearMentions(neuronId) {
    this._q('DELETE FROM mentions WHERE neuron_id = ?').run(neuronId)
  }

  allMentions() {
    return this._q('SELECT neuron_id AS neuronId, entity_id AS entityId FROM mentions').all()
  }

  /** Move every mention of `dropId` onto `keepId`, then delete `dropId`. */
  mergeEntity(keepId, dropId) {
    this._q('INSERT OR IGNORE INTO mentions (neuron_id, entity_id) SELECT neuron_id, ? FROM mentions WHERE entity_id = ?').run(keepId, dropId)
    this.deleteEntity(dropId)
  }

  deleteOrphanEntities() {
    return this._q('DELETE FROM entities WHERE id NOT IN (SELECT DISTINCT entity_id FROM mentions)').run().changes
  }

  countEntities() {
    return this._q('SELECT COUNT(*) AS n FROM entities').get().n
  }

  // ------------------------------------------------------------ proposals

  insertProposal(proposal) {
    this._q(
      'INSERT INTO proposals (id, kind, status, neuron_id, subject, reason, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      proposal.id,
      proposal.kind,
      proposal.status ?? 'pending',
      proposal.neuronId ?? null,
      proposal.subject ?? '',
      proposal.reason ?? '',
      JSON.stringify(proposal.payload ?? {}),
      proposal.createdAt,
    )
    return this.getProposal(proposal.id)
  }

  getProposal(id) {
    return mapProposal(this._q('SELECT * FROM proposals WHERE id = ?').get(id))
  }

  listProposals(status = 'pending', limit = 50) {
    const capped = Math.max(1, Math.min(500, Number(limit) || 50))
    const rows = status === 'all'
      ? this._q('SELECT * FROM proposals ORDER BY created_at DESC LIMIT ?').all(capped)
      : this._q('SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, capped)
    return rows.map(mapProposal)
  }

  pendingProposalFor(kind, neuronId) {
    return mapProposal(
      this._q("SELECT * FROM proposals WHERE status = 'pending' AND kind = ? AND neuron_id = ? LIMIT 1").get(kind, neuronId),
    )
  }

  decideProposal(id, status, decidedAt = Date.now()) {
    this._q('UPDATE proposals SET status = ?, decided_at = ? WHERE id = ?').run(status, decidedAt, id)
    return this.getProposal(id)
  }

  /** The latest proposal of a kind for a fact, whatever its status. */
  lastProposalFor(kind, neuronId) {
    return mapProposal(
      this._q('SELECT * FROM proposals WHERE kind = ? AND neuron_id = ? ORDER BY created_at DESC LIMIT 1').get(kind, neuronId),
    )
  }

  countProposals(status = 'pending') {
    return this._q('SELECT COUNT(*) AS n FROM proposals WHERE status = ?').get(status).n
  }

  // ----------------------------------------------------------- promotions

  addPromotion(neuronId, file, promotedAt = Date.now()) {
    this._q('INSERT INTO promotions (neuron_id, file, promoted_at) VALUES (?, ?, ?) ON CONFLICT(neuron_id) DO UPDATE SET file = excluded.file, promoted_at = excluded.promoted_at').run(neuronId, file, promotedAt)
  }

  getPromotion(neuronId) {
    const row = this._q('SELECT * FROM promotions WHERE neuron_id = ?').get(neuronId)
    return row ? { neuronId: row.neuron_id, file: row.file, promotedAt: row.promoted_at } : null
  }

  deletePromotion(neuronId) {
    return this._q('DELETE FROM promotions WHERE neuron_id = ?').run(neuronId).changes
  }

  /** Every promoted fact: id -> { file, promotedAt }. */
  promotions() {
    const out = new Map()
    for (const row of this._q('SELECT * FROM promotions').all()) out.set(row.neuron_id, { file: row.file, promotedAt: row.promoted_at })
    return out
  }

  // ------------------------------------------------------------- feedback

  addFeedback(entry) {
    this._q('INSERT INTO feedback (id, neuron_id, verdict, note, query, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      entry.id,
      entry.neuronId,
      entry.verdict,
      entry.note ?? '',
      entry.query ?? '',
      entry.createdAt,
    )
  }

  /** When `verdict` was last given for a fact, or null. */
  lastFeedbackAt(neuronId, verdict) {
    return this._q('SELECT MAX(created_at) AS at FROM feedback WHERE neuron_id = ? AND verdict = ?').get(neuronId, verdict)?.at ?? null
  }

  /** Map of neuronId -> { helpful, wrong, outdated, irrelevant }. */
  feedbackCounts() {
    const counts = new Map()
    for (const row of this._q('SELECT neuron_id, verdict, COUNT(*) AS n FROM feedback GROUP BY neuron_id, verdict').all()) {
      // Only the four verdicts count; "unconfirmed" (helpful too soon) is kept but not counted.
      if (!['helpful', 'wrong', 'outdated', 'irrelevant'].includes(row.verdict)) continue
      const entry = counts.get(row.neuron_id) ?? { helpful: 0, wrong: 0, outdated: 0, irrelevant: 0 }
      entry[row.verdict] = row.n
      counts.set(row.neuron_id, entry)
    }
    return counts
  }

  /** Stored vectors for one model: Map neuronId -> { hash, vec: Float32Array }. */
  vectorsFor(model) {
    const out = new Map()
    for (const row of this._q('SELECT neuron_id, text_hash, vec FROM vectors WHERE model = ?').all(model)) {
      const bytes = row.vec
      const vec = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
      out.set(row.neuron_id, { hash: row.text_hash, vec })
    }
    return out
  }

  putVector(neuronId, model, hash, vec, now = Date.now()) {
    this._q(
      `INSERT INTO vectors (neuron_id, model, text_hash, dim, vec, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(neuron_id) DO UPDATE SET model = excluded.model, text_hash = excluded.text_hash,
         dim = excluded.dim, vec = excluded.vec, updated_at = excluded.updated_at`,
    ).run(neuronId, model, hash, vec.length, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength), now)
  }

  countVectors(model) {
    return this._q('SELECT COUNT(*) AS n FROM vectors WHERE model = ?').get(model).n
  }

  /** How often each fact answered a recall since `since` (ms): [{ id, n }]. */
  recentMatchCounts(since) {
    return this._q(
      'SELECT matched_id AS id, COUNT(*) AS n FROM episodes WHERE matched_id IS NOT NULL AND created_at >= ? GROUP BY matched_id',
    ).all(since)
  }

  dataVersion() {
    return this.db.prepare('PRAGMA data_version').get().data_version
  }

  metaGet(key, fallback = null) {
    const row = this.statements.metaGet.get(key)
    return row ? row.value : fallback
  }

  metaSet(key, value) {
    this.statements.metaSet.run(key, String(value))
  }

  close() {
    try {
      this.db.close()
    } catch {
      // already closed
    }
  }
}

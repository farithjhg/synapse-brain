import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tempDir, testBrain } from './helpers.js'
import { ago } from '../src/brain.js'
import { createMcpHandler } from '../src/mcp.js'

const DAY = 86_400_000
const Q = 'Which branch do we deploy acme-billing from?'

test('outdated takes a fact out of recall at once and keeps it as history', async () => {
  const { brain } = testBrain(tempDir())
  const { id } = brain.remember({ question: Q, answer: 'release/stable' })
  assert.equal((await brain.recall(Q)).known, true)

  const result = brain.feedback({ id, verdict: 'outdated', note: 'We deploy from main now.' })
  assert.equal(result.retired, true)
  assert.equal(result.proposal.kind, 'outdated')

  const after = await brain.recall(Q)
  assert.equal(after.known, false)
  assert.ok(!after.matches.some((match) => match.id === id), 'the outdated fact no longer competes')

  const [entry] = brain.history(id)
  assert.equal(entry.reason, 'outdated')
  assert.equal(entry.answer, 'release/stable')
  assert.equal(entry.note, 'We deploy from main now.')
  brain.close()
})

test('discarding the outdated review restores the fact under its old id', async () => {
  const { brain } = testBrain(tempDir())
  const { id } = brain.remember({ question: Q, answer: 'release/stable' })
  const { proposal } = brain.feedback({ id, verdict: 'outdated' })

  const outcome = brain.review({ action: 'discard', id: proposal.id })
  assert.equal(outcome.restored, id)
  const back = await brain.recall(Q)
  assert.equal(back.known, true)
  assert.equal(back.neuron.id, id)
  assert.deepEqual(brain.history(id), [])
  brain.close()
})

test('applying the outdated review keeps the fact in history', async () => {
  const { brain } = testBrain(tempDir())
  const { id } = brain.remember({ question: Q, answer: 'release/stable' })
  const { proposal } = brain.feedback({ id, verdict: 'outdated' })
  brain.review({ action: 'apply', id: proposal.id })
  assert.equal((await brain.recall(Q)).known, false)
  assert.equal(brain.history(id).length, 1)
  brain.close()
})

test('staleness policy discard keeps the old behaviour: weight only', async () => {
  const { brain } = testBrain(tempDir(), { curation: { staleness: 'discard' } })
  const { id } = brain.remember({ question: Q, answer: 'release/stable' })
  const result = brain.feedback({ id, verdict: 'outdated' })
  assert.equal(result.retired, undefined)
  assert.equal((await brain.recall(Q)).known, true)
  brain.close()
})

test('replaces supersedes a fact with a different question and links the history', async () => {
  const { brain } = testBrain(tempDir())
  const old = brain.remember({ question: 'How do we deploy acme-billing?', answer: 'Run make ship ENV=prod from release/stable.' })
  const now = brain.remember({
    question: 'What is the acme-billing release process?',
    answer: 'Merge to main; the pipeline deploys to production after approval.',
    replaces: old.id,
  })
  assert.equal(now.replaced.id, old.id)

  const recalled = await brain.recall('How do we deploy acme-billing?')
  assert.ok(!recalled.matches.some((match) => match.id === old.id), 'the replaced fact left recall')

  const [entry] = brain.history(now.id)
  assert.equal(entry.factId, old.id)
  assert.equal(entry.reason, 'replaced')
  assert.equal(entry.replacedBy, now.id)

  const found = brain.searchKeywords('make ship', { history: true })
  assert.ok(found.history.some((hit) => hit.factId === old.id), 'still readable through search')

  assert.throws(() => brain.remember({ question: 'Who owns billing?', answer: 'Ana', replaces: 'n_doesnotexist' }), /no fact/)
  assert.ok(!brain.searchKeywords('Who owns billing').matches.some((match) => match.question === 'Who owns billing?'), 'nothing stored when replaces is wrong')
  brain.close()
})

test('a correction keeps the earlier answer and recall shows it', async () => {
  const { brain } = testBrain(tempDir())
  const first = brain.remember({ question: Q, answer: 'release/stable' })
  const second = brain.remember({ question: Q, answer: 'main' })
  assert.equal(second.id, first.id)

  const recalled = await brain.recall(Q)
  assert.equal(recalled.answer, 'main')
  assert.equal(recalled.earlier.length, 1)
  assert.equal(recalled.earlier[0].answer, 'release/stable')
  assert.equal(recalled.earlier[0].reason, 'corrected')
  assert.throws(() => brain.restore(recalled.earlier[0].id), /earlier answer/)
  brain.close()
})

test('recall says how long ago the answer was taught, and recall does not reset it', async () => {
  const { brain, config } = testBrain(tempDir())
  const { id } = brain.remember({ question: Q, answer: 'release/stable' })
  brain.close()

  // Pretend it was taught 75 days ago.
  const db = new DatabaseSync(config.paths.dbPath)
  db.prepare('UPDATE neurons SET taught_at = ?, created_at = ? WHERE id = ?').run(Date.now() - 75 * DAY, Date.now() - 75 * DAY, id)
  db.close()

  const { brain: again } = testBrain(config.paths.root)
  const first = await again.recall(Q)
  assert.equal(first.taught, '2 months ago')
  again.dream()
  const second = await again.recall(Q)
  assert.equal(second.taught, '2 months ago', 'recall and dream do not make a fact look newly taught')

  again.remember({ question: Q, answer: 'release/stable' })
  assert.equal((await again.recall(Q)).taught, 'today', 'teaching the same answer again confirms it')
  again.close()
})

test('ago reads naturally', () => {
  const now = Date.now()
  assert.equal(ago(now, now), 'today')
  assert.equal(ago(now - DAY, now), '1 day ago')
  assert.equal(ago(now - 20 * DAY, now), '20 days ago')
  assert.equal(ago(now - 400 * DAY, now), '13 months ago')
  assert.equal(ago(now - 800 * DAY, now), '2 years ago')
})

test('dream still flags facts never recalled for a long time', () => {
  const { brain, config } = testBrain(tempDir())
  const { id } = brain.remember({ question: Q, answer: 'release/stable' })
  brain.close()
  const db = new DatabaseSync(config.paths.dbPath)
  const old = Date.now() - 200 * DAY
  db.prepare('UPDATE neurons SET taught_at = ?, created_at = ?, updated_at = ? WHERE id = ?').run(old, old, old, id)
  db.close()

  const { brain: again } = testBrain(config.paths.root)
  // Before, the decay step reset updatedAt and hid every stale fact.
  assert.equal(again.dream().enrichment.stale, 1)
  again.close()
})

test('forget removes a fact with its history, or one history entry', () => {
  const { brain } = testBrain(tempDir())
  const { id } = brain.remember({ question: Q, answer: 'release/stable' })
  brain.remember({ question: Q, answer: 'main' })
  const [entry] = brain.history(id)
  assert.equal(brain.forget(entry.id).history, true)
  assert.equal(brain.history(id).length, 0)

  brain.remember({ question: Q, answer: 'develop' })
  assert.equal(brain.history(id).length, 1)
  brain.forget(id)
  assert.equal(brain.history(id).length, 0, 'forgetting a fact forgets its earlier answers')
  brain.close()
})

test('a memory from an older version gains taught_at from created_at', () => {
  const dir = tempDir()
  const path = join(dir, 'synapse.db')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE neurons (
    id TEXT PRIMARY KEY, question TEXT NOT NULL, normalized_question TEXT NOT NULL, phrase_key TEXT NOT NULL,
    answer TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', aliases TEXT NOT NULL DEFAULT '[]', embedding BLOB NOT NULL,
    dim INTEGER NOT NULL, strength REAL NOT NULL DEFAULT 0.55, importance REAL NOT NULL DEFAULT 0.5,
    confidence REAL NOT NULL DEFAULT 0.6, hits INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0,
    revisions INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'agent', created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, last_fired_at INTEGER)`)
  db.prepare(`INSERT INTO neurons (id, question, normalized_question, phrase_key, answer, embedding, dim, created_at, updated_at)
    VALUES ('n_old', 'q', 'q', 'q', 'a', x'00', 1, 1000, 2000)`).run()
  db.close()

  const { brain } = testBrain(dir)
  assert.equal(brain.store.getNeuron('n_old').taughtAt, 1000)
  brain.close()
})

test('the MCP tools expose replaces, history search and the new feedback', async () => {
  const { brain } = testBrain(tempDir())
  const handle = createMcpHandler({ brain })
  const call = async (name, args) => {
    const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    assert.equal(reply.result.isError, false, reply.result.content[0].text)
    return JSON.parse(reply.result.content[0].text)
  }
  const tools = (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools
  assert.ok(tools.find((tool) => tool.name === 'remember').inputSchema.properties.replaces)
  assert.ok(tools.find((tool) => tool.name === 'search').inputSchema.properties.history)

  const old = await call('remember', { question: 'Who approves migrations?', answer: 'Marta Ruiz' })
  const now = await call('remember', { question: 'Who signs off on database schema changes?', answer: 'The platform team', replaces: old.id })
  assert.equal(now.replaced.id, old.id)
  const found = await call('search', { query: 'Marta Ruiz approves migrations', history: true })
  assert.ok(found.history.some((hit) => hit.factId === old.id))
  brain.close()
})

test('dream prunes a weak, never-recalled fact into history, and restore brings it back', () => {
  const { brain } = testBrain(tempDir())
  try {
    const fact = brain.remember({ question: 'Which font did the old wiki use?', answer: 'Verdana.' })
    const old = Date.now() - 60 * 86_400_000
    brain.store.updateNeuron(fact.id, { strength: 0.01, updatedAt: old })
    brain.invalidate()
    const report = brain.dream()
    assert.equal(report.prunedNeurons, 1)
    assert.equal(brain.store.getNeuron(fact.id), null)
    const [entry] = brain.store.historyOf(fact.id, 5)
    assert.equal(entry.reason, 'pruned')
    assert.equal(entry.answer, 'Verdana.')
    brain.restore(entry.id)
    assert.equal(brain.store.getNeuron(fact.id).answer, 'Verdana.')
  } finally {
    brain.close()
  }
})

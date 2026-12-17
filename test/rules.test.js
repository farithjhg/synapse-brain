import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir, testBrain, testConfig } from './helpers.js'
import { Brain } from '../src/brain.js'
import { addRule, hasRule, isTemporaryFolder, removeRule, rulesFileFor, temporaryRoots } from '../src/rules.js'

const DAY = 86_400_000

/** A fact taught weeks ago that helped `times` times. */
function helpedFact(brain, { question, answer, scope, times = 5, ageDays = 20 }) {
  const fact = brain.remember({ question, answer, ...(scope ? { scope } : {}) })
  const old = Date.now() - ageDays * DAY
  brain.store.updateNeuron(fact.id, { taughtAt: old, createdAt: old })
  brain.invalidate()
  for (let i = 0; i < times; i += 1) {
    brain.feedback({ id: fact.id, verdict: 'helpful' })
    // Each use on a different day: helpful counts once per fact per hour.
    brain.store.db.prepare('UPDATE feedback SET created_at = created_at - ? WHERE neuron_id = ?').run(DAY, fact.id)
  }
  return fact
}

function projectBrain() {
  const dir = tempDir()
  const repo = join(dir, 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, 'CLAUDE.md'), '# My project\n\nHand-written notes.\n')
  // The test folders live under the system temp folder; treat none as temporary here.
  const brain = new Brain({ config: testConfig(dir), project: 'github.com/acme/app', projectRoot: repo, temporaryRoots: [] })
  return { brain, repo }
}

test('rules section: added once, refreshed in place, removed with its last line', () => {
  const dir = tempDir()
  const file = join(dir, 'CLAUDE.md')
  writeFileSync(file, '# Notes\n\nKeep this.\n')
  const fact = { id: 'n_1', question: 'Which package manager?', answer: 'pnpm.' }
  addRule(file, fact)
  addRule(file, { ...fact, answer: 'pnpm, always.' })
  addRule(file, { id: 'n_2', question: 'Commit language?', answer: 'English.' })
  const text = readFileSync(file, 'utf8')
  assert.ok(text.startsWith('# Notes\n\nKeep this.\n'), 'the rest of the file is kept')
  assert.equal(text.match(/synapse:rules:start/g).length, 1)
  assert.equal(text.match(/synapse:n_1 /g).length, 1, 'refreshed, not added twice')
  assert.match(text, /pnpm, always\./)
  assert.ok(hasRule(file, 'n_1') && hasRule(file, 'n_2'))
  removeRule(file, 'n_1')
  assert.ok(!hasRule(file, 'n_1') && hasRule(file, 'n_2'))
  removeRule(file, 'n_2')
  assert.equal(readFileSync(file, 'utf8'), '# Notes\n\nKeep this.\n', 'the section goes with its last line')
})

test('rulesFileFor prefers CLAUDE.md, then an existing AGENTS.md', () => {
  const dir = tempDir()
  assert.equal(rulesFileFor(dir), join(dir, 'CLAUDE.md'))
  writeFileSync(join(dir, 'AGENTS.md'), '')
  assert.equal(rulesFileFor(dir), join(dir, 'AGENTS.md'))
  writeFileSync(join(dir, 'CLAUDE.md'), '')
  assert.equal(rulesFileFor(dir), join(dir, 'CLAUDE.md'))
})

test('a project fact that keeps helping is offered as a rule, and applying writes it', async () => {
  const { brain, repo } = projectBrain()
  try {
    const fact = helpedFact(brain, { question: 'Which package manager does this repo use?', answer: 'pnpm.', scope: 'project' })
    const young = helpedFact(brain, { question: 'Which test runner do we use?', answer: 'node:test.', scope: 'project', ageDays: 2 })
    const few = helpedFact(brain, { question: 'Which linter do we use?', answer: 'eslint.', scope: 'project', times: 2 })
    const report = brain.dream()
    assert.equal(report.enrichment.promote, 1)
    const queue = brain.review({ action: 'list' })
    const offer = queue.proposals.find((p) => p.kind === 'promote')
    assert.equal(offer.neuronId, fact.id)
    assert.equal(offer.payload.file, join(repo, 'CLAUDE.md'))
    assert.ok(!queue.proposals.some((p) => p.neuronId === young.id || p.neuronId === few.id))

    const applied = brain.review({ action: 'apply', id: offer.id })
    assert.equal(applied.promoted, fact.id)
    const text = readFileSync(join(repo, 'CLAUDE.md'), 'utf8')
    assert.ok(text.startsWith('# My project\n\nHand-written notes.\n'))
    assert.match(text, /Which package manager does this repo use\? pnpm\./)

    // Recall still answers it (other apps don't read CLAUDE.md), marked as a rule.
    const hit = await brain.recall('Which package manager does this repo use?')
    assert.equal(hit.neuron.id, fact.id)
    assert.equal(hit.neuron.rule, join(repo, 'CLAUDE.md'))

    // Not offered again.
    brain.dream()
    assert.equal(brain.review({ action: 'list' }).proposals.filter((p) => p.kind === 'promote').length, 0)
  } finally {
    brain.close()
  }
})

test('a fact marked wrong is never offered, and a discarded offer is not repeated', () => {
  const { brain } = projectBrain()
  try {
    const wrong = helpedFact(brain, { question: 'Which branch do we deploy from?', answer: 'main.', scope: 'project' })
    brain.config.curation = { ...brain.config.curation, wrongFeedback: 'discard' }
    brain.feedback({ id: wrong.id, verdict: 'wrong' })
    const kept = helpedFact(brain, { question: 'Which port does the API use?', answer: '8080.', scope: 'project' })
    brain.dream()
    const offers = brain.review({ action: 'list' }).proposals.filter((p) => p.kind === 'promote')
    assert.deepEqual(offers.map((p) => p.neuronId), [kept.id])
    brain.review({ action: 'discard', id: offers[0].id })
    brain.dream()
    assert.equal(brain.review({ action: 'list' }).proposals.filter((p) => p.kind === 'promote').length, 0)
  } finally {
    brain.close()
  }
})

test('deleting the line demotes the fact; forgetting or retiring it removes the line', () => {
  const { brain, repo } = projectBrain()
  const file = join(repo, 'CLAUDE.md')
  try {
    const a = brain.remember({ question: 'Which package manager does this repo use?', answer: 'pnpm.', scope: 'project' })
    const b = brain.remember({ question: 'Which port does the API use?', answer: '8080.', scope: 'project' })
    const c = brain.remember({ question: 'Which region do we deploy to?', answer: 'eu-west-1.', scope: 'project' })
    for (const fact of [a, b, c]) brain.promote(fact.id)

    // The person deletes a's line by hand: a becomes a plain memory again.
    writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter((row) => !row.includes(a.id)).join('\n'))
    assert.equal(brain.dream().enrichment.demoted, 1)
    assert.equal(brain.store.getPromotion(a.id), null)

    brain.forget(b.id)
    assert.ok(!hasRule(file, b.id))
    brain.feedback({ id: c.id, verdict: 'wrong' })
    assert.ok(!readFileSync(file, 'utf8').includes('synapse:rules'), 'the section goes with its last rule')
    assert.ok(readFileSync(file, 'utf8').startsWith('# My project'))
  } finally {
    brain.close()
  }
})

test('a hosted memory never offers rules', () => {
  const dir = tempDir()
  const { brain } = testBrain(dir)
  try {
    brain.rulesFiles = false
    helpedFact(brain, { question: 'What does the user prefer for commit messages?', answer: 'English.' })
    assert.equal(brain.dream().enrichment.promote, 0)
  } finally {
    brain.close()
  }
})

test('a project seen only in a temporary clone gets no rule written; the line is shown instead', () => {
  const dir = tempDir()
  const clone = join(dir, 'workspaces', 'ISSUE-12')
  mkdirSync(join(clone, '.git'), { recursive: true })
  writeFileSync(join(clone, 'CLAUDE.md'), '# Clone\n')
  const config = testConfig(dir)
  const brain = new Brain({ config, project: 'github.com/acme/app', projectRoot: clone, temporaryRoots: [join(dir, 'workspaces')] })
  try {
    assert.equal(brain.store.metaGet('project_roots:github.com/acme/app'), null, 'a temporary clone is not recorded')
    const fact = helpedFact(brain, { question: 'Which package manager does this repo use?', answer: 'pnpm.', scope: 'project' })
    assert.equal(brain.dream().enrichment.promote, 1)
    const offer = brain.review({ action: 'list' }).proposals.find((p) => p.kind === 'promote')
    assert.equal(offer.payload.file, null)
    assert.match(offer.payload.line, /Which package manager does this repo use\? pnpm\./)
    assert.match(offer.reason, /temporary clone/)
    const applied = brain.review({ action: 'apply', id: offer.id })
    assert.equal(applied.manual, true)
    assert.match(applied.line, new RegExp(`synapse:${fact.id}`))
    assert.equal(readFileSync(join(clone, 'CLAUDE.md'), 'utf8'), '# Clone\n', 'nothing written into the clone')
    assert.equal(brain.store.getPromotion(fact.id), null)
  } finally {
    brain.close()
  }
})

test('the folder seen most wins, a deleted folder is skipped, and an offer naming a clone is redirected', () => {
  const dir = tempDir()
  const config = testConfig(dir)
  const project = 'github.com/acme/app'
  const workspaces = join(dir, 'workspaces')
  const [main, other, clone] = [join(dir, 'main'), join(dir, 'other'), join(workspaces, 'ISSUE-7')]
  for (const folder of [main, other, clone]) mkdirSync(join(folder, '.git'), { recursive: true })
  for (const root of [main, main, other, clone]) new Brain({ config, project, projectRoot: root, temporaryRoots: [workspaces] }).close()
  const brain = new Brain({ config, project, temporaryRoots: [workspaces] })
  try {
    assert.deepEqual(JSON.parse(brain.store.metaGet(`project_roots:${project}`)), { [main]: 2, [other]: 1 })
    const fact = helpedFact(brain, { question: 'Which port does the API use?', answer: '8080.', scope: 'project' })
    assert.equal(brain._promotionTarget(brain.store.getNeuron(fact.id)), join(main, 'CLAUDE.md'))
    rmSync(main, { recursive: true, force: true })
    assert.equal(brain._promotionTarget(brain.store.getNeuron(fact.id)), join(other, 'CLAUDE.md'))

    // An offer made by 0.3.0 that named the clone's file writes to the project's folder instead.
    brain.dream()
    const offer = brain.review({ action: 'list' }).proposals.find((p) => p.kind === 'promote')
    brain.store.db.prepare('UPDATE proposals SET payload = ? WHERE id = ?').run(JSON.stringify({ file: join(clone, 'CLAUDE.md') }), offer.id)
    const applied = brain.review({ action: 'apply', id: offer.id })
    assert.equal(applied.file, join(other, 'CLAUDE.md'))
    assert.ok(hasRule(join(other, 'CLAUDE.md'), fact.id))
    assert.ok(!existsSync(join(clone, 'CLAUDE.md')))
  } finally {
    brain.close()
  }
})

test('temporary folders: the system temp folder and macOS per-user temp folders', () => {
  const roots = temporaryRoots({ platform: 'darwin', temp: '/var/folders/xy/abc/T' })
  assert.ok(isTemporaryFolder('/private/var/folders/xy/abc/T/symphony/ISSUE-1', roots))
  assert.ok(isTemporaryFolder('/tmp/clone', roots))
  assert.ok(!isTemporaryFolder('/Users/ana/code/app', roots))
  assert.ok(!isTemporaryFolder('/tmpfiles/app', roots), 'a folder that only starts with the same letters is not inside')
})

test('a global rule also reaches Codex and Kiro, and leaves them with the fact', () => {
  const dir = tempDir()
  const home = join(dir, 'home')
  for (const folder of ['.claude', '.codex', '.kiro']) mkdirSync(join(home, folder), { recursive: true })
  writeFileSync(join(home, '.codex', 'AGENTS.md'), '# My Codex notes\n')
  const brain = new Brain({ config: testConfig(dir), rulesHome: home, rulesEnv: {} })
  try {
    const fact = helpedFact(brain, { question: 'How does the user want commit messages written?', answer: 'Short, imperative, in English.' })
    assert.equal(brain.dream().enrichment.promote, 1)
    const offer = brain.review({ action: 'list' }).proposals.find((p) => p.kind === 'promote')
    assert.equal(offer.payload.file, join(home, '.claude', 'CLAUDE.md'))
    const applied = brain.review({ action: 'apply', id: offer.id })
    const kiro = join(home, '.kiro', 'steering', 'synapse-rules.md')
    assert.deepEqual(applied.also, [join(home, '.codex', 'AGENTS.md'), kiro])
    assert.ok(hasRule(join(home, '.claude', 'CLAUDE.md'), fact.id))
    assert.ok(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8').startsWith('# My Codex notes\n'))
    assert.ok(hasRule(join(home, '.codex', 'AGENTS.md'), fact.id))
    assert.ok(readFileSync(kiro, 'utf8').startsWith('---\ninclusion: always\n---\n'), 'Kiro always includes it')

    // Deleted from CLAUDE.md by hand: the copies go too, and the Kiro file Synapse made.
    const claude = join(home, '.claude', 'CLAUDE.md')
    writeFileSync(claude, readFileSync(claude, 'utf8').split('\n').filter((row) => !row.includes(fact.id)).join('\n'))
    assert.equal(brain.dream().enrichment.demoted, 1)
    assert.ok(!hasRule(join(home, '.codex', 'AGENTS.md'), fact.id))
    assert.equal(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8'), '# My Codex notes\n')
    assert.ok(!existsSync(kiro))
  } finally {
    brain.close()
  }
})

test('a global rule skips apps that are not installed, and uses AGENTS.override.md when Codex reads that', () => {
  const dir = tempDir()
  const home = join(dir, 'home')
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(join(home, '.codex', 'AGENTS.override.md'), '# Override\n')
  const brain = new Brain({ config: testConfig(dir), rulesHome: home, rulesEnv: {} })
  try {
    const fact = brain.remember({ question: 'Which language does the user write code comments in?', answer: 'English.', scope: 'global' })
    const result = brain.promote(fact.id)
    assert.deepEqual(result.also, [join(home, '.codex', 'AGENTS.override.md')])
    assert.ok(!existsSync(join(home, '.kiro')))
    brain.forget(fact.id)
    assert.equal(readFileSync(join(home, '.codex', 'AGENTS.override.md'), 'utf8'), '# Override\n')
  } finally {
    brain.close()
  }
})

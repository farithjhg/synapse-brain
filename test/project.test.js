import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Brain } from '../src/brain.js'
import { Store } from '../src/db.js'
import { createMcpHandler } from '../src/mcp.js'
import { normalizeRemote, projectLabel, projectOfFolder, remoteUrl, resolveProject } from '../src/project.js'
import { tempDir, testConfig } from './helpers.js'

const A = 'github.com/acme/shop'
const B = 'github.com/acme/billing'

function brainIn(project = null) {
  const dir = tempDir()
  const config = testConfig(dir)
  return new Brain({ config, project })
}

test('project: remotes in any form give one key; folders resolve to their repository', () => {
  for (const url of [
    'git@github.com:Acme/Shop.git',
    'https://github.com/acme/shop',
    'https://user:token@github.com/acme/shop.git/',
    'ssh://git@github.com/acme/shop.git',
  ]) {
    assert.equal(normalizeRemote(url), A, url)
  }
  assert.equal(normalizeRemote('ssh://git@gitlab.example.com:2222/team/app.git'), 'gitlab.example.com/team/app')
  assert.equal(remoteUrl('[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://x.org/a/b\n[remote "origin"]\n\turl = git@github.com:acme/shop.git\n'), 'git@github.com:acme/shop.git')
  assert.equal(projectLabel(A), 'acme/shop')
  assert.equal(projectLabel(null), 'global')

  const root = tempDir()
  const repo = join(root, 'shop')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(repo, 'src', 'deep'), { recursive: true })
  writeFileSync(join(repo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/shop.git\n')
  assert.equal(projectOfFolder(join(repo, 'src', 'deep')), A, 'a subfolder belongs to its repository')
  assert.equal(resolveProject(join(repo, 'src')), A)

  // A worktree's .git is a file pointing at the main repository.
  const worktree = join(root, 'shop-feature')
  mkdirSync(join(repo, '.git', 'worktrees', 'feature'), { recursive: true })
  writeFileSync(join(repo, '.git', 'worktrees', 'feature', 'commondir'), '../..\n')
  mkdirSync(worktree)
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'feature')}\n`)
  assert.equal(projectOfFolder(worktree), A)

  // A repository with no remote is keyed by its folder; outside git there is no project.
  const local = join(root, 'notes')
  mkdirSync(join(local, '.git'), { recursive: true })
  assert.equal(projectOfFolder(local), local.replace(/\\/g, '/'))
  // Its worktrees are the same project: keyed by the main worktree's folder.
  const localWorktree = join(root, 'notes-feature')
  mkdirSync(join(local, '.git', 'worktrees', 'feature'), { recursive: true })
  writeFileSync(join(local, '.git', 'worktrees', 'feature', 'commondir'), '../..\n')
  mkdirSync(localWorktree)
  writeFileSync(join(localWorktree, '.git'), `gitdir: ${join(local, '.git', 'worktrees', 'feature')}\n`)
  assert.equal(projectOfFolder(localWorktree), local.replace(/\\/g, '/'))
  // A submodule's git dir is not a ".git" folder: it keeps its own folder.
  const sub = join(local, 'vendor', 'lib')
  mkdirSync(join(local, '.git', 'modules', 'lib'), { recursive: true })
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, '.git'), `gitdir: ${join(local, '.git', 'modules', 'lib')}\n`)
  assert.equal(projectOfFolder(sub), sub.replace(/\\/g, '/'))
  const plain = join(root, 'plain')
  mkdirSync(plain)
  assert.equal(projectOfFolder(plain), null)
  assert.equal(resolveProject('global'), null)
  assert.equal(resolveProject('Shop-App'), 'shop-app')
})

test('project: each project answers its own question; neither is a contradiction or a correction', async () => {
  const brain = brainIn(A)
  try {
    const shop = brain.remember({ question: 'How do we deploy this service?', answer: 'Push to main; Vercel deploys it.' })
    assert.equal(shop.neuron.project, 'acme/shop')
    assert.match(shop.note, /Stored for project acme\/shop/)
    const billing = brain.remember({ question: 'How do we deploy this service?', answer: 'Tag a release; the Kubernetes job rolls it out.', project: B })
    assert.equal(billing.created, true, 'a new fact, not a correction of the other project\'s')
    assert.equal(billing.similarTo, undefined)
    assert.equal(brain.store.getNeuron(shop.id).answer, 'Push to main; Vercel deploys it.')

    const inShop = await brain.recall('How do we deploy this service?')
    assert.equal(inShop.answer, 'Push to main; Vercel deploys it.')
    assert.equal(inShop.basis.project, 'acme/shop')
    const inBilling = await brain.recall('How do we deploy this service?', { project: B })
    assert.equal(inBilling.answer, 'Tag a release; the Kubernetes job rolls it out.')

    const report = brain.dream()
    assert.equal(report.enrichment.contradictions, 0)
    assert.equal(brain.review({ action: 'list' }).proposals.filter((p) => p.kind === 'contradiction' || p.kind === 'lookalike').length, 0)
  } finally {
    brain.close()
  }
})

test('project: another project\'s fact never answers, but is pointed at', async () => {
  const brain = brainIn(A)
  try {
    brain.remember({ question: 'Which port does the API listen on?', answer: '8080.' })
    const elsewhere = await brain.recall('Which port does the API listen on?', { project: B })
    assert.equal(elsewhere.known, false)
    assert.equal(elsewhere.otherProjects[0].project, 'acme/shop')
    assert.equal(elsewhere.otherProjects[0].answer, '8080.')
    const nowhere = await brain.recall('Which port does the API listen on?', { project: 'global' })
    assert.equal(nowhere.known, false, 'without a project, project facts do not answer either')

    const here = await brain.search('API port')
    assert.equal(here.matches.length, 1)
    assert.equal((await brain.search('API port', { project: B })).matches.length, 0)
    assert.equal((await brain.search('API port', { project: B, allProjects: true })).matches[0].project, 'acme/shop')
  } finally {
    brain.close()
  }
})

test('project: facts about the user are global; scope can be chosen; a project fact overrides a global one', async () => {
  const brain = brainIn(A)
  try {
    const pref = brain.remember({ question: 'Which package manager does the user prefer?', answer: 'pnpm.' })
    assert.equal(pref.neuron.project, 'global')
    assert.equal(pref.note, undefined)
    // "I" and "my" don't make a question personal: this is about the project.
    assert.equal(brain.remember({ question: 'How do I run the tests?', answer: 'npm test.' }).neuron.project, 'acme/shop')
    const rule = brain.remember({ question: 'How long can a pull request stay open?', answer: 'Two days.', scope: 'global' })
    assert.equal(rule.neuron.project, 'global')
    for (const project of [A, B, 'global']) {
      assert.equal((await brain.recall('Which package manager does the user prefer?', { project })).answer, 'pnpm.', project)
    }

    // The same question taught for this project overrides the global answer here only.
    brain.remember({ question: 'Which package manager does the user prefer?', answer: 'npm, because the CI image has no pnpm.', scope: 'project' })
    const here = await brain.recall('Which package manager does the user prefer?')
    assert.equal(here.answer, 'npm, because the CI image has no pnpm.')
    assert.deepEqual(here.basis.overrides, [pref.id])
    assert.equal((await brain.recall('Which package manager does the user prefer?', { project: B })).answer, 'pnpm.')

    // Repeating a global fact word for word inside a project confirms it, no copy.
    const again = brain.remember({ question: 'How long can a pull request stay open?', answer: 'Two days.', scope: 'project' })
    assert.equal(again.id, rule.id)

    assert.throws(() => brain.remember({ question: 'Q?', answer: 'A.', scope: 'team' }), /scope must be/)
    const outside = brainIn(null)
    try {
      // Asked for project scope with no project known: refused, nothing stored,
      // so the fact can't answer in every project.
      assert.throws(() => outside.remember({ question: 'Which linter do we use?', answer: 'Biome.', scope: 'project' }), /needs a project/)
      assert.throws(() => outside.hint({ kind: 'tip', text: 'Run the linter before each commit.', scope: 'project' }), /needs a project/)
      assert.equal(outside.store.countNeurons(), 0)
      assert.equal(outside.hint({ action: 'list' }).hints.length, 0)
      // Without scope, or with a project given, it still works.
      assert.equal(outside.remember({ question: 'Which linter do we use?', answer: 'Biome.' }).neuron.project, 'global')
      const given = outside.remember({ question: 'Which formatter do we use?', answer: 'Prettier.', scope: 'project', project: A })
      assert.equal(given.neuron.project, 'acme/shop')
    } finally {
      outside.close()
    }

    const stats = brain.stats()
    assert.equal(stats.brain.project, 'acme/shop')
    assert.deepEqual(stats.brain.projects.map((entry) => entry.project).sort(), ['acme/shop', 'global'])
  } finally {
    brain.close()
  }
})

test('project: moving a fact to global with replaces, and restoring keeps its project', async () => {
  const brain = brainIn(A)
  try {
    const local = brain.remember({ question: 'Which timezone are the servers in?', answer: 'UTC.' })
    const moved = brain.remember({ question: 'Which timezone are the servers in?', answer: 'UTC.', scope: 'global', replaces: local.id })
    assert.equal(moved.neuron.project, 'global')
    assert.equal(moved.replaced.id, local.id)
    assert.equal((await brain.recall('Which timezone are the servers in?', { project: B })).answer, 'UTC.')

    const fact = brain.remember({ question: 'Where are the feature flags defined?', answer: 'In flags.ts.' })
    const { proposal } = brain.feedback({ id: fact.id, verdict: 'outdated' })
    brain.review({ action: 'discard', id: proposal.id })
    const restored = brain.store.getNeuron(fact.id)
    assert.equal(restored.scope, A)
  } finally {
    brain.close()
  }
})

test('project: a memory from before projects opens with every fact global', async () => {
  const dir = tempDir()
  const config = testConfig(dir)
  const old = new Brain({ config })
  old.remember({ question: 'What is the staging URL?', answer: 'https://staging.example.com' })
  old.close()
  // Undo the column, as a memory written by 0.2 has it.
  const db = new DatabaseSync(config.paths.dbPath)
  db.exec('DROP INDEX IF EXISTS idx_neurons_scope; ALTER TABLE neurons DROP COLUMN scope;')
  db.close()

  const store = new Store(config.paths.dbPath)
  assert.equal(store.allNeurons()[0].scope, '')
  store.close()
  const brain = new Brain({ config, project: A })
  try {
    assert.equal((await brain.recall('What is the staging URL?')).answer, 'https://staging.example.com')
  } finally {
    brain.close()
  }
})

test('project: the MCP tools take project and scope', async () => {
  const brain = brainIn(A)
  try {
    const handle = createMcpHandler({ brain })
    const { result } = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const schema = (name) => result.tools.find((tool) => tool.name === name).inputSchema.properties
    assert.deepEqual(schema('remember').scope.enum, ['project', 'global'])
    assert.ok(schema('recall').project && schema('search').project && schema('search').allProjects)

    const call = async (name, args) => JSON.parse((await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text)
    await call('remember', { question: 'Which queue do jobs use?', answer: 'SQS.', project: B })
    assert.equal((await call('recall', { query: 'Which queue do jobs use?', project: B })).answer, 'SQS.')
    assert.equal((await call('recall', { query: 'Which queue do jobs use?' })).known, false)
  } finally {
    brain.close()
  }
})

test('a fact about how the user wants to work is global, asked by name or tagged as a preference', () => {
  const brain = new Brain({ config: testConfig(tempDir()), project: 'github.com/acme/bi' })
  try {
    const byName = brain.remember({ question: 'How does Farith want the assistant to handle requests (scope discipline)?', answer: 'Do exactly what was asked and wait for an explicit request.', tags: ['work'] })
    const tagged = brain.remember({ question: 'Commit message language?', answer: 'English.', tags: ['preferences', 'work'] })
    const projectFact = brain.remember({ question: 'What does pytest need to run here?', answer: 'The DB container up.', tags: ['work'] })
    assert.equal(brain.store.getNeuron(byName.id).scope, '')
    assert.equal(brain.store.getNeuron(tagged.id).scope, '')
    assert.equal(brain.store.getNeuron(projectFact.id).scope, 'github.com/acme/bi')
  } finally {
    brain.close()
  }
})

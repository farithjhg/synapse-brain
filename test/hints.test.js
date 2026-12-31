import test from 'node:test'
import assert from 'node:assert/strict'
import { createMcpHandler } from '../src/mcp.js'
import { Brain } from '../src/brain.js'
import { formatHintReport } from '../src/hints.js'
import { formatPromptContext } from '../src/hooks.js'
import { gitBranch } from '../src/project.js'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir, testConfig } from './helpers.js'

let nextId = 0
const call = (handle, method, params, context) => handle({ jsonrpc: '2.0', id: ++nextId, method, params }, context)
const tool = async (handle, name, args, context) => {
  const reply = await call(handle, 'tools/call', { name, arguments: args }, context)
  if (reply.result.isError) throw new Error(reply.result.content[0].text)
  return JSON.parse(reply.result.content[0].text)
}
const start = (handle, context) => call(handle, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, context)

function withBrain(fn) {
  return async () => {
    // A memory started in a project, as an agent app starts it in a repository.
    const brain = new Brain({ config: testConfig(tempDir()), project: 'https://github.com/acme/videos.git' })
    try {
      await fn(brain, createMcpHandler({ brain }))
    } finally {
      brain.close()
    }
  }
}

test(
  'a hint never answers recall; it travels next to the facts it shares words with',
  withBrain(async (brain) => {
    brain.remember({ question: 'How is a voice cloned in the video project?', answer: 'With a local TTS model from one minute of clean audio.', scope: 'project' })
    brain.hint({ kind: 'idea', text: 'Use case: dub the courses into English with a cloned voice.' })
    brain.hint({ kind: 'idea', text: 'Use case: a weekly newsletter digest.' })

    const result = await brain.recall('How is a voice cloned in the video project?')
    assert.equal(result.source, 'memory')
    assert.match(result.answer, /TTS/)
    assert.deepEqual(result.hints.map((hint) => hint.text), ['Use case: dub the courses into English with a cloned voice.'])
    assert.match(result.hintsNote, /not facts/)

    // An idea alone never makes memory "know" something.
    const unknown = await brain.recall('Should we dub the courses into English?')
    assert.notEqual(unknown.source, 'memory')
    assert.equal(unknown.hints[0].kind, 'idea')

    assert.equal((await brain.recall('Which database does the backend use?')).hints, undefined)
  }),
)

test(
  'a hint left about a fact travels with it, at most three hints are shown',
  withBrain(async (brain) => {
    const fact = brain.remember({ question: 'Where are the voice samples kept?', answer: 'In samples/voices, one folder per person.', scope: 'project' })
    brain.hint({ kind: 'tip', text: 'Keep the signed consent for each cloned person.', about: fact.id })
    for (const n of [1, 2, 3, 4]) brain.hint({ kind: 'idea', text: `Idea ${n} about the voice samples folder.` })
    const result = await brain.recall('Where are the voice samples kept?')
    assert.equal(result.hints.length, 3)
    assert.equal(result.hints[0].kind, 'tip', 'the hint about the answering fact comes first')
    assert.throws(() => brain.hint({ kind: 'tip', text: 'x', about: 'n_missing' }), /no fact/)
  }),
)

test(
  'a new next closes the open one; the first recall of a session carries the trail',
  withBrain(async (brain, handle) => {
    const first = brain.hint({ kind: 'next', text: 'Basic flow works. Next: lip sync.' })
    const second = brain.hint({ kind: 'next', text: 'Lip sync works. Next: subtitles.' })
    assert.deepEqual(second.closed, [first.hint.id])
    assert.equal(brain.hint({ action: 'list', kind: 'next' }).hints.length, 1)

    await start(handle, { session: 's1' })
    const opening = await tool(handle, 'recall', { query: 'Which database does the backend use?' }, { session: 's1' })
    assert.deepEqual(opening.hints.map((hint) => hint.text), ['Lip sync works. Next: subtitles.'])
    const later = await tool(handle, 'recall', { query: 'Which database does the backend use?' }, { session: 's1' })
    assert.equal(later.hints, undefined, 'only the first recall of a session carries the trail')

    await start(handle, { session: 's2' })
    assert.equal((await tool(handle, 'recall', { query: 'Which database does the backend use?' }, { session: 's2' })).hints.length, 1)
  }),
)

test(
  'resolve: adopted, dropped and done hints stop travelling; list counts them',
  withBrain(async (brain, handle) => {
    const idea = (await tool(handle, 'hint', { kind: 'idea', text: 'Use case: audiobooks narrated with a cloned voice.' })).hint
    const other = (await tool(handle, 'hint', { kind: 'idea', text: 'Use case: daily clips with a cloned voice avatar.' })).hint
    const adopted = await tool(handle, 'hint', { action: 'resolve', id: idea.id, status: 'adopted', note: 'chosen first' })
    assert.equal(adopted.hint.status, 'adopted')
    assert.match(adopted.hint_next, /remember it as a fact/)
    await tool(handle, 'hint', { action: 'resolve', id: other.id, status: 'dropped' })

    assert.equal((await brain.recall('What could a cloned voice be used for?')).hints, undefined)
    const listed = await tool(handle, 'hint', { action: 'list', status: 'all' })
    assert.equal(listed.hints.length, 2)
    assert.deepEqual(listed.counts.idea, { adopted: 1, dropped: 1 })
    await assert.rejects(tool(handle, 'hint', { action: 'resolve', id: idea.id, status: 'maybe' }), /status must be/)
  }),
)

test(
  'hints refuse secrets, keep to their project, and nudge a project with facts but no ideas',
  withBrain(async (brain) => {
    assert.throws(() => brain.hint({ kind: 'tip', text: 'The API key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' }), /Not stored/)
    assert.throws(() => brain.hint({ kind: 'plan', text: 'x' }), /kind must be/)

    brain.hint({ kind: 'idea', text: 'Use case: dub the courses with a cloned voice.', project: '/work/other-project' })
    assert.equal((await brain.recall('Can the courses be dubbed with a cloned voice?')).hints, undefined, 'another project\'s hint stays there')

    const global = brain.hint({ kind: 'tip', text: 'The user reviews every cloned voice before it is published.', scope: 'global' })
    assert.equal((await brain.recall('Who reviews a cloned voice?')).hints[0].id, global.hint.id)

    for (const n of [1, 2, 3, 4, 5]) brain.remember({ question: `What is project setting number ${n}?`, answer: `Setting ${n} is on.`, scope: 'project' })
    assert.match((await brain.recall('What is project setting number 1?')).hintNudge, /no open ideas/)
    brain.hint({ kind: 'idea', text: 'Use case: a settings page.' })
    assert.equal((await brain.recall('What is project setting number 1?')).hintNudge, undefined)
  }),
)

test(
  'read-only memory lists hints but does not take or resolve them',
  async () => {
    const brain = new Brain({ config: testConfig(tempDir()) })
    try {
      const handle = createMcpHandler({ brain, readOnly: true })
      await assert.rejects(tool(handle, 'hint', { kind: 'idea', text: 'Use case: x' }), /read-only/)
      assert.deepEqual((await tool(handle, 'hint', { action: 'list' })).hints, [])
    } finally {
      brain.close()
    }
  },
)

test(
  'resolve stays in the project: another project\'s hint reads as missing, a global one can be resolved',
  withBrain(async (brain) => {
    const elsewhere = brain.hint({ kind: 'idea', text: 'Use case: another project idea.', project: '/work/other-project' })
    assert.throws(() => brain.hint({ action: 'resolve', id: elsewhere.hint.id, status: 'dropped' }), /no hint t_\w+ in this project/)
    assert.throws(() => brain.hint({ action: 'resolve', id: elsewhere.hint.id, status: 'dropped', scope: 'global' }), /in this project/, 'scope global does not widen it')
    assert.equal(brain.store.getHint(elsewhere.hint.id).status, 'open', 'left untouched')
    // From that project it resolves.
    assert.equal(brain.hint({ action: 'resolve', id: elsewhere.hint.id, status: 'dropped', project: '/work/other-project' }).hint.status, 'dropped')

    const global = brain.hint({ kind: 'tip', text: 'The user reviews every cloned voice.', scope: 'global' })
    assert.equal(brain.hint({ action: 'resolve', id: global.hint.id, status: 'done' }).hint.status, 'done')
    assert.throws(() => brain.hint({ action: 'resolve', id: 't_missing', status: 'done' }), /no hint t_missing/)
  }),
)

test(
  'a replaced next step is not a finished one, and only Synapse marks it replaced',
  withBrain(async (brain) => {
    const first = brain.hint({ kind: 'next', text: 'Basic flow works. Next: lip sync.' }).hint
    const second = brain.hint({ kind: 'next', text: 'Lip sync works. Next: subtitles.' }).hint
    assert.equal(brain.store.getHint(first.id).status, 'replaced')
    assert.throws(() => brain.hint({ action: 'resolve', id: second.id, status: 'replaced' }), /status must be one of open, adopted, dropped, done$/)
    assert.deepEqual(brain.hint({ action: 'list', status: 'replaced' }).hints.map((hint) => hint.id), [first.id])
    // It was finished after all: the agent can still say so.
    assert.equal(brain.hint({ action: 'resolve', id: first.id, status: 'done' }).hint.status, 'done')
  }),
)

test('a memory from before: next steps closed as done by a later one become replaced, finished ones stay done', () => {
  const config = testConfig(tempDir())
  const brain = new Brain({ config })
  const old = brain.hint({ kind: 'next', text: 'Next: lip sync.' }).hint
  brain.store.setHintStatus(old.id, 'done', 'a later next step replaced it', Date.now())
  const finished = brain.hint({ kind: 'next', text: 'Next: subtitles.' }).hint
  brain.store.setHintStatus(finished.id, 'done', 'subtitles work', Date.now())
  brain.store.db.exec('DROP TABLE hint_shows')
  brain.close()

  const again = new Brain({ config })
  try {
    assert.equal(again.store.getHint(old.id).status, 'replaced')
    assert.equal(again.store.getHint(finished.id).status, 'done')
    assert.equal(again.store.db.prepare('SELECT COUNT(*) AS n FROM hint_shows').get().n, 0)
  } finally {
    again.close()
  }
})

test(
  'each time a hint is shown is kept with its client and session, without the app\'s session id',
  withBrain(async (brain, handle) => {
    const hint = brain.hint({ kind: 'next', text: 'Next: lip sync.' }).hint
    const query = { query: 'Which database does the backend use?' }
    for (const session of ['secret-session-1', 'secret-session-2']) {
      await start(handle, { session })
      await tool(handle, 'recall', query, { session })
    }
    await tool(handle, 'recall', { query: 'How far is the lip sync?' }, { session: 'secret-session-2' })

    const shows = brain.store.db.prepare('SELECT * FROM hint_shows ORDER BY rowid').all()
    assert.equal(shows.length, 3)
    assert.ok(shows.every((show) => show.hint_id === hint.id && show.client.startsWith('test') && show.shown_at > 0))
    assert.notEqual(shows[0].session, shows[1].session)
    assert.equal(shows[1].session, shows[2].session)
    assert.doesNotMatch(JSON.stringify(shows), /secret-session/)
    assert.equal(brain.store.getHint(hint.id).shown, 3)
    assert.equal(brain.hintReport().next.multiSession, 1)
  }),
)

test(
  'the report splits the hints that were shown, and counts apart those nobody saw',
  withBrain(async (brain) => {
    const add = (text, kind = 'idea') => brain.hint({ kind, text }).hint.id
    const show = (id, times = 1) => {
      for (let n = 0; n < times; n += 1) brain.store.hintsShown([id], { session: `s${n}` })
    }
    const adopted = add('Use case: audiobooks.')
    const dropped = add('Use case: daily clips.')
    const open = add('Use case: a newsletter.')
    const ignored = add('Use case: a podcast.')
    const unseen = add('Use case: a settings page.')
    for (const id of [adopted, dropped, open]) show(id)
    show(ignored, 5)
    brain.hint({ action: 'resolve', id: adopted, status: 'adopted' })
    brain.hint({ action: 'resolve', id: dropped, status: 'dropped' })
    brain.hint({ action: 'resolve', id: unseen, status: 'adopted' })
    show(add('Next: lip sync.', 'next'))
    add('Next: subtitles.', 'next')

    const { idea, next, tip } = brain.hintReport()
    assert.deepEqual(idea, { left: 5, neverShown: 1, shown: 4, actedOn: 1, dropped: 1, replaced: 0, open: 2, openOften: 1, timesShown: 8, multiSession: 1 })
    assert.deepEqual([next.left, next.shown, next.actedOn, next.replaced], [2, 1, 0, 1])
    assert.equal(tip.left, 0)
    for (const row of [idea, next, tip]) assert.equal(row.actedOn + row.dropped + row.replaced + row.open, row.shown)

    const lines = formatHintReport(brain.hintReport()).split('\n')
    assert.match(lines[0], /Never shown +Shown +Acted on/)
    assert.match(lines[1], /^Ideas +5 +1 +4 +1 +1 +0 +2 +1$/)
  }),
)

// A folder that looks like a git checkout on `branch` (HEAD only, which is all Synapse reads).
function checkout(branch) {
  const root = tempDir()
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git', 'HEAD'), branch ? `ref: refs/heads/${branch}\n` : 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n')
  return root
}
const PROJECT = 'https://github.com/acme/videos.git'

test('the branch is read from HEAD: a checkout, a worktree, a detached HEAD, no git', () => {
  assert.equal(gitBranch(checkout('main')), 'main')
  assert.equal(gitBranch(checkout('feature/voice')), 'feature/voice')
  assert.equal(gitBranch(checkout(null)), '')
  assert.equal(gitBranch(tempDir()), '')
  assert.equal(gitBranch(null), '')
  // A worktree: .git is a file naming its own git dir, with its own HEAD.
  const main = checkout('main')
  const gitDir = join(main, '.git', 'worktrees', 'wt')
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/feat-b\n')
  const worktree = tempDir()
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`)
  assert.equal(gitBranch(worktree), 'feat-b')
})

test('parallel worktrees: a next step replaces only the open one on its own branch', async () => {
  const config = testConfig(tempDir())
  const open = (root) => new Brain({ config, project: PROJECT, projectRoot: root })
  const a = open(checkout('feat-a'))
  const b = open(checkout('feat-b'))
  try {
    const left = a.hint({ kind: 'next', text: 'Item 1 done. Next: add the subtitles export.' })
    const other = b.hint({ kind: 'next', text: 'Refactor started. Next: move the encoder into its own module.' })
    assert.equal(other.closed, undefined, "B's step does not close A's")
    assert.equal(a.store.getHint(left.hint.id).status, 'open')

    // A session back on feat-a starts from A's step, with no branch named: it is this branch.
    const c = open(checkout('feat-a'))
    const first = await c.recall('What was I working on?', { trail: true })
    assert.equal(first.hints[0].id, left.hint.id)
    assert.equal(first.hints[0].branch, undefined)
    c.close()

    // A later step on feat-a replaces A's, and leaves B's open.
    const again = a.hint({ kind: 'next', text: 'Subtitles export done. Next: test it on a long video.' })
    assert.deepEqual(again.closed, [left.hint.id])
    assert.equal(a.store.getHint(other.hint.id).status, 'open')

    // A branch with no step of its own still gets the latest one, named with its branch.
    const main = open(checkout('main'))
    const trail = await main.recall('What was I working on?', { trail: true })
    assert.equal(trail.hints[0].id, again.hint.id)
    assert.equal(trail.hints[0].branch, 'feat-a')
    main.close()
  } finally {
    a.close()
    b.close()
  }
})

test('a next step left with no branch (by an older version, or outside git) is replaced by any', () => {
  const config = testConfig(tempDir())
  const old = new Brain({ config, project: PROJECT })
  const now = new Brain({ config, project: PROJECT, projectRoot: checkout('main') })
  try {
    const legacy = old.hint({ kind: 'next', text: 'Next: add the subtitles export.' })
    assert.equal(old.store.getHint(legacy.hint.id).branch, '')
    const later = now.hint({ kind: 'next', text: 'Subtitles export done. Next: test it.' })
    assert.deepEqual(later.closed, [legacy.hint.id])
  } finally {
    old.close()
    now.close()
  }
})

test('the prompt hook names the branch of a next step left on another one', () => {
  const text = formatPromptContext({ hints: [{ id: 't_1', kind: 'next', text: 'Next: test it.', left: '2 days ago', branch: 'feat-a' }] })
  assert.match(text, /\(t_1, 2 days ago, on branch feat-a\): Next: test it\./)
})

test(
  'a hint that fits again and again in one session is shown twice there, then left out',
  withBrain(async (brain) => {
    brain.hint({ kind: 'tip', text: 'Export subtitles as SRT; the player ignores VTT styling.' })
    const ask = (session) => brain.recall('How are the subtitles exported?', { session })
    assert.equal((await ask('s1')).hints?.length, 1)
    assert.equal((await ask('s1')).hints?.length, 1)
    assert.equal((await ask('s1')).hints, undefined, 'the third time in s1 it is left out')
    assert.equal((await ask('s2')).hints?.length, 1, 'another session still sees it')
    // With no session (a client that sends none), nothing is left out.
    for (let i = 0; i < 3; i += 1) assert.equal((await ask('')).hints?.length, 1)
  }),
)

test('the hints report ends with where to read the open ones', () => {
  const empty = { left: 0, neverShown: 0, shown: 0, actedOn: 0, dropped: 0, replaced: 0, open: 0, openOften: 0 }
  assert.match(formatHintReport({ idea: empty, tip: empty, next: empty }), /memory map: npx synapse-brain open\n$/)
})

test(
  'leaving and resolving a hint both tell the memory map, so its hints panel updates live',
  withBrain(async (brain) => {
    const seen = []
    brain.events.on('event', (event) => seen.push(event))
    const left = brain.hint({ kind: 'next', text: 'Next: add the subtitles export.' })
    brain.hint({ action: 'resolve', id: left.hint.id, status: 'done' })
    assert.deepEqual(seen.filter((event) => event.type === 'hint').map((event) => event.status ?? 'open'), ['open', 'done'])
  }),
)

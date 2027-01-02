import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Brain } from '../src/brain.js'
import { changedSince, formatPromptContext, parseInput, promptHook, shellChangesFiles, stopHook, transcriptToolCalls, workspaceFingerprint, workspaceSnapshot } from '../src/hooks.js'
import { tempDir, testConfig } from './helpers.js'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js')
const PROJECT = 'https://github.com/acme/videos.git'

function seeded(dir) {
  const config = testConfig(dir)
  const brain = new Brain({ config, project: PROJECT })
  brain.remember({ question: 'How is a voice cloned in the video project?', answer: 'With a local TTS model from one minute of clean audio.', scope: 'project' })
  brain.hint({ kind: 'next', text: 'Basic flow works end to end. Next: lip sync for the avatar.' })
  brain.hint({ kind: 'idea', text: 'Use case: dub the courses into English with a cloned voice.' })
  brain.close()
  return () => new Brain({ config: testConfig(dir), project: PROJECT })
}

const line = (entry) => JSON.stringify(entry)
const toolUse = (name, input = {}) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })

test('prompt hook: the first message gets the next step; later ones only what fits; short ones nothing', async () => {
  const dir = tempDir()
  const openBrain = seeded(dir)
  const stateDir = join(dir, 'hooks')

  const first = await promptHook({ prompt: 'Which database does the backend use?', session_id: 's1' }, { openBrain, stateDir })
  assert.match(first, /Next step the last session left \(t_\w+, today\): Basic flow works/)
  assert.match(first, /hints are suggestions, not facts/)

  const later = await promptHook({ prompt: 'Which database does the backend use?', session_id: 's1' }, { openBrain, stateDir })
  assert.equal(later, '', 'nothing fits: nothing printed')

  const fits = await promptHook({ prompt: 'How is a voice cloned in the video project?', session_id: 's1' }, { openBrain, stateDir })
  assert.match(fits, /Fact n_\w+ \(taught today\): How is a voice cloned/)
  assert.match(fits, /Idea, not decided .*dub the courses/)
  assert.match(fits, /wrong or outdated, call mcp__synapse__feedback/)

  assert.equal(await promptHook({ prompt: 'ok thanks', session_id: 's1' }, { openBrain, stateDir }), '')
  assert.match(await promptHook({ prompt: 'ok', session_id: 's2' }, { openBrain, stateDir }), /Next step/, 'a new session opens with the trail even on a short message')

  // Hook recalls are logged apart from the agent's.
  const brain = openBrain()
  assert.ok(brain.stats().activity.byClient['claude-code hook'].recalls >= 3)
  const shows = brain.store.db.prepare('SELECT DISTINCT session, client FROM hint_shows').all()
  assert.equal(shows.length, 2, 'one session id per Claude Code session')
  assert.ok(shows.every((show) => /^[0-9a-f]{16}$/.test(show.session) && show.client === 'claude-code hook'), 'hashed, not the id itself')
  brain.close()
})

test('formatPromptContext prints nothing when memory has nothing', () => {
  assert.equal(formatPromptContext({ source: 'none', matches: [] }), '')
  assert.equal(formatPromptContext(null), '')
})

test('stop hook: asks once for a next step after files changed with no hint since', () => {
  const dir = tempDir()
  const stateDir = join(dir, 'hooks')
  const transcript = (...lines) => () => lines.join('\n')
  const run = (lines, extra = {}, now = Date.now()) => stopHook({ session_id: 'abc', transcript_path: '/t.jsonl', ...extra }, { stateDir, readTranscript: transcript(...lines), now })

  assert.equal(run([toolUse('Read', { file_path: 'a' }), toolUse('Bash', { command: 'ls' })]), null, 'no work, no ask')
  const asked = run([toolUse('Edit', { file_path: 'a' })])
  assert.equal(asked.decision, 'block')
  assert.match(asked.reason, /kind next/)
  assert.match(asked.reason, /user's language/)
  // Left to do in the project, not only in the user's message; an uncommitted edit alone is not a next step.
  assert.match(asked.reason, /left in the project, beyond what the user asked for/)
  assert.match(asked.reason, /isn't committed yet is not one by itself/)
  assert.equal(run([toolUse('Edit', { file_path: 'a' })], { stop_hook_active: true }), null, 'never twice in a row')
  assert.equal(run([toolUse('Write', { file_path: 'b' })]), null, 'at most once per 30 minutes in a session')
  assert.equal(run([toolUse('Write', { file_path: 'b' })], {}, Date.now() + 31 * 60_000).decision, 'block')

  const fresh = (lines) => stopHook({ session_id: `s${Math.random()}`, transcript_path: '/t' }, { stateDir, readTranscript: transcript(...lines) })
  assert.equal(fresh([toolUse('Edit'), toolUse('mcp__synapse__hint', { kind: 'next', text: 'x' })]), null, 'a hint after the work: nothing to ask')
  assert.equal(fresh([toolUse('mcp__synapse__hint', { kind: 'next', text: 'x' }), toolUse('Edit')]).decision, 'block', 'work after the last hint')
  assert.equal(fresh([toolUse('Edit'), toolUse('mcp__synapse__hint', { action: 'list' })]).decision, 'block', 'listing is not leaving one')
  // Seen in a real session: it resolved the old next step and left an idea, but no new next step.
  assert.equal(fresh([toolUse('Edit'), toolUse('mcp__synapse__hint', { action: 'resolve', id: 't_1', status: 'done' }), toolUse('mcp__synapse__hint', { kind: 'idea', text: 'x' })]).decision, 'block', 'an idea or a tip is not where to start')
  assert.equal(fresh([toolUse('Edit'), toolUse('mcp__synapse__hint', { kind: 'tip', text: 'x' }), toolUse('mcp__synapse__hint', { kind: 'next', text: 'x' })]), null, 'a next step with a tip')
  assert.equal(fresh([toolUse('Bash', { command: 'git commit -m x' })]).decision, 'block', 'a commit is work')
  assert.equal(fresh([toolUse('Bash', { command: "sed -i 's/a/b/' src/app.js" })]).decision, 'block', 'a file changed through the shell is work')
  assert.equal(fresh([toolUse('Bash', { command: 'npm test 2>&1 | tail -5' })]), null, 'running tests is not')
  // Claude Code records the session's tools: a session where Synapse failed to
  // start, or isn't set up, can't leave a hint, so its stop is not held.
  const delta = (fields) => line({ type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: [], removedNames: [], ...fields } })
  const withHint = delta({ addedNames: ['Monitor', 'mcp__synapse__hint', 'mcp__synapse__recall'] })
  assert.equal(fresh([withHint, toolUse('Write', { file_path: 'a' })]).decision, 'block', 'Synapse connected')
  assert.equal(fresh([delta({ addedNames: ['Monitor'], failedMcpServers: [{ name: 'synapse', errorCode: 'ENOENT' }] }), toolUse('Write', { file_path: 'a' })]), null, 'Synapse failed to start')
  assert.equal(fresh([delta({ addedNames: ['Monitor'] }), toolUse('Write', { file_path: 'a' })]), null, 'no Synapse in this session')
  assert.equal(fresh([withHint, delta({ removedNames: ['mcp__synapse__hint'] }), toolUse('Write', { file_path: 'a' })]), null, 'Synapse went away')
  assert.equal(fresh([withHint, delta({ removedNames: ['mcp__synapse__hint'] }), delta({ readdedNames: ['mcp__synapse__hint'] }), toolUse('Write', { file_path: 'a' })]).decision, 'block', 'and came back')
  assert.match(fresh([withHint, toolUse('Write', { file_path: 'a' })]).reason, /without a word about it to the user/)
  assert.equal(stopHook({ session_id: 'x' }, { stateDir }), null, 'no transcript')
  assert.equal(stopHook({ session_id: 'x', transcript_path: '/missing' }, { stateDir }), null, 'unreadable transcript')
})

test('transcriptToolCalls and parseInput skip what they cannot read', () => {
  assert.deepEqual(transcriptToolCalls(['not json "tool_use"', toolUse('Edit', { a: 1 }), line({ type: 'user', message: { content: [{ type: 'tool_use', name: 'X' }] } })].join('\n')), [{ name: 'Edit', input: { a: 1 } }])
  assert.deepEqual(parseInput('nope'), {})
  assert.deepEqual(parseInput('{"a":1}'), { a: 1 })
})

test('synapse hook prompt and stop, as Claude Code runs them: stdin in, context or JSON out, never an error', () => {
  const dir = tempDir()
  seeded(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ http: { host: '127.0.0.1', port: 0 } }))
  const env = { ...process.env, BRAIN_CONFIG: join(dir, 'config.json'), BRAIN_DATA_DIR: dir, SYNAPSE_HOME: join(dir, 'home'), SYNAPSE_PROJECT: PROJECT, ANTHROPIC_API_KEY: '' }
  const run = (kind, input) => execFileSync(process.execPath, [CLI, 'hook', kind], { env, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })

  assert.match(run('prompt', { prompt: 'What should I do next?', session_id: 'cli1', cwd: dir }), /Next step the last session left/)
  assert.equal(run('prompt', 'garbage'), '', 'bad input: silent, exit 0')

  const transcript = join(dir, 't.jsonl')
  mkdirSync(dir, { recursive: true })
  writeFileSync(transcript, toolUse('Write', { file_path: 'x' }))
  assert.equal(JSON.parse(run('stop', { session_id: 'cli1', transcript_path: transcript })).decision, 'block')
  assert.equal(run('stop', { session_id: 'cli1', transcript_path: transcript, stop_hook_active: true }), '')
})

test('doctor: Claude Code hooks missing, old, broken or fine', async () => {
  const { checkClaudeHooks } = await import('../src/doctor.js')
  const { setupClaudeHook } = await import('../src/init.js')
  const dir = tempDir()
  const file = join(dir, 'settings.json')
  const ok = async () => ({ code: 0, error: '' })

  assert.match((await checkClaudeHooks(file, { runHook: ok })).detail, /no hooks/)
  writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: "echo 'Synapse memory: old'" }] }] } }))
  const old = await checkClaudeHooks(file, { runHook: ok })
  assert.equal(old.status, 'fail')
  assert.match(old.detail, /missing: recall with each message, next step before stopping/)

  setupClaudeHook({ file, server: { command: process.execPath, args: [CLI, 'mcp'] } })
  assert.equal((await checkClaudeHooks(file, { runHook: ok })).status, 'ok')
  // 0.4.1's reminder: it has hints, but nothing on what to do when the tools don't load.
  const before = readFileSync(file, 'utf8')
  const older = JSON.parse(before)
  older.hooks.UserPromptSubmit[0].hooks[0].command = older.hooks.UserPromptSubmit[0].hooks[0].command.replace(/ If no synapse tool is available.*'$/, " If the synapse tools are missing, tell the user that Synapse memory is not running and to run npx synapse-brain doctor.'")
  writeFileSync(file, JSON.stringify(older))
  const outdated = await checkClaudeHooks(file, { runHook: ok })
  assert.equal(outdated.status, 'fail')
  assert.match(outdated.detail, /from an older version: the reminder doesn't say what to do when the Synapse tools don't load/)
  // 0.4.2's reminder: the fallback, but nothing on one fact per remember.
  const v042 = JSON.parse(before)
  v042.hooks.UserPromptSubmit[0].hooks[0].command = v042.hooks.UserPromptSubmit[0].hooks[0].command.replace(', one fact per call.', '.')
  writeFileSync(file, JSON.stringify(v042))
  const before043 = await checkClaudeHooks(file, { runHook: ok })
  assert.equal(before043.status, 'fail')
  assert.match(before043.detail, /from an older version: the reminder doesn't ask for one fact per remember/)
  writeFileSync(file, before)
  // The run itself is faked, so this holds on Windows too, where doctor runs no sh.
  const broken = await checkClaudeHooks(file, { platform: 'linux', runHook: async () => ({ code: 127, error: 'sh: node: not found' }) })
  assert.match(broken.detail, /doesn't start: sh: node: not found/)
  // The copy the hooks run directly went with the npm cache.
  const copy = '/home/ana/.npm/_npx/abc/node_modules/synapse-brain/src/cli.js'
  const cached = JSON.parse(readFileSync(file, 'utf8'))
  cached.hooks.UserPromptSubmit.at(-1).hooks[0].command = `[ -f ${copy} ] && node ${copy} hook prompt || npx --prefer-offline -y synapse-brain hook prompt`
  writeFileSync(file, JSON.stringify(cached))
  const gone = await checkClaudeHooks(file, { platform: 'linux', runHook: ok, exists: () => false })
  assert.equal(gone.status, 'fail')
  assert.match(gone.detail, /copy of Synapse is gone .*fall back to npx/)
  assert.equal((await checkClaudeHooks(file, { platform: 'linux', runHook: ok, exists: () => true })).status, 'ok')
  setupClaudeHook({ file, server: { command: process.execPath, args: [CLI, 'mcp'] } })
  // For real: the command init wrote starts and exits 0.
  if (process.platform !== 'win32') assert.equal((await checkClaudeHooks(file)).status, 'ok')
})

test('shellChangesFiles: in-place edits, redirects, file commands and git writes count; reads, tests and builds do not', () => {
  for (const command of [
    "sed -i 's/a/b/' src/x.js",
    'sed -i.bak -e s/a/b/ x',
    'perl -pi -e s/a/b/ x',
    'echo hi > notes.md',
    'cat >> CHANGELOG.md <<EOF',
    'printf x | tee out.txt',
    'mkdir -p scripts',
    'rm -f a.txt',
    'cd src && touch y.js',
    'git mv a b',
    'git apply fix.patch',
    'git checkout -- src/a.js',
    'git stash pop',
    'npm install lodash',
    'apply_patch <<EOF',
    `python3 -c 'from pathlib import Path; Path("a.txt").write_text("x")'`,
    "python3 - <<'EOF'\nopen(p, 'w').write(s)\nEOF",
    `python -c 'import os; os.remove("a")'`,
    `node -e "require('fs').writeFileSync('a', 'x')"`,
    `node -e "fs.rmSync('dist', { recursive: true })"`,
  ]) assert.ok(shellChangesFiles(command), command)
  for (const command of [
    'ls -la',
    'cat src/a.js',
    'grep -rn foo src',
    'sed -n 1,20p src/a.js',
    'node --test 2>&1 | tail',
    'npm test > /dev/null',
    'node -e "x => y"',
    'git log --oneline',
    'git diff HEAD~1',
    'git checkout main',
    'npm run build 2>&1',
    'find . -name "*.js"',
    `python3 -c 'print(open("a.txt").read())'`,
    `node -e "console.log(require('fs').readFileSync('a', 'utf8'))"`,
    `node -e "if (confirm(1)) go()"`,
    'python3 -m pytest',
  ]) assert.ok(!shellChangesFiles(command), command)
})

test('workspaceFingerprint: changes with any write to a tracked or new file, not with ignored ones', (t) => {
  const repo = tempDir()
  const gitIn = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
  try {
    gitIn('init', '-q')
  } catch {
    t.skip('git is not installed')
    return
  }
  gitIn('config', 'user.email', 't@example.com')
  gitIn('config', 'user.name', 't')
  writeFileSync(join(repo, '.gitignore'), 'dist/\n')
  writeFileSync(join(repo, 'a.txt'), 'one')
  gitIn('add', '.')
  gitIn('commit', '-q', '-m', 'first')
  const clean = workspaceFingerprint(repo)
  assert.match(clean, /^[0-9a-f]{40}$/)
  assert.equal(workspaceFingerprint(join(repo)), clean, 'stable while nothing changes')

  mkdirSync(join(repo, 'dist'))
  writeFileSync(join(repo, 'dist', 'bundle.js'), 'x')
  assert.equal(workspaceFingerprint(repo), clean, 'an ignored build output is not work')

  writeFileSync(join(repo, 'a.txt'), 'two')
  const edited = workspaceFingerprint(repo)
  assert.notEqual(edited, clean)
  // A file that was already changed, changed again: its time moves.
  writeFileSync(join(repo, 'a.txt'), 'three')
  utimesSync(join(repo, 'a.txt'), new Date(), new Date(Date.now() + 5000))
  assert.notEqual(workspaceFingerprint(repo), edited)

  const before = workspaceFingerprint(repo)
  const snapBefore = workspaceSnapshot(repo)
  writeFileSync(join(repo, 'new.txt'), 'n')
  assert.notEqual(workspaceFingerprint(repo), before, 'a new file')
  assert.deepEqual(changedSince(snapBefore, workspaceSnapshot(repo)), ['new.txt'])
  gitIn('add', '.')
  gitIn('commit', '-q', '-m', 'second')
  rmSync(join(repo, 'new.txt'))
  assert.notEqual(workspaceFingerprint(repo), before)

  gitIn('add', '.')
  gitIn('mv', 'a.txt', 'renamed.txt')
  // Staged: new.txt deleted, a.txt renamed. The rename's source path is not read as a file of its own.
  assert.deepEqual(Object.keys(workspaceSnapshot(repo).files).sort(), ['new.txt', 'renamed.txt'])

  assert.equal(workspaceFingerprint(tempDir()), null, 'outside git: no fingerprint')
})

test('stop hook: a change on disk during the turn counts, whoever made it; a hint in the turn settles it', async () => {
  const dir = tempDir()
  const stateDir = join(dir, 'hooks')
  const openBrain = seeded(dir)
  const prompt = line({ type: 'user', message: { role: 'user', content: 'Write the export script' } })
  const result = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } })
  // A Python one-liner the text heuristic could not tell from a read.
  const script = toolUse('Bash', { command: 'python3 tools/gen.py --out scripts/' })
  const A = { head: 'h1', files: {} }
  const B = { head: 'h1', files: { 'notas/generado.txt': '??:3:1' } }
  const C = { head: 'h2', files: {} }
  let disk = A
  const snapshot = () => disk
  const turn = async (id) => promptHook({ prompt: 'Write the export script for the project', session_id: id, cwd: dir }, { openBrain, stateDir, snapshot })
  const stop = (id, lines) => stopHook({ session_id: id, transcript_path: '/t', cwd: dir }, { stateDir, readTranscript: () => lines.join('\n'), snapshot })

  await turn('d1')
  assert.equal(stop('d1', [prompt, script, result]), null, 'nothing changed on disk')
  disk = B
  const held = stop('d1', [prompt, script, result])
  assert.equal(held.decision, 'block', 'the tree changed during the turn')
  assert.match(held.reason, /on disk this turn: notas\/generado\.txt/, 'it names what changed, so the agent believes it')

  disk = A
  await turn('d2')
  disk = B
  assert.equal(stop('d2', [prompt, script, result, toolUse('mcp__synapse__hint', { kind: 'next', text: 'x' })]), null, 'a hint left in this turn')
  // A hint from an earlier turn does not cover this turn's changes.
  disk = A
  await turn('d3')
  disk = C
  assert.match(stop('d3', [toolUse('mcp__synapse__hint', { kind: 'next', text: 'x' }), prompt, script, result]).reason, /a new commit/)
  // No fingerprint (outside git): only the transcript counts.
  await promptHook({ prompt: 'Write the export script for the project', session_id: 'd4', cwd: dir }, { openBrain, stateDir, snapshot: () => null })
  assert.equal(stopHook({ session_id: 'd4', transcript_path: '/t', cwd: dir }, { stateDir, readTranscript: () => [prompt, script].join('\n'), snapshot: () => B }), null)
})

test('stop hook: names the open next step the session was shown, so it is not written again', async () => {
  const dir = tempDir()
  const stateDir = join(dir, 'hooks')
  const brain = new Brain({ config: testConfig(dir), project: PROJECT })
  const openBrain = () => ({ recall: (...args) => brain.recall(...args), close: () => {} })
  const step = brain.hint({ kind: 'next', text: 'Item 1 is done. Next: add scripts/bye.sh.' }).hint
  const edit = toolUse('Edit', { file_path: 'docs/notes.md' })
  const stop = async (id, ...lines) => {
    await promptHook({ prompt: 'Fix the typo in docs/notes.md', session_id: id, cwd: dir }, { openBrain, stateDir, snapshot: () => null })
    return stopHook({ session_id: id, transcript_path: '/t', cwd: dir }, { stateDir, readTranscript: () => lines.join('\n'), snapshot: () => null }).reason
  }
  const asked = await stop('n1', edit)
  assert.ok(asked.includes(step.id) && asked.includes('add scripts/bye.sh'), 'names the step and its text')
  assert.match(asked, /leave it as it is/)
  const resolved = await stop('n2', toolUse('mcp__synapse__hint', { action: 'resolve', id: step.id, status: 'done' }), edit)
  assert.doesNotMatch(resolved, /already open/, 'the session finished it: what comes next is new')
  const replaced = await stop('n3', toolUse('mcp__synapse__hint', { kind: 'next', text: 'Next: something else' }), edit)
  assert.doesNotMatch(replaced, /already open/, 'the session already replaced it')
  brain.hint({ action: 'resolve', id: step.id, status: 'dropped' })
  assert.doesNotMatch(await stop('n4', edit), /already open/, 'nothing open to name')
  brain.close()
})

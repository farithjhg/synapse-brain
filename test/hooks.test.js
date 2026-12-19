import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Brain } from '../src/brain.js'
import { formatPromptContext, parseInput, promptHook, shellChangesFiles, stopHook, transcriptToolCalls } from '../src/hooks.js'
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
  assert.match(fits, /mcp__synapse__feedback on a fact you use/)

  assert.equal(await promptHook({ prompt: 'ok thanks', session_id: 's1' }, { openBrain, stateDir }), '')
  assert.match(await promptHook({ prompt: 'ok', session_id: 's2' }, { openBrain, stateDir }), /Next step/, 'a new session opens with the trail even on a short message')

  // Hook recalls are logged apart from the agent's.
  const brain = openBrain()
  assert.ok(brain.stats().activity.byClient['claude-code hook'].recalls >= 3)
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
  assert.equal(run([toolUse('Edit', { file_path: 'a' })], { stop_hook_active: true }), null, 'never twice in a row')
  assert.equal(run([toolUse('Write', { file_path: 'b' })]), null, 'at most once per 30 minutes in a session')
  assert.equal(run([toolUse('Write', { file_path: 'b' })], {}, Date.now() + 31 * 60_000).decision, 'block')

  const fresh = (lines) => stopHook({ session_id: `s${Math.random()}`, transcript_path: '/t' }, { stateDir, readTranscript: transcript(...lines) })
  assert.equal(fresh([toolUse('Edit'), toolUse('mcp__synapse__hint', { kind: 'next', text: 'x' })]), null, 'a hint after the work: nothing to ask')
  assert.equal(fresh([toolUse('mcp__synapse__hint', { kind: 'next', text: 'x' }), toolUse('Edit')]).decision, 'block', 'work after the last hint')
  assert.equal(fresh([toolUse('Edit'), toolUse('mcp__synapse__hint', { action: 'list' })]).decision, 'block', 'listing is not leaving one')
  assert.equal(fresh([toolUse('Bash', { command: 'git commit -m x' })]).decision, 'block', 'a commit is work')
  assert.equal(fresh([toolUse('Bash', { command: "sed -i 's/a/b/' src/app.js" })]).decision, 'block', 'a file changed through the shell is work')
  assert.equal(fresh([toolUse('Bash', { command: 'npm test 2>&1 | tail -5' })]), null, 'running tests is not')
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
  // The run itself is faked, so this holds on Windows too, where doctor runs no sh.
  const broken = await checkClaudeHooks(file, { platform: 'linux', runHook: async () => ({ code: 127, error: 'sh: node: not found' }) })
  assert.match(broken.detail, /doesn't start: sh: node: not found/)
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
  ]) assert.ok(!shellChangesFiles(command), command)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { runInit, serverCommand, formatInit, hookCliPath, hookCommand, hookReminder, hookRunCommand } from '../src/init.js'
import { execFileSync } from 'node:child_process'
import { loadDemo, DEMO_FACTS } from '../src/demo.js'
import { tempDir, testBrain } from './helpers.js'

const server = { command: 'node', args: ['/opt/synapse/src/cli.js', 'mcp'] }
const noClaude = () => {
  throw new Error('not installed')
}

function fakeHome() {
  const home = tempDir()
  mkdirSync(join(home, '.cursor'), { recursive: true })
  return home
}

test('init: adds Synapse to detected apps and keeps their other servers', () => {
  const home = fakeHome()
  const cursorFile = join(home, '.cursor', 'mcp.json')
  writeFileSync(cursorFile, JSON.stringify({ mcpServers: { other: { command: 'x', args: [] } }, theme: 'dark' }))

  const outcome = runInit({ home, platform: 'linux', env: {}, run: noClaude, server })
  const byId = Object.fromEntries(outcome.results.map((result) => [result.id, result.status]))
  assert.equal(byId.cursor, 'added')
  assert.equal(byId['claude-code'], 'not-found')
  assert.equal(byId.windsurf, 'not-found')

  const file = JSON.parse(readFileSync(cursorFile, 'utf8'))
  assert.deepEqual(file.mcpServers.synapse, server)
  assert.deepEqual(file.mcpServers.other, { command: 'x', args: [] })
  assert.equal(file.theme, 'dark')
  assert.ok(existsSync(`${cursorFile}.bak`))

  const again = runInit({ home, platform: 'linux', env: {}, run: noClaude, server })
  assert.equal(again.results.find((result) => result.id === 'cursor').status, 'unchanged')
  assert.match(formatInit(outcome), /Cursor\s+added/)
})

test('init: an entry pointing elsewhere is kept unless --force, invalid JSON is never touched', () => {
  const home = fakeHome()
  const cursorFile = join(home, '.cursor', 'mcp.json')
  writeFileSync(cursorFile, JSON.stringify({ mcpServers: { synapse: { command: 'old', args: [] } } }))
  const kept = runInit({ home, platform: 'linux', env: {}, run: noClaude, server, only: ['cursor'] })
  assert.equal(kept.results[0].status, 'skipped')
  assert.equal(JSON.parse(readFileSync(cursorFile, 'utf8')).mcpServers.synapse.command, 'old')

  const forced = runInit({ home, platform: 'linux', env: {}, run: noClaude, server, only: ['cursor'], force: true })
  assert.equal(forced.results[0].status, 'replaced')

  writeFileSync(cursorFile, '{ broken')
  const broken = runInit({ home, platform: 'linux', env: {}, run: noClaude, server, only: ['cursor'] })
  assert.equal(broken.results[0].status, 'error')
  assert.equal(readFileSync(cursorFile, 'utf8'), '{ broken')
})

test('init: dry run writes nothing; Claude Code is set up through its own CLI', () => {
  const home = fakeHome()
  const calls = []
  const run = (bin, args) => {
    calls.push([bin, ...args].join(' '))
    return 'ok'
  }
  const dry = runInit({ home, platform: 'linux', env: {}, run, server, dryRun: true, all: true })
  assert.ok(dry.results.every((result) => result.status === 'would-add'))
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), false)
  assert.ok(!calls.some((call) => call.includes('mcp add')))

  const real = runInit({ home, platform: 'linux', env: {}, run, server, only: ['claude-code'] })
  assert.equal(real.results[0].status, 'added')
  assert.ok(calls.includes('claude mcp add --scope user synapse -- node /opt/synapse/src/cli.js mcp'))
})

test('init: an npx install registers itself through npx, a checkout through node', () => {
  assert.deepEqual(serverCommand({ root: `${sep}home${sep}.npm${sep}_npx${sep}abc${sep}node_modules${sep}synapse-brain` }).args, ['-y', 'synapse-brain', 'mcp'])
  const local = serverCommand({ root: `${sep}work${sep}synapse`, execPath: 'node' })
  assert.equal(local.command, 'node')
  assert.equal(local.args.at(-1), 'mcp')
})

test('demo: loads the demo memory, links it, and admits what it does not know', async () => {
  const { brain } = testBrain(tempDir(), { llm: { enabled: false } })
  try {
    const loaded = await loadDemo(brain)
    assert.equal(loaded.facts, DEMO_FACTS.length)
    assert.ok(brain.store.countSynapses() > 0, 'consolidation linked related facts')
    const asked = Object.fromEntries(loaded.asked.map((entry) => [entry.query, entry.source]))
    assert.equal(asked['how do we deploy to production'], 'memory')
    assert.notEqual(asked['what is the office wifi password'], 'memory')
  } finally {
    brain.close()
  }
})

test('config: an explicit SYNAPSE_HOME wins over a checkout that has its own data', async () => {
  const { loadConfig } = await import('../src/config.js')
  const home = tempDir()
  const saved = { SYNAPSE_HOME: process.env.SYNAPSE_HOME, BRAIN_CONFIG: process.env.BRAIN_CONFIG, BRAIN_DATA_DIR: process.env.BRAIN_DATA_DIR }
  process.env.SYNAPSE_HOME = home
  delete process.env.BRAIN_CONFIG
  delete process.env.BRAIN_DATA_DIR
  try {
    const config = loadConfig()
    assert.equal(config.paths.dataDir, join(home, 'data'))
    assert.equal(config.configPath, join(home, 'config.json'))
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('init: finds Claude Code in ~/.local/bin when it is not on PATH', () => {
  const home = tempDir()
  const calls = []
  const run = (bin, args) => {
    calls.push([bin, ...args])
    if (bin === 'claude') throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })
    return 'ok'
  }
  const { results } = runInit({ home, only: ['claude-code'], run, server: { command: 'node', args: ['cli.js', 'mcp'] } })
  assert.equal(results[0].status, 'added')
  const localBin = join(home, '.local', 'bin', 'claude')
  assert.deepEqual(calls.at(-1), [localBin, 'mcp', 'add', '--scope', 'user', 'synapse', '--', 'node', 'cli.js', 'mcp'])
})

test('init: adds the memory note to Claude Code\'s CLAUDE.md, keeping the rest of the file', () => {
  const home = tempDir()
  const file = join(home, '.claude', 'CLAUDE.md')
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(file, '# My rules\n\nUse tabs.')
  const run = () => 'ok'

  const first = runInit({ home, only: ['claude-code'], run, server })
  assert.deepEqual(first.results.map((result) => [result.id, result.status]), [['claude-code', 'added'], ['claude-md', 'added'], ['claude-hook', 'added']])
  const text = readFileSync(file, 'utf8')
  assert.ok(text.startsWith('# My rules\n\nUse tabs.\n\n<!-- synapse:start -->'), 'the user\'s rules stay first and untouched')
  assert.match(text, /mcp__synapse__recall/)
  assert.equal(readFileSync(`${file}.bak`, 'utf8'), '# My rules\n\nUse tabs.')

  const again = runInit({ home, only: ['claude-code'], run, server })
  assert.equal(again.results[1].status, 'unchanged')
  assert.equal(readFileSync(file, 'utf8'), text, 'running init twice adds nothing')

  // An older note is refreshed in place; text after it survives.
  writeFileSync(file, text.replace('Before starting a task', 'Old wording') + '\nMore rules.\n')
  const refreshed = runInit({ home, only: ['claude-code'], run, server })
  assert.equal(refreshed.results[1].status, 'replaced')
  const after = readFileSync(file, 'utf8')
  assert.equal(after.match(/synapse:start/g).length, 1)
  assert.match(after, /Before starting a task/)
  assert.match(after, /More rules\.\n$/)
})

test('init: the CLAUDE.md note is skipped with --no-claude-md, on dry runs and without Claude Code', () => {
  const home = tempDir()
  const file = join(home, '.claude', 'CLAUDE.md')
  const run = () => 'ok'

  const optOut = runInit({ home, only: ['claude-code'], run, server, claudeMd: false, hook: false })
  assert.equal(optOut.results.length, 1)
  assert.equal(existsSync(file), false)

  const dry = runInit({ home, only: ['claude-code'], run, server, dryRun: true })
  assert.equal(dry.results[1].status, 'would-add')
  assert.equal(existsSync(file), false)

  const missing = runInit({ home: fakeHome(), platform: 'linux', env: {}, run: noClaude, server })
  assert.ok(!missing.results.some((result) => result.id === 'claude-md'))

  const fresh = runInit({ home, only: ['claude-code'], run, server })
  assert.equal(fresh.results[1].status, 'added')
  assert.ok(readFileSync(file, 'utf8').startsWith('<!-- synapse:start -->'), 'a new file holds only the note')
  assert.match(formatInit(fresh), /CLAUDE\.md\s+added/)
})

test('init: Copilot (found through VS Code) and Kiro get Synapse and a memory note', () => {
  const home = tempDir()
  mkdirSync(join(home, '.config', 'Code'), { recursive: true })
  mkdirSync(join(home, '.kiro'), { recursive: true })
  const kiroSteering = join(home, '.kiro', 'steering', 'synapse.md')

  const outcome = runInit({ home, platform: 'linux', env: {}, run: noClaude, server })
  const byId = Object.fromEntries(outcome.results.map((result) => [result.id, result.status]))
  assert.equal(byId.copilot, 'added')
  assert.equal(byId['copilot-note'], 'added')
  assert.equal(byId.kiro, 'added')
  assert.equal(byId['kiro-note'], 'added')
  assert.equal(byId.cursor, 'not-found')

  // Copilot's portable format: stdio, with every tool enabled.
  const copilot = JSON.parse(readFileSync(join(home, '.copilot', 'mcp-config.json'), 'utf8'))
  assert.deepEqual(copilot.mcpServers.synapse, { type: 'stdio', ...server, tools: ['*'] })
  const copilotNote = readFileSync(join(home, '.copilot', 'copilot-instructions.md'), 'utf8')
  assert.match(copilotNote, /tools of the `synapse` MCP server: `recall` and `search`/)
  assert.doesNotMatch(copilotNote, /mcp__/)

  const kiro = JSON.parse(readFileSync(join(home, '.kiro', 'settings', 'mcp.json'), 'utf8'))
  assert.deepEqual(kiro.mcpServers.synapse, server)
  assert.match(readFileSync(kiroSteering, 'utf8'), /^---\ninclusion: always\n---\n\n<!-- synapse:start -->/)

  const again = runInit({ home, platform: 'linux', env: {}, run: noClaude, server })
  for (const id of ['copilot', 'copilot-note', 'kiro', 'kiro-note']) {
    assert.equal(again.results.find((result) => result.id === id).status, 'unchanged', id)
  }
  assert.match(formatInit(outcome), /GitHub Copilot\s+added/)
})

test('init: COPILOT_HOME moves Copilot\'s files; --no-claude-md skips every note', () => {
  const home = tempDir()
  const copilotHome = join(home, 'elsewhere')
  mkdirSync(copilotHome, { recursive: true })
  mkdirSync(join(home, '.kiro'), { recursive: true })
  const outcome = runInit({ home, platform: 'linux', env: { COPILOT_HOME: copilotHome }, run: noClaude, server, claudeMd: false })
  const ids = outcome.results.filter((result) => result.status !== 'not-found').map((result) => result.id)
  assert.deepEqual(ids, ['copilot', 'kiro'])
  assert.ok(existsSync(join(copilotHome, 'mcp-config.json')))
  assert.ok(!existsSync(join(home, '.copilot')))
  assert.ok(!existsSync(join(copilotHome, 'copilot-instructions.md')))
  assert.ok(!existsSync(join(home, '.kiro', 'steering')))
})

test('init: Codex gets a [mcp_servers.synapse] table, keeping the rest of config.toml, and an AGENTS.md note', () => {
  const home = tempDir()
  const codex = join(home, '.codex')
  mkdirSync(codex, { recursive: true })
  const configFile = join(codex, 'config.toml')
  const original = 'model = "gpt-5"  # keep me\n\n[mcp_servers.other]\ncommand = "x"\nargs = []\n'
  writeFileSync(configFile, original)
  const winServer = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\synapse\\src\\cli.js', 'mcp'] }

  const outcome = runInit({ home, platform: 'linux', env: {}, run: noClaude, server: winServer, only: ['codex'] })
  assert.deepEqual(outcome.results.map((result) => [result.id, result.status]), [['codex', 'added'], ['codex-note', 'added'], ['codex-hook', 'added']])
  // Codex's hooks.json has Claude Code's shape; the reminder names tools plainly, and init says to trust it.
  const hooks = JSON.parse(readFileSync(join(codex, 'hooks.json'), 'utf8'))
  assert.equal(hooks.hooks.UserPromptSubmit[0].hooks[0].command, hookCommand('synapse', { tools: 'plain' }))
  assert.match(hooks.hooks.UserPromptSubmit[0].hooks[0].command, /recall \(or search\) from the synapse MCP server/)
  assert.doesNotMatch(hooks.hooks.UserPromptSubmit[0].hooks[0].command, /mcp__/)
  assert.match(outcome.results[2].detail, /\/hooks in Codex/)
  const text = readFileSync(configFile, 'utf8')
  assert.ok(text.startsWith(original), 'the rest of the file is kept as it was')
  assert.match(text, /\n\[mcp_servers\.synapse\]\ncommand = "C:\\\\Program Files\\\\nodejs\\\\node\.exe"\nargs = \["C:\\\\synapse\\\\src\\\\cli\.js", "mcp"\]\n$/)
  assert.ok(existsSync(`${configFile}.bak`))
  assert.match(readFileSync(join(codex, 'AGENTS.md'), 'utf8'), /tools of the `synapse` MCP server/)

  const again = runInit({ home, platform: 'linux', env: {}, run: noClaude, server: winServer, only: ['codex'] })
  assert.equal(again.results[0].status, 'unchanged')

  // An entry an earlier init wrote is updated in place, without --force,
  // and a dry run says it would be replaced, not added.
  const preview = runInit({ home, platform: 'linux', env: {}, run: noClaude, server, only: ['codex'], dryRun: true })
  assert.equal(preview.results[0].status, 'would-replace')
  assert.match(formatInit(preview, { dryRun: true }), /Codex\s+would replace/)
  assert.equal(readFileSync(configFile, 'utf8'), text)
  const updated = runInit({ home, platform: 'linux', env: {}, run: noClaude, server, only: ['codex'] })
  assert.equal(updated.results[0].status, 'replaced')
  writeFileSync(configFile, text)

  // Someone else's "synapse" is kept unless --force, which rewrites only Synapse's table.
  const foreign = text.replace(/command = .*\nargs = .*\n$/, 'command = "other-memory"\nargs = ["serve"]\n')
  writeFileSync(configFile, foreign)
  const skipped = runInit({ home, platform: 'linux', env: {}, run: noClaude, server, only: ['codex'] })
  assert.equal(skipped.results[0].status, 'skipped')
  writeFileSync(configFile, `${foreign}\n[profiles.fast]\nmodel = "o4-mini"\n`)
  const forced = runInit({ home, platform: 'linux', env: {}, run: noClaude, server, only: ['codex'], force: true })
  assert.equal(forced.results[0].status, 'replaced')
  const rewritten = readFileSync(configFile, 'utf8')
  assert.match(rewritten, /\[mcp_servers\.synapse\]\ncommand = "node"\nargs = \["\/opt\/synapse\/src\/cli\.js", "mcp"\]\n\n\[profiles\.fast\]/)
  assert.ok(rewritten.startsWith(original))
  assert.equal((rewritten.match(/\[mcp_servers\.synapse\]/g) ?? []).length, 1)
})

test('init: CODEX_HOME moves Codex\'s files', () => {
  const home = tempDir()
  const codexHome = join(home, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  const outcome = runInit({ home, platform: 'linux', env: { CODEX_HOME: codexHome }, run: noClaude, server })
  assert.equal(outcome.results.find((result) => result.id === 'codex').status, 'added')
  assert.ok(existsSync(join(codexHome, 'config.toml')))
  assert.ok(existsSync(join(codexHome, 'AGENTS.md')))
  assert.ok(!existsSync(join(home, '.codex')))
})

test('init: Claude Code gets the reminder, the recall hook and the stop hook, keeping other settings and hooks', () => {
  const home = tempDir()
  const file = join(home, '.claude', 'settings.json')
  mkdirSync(join(home, '.claude'), { recursive: true })
  const theirs = { type: 'command', command: 'my-linter' }
  writeFileSync(file, JSON.stringify({ model: 'opus', hooks: { UserPromptSubmit: [{ hooks: [theirs] }], Stop: [{ hooks: [{ type: 'command', command: 'beep' }] }] } }))
  const run = () => 'ok'

  const first = runInit({ home, env: {}, only: ['claude-code'], run, server })
  assert.equal(first.results.find((result) => result.id === 'claude-hook').status, 'added')
  const settings = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(settings.model, 'opus')
  const prompt = { type: 'command', command: 'node /opt/synapse/src/cli.js hook prompt', timeout: 5 }
  const stop = { type: 'command', command: 'node /opt/synapse/src/cli.js hook stop', timeout: 5 }
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [{ type: 'command', command: 'beep' }] }, { hooks: [stop] }])
  assert.deepEqual(settings.hooks.UserPromptSubmit, [{ hooks: [theirs] }, { hooks: [{ type: 'command', command: hookCommand() }] }, { hooks: [prompt] }])
  assert.ok(existsSync(`${file}.bak`))

  const again = runInit({ home, env: {}, only: ['claude-code'], run, server })
  assert.equal(again.results.find((result) => result.id === 'claude-hook').status, 'unchanged')

  // An older wording is replaced, not added twice.
  const old = JSON.parse(readFileSync(file, 'utf8'))
  old.hooks.UserPromptSubmit[1].hooks[0].command = "echo 'Synapse memory: old text'"
  writeFileSync(file, JSON.stringify(old))
  const refreshed = runInit({ home, env: {}, only: ['claude-code'], run, server })
  assert.equal(refreshed.results.find((result) => result.id === 'claude-hook').status, 'replaced')
  const commands = JSON.parse(readFileSync(file, 'utf8')).hooks.UserPromptSubmit.flatMap((group) => group.hooks.map((hook) => hook.command))
  assert.deepEqual(commands, ['my-linter', hookCommand(), prompt.command])

  // Installed another way later (npx): the run hooks are replaced, not added.
  const npx = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' } }
  assert.equal(runInit({ home, env: {}, only: ['claude-code'], run, server: npx }).results.find((result) => result.id === 'claude-hook').status, 'replaced')
  const after = JSON.parse(readFileSync(file, 'utf8')).hooks
  assert.deepEqual(after.Stop.flatMap((group) => group.hooks.map((hook) => hook.command)), ['beep', 'PATH=/opt/homebrew/bin:/usr/bin:/bin /opt/homebrew/bin/npx --prefer-offline -y synapse-brain hook stop'])
  assert.equal(after.UserPromptSubmit.length, 3)
})

test('hookRunCommand: quotes paths for sh, runs a Windows node bare, refuses what sh would expand', () => {
  assert.equal(hookRunCommand({ command: '/Users/ana/My Tools/node', args: ['/Users/ana/synapse/src/cli.js', 'mcp'] }, 'prompt'), '"/Users/ana/My Tools/node" /Users/ana/synapse/src/cli.js hook prompt')
  assert.equal(hookRunCommand({ command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\synapse\\src\\cli.js', 'mcp'] }, 'stop'), 'node "C:\\synapse\\src\\cli.js" hook stop')
  assert.equal(hookRunCommand({ command: 'npx', args: ['-y', 'synapse-brain', 'mcp'] }, 'stop'), 'npx --prefer-offline -y synapse-brain hook stop')
  assert.equal(hookRunCommand({ command: '/home/$USER/node', args: ['cli.js', 'mcp'] }, 'stop'), null)
  assert.equal(hookRunCommand({ command: 'node', args: ['cli.js', 'serve'] }, 'stop'), null)
})

test('hookRunCommand: installed through npx, the hook runs the cached cli.js with node, and falls back to npx in sh', () => {
  const npx = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/homebrew/bin:/usr/bin' } }
  const root = '/Users/ana/.npm/_npx/abc/node_modules/synapse-brain'
  const cli = `${root}/src/cli.js`
  assert.equal(
    hookRunCommand(npx, 'prompt', { root, platform: 'darwin', exists: () => true }),
    `[ -f ${cli} ] && PATH=/opt/homebrew/bin:/usr/bin node ${cli} hook prompt || PATH=/opt/homebrew/bin:/usr/bin /opt/homebrew/bin/npx --prefer-offline -y synapse-brain hook prompt`,
  )
  const winRoot = 'C:\\Users\\Ana Ruiz\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\synapse-brain'
  assert.equal(hookRunCommand({ command: 'npx', args: ['-y', 'synapse-brain', 'mcp'] }, 'stop', { root: winRoot, platform: 'win32', exists: () => true }), `node "${winRoot}\\src\\cli.js" hook stop`)
  // No copy to run (or a checkout, not a package): npx as before.
  assert.equal(hookRunCommand(npx, 'stop', { root, platform: 'darwin', exists: () => false }), 'PATH=/opt/homebrew/bin:/usr/bin /opt/homebrew/bin/npx --prefer-offline -y synapse-brain hook stop')
  assert.equal(hookRunCommand(npx, 'stop', { root: '/work/synapse', platform: 'darwin', exists: () => true }), 'PATH=/opt/homebrew/bin:/usr/bin /opt/homebrew/bin/npx --prefer-offline -y synapse-brain hook stop')
  assert.equal(hookCliPath(hookRunCommand(npx, 'prompt', { root, platform: 'darwin', exists: () => true })), cli)
  assert.equal(hookCliPath(`node "${winRoot}\\src\\cli.js" hook stop`), `${winRoot}\\src\\cli.js`)
  assert.equal(hookCliPath('node /work/synapse/src/cli.js hook prompt'), null)
  assert.equal(hookCliPath('npx --prefer-offline -y synapse-brain hook prompt'), null)
})

test('hookRunCommand: the sh command runs the copy, and npx once the copy is gone', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir()
  const root = join(dir, '_npx', 'abc', 'node_modules', 'synapse-brain')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'cli.js'), "process.stdout.write('copy ' + process.argv.slice(2).join(' '))\n")
  const fakeNpx = join(dir, 'npx')
  writeFileSync(fakeNpx, '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 })
  const command = hookRunCommand({ command: fakeNpx, args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } }, 'prompt', { root, platform: process.platform })
  assert.equal(execFileSync('sh', ['-c', command], { encoding: 'utf8' }), 'copy hook prompt')
  rmSync(root, { recursive: true })
  assert.equal(execFileSync('sh', ['-c', command], { encoding: 'utf8' }).trim(), 'npx --prefer-offline -y synapse-brain hook prompt')
})

test('init: the hook is skipped with --no-hook and on dry runs; invalid settings.json is never touched', () => {
  const home = tempDir()
  const file = join(home, '.claude', 'settings.json')
  const run = () => 'ok'
  const hookOf = (outcome) => outcome.results.find((result) => result.id === 'claude-hook')

  assert.equal(hookOf(runInit({ home, env: {}, only: ['claude-code'], run, server, hook: false })), undefined)
  assert.equal(hookOf(runInit({ home, env: {}, only: ['claude-code'], run, server, dryRun: true })).status, 'would-add')
  assert.equal(existsSync(file), false)
  assert.equal(hookOf(runInit({ home: tempDir(), env: {}, run: noClaude, server, only: [] })), undefined)

  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(file, '{ broken')
  assert.equal(hookOf(runInit({ home, env: {}, only: ['claude-code'], run, server })).status, 'error')
  assert.equal(readFileSync(file, 'utf8'), '{ broken')
})

test('init: CLAUDE_CONFIG_DIR moves the CLAUDE.md note and the hook', () => {
  const home = tempDir()
  const configDir = join(tempDir(), 'claude-config')
  runInit({ home, env: { CLAUDE_CONFIG_DIR: configDir }, only: ['claude-code'], run: () => 'ok', server })
  assert.ok(existsSync(join(configDir, 'CLAUDE.md')))
  assert.ok(existsSync(join(configDir, 'settings.json')))
  assert.equal(existsSync(join(home, '.claude')), false)
})

test('init: the hook command prints the reminder unchanged in sh', { skip: process.platform === 'win32' }, () => {
  assert.equal(execFileSync('sh', ['-c', hookCommand()], { encoding: 'utf8' }), `${hookReminder()}\n`)
})

test('init: apps opened from the Dock find Node: npx is saved by full path, with a PATH that has its folder', () => {
  const root = `${sep}home${sep}.npm${sep}_npx${sep}abc${sep}node_modules${sep}synapse-brain`
  // Paths a Mac would have, checked through a fake file system, so the test
  // runs the same on a Windows or Linux runner.
  const bin = join('/', 'opt', 'node', 'bin')
  const exists = (path) => path === join(bin, 'npx')
  const mac = serverCommand({ root, platform: 'darwin', env: { PATH: '/nowhere:/opt/node/bin' }, execPath: '/also/nowhere/node', exists })
  assert.equal(mac.command, join(bin, 'npx'))
  assert.deepEqual(mac.args, ['-y', 'synapse-brain', 'mcp'])
  assert.equal(mac.env.PATH, `${bin}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`)
  // Windows apps get the system PATH; nothing found keeps a bare npx.
  assert.deepEqual(serverCommand({ root, platform: 'win32', env: { PATH: '/opt/node/bin' }, exists }), { command: 'npx', args: ['-y', 'synapse-brain', 'mcp'] })
  assert.equal(serverCommand({ root, platform: 'linux', env: { PATH: '/nowhere' }, execPath: '/also/nowhere/node' }).command, 'npx')
})

test('init: an entry an earlier init wrote is updated without --force; Claude Code is left alone when already set', () => {
  const home = fakeHome()
  const newServer = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' } }
  const cursorFile = join(home, '.cursor', 'mcp.json')
  writeFileSync(cursorFile, JSON.stringify({ mcpServers: { synapse: { command: 'npx', args: ['-y', 'synapse-brain', 'mcp'] } } }))
  const updated = runInit({ home, platform: 'linux', env: {}, run: noClaude, server: newServer, only: ['cursor'] })
  assert.equal(updated.results[0].status, 'replaced')
  assert.deepEqual(JSON.parse(readFileSync(cursorFile, 'utf8')).mcpServers.synapse, newServer)
  assert.equal(runInit({ home, platform: 'linux', env: {}, run: noClaude, server: newServer, only: ['cursor'] }).results[0].status, 'unchanged')

  // Claude Code: a bare npx from 0.2 is replaced; the same entry again is not touched.
  const calls = []
  let stored = { type: 'stdio', command: 'npx', args: ['-y', 'synapse-brain', 'mcp'], env: {} }
  const run = (bin, args) => {
    calls.push(args.join(' '))
    if (args[0] === '--version') return 'ok'
    if (args[1] === 'add' && stored) throw Object.assign(new Error('MCP server synapse already exists in user config'), { stderr: '' })
    if (args[1] === 'remove') stored = null
    if (args[1] === 'add') {
      stored = { type: 'stdio', command: newServer.command, args: newServer.args, env: newServer.env }
      writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { synapse: stored } }))
    }
    return 'ok'
  }
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { synapse: stored } }))
  const first = runInit({ home, env: {}, run, server: newServer, only: ['claude-code'], claudeMd: false, hook: false })
  assert.equal(first.results[0].status, 'replaced')
  assert.ok(calls.includes('mcp add --scope user synapse -e PATH=/opt/homebrew/bin:/usr/bin:/bin -- /opt/homebrew/bin/npx -y synapse-brain mcp'))
  calls.length = 0
  const again = runInit({ home, env: {}, run, server: newServer, only: ['claude-code'], claudeMd: false, hook: false })
  assert.equal(again.results[0].status, 'unchanged')
  assert.ok(!calls.some((call) => call.startsWith('mcp ')), 'nothing is re-added')

  // Codex keeps the PATH in an env table, read back on the next run.
  mkdirSync(join(home, '.codex'))
  assert.equal(runInit({ home, platform: 'linux', env: {}, run: noClaude, server: newServer, only: ['codex'] }).results[0].status, 'added')
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /\nenv = \{ PATH = "\/opt\/homebrew\/bin:\/usr\/bin:\/bin" \}\n$/)
  assert.equal(runInit({ home, platform: 'linux', env: {}, run: noClaude, server: newServer, only: ['codex'] }).results[0].status, 'unchanged')
})

test('init --dashboard-at-login: a login item for each system that runs synapse serve', () => {
  const server = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' } }
  const calls = []
  const run = (bin, args) => {
    calls.push([bin, ...args].join(' '))
    return 'ok'
  }
  const options = (home, platform, extra = {}) => ({ home, platform, env: {}, run, server, only: ['cursor'], dashboardAtLogin: true, logDir: join(home, '.synapse'), uid: 501, ...extra })
  const loginOf = (outcome) => outcome.results.find((result) => result.id === 'dashboard-login')

  const mac = fakeHome()
  const plist = join(mac, 'Library', 'LaunchAgents', 'io.github.farithjhg.synapse-dashboard.plist')
  assert.equal(loginOf(runInit(options(mac, 'darwin', { dryRun: true }))).status, 'would-add')
  assert.equal(existsSync(plist), false)
  const added = runInit(options(mac, 'darwin'))
  assert.equal(loginOf(added).status, 'added')
  const text = readFileSync(plist, 'utf8')
  assert.match(text, /<string>\/opt\/homebrew\/bin\/npx<\/string>\n {4}<string>-y<\/string>\n {4}<string>synapse-brain<\/string>\n {4}<string>serve<\/string>/)
  assert.match(text, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/)
  assert.ok(calls.includes(`launchctl bootstrap gui/501 ${plist}`))
  assert.match(formatInit(added), /Started at every login\. To stop that: launchctl bootout gui\/501/)
  assert.equal(loginOf(runInit(options(mac, 'darwin'))).status, 'unchanged')

  const linux = fakeHome()
  calls.length = 0
  runInit(options(linux, 'linux'))
  const unit = readFileSync(join(linux, '.config', 'systemd', 'user', 'synapse-dashboard.service'), 'utf8')
  assert.match(unit, /\nExecStart="\/opt\/homebrew\/bin\/npx" "-y" "synapse-brain" "serve"\n/)
  assert.match(unit, /\nEnvironment="PATH=\/opt\/homebrew\/bin:\/usr\/bin:\/bin"\n/)
  assert.ok(calls.includes('systemctl --user enable --now synapse-dashboard.service'))

  // Starting it now can fail (no systemd user session); the file is still there for the next login.
  const failing = runInit({ ...options(fakeHome(), 'linux'), run: (bin, args) => { if (bin === 'systemctl') throw new Error('Failed to connect to bus'); return 'ok' } })
  assert.match(loginOf(failing).detail, /starts at your next login; starting it now failed: Failed to connect to bus/)

  const win = fakeHome()
  const winServer = { command: 'npx', args: ['-y', 'synapse-brain', 'mcp'] }
  runInit({ ...options(win, 'win32'), server: winServer, env: { APPDATA: join(win, 'AppData') } })
  const vbs = readFileSync(join(win, 'AppData', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'synapse-dashboard.vbs'), 'utf8')
  assert.match(vbs, /CreateObject\("WScript\.Shell"\)\.Run "cmd \/c npx -y synapse-brain serve", 0, False/)

  const plain = runInit({ home: fakeHome(), platform: 'linux', env: {}, run, server, only: ['cursor'] })
  assert.equal(loginOf(plain), undefined, 'off unless asked')
  assert.match(formatInit(plain), /--dashboard-at-login/)
})

test('init refreshes a login item an earlier init wrote, without --dashboard-at-login (#26)', () => {
  const server = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' } }
  const calls = []
  const run = (bin, args) => {
    calls.push([bin, ...args].join(' '))
    return 'ok'
  }
  const options = (home, platform, extra = {}) => ({ home, platform, env: {}, run, server, only: ['cursor'], logDir: join(home, '.synapse'), uid: 501, ...extra })
  const resultOf = (outcome, id) => outcome.results.find((result) => result.id === id)

  // A plist from before 0.3.0: a bare npx, which launchd started from the Dock can't find.
  const mac = fakeHome()
  const plist = join(mac, 'Library', 'LaunchAgents', 'io.github.farithjhg.synapse-dashboard.plist')
  mkdirSync(dirname(plist), { recursive: true })
  writeFileSync(plist, '<?xml version="1.0"?>\n<plist><dict><key>ProgramArguments</key><array><string>npx</string><string>-y</string><string>synapse-brain</string><string>serve</string></array></dict></plist>\n')
  assert.equal(resultOf(runInit(options(mac, 'darwin', { dryRun: true })), 'dashboard-login').status, 'would-replace')
  const refreshed = runInit(options(mac, 'darwin'))
  assert.equal(resultOf(refreshed, 'dashboard-login').status, 'replaced')
  assert.match(readFileSync(plist, 'utf8'), /<string>\/opt\/homebrew\/bin\/npx<\/string>/)
  assert.ok(calls.includes(`launchctl bootstrap gui/501 ${plist}`), 'reloaded, so it runs now')
  assert.equal(resultOf(refreshed, 'doctor-timer'), undefined, 'the health check is only added with the flag')
  assert.equal(resultOf(runInit(options(mac, 'darwin')), 'dashboard-login').status, 'unchanged')

  // The same for a systemd unit, and a health-check timer that is already there.
  const linux = fakeHome()
  runInit(options(linux, 'linux', { dashboardAtLogin: true }))
  const unitFile = join(linux, '.config', 'systemd', 'user', 'synapse-dashboard.service')
  writeFileSync(unitFile, readFileSync(unitFile, 'utf8').replace('"/opt/homebrew/bin/npx"', 'npx'))
  const newer = { ...server, command: '/usr/local/bin/npx' }
  const linuxAgain = runInit({ ...options(linux, 'linux'), server: newer })
  assert.equal(resultOf(linuxAgain, 'dashboard-login').status, 'replaced')
  assert.match(readFileSync(unitFile, 'utf8'), /ExecStart="\/usr\/local\/bin\/npx"/)
  assert.equal(resultOf(linuxAgain, 'doctor-timer').status, 'replaced', 'an installed timer follows the new command')

  // Nothing is added where there was none.
  const empty = fakeHome()
  const plain = runInit(options(empty, 'darwin'))
  assert.equal(resultOf(plain, 'dashboard-login'), undefined)
  assert.equal(resultOf(plain, 'doctor-timer'), undefined)
  assert.equal(existsSync(join(empty, 'Library', 'LaunchAgents')), false)
})

test('init ends with the memory map and the command that opens it', () => {
  const text = formatInit({ server: { command: 'npx', args: ['-y', 'synapse-brain'] }, results: [{ id: 'cursor', name: 'Cursor', status: 'added' }] })
  const lines = text.trimEnd().split('\n')
  const at = lines.findIndex((line) => line === 'See what your agents remember:  npx synapse-brain open')
  assert.ok(at > 0, 'the map has its own line')
  assert.equal(lines[at - 1], '', 'set apart from the setup lines')
  assert.ok(lines.slice(at).every((line) => line.startsWith('See what') || line.startsWith('  ')), 'and nothing else comes after it')
  assert.match(text, /what waits for your review/)
})

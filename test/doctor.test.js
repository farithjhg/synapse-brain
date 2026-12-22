import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { ROOT } from '../src/config.js'
import { formatDoctor, notificationText, notify, readHealth, runDoctor, saveReport } from '../src/doctor.js'
import { doctorScript, doctorTimerPlan, readAutostart, setupAutostart } from '../src/autostart.js'
import { formatInit, hookCommand, hookReminder, memoryNote, runInit } from '../src/init.js'
import { quoteWindowsArg, windowsCommandLine } from '../src/winshell.js'
import { tempDir } from './helpers.js'

const cli = join(ROOT, 'src', 'cli.js')

/**
 * The environment for a doctor run in a temp home: these variables move where
 * apps keep their settings (APPDATA is where Claude Desktop's is on Windows),
 * so they point into `home`, never at the real apps of whoever runs the tests.
 */
function isolatedEnv(home, extra = {}) {
  const env = { ...process.env, APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config'), ...extra }
  for (const name of ['CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'CODEX_HOME']) delete env[name]
  return env
}

function writeEntry(file, entry) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify({ mcpServers: { synapse: entry } }))
}

test('doctor: starts each entry and says which apps can\'t start Synapse, and why', async () => {
  const home = tempDir()
  // macOS and Linux behave alike here; Windows apps get the system PATH.
  const platform = process.platform === 'win32' ? 'win32' : 'linux'
  const bin = join(home, 'terminal-bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'mytool'), '#!/bin/sh\n')
  chmodSync(join(bin, 'mytool'), 0o755)
  const dies = join(home, 'dies.js')
  writeFileSync(dies, 'console.error("boom: no sqlite"); process.exit(3)\n')
  const env = isolatedEnv(home, { PATH: `${bin}${delimiter}${process.env.PATH}`, SYNAPSE_HOME: join(home, '.synapse'), BRAIN_HTTP_PORT: '47391' })
  // A real server, started the way init writes a checkout's entry.
  writeEntry(join(home, '.cursor', 'mcp.json'), { command: process.execPath, args: [cli, 'mcp'] })
  // A Node that a Homebrew or nvm update removed.
  writeEntry(join(home, '.codeium', 'windsurf', 'mcp_config.json'), { command: '/opt/old-node/bin/npx', args: ['-y', 'synapse-brain', 'mcp'] })
  // A bare command that only the terminal's PATH has: apps from the Dock don't get it.
  writeEntry(join(home, '.kiro', 'settings', 'mcp.json'), { command: 'mytool', args: ['mcp'] })
  // A server that dies before answering.
  writeEntry(join(home, '.copilot', 'mcp-config.json'), { type: 'stdio', command: process.execPath, args: [dies, 'mcp'] })

  const report = await runDoctor({ home, platform, env, timeout: 20000 })
  const byId = Object.fromEntries(report.results.map((result) => [result.id, result]))
  assert.equal(byId.cursor.status, 'ok', byId.cursor.detail)
  assert.match(byId.cursor.detail, /^starts \(version \d+\.\d+\.\d+/)
  assert.equal(byId.windsurf.status, 'fail')
  assert.match(byId.windsurf.detail, /\/opt\/old-node\/bin\/npx is missing/)
  assert.equal(byId.kiro.status, 'fail')
  if (platform === 'win32') assert.match(byId.kiro.detail, /Synapse doesn't start: it stopped/, 'the shell finds no such program')
  else assert.match(byId.kiro.detail, /terminal's PATH, but apps opened from the Dock/)
  assert.equal(byId.copilot.status, 'fail')
  assert.match(byId.copilot.detail, /stopped \(code 3\) before answering: boom: no sqlite/)
  assert.equal(byId['claude-desktop'], undefined, 'apps without an entry are not listed')

  const text = formatDoctor(report)
  assert.match(text, /✓ Cursor/)
  assert.match(text, /✗ Windsurf/)
  assert.match(text, /Fix: run npx synapse-brain@latest init, then restart those apps\./)
  assert.doesNotMatch(formatDoctor(report, { quiet: true }), /Cursor/)
  assert.equal(notificationText(report), 'Synapse doesn\'t start in Windsurf, GitHub Copilot and Kiro. Run "npx synapse-brain doctor" to see why.')
})

test('doctor: identical entries start once; nothing set up says so', async () => {
  const home = tempDir()
  const entry = { command: process.execPath, args: ['synapse', 'mcp'] }
  writeEntry(join(home, '.cursor', 'mcp.json'), entry)
  writeEntry(join(home, '.codeium', 'windsurf', 'mcp_config.json'), entry)
  let starts = 0
  const probe = async () => {
    starts += 1
    return { ok: true, version: '9.9.9', ms: 10 }
  }
  const report = await runDoctor({ home, platform: process.platform, env: { PATH: '/usr/bin' }, probe })
  assert.equal(starts, 1)
  assert.deepEqual(report.results.map((result) => result.status), ['ok', 'ok'])
  assert.equal(notificationText(report), null)
  assert.match(formatDoctor(report), /All good\./)
  assert.match(formatDoctor(await runDoctor({ home: tempDir(), platform: 'linux', env: {} })), /not set up in any app yet/)
})

test('doctor: the memory map at login, alive or with its log', async () => {
  const home = tempDir()
  const logDir = join(home, '.synapse')
  const server = { command: process.execPath, args: [cli, 'mcp'] }
  setupAutostart({ server, home, platform: 'linux', env: {}, logDir, run: () => 'ok' })
  const read = readAutostart({ home, platform: 'linux', env: {}, logDir })
  assert.equal(read.command, process.execPath)
  assert.deepEqual(read.args, [cli, 'serve'])

  mkdirSync(logDir, { recursive: true })
  writeFileSync(join(logDir, 'dashboard.log'), 'starting\nError: Cannot find module node:sqlite\n')
  const down = await runDoctor({ home, platform: 'linux', env: {}, logDir, fetchOk: async () => false })
  assert.equal(down.results[0].id, 'dashboard-login')
  assert.match(down.results[0].detail, /not answering at http:\/\/127\.0\.0\.1:4319; its log says: Error: Cannot find module node:sqlite/)
  assert.equal(down.results[0].fix, 'npx synapse-brain@latest init --dashboard-at-login')
  const up = await runDoctor({ home, platform: 'linux', env: {}, logDir, fetchOk: async () => true })
  assert.equal(up.results[0].status, 'ok')

  const mac = tempDir()
  const macServer = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/homebrew/bin:/usr/bin' } }
  setupAutostart({ server: macServer, home: mac, platform: 'darwin', env: {}, logDir: mac, uid: 501, run: () => 'ok' })
  assert.deepEqual(readAutostart({ home: mac, platform: 'darwin', env: {}, logDir: mac }), {
    file: join(mac, 'Library', 'LaunchAgents', 'io.github.farithjhg.synapse-dashboard.plist'),
    command: '/opt/homebrew/bin/npx',
    args: ['-y', 'synapse-brain', 'serve'],
    env: { PATH: '/opt/homebrew/bin:/usr/bin' },
  })
  // As after a Node update that removed it (GitHub's macOS machines do have this npx).
  const gone = await runDoctor({ home: mac, platform: 'darwin', env: {}, logDir: mac, fetchOk: async () => true, exists: () => false })
  assert.match(gone.results[0].detail, /\/opt\/homebrew\/bin\/npx is missing/)
})

test('doctor: the report is kept owner-only and shown on the memory map until a week old', () => {
  const file = join(tempDir(), 'doctor.json')
  const failing = { checkedAt: '2026-12-15T10:00:00.000Z', results: [{ id: 'cursor', name: 'Cursor', status: 'fail', detail: 'npx is missing', fix: 'npx synapse-brain@latest init' }, { id: 'codex', name: 'Codex', status: 'ok', detail: 'starts' }] }
  saveReport(failing, file)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readHealth(file), { checkedAt: failing.checkedAt, problems: [{ name: 'Cursor', detail: 'npx is missing', fix: 'npx synapse-brain@latest init', app: true }] })
  const old = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000
  utimesSync(file, old, old)
  assert.equal(readHealth(file), null)
  saveReport({ checkedAt: failing.checkedAt, results: [failing.results[1]] }, file)
  assert.equal(readHealth(file), null, 'all well: no banner')
  assert.equal(readHealth(join(tempDir(), 'missing.json')), null)
})

test('doctor: a problem with the hooks or the login item is not reported as Synapse not starting', () => {
  const file = join(tempDir(), 'doctor.json')
  const cursor = { id: 'cursor', name: 'Cursor', status: 'fail', detail: 'npx is missing', fix: 'npx synapse-brain@latest init' }
  const hooks = { id: 'claude-hooks', name: 'Claude Code hooks', status: 'fail', detail: 'from an older version', fix: 'npx synapse-brain@latest init' }
  const login = { id: 'dashboard-login', name: 'Memory map at login', status: 'fail', detail: 'not answering', fix: 'npx synapse-brain@latest init --dashboard-at-login' }
  const claude = { id: 'claude-code', name: 'Claude Code', status: 'ok', detail: 'starts' }
  const report = (...results) => ({ checkedAt: '2026-12-21T10:00:00.000Z', results })
  assert.equal(notificationText(report(claude, hooks)), 'Synapse found a problem with Claude Code hooks. Run "npx synapse-brain doctor" to see why.')
  assert.equal(notificationText(report(hooks, login)), 'Synapse found problems with Claude Code hooks and Memory map at login. Run "npx synapse-brain doctor" to see why.')
  assert.equal(notificationText(report(cursor, claude, hooks)), 'Synapse doesn\'t start in Cursor, and found a problem with Claude Code hooks. Run "npx synapse-brain doctor" to see why.')
  saveReport(report(cursor, claude, hooks), file)
  assert.deepEqual(readHealth(file).problems.map(({ name, app }) => [name, app]), [['Cursor', true], ['Claude Code hooks', false]], 'the memory map tells the two apart')
})

test('doctor: the timer checks for Node without Node, then runs doctor', () => {
  const server = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/homebrew/bin:/usr/bin' } }
  const script = doctorScript(server, { platform: 'darwin' })
  assert.match(script, /^if \[ -x '\/opt\/homebrew\/bin\/npx' \]; then PATH='\/opt\/homebrew\/bin:\/usr\/bin' '\/opt\/homebrew\/bin\/npx' '-y' 'synapse-brain' 'doctor' '--notify' '--quiet'; code=\$\?; else code=127; fi; if \[ "\$code" -gt 1 \]; then osascript /)
  assert.match(script, /display notification \(item 1 of argv\)/)

  const mac = doctorTimerPlan({ server, home: '/Users/a', platform: 'darwin', env: {}, logDir: '/Users/a/.synapse', uid: 501 })
  assert.match(mac.files[0].content, /<key>StartInterval<\/key><integer>21600<\/integer>/)
  assert.match(mac.files[0].content, /<string>\/bin\/sh<\/string>/)
  const linux = doctorTimerPlan({ server, home: '/home/a', platform: 'linux', env: {}, logDir: '/home/a/.synapse' })
  assert.match(linux.files[0].content, /ExecStart=\/bin\/sh -c "if .*code=\$\$\?/, 'systemd must not expand $')
  assert.match(linux.files[1].content, /OnUnitActiveSec=6h/)
  assert.equal(doctorTimerPlan({ server, home: 'C:\\a', platform: 'win32', env: {}, logDir: 'C:\\a' }), null)
})

test('init --dashboard-at-login also sets up the health check', () => {
  const home = tempDir()
  mkdirSync(join(home, '.cursor'))
  const server = { command: '/opt/homebrew/bin/npx', args: ['-y', 'synapse-brain', 'mcp'] }
  const calls = []
  const run = (bin, args) => {
    calls.push([bin, ...args].join(' '))
    return 'ok'
  }
  const options = { home, platform: 'darwin', env: {}, run, server, only: ['cursor'], dashboardAtLogin: true, logDir: join(home, '.synapse'), uid: 501 }
  const outcome = runInit(options)
  const timer = outcome.results.find((result) => result.id === 'doctor-timer')
  assert.equal(timer.status, 'added')
  assert.ok(calls.some((call) => call.endsWith('io.github.farithjhg.synapse-doctor.plist') && call.startsWith('launchctl bootstrap')))
  assert.match(formatInit(outcome), /Health check: every six hours/)
  assert.equal(runInit(options).results.find((result) => result.id === 'doctor-timer').status, 'unchanged')
  const win = runInit({ ...options, home: tempDir(), platform: 'win32', env: { APPDATA: join(tempDir(), 'AppData') } })
  assert.equal(win.results.find((result) => result.id === 'doctor-timer').status, 'skipped')
})

test('doctor: when the Synapse tools did not load, the note and the reminder say so once, point to doctor, and keep facts for Synapse', () => {
  for (const tools of ['claude-code', 'plain']) {
    const reminder = hookReminder('synapse', { tools })
    assert.match(reminder, /If no synapse tool is available \(count tools you can search for or load\), say once in this session, not in every reply, that the Synapse tools did not load and that npx synapse-brain doctor shows why/)
    assert.match(reminder, /under For Synapse, one durable fact per line as a question and its answer \(no one-off task details; no list when there is none\), not in another memory or instructions file unless the user asks for that\.$/)
    assert.match(reminder, /When you learn a durable fact, call (mcp__synapse__remember|its remember tool), one fact per call\./)
    // The reminder is a single-quoted echo: it must pass hookCommand's check.
    assert.doesNotThrow(() => hookCommand('synapse', { tools }))
    // Kiro, Copilot and Codex read only the note, so it carries the same fallback.
    const note = memoryNote('synapse', { tools })
    assert.match(note, /If no tool of the `synapse` MCP server is available \(count tools you can search for or load\), say once in this session/)
    assert.match(note, /`npx synapse-brain doctor` shows why/)
    assert.match(note, /Don't save what you would have remembered to another memory or instructions file instead, unless the user asks for that: list it in your reply under \*\*For Synapse\*\*/)
    assert.match(note, /With nothing to keep, leave the list out\./)
    assert.match(note, /one durable fact per line as a question and its answer \(no one-off task details\)/)
    assert.match(note, /it, one fact per call, with a status that will change kept apart from what lasts\./)
  }
})

test('doctor: notifications pass the text as an argument', () => {
  const calls = []
  assert.equal(notify('it\'s "broken"', { platform: 'darwin', run: (bin, args) => calls.push([bin, args]) }), true)
  assert.deepEqual(calls[0][1].at(-1), 'it\'s "broken"')
  assert.equal(notify('x', { platform: 'win32', run: () => {} }), false)
})


test('windowsCommandLine: paths with spaces are quoted for cmd.exe, plain words are not', () => {
  assert.equal(quoteWindowsArg('mcp'), 'mcp')
  assert.equal(quoteWindowsArg('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"')
  assert.equal(quoteWindowsArg('C:\\My Tools\\'), '"C:\\My Tools\\\\"', 'a trailing backslash is doubled so it does not escape the closing quote')
  assert.equal(quoteWindowsArg('a&b'), '"a&b"', 'cmd.exe metacharacters are quoted')
  assert.equal(quoteWindowsArg(''), '""')
  assert.equal(quoteWindowsArg('50% off'), '"50"^%" off"', '% is written outside the quotes, where cmd.exe does not expand it')
  assert.equal(quoteWindowsArg('C:\\%USERPROFILE%\\x y'), '"C:\\\\"^%"USERPROFILE"^%"\\x y"', 'a backslash before a closing quote is doubled')
  assert.equal(quoteWindowsArg('a%%b c'), '"a"^%^%"b c"')
  assert.throws(() => quoteWindowsArg('a"&calc'), /double quote/, 'a quote would flip cmd.exe out of the quoted part')
  assert.throws(() => quoteWindowsArg('a\nb'), /line break/)
  assert.equal(
    windowsCommandLine('C:\\Program Files\\nodejs\\node.exe', ['C:\\Users\\Ana Ruiz\\synapse\\src\\cli.js', 'mcp']),
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Ana Ruiz\\synapse\\src\\cli.js" mcp',
  )
})

test('windowsCommandLine on Windows: cmd.exe hands every value back as it was, also through a .cmd launcher', { skip: process.platform !== 'win32' }, () => {
  const folder = join(tempDir(), 'with space')
  mkdirSync(folder, { recursive: true })
  const echo = join(folder, 'echo.js')
  writeFileSync(echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
  const launcher = join(folder, 'echo.cmd')
  writeFileSync(launcher, '@node "%~dp0echo.js" %*\r\n')
  const values = ['plain', 'two words', '50% off', '%PATH%', 'a&b|c<d>e^f', '(x);y,z=1', 'C:\\My Tools\\', '']
  const run = (line) => JSON.parse(execFileSync(line, { shell: true, encoding: 'utf8', windowsHide: true }))
  assert.deepEqual(run(windowsCommandLine(process.execPath, [echo, ...values])), values)
  assert.deepEqual(run(windowsCommandLine(launcher, values)), values)
})

test('doctor on Windows: a command in a folder with spaces (C:\\Program Files) still starts', async () => {
  const home = tempDir()
  // Node where Windows installs it: in a folder whose name has a space. The
  // shell Windows uses splits an unquoted path there, and so does sh, so this
  // runs on every system.
  const folder = join(home, 'Program Files', 'nodejs')
  mkdirSync(folder, { recursive: true })
  const node = join(folder, process.platform === 'win32' ? 'node.exe' : 'node')
  if (process.platform === 'win32') copyFileSync(process.execPath, node)
  else symlinkSync(process.execPath, node)
  writeEntry(join(home, '.cursor', 'mcp.json'), { command: node, args: [cli, 'mcp'] })
  const env = isolatedEnv(home, { SYNAPSE_HOME: join(home, '.synapse'), BRAIN_HTTP_PORT: '47392' })
  const report = await runDoctor({ home, platform: 'win32', env, timeout: 20000 })
  const cursor = report.results.find((result) => result.id === 'cursor')
  assert.equal(cursor?.status, 'ok', cursor?.detail)
})

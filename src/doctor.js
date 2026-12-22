/**
 * `synapse doctor`: check that every app `init` set up can actually start
 * Synapse. A server that never starts can't report anything, and the agent
 * then quietly works without memory; the usual cause is a Node or system
 * update that moved `node` or `npx` behind an entry written earlier.
 *
 * For each app it reads the entry `init` wrote, checks that its command is
 * there (on the PATH that app gets: apps opened from the Dock or a desktop
 * menu don't get the terminal's), starts it, and waits for an answer to MCP
 * `initialize`. Identical entries are started once. Nothing is written but
 * the report, doctor.json, which the memory map shows as a banner.
 */
import { execFileSync, spawn } from 'node:child_process'
import { windowsCommandLine } from './winshell.js'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { hookCliPath, hookReminder, isSynapseHook, isSynapseRunHook, knownClients, readEntry } from './init.js'
import { readAutostart } from './autostart.js'

/** The PATH macOS and Linux desktops give apps opened from the Dock or a menu. */
export const DESKTOP_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
/** Apps usually started from a terminal, which get its PATH. */
const FROM_TERMINAL = new Set(['claude-code', 'codex'])
/** How to fix an entry: init rewrites it with full paths. */
export const FIX = 'npx synapse-brain@latest init'
/** A report older than this is not shown on the memory map. */
const STALE_MS = 7 * 24 * 60 * 60 * 1000

const lastLine = (text) =>
  String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? ''

/** The first `command` on a PATH string, or null. */
export function findOnPath(command, pathText, exists = existsSync) {
  for (const dir of String(pathText ?? '').split(':')) {
    if (dir && exists(join(dir, command))) return join(dir, command)
  }
  return null
}

/**
 * Start a server entry and wait for its answer to `initialize`. Resolves
 * { ok, version, ms } or { ok: false, error, ms }; never rejects.
 */
export function probeServer(entry, { timeout = 30000, env = process.env, cwd = homedir(), platform = process.platform } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    let child
    let done = false
    let out = ''
    let err = ''
    let timer = null
    const finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        child?.stdin.end()
      } catch {}
      // It exits when its input closes; this is for one that doesn't.
      setTimeout(() => {
        try {
          child?.kill()
        } catch {}
      }, 2000).unref()
      resolve({ ...result, ms: Date.now() - started })
    }
    try {
      const options = { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      // Windows apps find .cmd launchers (npx) through the shell; the line is quoted for it.
      // The command is the app's own Synapse entry from its config file (the app runs it
      // the same way), never anything from a tool call; windowsCommandLine quotes it.
      child = platform === 'win32'
        ? spawn(windowsCommandLine(entry.command, entry.args ?? []), { ...options, shell: true }) // nosemgrep: command-injection-js-shell-true
        : spawn(entry.command, entry.args ?? [], options)
    } catch (error) {
      resolve({ ok: false, error: error.message, ms: 0 })
      return
    }
    timer = setTimeout(() => finish({ ok: false, error: `no answer within ${Math.round(timeout / 1000)} s` }), timeout)
    child.on('error', (error) => finish({ ok: false, error: error.code === 'ENOENT' ? `${entry.command} was not found` : error.message }))
    child.on('exit', (code, signal) => {
      const why = lastLine(err)
      finish({ ok: false, error: `it stopped (${signal ?? `code ${code}`}) before answering${why ? `: ${why}` : ''}` })
    })
    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk) => {
      err = `${err}${chunk}`.slice(-8000)
    })
    child.stdout.on('data', (chunk) => {
      out += chunk
      const lines = out.split('\n')
      out = lines.pop()
      for (const line of lines) {
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message?.id !== 1) continue
        if (message.result?.serverInfo) finish({ ok: true, version: message.result.serverInfo.version })
        else finish({ ok: false, error: `it answered with an error: ${message.error?.message ?? 'unknown'}` })
      }
    })
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synapse-doctor', version: '1' } } }
    child.stdin.write(`${JSON.stringify(initialize)}\n`)
  })
}

/**
 * What one app's entry needs before it can start: its command must be there,
 * on the PATH that app gets. Returns the env to start it with, or a problem.
 */
function prepare(entry, { id, platform, env, exists }) {
  const merged = { ...env, ...(entry.env ?? {}) }
  const absolute = entry.command.includes('/') || isAbsolute(entry.command)
  if (absolute && !exists(entry.command)) return { problem: `${entry.command} is missing (a Node update may have moved it)` }
  // Windows apps get the system PATH, so a bare command is found by starting it.
  if (platform === 'win32') return { env: merged }
  const path = entry.env?.PATH ?? (FROM_TERMINAL.has(id) ? env.PATH : DESKTOP_PATH)
  if (absolute) return { env: { ...merged, PATH: path ?? DESKTOP_PATH } }
  if (!findOnPath(entry.command, path, exists)) {
    if (findOnPath(entry.command, env.PATH, exists)) {
      return { problem: `\`${entry.command}\` is on your terminal's PATH, but apps opened from the Dock or a menu don't get that PATH, so they can't start Synapse` }
    }
    return { problem: `\`${entry.command}\` was not found` }
  }
  return { env: { ...merged, PATH: path } }
}

async function defaultFetch(url, timeout = 3000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await fetch(url, { signal: controller.signal })
    return response.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** The last line of a log file, or ''. */
function logTail(file) {
  try {
    const text = readFileSync(file, 'utf8')
    return lastLine(text.slice(-4000))
  } catch {
    return ''
  }
}

/**
 * Check every app Synapse is set up in, and the memory map started at login.
 * Each result: { id, name, status: 'ok' | 'fail', detail, fix? }.
 */
export async function runDoctor(options = {}) {
  const {
    name = 'synapse',
    home = homedir(),
    platform = process.platform,
    env = process.env,
    timeout = 30000,
    probe = probeServer,
    exists = existsSync,
    logDir,
    dashboard = 'http://127.0.0.1:4319',
    fetchOk = defaultFetch,
    runHook = defaultRunHook,
  } = options
  const results = []
  const started = new Map()
  for (const client of knownClients({ home, platform, env })) {
    const entry = readEntry(client, name)
    if (!entry) continue
    const base = { id: client.id, name: client.name }
    if (entry.error) {
      results.push({ ...base, status: 'fail', detail: entry.error })
      continue
    }
    const ready = prepare(entry, { id: client.id, platform, env, exists })
    if (ready.problem) {
      results.push({ ...base, status: 'fail', detail: ready.problem, fix: FIX })
      continue
    }
    const key = JSON.stringify([entry.command, entry.args ?? [], ready.env.PATH ?? '', entry.env ?? {}])
    if (!started.has(key)) started.set(key, probe(entry, { timeout, env: ready.env, cwd: home, platform }))
    const outcome = await started.get(key)
    results.push(
      outcome.ok
        ? { ...base, status: 'ok', detail: `starts (version ${outcome.version}, ${(outcome.ms / 1000).toFixed(1)} s)` }
        : { ...base, status: 'fail', detail: `Synapse doesn't start: ${outcome.error}`, fix: FIX },
    )
  }

  // Claude Code's hooks: without them, memory depends on the agent remembering to use it.
  const claude = results.find((result) => result.id === 'claude-code' && result.status === 'ok')
  const settingsFile = knownClients({ home, platform, env }).find((client) => client.id === 'claude-code')?.settings
  if (claude && settingsFile) results.push(await checkClaudeHooks(settingsFile, { platform, runHook }))

  const login = readAutostart({ home, platform, env, logDir: logDir ?? home })
  if (login) {
    const base = { id: 'dashboard-login', name: 'Memory map at login' }
    const fix = `${FIX} --dashboard-at-login`
    if (login.command?.includes('/') && platform !== 'win32' && !exists(login.command)) {
      results.push({ ...base, status: 'fail', detail: `${login.command} is missing (a Node update may have moved it)`, fix })
    } else if (await fetchOk(`${dashboard}/api/health`)) {
      results.push({ ...base, status: 'ok', detail: `answers at ${dashboard}` })
    } else {
      const why = logDir ? logTail(join(logDir, 'dashboard.log')) : ''
      results.push({ ...base, status: 'fail', detail: `not answering at ${dashboard}${why ? `; its log says: ${why}` : ''}`, fix })
    }
  }
  return { checkedAt: new Date().toISOString(), results }
}

/** Run a hook command as Claude Code does (sh, JSON on stdin); resolves to its exit code, or an error message. */
function defaultRunHook(command, input, timeout = 10000) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve({ code: null, error: `no answer in ${timeout / 1000} s` })
    }, timeout)
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: null, error: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, error: stderr.trim().split('\n').filter((line) => !/ExperimentalWarning|--trace-warnings/.test(line)).at(-1) ?? '' })
    })
    child.stdin.end(JSON.stringify(input))
  })
}

/**
 * Whether Claude Code has Synapse's three hooks, current, and whether the
 * prompt hook starts: the reminder, the recall with each message, and the
 * next step asked for before a session that changed files stops.
 */
export async function checkClaudeHooks(file, { platform = process.platform, runHook = defaultRunHook, exists = existsSync } = {}) {
  const base = { id: 'claude-hooks', name: 'Claude Code hooks' }
  let settings
  try {
    settings = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { ...base, status: 'fail', detail: 'no hooks: memory depends on the agent remembering to use it', fix: FIX }
  }
  const all = (event) => (Array.isArray(settings?.hooks?.[event]) ? settings.hooks[event] : []).flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
  const reminder = all('UserPromptSubmit').find(isSynapseHook)
  const prompt = all('UserPromptSubmit').find((hook) => isSynapseRunHook(hook, 'prompt'))
  const stop = all('Stop').find((hook) => isSynapseRunHook(hook, 'stop'))
  const missing = [!prompt && 'recall with each message', !stop && 'next step before stopping', !reminder && 'reminder'].filter(Boolean)
  if (missing.length) return { ...base, status: 'fail', detail: `missing: ${missing.join(', ')}; memory depends on the agent remembering to use it`, fix: FIX }
  if (!reminder.command.includes(hookReminder().slice(0, 60)) || !reminder.command.includes('hint')) {
    return { ...base, status: 'fail', detail: 'from an older version: the reminder says nothing about hints', fix: FIX }
  }
  if (!reminder.command.includes('For Synapse')) {
    return { ...base, status: 'fail', detail: "from an older version: the reminder doesn't say what to do when the Synapse tools don't load", fix: FIX }
  }
  if (!reminder.command.includes('one fact per call')) {
    return { ...base, status: 'fail', detail: 'from an older version: the reminder doesn\'t ask for one fact per remember', fix: FIX }
  }
  // The package copy the hooks run with node directly can go with the npm cache.
  const copy = [prompt, stop].map((hook) => hookCliPath(hook.command)).find((path) => path && !exists(path))
  if (copy) {
    const effect = platform === 'win32' ? "the hooks don't run" : 'they fall back to npx, about a second per message'
    return { ...base, status: 'fail', detail: `the hooks' copy of Synapse is gone (${copy}): ${effect}`, fix: FIX }
  }
  // An empty prompt opens no memory: this only checks that the command starts.
  if (platform !== 'win32') {
    const outcome = await runHook(prompt.command, { prompt: '', session_id: '' })
    if (outcome.code !== 0) return { ...base, status: 'fail', detail: `the recall hook doesn't start: ${outcome.error || `exit ${outcome.code}`}`, fix: FIX }
  }
  return { ...base, status: 'ok', detail: 'reminder, recall with each message, next step before stopping' }
}

/**
 * Checks that are not an app starting Synapse: Claude Code's hooks and the
 * memory map at login. When one fails, the apps still have memory, so it is
 * never reported as "Synapse doesn't start". Every other result is an app.
 */
const SETUP_CHECKS = new Set(['claude-hooks', 'dashboard-login'])

/** "Cursor and Codex". */
function listNames(names) {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

export function formatDoctor(report, { quiet = false } = {}) {
  const lines = []
  if (!report.results.length) {
    return `Synapse is not set up in any app yet. Run: ${FIX}\n`
  }
  const failing = report.results.filter((result) => result.status === 'fail')
  if (!quiet) lines.push('Synapse doctor', '')
  for (const result of report.results) {
    if (quiet && result.status === 'ok') continue
    lines.push(`  ${result.status === 'ok' ? '✓' : '✗'} ${result.name.padEnd(20)} ${result.detail}`)
  }
  if (failing.length) {
    const fixes = [...new Set(failing.map((result) => result.fix).filter(Boolean))]
    if (!quiet) lines.push('')
    if (fixes.length) lines.push(`Fix: run ${fixes.join(', then ')}, then restart those apps.`)
  } else if (!quiet) {
    lines.push('', 'All good.')
  } else {
    lines.push(`${report.checkedAt} all good`)
  }
  return `${lines.join('\n')}\n`
}

/** The one line a notification shows, or null when all is well. */
export function notificationText(report) {
  const failing = report.results.filter((result) => result.status === 'fail')
  if (!failing.length) return null
  const apps = failing.filter((result) => !SETUP_CHECKS.has(result.id)).map((result) => result.name)
  const others = failing.filter((result) => SETUP_CHECKS.has(result.id)).map((result) => result.name)
  const problem = `found ${others.length === 1 ? 'a problem' : 'problems'} with ${listNames(others)}`
  const found = !others.length ? `Synapse doesn't start in ${listNames(apps)}` : !apps.length ? `Synapse ${problem}` : `Synapse doesn't start in ${listNames(apps)}, and ${problem}`
  return `${found}. Run "npx synapse-brain doctor" to see why.`
}

/** Show a system notification: macOS and Linux desktops. Best effort. */
export function notify(text, { platform = process.platform, run = (bin, args) => execFileSync(bin, args, { stdio: 'ignore' }) } = {}) {
  try {
    if (platform === 'darwin') {
      // The text goes in as an argument, never into the script.
      run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Synapse"', '-e', 'end run', text])
      return true
    }
    if (platform === 'linux') {
      run('notify-send', ['Synapse', text])
      return true
    }
  } catch {}
  return false
}

/** Keep the report where the memory map reads it; readable by its owner only. */
export function saveReport(report, file) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/**
 * What the memory map shows: the apps that failed at the last check, or null
 * when they all started, there is no report, or it is over a week old.
 */
export function readHealth(file, now = Date.now()) {
  try {
    if (now - statSync(file).mtimeMs > STALE_MS) return null
    const report = JSON.parse(readFileSync(file, 'utf8'))
    const problems = (report.results ?? [])
      .filter((result) => result.status === 'fail')
      // app: an app couldn't start Synapse, so it works without memory.
      .map(({ id, name, detail, fix }) => ({ name: String(name), detail: String(detail), ...(fix ? { fix: String(fix) } : {}), app: !SETUP_CHECKS.has(id) }))
    return problems.length ? { checkedAt: report.checkedAt, problems } : null
  } catch {
    return null
  }
}

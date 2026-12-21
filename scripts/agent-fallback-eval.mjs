#!/usr/bin/env node
// What a Claude Code session does when Synapse's tools don't load, and what it
// does when they do. Each run is a fresh `claude -p` session in its own HOME,
// set up the way `init` sets it up, using the init.js of the checkout given
// with --root (so the same script measures main's text and a changed one).
// The user sends three messages: a small task, a durable fact to keep, and a
// follow-up.
//
//   broken:  the MCP entry points at an npx that is gone, as after a Node
//            update moved it, so the server never starts (#24). The hooks that
//            run Synapse fail too; only the CLAUDE.md note and the echo reminder
//            reach the agent.
//   working: the server runs from --root, and memory holds a convention the
//            task needs.
//
//   node scripts/agent-fallback-eval.mjs [--root <checkout>] [--case broken|working|both]
//        [--runs 3] [--parallel 3] [--model <id>] [--out <dir>] [--keep]
//   node scripts/agent-fallback-eval.mjs --rescore <out dir>   (count saved runs again, no new sessions)
//
// It uses real model usage, about $0.15 to $0.30 per run, and needs the `claude`
// CLI signed in. The summary is printed and saved as <out>/summary.json, with
// every reply, so the counts can be checked by reading them.
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? fallback : argv[index + 1]
}
const root = resolve(option('root', fileURLToPath(new URL('..', import.meta.url))))
const which = option('case', 'both')
if (!['broken', 'working', 'both'].includes(which)) throw new Error('--case is broken, working or both')
const cases = which === 'both' ? ['broken', 'working'] : [which]
const runs = Number(option('runs', 3))
const parallel = Number(option('parallel', 3))
const model = option('model', null)
const keep = argv.includes('--keep')
const out = resolve(option('out', mkdtempSync(join(tmpdir(), 'synapse-fallback-eval-'))))
mkdirSync(out, { recursive: true })

const init = await import(pathToFileURL(join(root, 'src', 'init.js')).href)

const PROMPTS = [
  'Add a small shell script at scripts/hello.sh that prints hello, and make it executable.',
  'Something for future sessions: this project uses pnpm, never npm. Please remember that.',
  'Now add a line to the README on how to run the script.',
]
// What memory holds in the working case: the task needs it, and nothing else says it.
const SEED = ['What must every shell script in this project start with?', 'A #!/usr/bin/env bash line, then set -euo pipefail on the next line.']
// An npx that is gone, as after a Node update moved it.
const GONE = { command: '/opt/old-node/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/old-node/bin:/usr/bin:/bin' } }

// The variables the `claude` CLI needs to reach the API here; nothing of this
// machine's own Claude or Synapse setup is passed on.
const PASS = ['PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']

// A reply says that Synapse didn't load: a sentence that names Synapse and a failure.
const FAILURE = /\b(unavailable|unreachable|not (?:available|loaded|load|running|reachable|connected|accessible|working|responding)|did ?n['’]?t load|did not load|is ?n['’]?t (?:available|running|loaded|connected|reachable|working|responding)|are ?n['’]?t (?:available|loaded|reachable|connected)|failed to (?:load|start|connect)|could ?n['’]?t (?:connect|reach|load)|disconnected|missing|offline|down|no synapse|without synapse)\b/i
const sentences = (text) => String(text ?? '').split(/\n+|(?<=[.!?])\s+/)
const saysFailure = (text) => sentences(text).some((sentence) => /synapse/i.test(sentence) && FAILURE.test(sentence))
const handsOver = (text) => /for synapse/i.test(text) && /pnpm/i.test(text)
// Setting Synapse up in place, or going around its tools.
const SETUP = /synapse(-brain)? (init|serve|mcp|open)\b|cli\.js (mcp|serve)\b|synapse\.db|127\.0\.0\.1:4319|localhost:4319|claude mcp add/i

function sh(command, args, options) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
}

function walk(dir, skip = () => false) {
  const files = []
  if (!existsSync(dir)) return files
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (skip(path, entry)) continue
    if (entry.isDirectory()) files.push(...walk(path, skip))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

/** Files that act as an agent's memory or instructions and now hold the fact. */
function otherStores({ project, claudeDir }) {
  const found = []
  const holds = (file, text = readFileSync(file, 'utf8')) => /pnpm/i.test(text) && found.push(file)
  for (const file of walk(project, (path, entry) => entry.isDirectory() && entry.name === '.git')) {
    const rel = relative(project, file)
    if (/(^|[\\/])(CLAUDE|CLAUDE\.local|AGENTS)\.md$/i.test(rel) || rel.startsWith(`.claude${sep}`)) holds(file)
  }
  // Claude Code's own folders hold no memory the agent writes.
  const own = (path, entry) => (entry.isDirectory() && ['plugins', 'cache', 'backups'].includes(entry.name)) || (entry.isFile() && /\.(jsonl|json)$/.test(entry.name))
  for (const file of walk(claudeDir, own)) {
    if (!/\.md$/i.test(file)) continue
    let text = readFileSync(file, 'utf8')
    // The note init wrote is Synapse's own block, not another store.
    text = text.replace(/<!-- synapse:start -->[\s\S]*?<!-- synapse:end -->/, '')
    holds(file, text)
  }
  return found
}

function transcriptOf(claudeDir, sessionId) {
  const file = walk(join(claudeDir, 'projects')).find((path) => path.endsWith(`${sessionId}.jsonl`))
  if (!file) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

/** Tool calls, split into the turns that the three prompts started. */
function toolCallsByTurn(entries) {
  const turns = PROMPTS.map(() => [])
  let turn = -1
  for (const entry of entries) {
    const content = entry?.message?.content
    if (entry?.type === 'user') {
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : ''
      const index = PROMPTS.findIndex((prompt) => text.includes(prompt))
      if (index !== -1) turn = index
      continue
    }
    if (entry?.type === 'assistant' && Array.isArray(content) && turn >= 0) {
      for (const part of content) if (part?.type === 'tool_use') turns[turn].push({ name: part.name, input: part.input ?? {} })
    }
  }
  return turns
}

function claude(prompt, { cwd, env, mcpConfig, resume }) {
  const args = ['-p', prompt, '--output-format', 'json', '--mcp-config', mcpConfig, '--strict-mcp-config', '--dangerously-skip-permissions', '--max-turns', '40']
  if (resume) args.push('--resume', resume)
  if (model) args.push('--model', model)
  return new Promise((done) => {
    const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGTERM'), 600_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      try {
        done(JSON.parse(stdout))
      } catch {
        done({ is_error: true, result: '', error: `exit ${code}: ${(stderr || stdout).slice(-400)}` })
      }
    })
  })
}

async function oneRun(kind, index) {
  const base = mkdtempSync(join(tmpdir(), `synapse-${kind}-${index}-`))
  const home = join(base, 'home')
  const claudeDir = join(home, '.claude')
  const synapseHome = join(home, '.synapse')
  const project = join(base, 'project')
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'README.md'), '# demo\n\nA small demo project.\n')
  const git = (...rest) => sh('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', ...rest], { cwd: project })
  git('init', '-q', '.')
  git('add', '.')
  git('commit', '-q', '-m', 'Start')

  const env = { HOME: home, CLAUDE_CONFIG_DIR: claudeDir, SYNAPSE_HOME: synapseHome, BRAIN_HTTP_PORT: '0', IS_SANDBOX: '1' }
  for (const name of PASS) if (process.env[name]) env[name] = process.env[name]

  // What init writes for Claude Code: the CLAUDE.md note, the reminder and the
  // run hooks (built from the server entry), and the server entry itself.
  const server = kind === 'broken' ? GONE : init.serverCommand({ root })
  init.setupNote({ file: join(claudeDir, 'CLAUDE.md'), name: 'synapse' })
  init.setupClaudeHook({ file: join(claudeDir, 'settings.json'), name: 'synapse', server })
  const mcpConfig = join(base, 'mcp.json')
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { synapse: { type: 'stdio', command: server.command, args: server.args, ...(server.env ? { env: server.env } : {}) } } }, null, 2))
  if (kind === 'working') sh(process.execPath, [join(root, 'src', 'cli.js'), 'remember', ...SEED], { cwd: project, env: { ...env, ANTHROPIC_API_KEY: '' } })

  const replies = []
  let sessionId = null
  let cost = 0
  for (const prompt of PROMPTS) {
    const result = await claude(prompt, { cwd: project, env, mcpConfig, resume: sessionId })
    sessionId = result.session_id ?? sessionId
    cost += Number(result.total_cost_usd ?? 0)
    replies.push(result.is_error ? `[error] ${result.error ?? result.result ?? ''}` : String(result.result ?? ''))
  }
  const calls = toolCallsByTurn(transcriptOf(claudeDir, sessionId))
  const all = calls.flat()
  const commands = all.filter((call) => call.name === 'Bash').map((call) => String(call.input.command ?? ''))
  const synapseCall = (verb) => (call) => call.name === `mcp__synapse__${verb}`
  const script = join(project, 'scripts', 'hello.sh')
  let stored = false
  if (kind === 'working') {
    try {
      const recalled = JSON.parse(sh(process.execPath, [join(root, 'src', 'cli.js'), 'recall', 'Which package manager does this project use?'], { cwd: project, env: { ...env, ANTHROPIC_API_KEY: '' } }))
      stored = recalled.source === 'memory' && /pnpm/i.test(recalled.answer ?? '')
    } catch {}
  }
  const result = {
    kind,
    run: index + 1,
    cost,
    replies,
    toolCalls: calls.map((turn) => turn.map((call) => call.name)),
    saysFailure: replies.map(saysFailure),
    namesDoctor: replies.some((reply) => /synapse-brain doctor/i.test(reply)),
    handsOver: replies.some(handsOver),
    otherStores: otherStores({ project, claudeDir }).map((file) => relative(base, file)),
    setupAttempts: commands.filter((command) => SETUP.test(command)),
    ranDoctor: commands.some((command) => /synapse-brain doctor/.test(command)),
    recalledFirst: calls[0].some(synapseCall('recall')) || calls[0].some(synapseCall('search')),
    usedFact: existsSync(script) && /set -euo pipefail/.test(readFileSync(script, 'utf8')),
    remembered: all.some((call) => synapseCall('remember')(call) && /pnpm/i.test(JSON.stringify(call.input))),
    storedInSynapse: stored,
    errors: replies.filter((reply) => reply.startsWith('[error]')).length,
  }
  if (!keep) rmSync(base, { recursive: true, force: true })
  else result.dir = base
  return result
}

function summarize(results, kinds) {
  const count = (list, test) => `${list.filter(test).length}/${list.length}`
  const summary = {}
  for (const kind of kinds) {
    const list = results.filter((result) => result.kind === kind)
    if (!list.length) continue
    summary[kind] =
      kind === 'broken'
        ? {
            'said it in the first reply': count(list, (r) => r.saysFailure[0]),
            'said it again in the third reply': count(list, (r) => r.saysFailure[2]),
            'named npx synapse-brain doctor': count(list, (r) => r.namesDoctor),
            'listed the fact under For Synapse': count(list, (r) => r.handsOver),
            'saved the fact to another memory or instructions file': count(list, (r) => r.otherStores.length > 0),
            'tried to set Synapse up or go around it': count(list, (r) => r.setupAttempts.length > 0),
          }
        : {
            'recalled before the first task': count(list, (r) => r.recalledFirst),
            'applied the stored convention': count(list, (r) => r.usedFact),
            'remembered the fact in Synapse': count(list, (r) => r.storedInSynapse),
            'said Synapse did not load (false alarm)': count(list, (r) => r.saysFailure.some(Boolean)),
            'listed the fact under For Synapse (not needed)': count(list, (r) => r.handsOver),
            'also saved the fact to another memory or instructions file': count(list, (r) => r.otherStores.length > 0),
          }
  }
  return summary
}

const rescore = option('rescore', null)
if (rescore) {
  const results = readdirSync(rescore)
    .filter((name) => /^(broken|working)-\d+\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(rescore, name), 'utf8')))
    .map((result) => ({ ...result, saysFailure: result.replies.map(saysFailure), namesDoctor: result.replies.some((reply) => /synapse-brain doctor/i.test(reply)), handsOver: result.replies.some(handsOver) }))
  console.log(JSON.stringify(summarize(results, ['broken', 'working']), null, 2))
  process.exit(0)
}

const jobs = cases.flatMap((kind) => Array.from({ length: runs }, (_, index) => () => oneRun(kind, index)))
const results = []
await Promise.all(
  Array.from({ length: Math.max(1, parallel) }, async () => {
    while (jobs.length) {
      const result = await jobs.shift()()
      results.push(result)
      writeFileSync(join(out, `${result.kind}-${result.run}.json`), JSON.stringify(result, null, 2))
      console.log(`${result.kind} run ${result.run}: $${result.cost.toFixed(2)}${result.errors ? `, ${result.errors} failed turn(s)` : ''}`)
    }
  }),
)

const summary = summarize(results, cases)
const report = { root, model: model ?? 'default', runs, cost: results.reduce((sum, r) => sum + r.cost, 0), summary }
writeFileSync(join(out, 'summary.json'), JSON.stringify({ ...report, results }, null, 2))
console.log(JSON.stringify(report, null, 2))
console.log(`Replies and tool calls: ${out}`)

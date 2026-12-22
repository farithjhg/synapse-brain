#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { mkdirSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** All of stdin, or what came within `ms` (a hook run by hand has none). */
function readStdin(ms) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('')
    let text = ''
    const done = () => resolve(text)
    const timer = setTimeout(done, ms)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => (text += chunk))
    process.stdin.on('end', () => {
      clearTimeout(timer)
      done()
    })
  })
}

// node:sqlite prints "ExperimentalWarning: SQLite is an experimental feature"
// on every run. It is noise for a CLI, so drop that one warning (and only it)
// before anything loads SQLite: the modules below are imported dynamically.
const emitWarning = process.emitWarning.bind(process)
process.emitWarning = (warning, ...rest) => {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type
  if (type === 'ExperimentalWarning' && /SQLite/i.test(String(warning?.message ?? warning))) return
  emitWarning(warning, ...rest)
}

const { loadConfig, synapseHome } = await import('./config.js')
const { Brain } = await import('./brain.js')
const { startHttpServer } = await import('./http.js')
const { startMcpServer } = await import('./mcp.js')
const { formatInit, runInit } = await import('./init.js')
const { loadDemo } = await import('./demo.js')
const { gitRoot, projectOfFolder } = await import('./project.js')

const { version: PKG_VERSION } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
)

const HELP = `Synapse — local memory for AI agents that says "not sure" instead of guessing.

Usage:
  synapse init                  Add Synapse to Claude Code, Claude Desktop, Cursor, Windsurf, Copilot, Codex, Kiro
      --client <id>             only this app (repeatable): claude-code, claude-desktop, cursor, windsurf, copilot, codex, kiro
      --dry-run                 show what would change, write nothing
      --all                     include apps that were not detected
      --force                   replace an existing "synapse" entry that points elsewhere
      --no-claude-md            don't add the memory note (CLAUDE.md, Copilot, Codex, Kiro)
      --no-hook                 don't add the hook (Claude Code, Codex) that reminds the agent to use memory with every prompt
      --dashboard-at-login      also start the memory map (synapse serve) every time you log in,
                                and check every six hours that Synapse still starts (macOS, Linux)
  synapse doctor                Check that every app set up can still start Synapse
      --notify                  show a system notification when one can't
      --quiet                   print only problems
      --json                    print the report as JSON
  synapse demo                  Open the memory map on a ready-made demo memory (separate from yours)
  synapse cloud                 Run the online, multi-user service (see docs/DEPLOY.md)
  synapse cloud accounts        List its memories, least recently used first
      --inactive-days <n>       only those unused for n days
  synapse cloud remove <id>     Delete one memory (stop the server first)
  synapse [mcp]                 Run the MCP stdio server + dashboard (default)
  synapse serve                 Run only the dashboard/HTTP API
  synapse open                  Open the memory map in your browser (starts it if it isn't running)
  synapse recall <query>        Query the brain from the shell
  synapse remember <q> <a>      Teach a fact from the shell
  synapse search <query>        Search stored facts
  synapse stats                 Print memory health
  synapse hints                 Print what became of the hints agents were shown
      --json                    print it as JSON
  synapse dream                 Consolidate (decay, prune, link)
  synapse seed                  Store a few facts about Synapse itself

Environment:
  SYNAPSE_HOME    folder for config.json and data/ (default: ~/.synapse)
  SYNAPSE_PROJECT project for new facts and recall (default: the git repository of the current folder)
  SYNAPSE_READ_ONLY=1  agents can recall and browse, never store or change (for agents that read outside content)
  BRAIN_CONFIG    path to config.json (overrides SYNAPSE_HOME)
  BRAIN_DATA_DIR  directory for synapse.db (overrides SYNAPSE_HOME)
  PORT, HOST, SYNAPSE_PUBLIC_URL   online service address (synapse cloud)
  SYNAPSE_TRUST_PROXY=1  synapse cloud runs behind your own reverse proxy
`

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

async function main() {
  const { positionals, values: flags } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      client: { type: 'string', multiple: true },
      'dry-run': { type: 'boolean' },
      all: { type: 'boolean' },
      force: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      'no-claude-md': { type: 'boolean' },
      'no-hook': { type: 'boolean' },
      'dashboard-at-login': { type: 'boolean' },
      notify: { type: 'boolean' },
      quiet: { type: 'boolean' },
      json: { type: 'boolean' },
      'inactive-days': { type: 'string' },
    },
  })
  const command = positionals[0] ?? 'mcp'

  if (command === 'help' || flags.help) {
    process.stdout.write(HELP)
    return
  }
  if (command === 'version' || flags.version) {
    print({ name: 'synapse-brain', version: PKG_VERSION })
    return
  }
  if (command === 'init') {
    const dryRun = Boolean(flags['dry-run'])
    const outcome = runInit({ only: flags.client ?? [], all: Boolean(flags.all), dryRun, force: Boolean(flags.force), claudeMd: !flags['no-claude-md'], hook: !flags['no-hook'], dashboardAtLogin: Boolean(flags['dashboard-at-login']) })
    process.stdout.write(formatInit(outcome, { dryRun }))
    if (outcome.results.some((result) => result.status === 'error')) process.exitCode = 1
    return
  }
  if (command === 'hook') {
    // Runs on every prompt: no dashboard, no embeddings (Ollama could make
    // the user wait), and never an error that blocks the user.
    try {
      const { parseInput, promptHook, stopHook } = await import('./hooks.js')
      const input = parseInput(await readStdin(1500))
      const stateDir = join(synapseHome(), 'hooks')
      if (positionals[1] === 'prompt') {
        const openBrain = (cwd) => {
          const config = loadConfig()
          config.embedding = { ...config.embedding, provider: 'none' }
          const project = process.env.SYNAPSE_PROJECT || projectOfFolder(cwd)
          return new Brain({ config, project, projectRoot: project ? gitRoot(cwd) : null })
        }
        const text = await promptHook(input, { openBrain, stateDir })
        if (text) process.stdout.write(`${text}\n`)
      } else if (positionals[1] === 'stop') {
        const reply = stopHook(input, { stateDir })
        if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`)
      } else {
        throw new Error('hook needs prompt or stop')
      }
    } catch (error) {
      console.error(`[synapse] hook: ${error?.message ?? error}`)
    }
    process.exit(0)
  }
  if (command === 'doctor') {
    const { formatDoctor, notificationText, notify, runDoctor, saveReport } = await import('./doctor.js')
    const report = await runDoctor({ logDir: synapseHome() })
    try {
      saveReport(report, join(synapseHome(), 'doctor.json'))
    } catch {}
    process.stdout.write(flags.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctor(report, { quiet: Boolean(flags.quiet) }))
    const text = notificationText(report)
    if (text && flags.notify) notify(text)
    if (text) process.exitCode = 1
    return
  }
  if (command === 'cloud') {
    if (positionals[1] === 'accounts' || positionals[1] === 'remove') {
      await runCloudAdmin(positionals.slice(1), flags)
      return
    }
    await runCloud()
    return
  }
  if (command === 'open') {
    await runOpen({ open: !flags['no-open'] })
    return
  }
  if (command === 'demo') {
    await runDemo({ open: !flags['no-open'] })
    return
  }

  const config = loadConfig()
  // The project is the git repository the agent app started Synapse in
  // (Claude Code starts it in the folder it runs in); SYNAPSE_PROJECT names
  // one for apps that start it elsewhere.
  const fromFolder = process.env.SYNAPSE_PROJECT ? null : projectOfFolder(process.cwd())
  const brain = new Brain({
    config,
    project: process.env.SYNAPSE_PROJECT || fromFolder,
    // Known only when the project is this folder's repository.
    projectRoot: fromFolder ? gitRoot(process.cwd()) : null,
  })
  let http = null

  const shutdown = () => {
    try {
      http?.server?.close()
    } catch {
      // ignore
    }
    brain.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  switch (command) {
    case 'mcp': {
      startMcpServer({ brain })
      startHttpServer({ brain, config }).catch((error) => {
        console.error(`[synapse] dashboard failed to start: ${error?.message ?? error}`)
      })
      return
    }
    case 'serve': {
      http = await startHttpServer({ brain, config })
      if (!http) {
        console.error('[synapse] could not bind the dashboard port; is another instance running?')
        brain.close()
        process.exit(1)
      }
      process.stdout.write(`Synapse dashboard: ${http.url}\n`)
      return
    }
    case 'recall': {
      const query = positionals.slice(1).join(' ')
      if (!query) throw new Error('recall needs a query')
      print(await brain.recall(query))
      brain.close()
      return
    }
    case 'remember': {
      const question = positionals[1]
      const answer = positionals.slice(2).join(' ')
      if (!question || !answer) throw new Error('remember needs a question and an answer')
      print(brain.remember({ question, answer, source: 'cli' }))
      brain.close()
      return
    }
    case 'search': {
      const query = positionals.slice(1).join(' ')
      if (!query) throw new Error('search needs a query')
      print(await brain.search(query, { limit: 20 }))
      brain.close()
      return
    }
    case 'stats': {
      print(brain.stats())
      brain.close()
      return
    }
    case 'hints': {
      const { formatHintReport } = await import('./hints.js')
      const report = brain.hintReport()
      if (flags.json) print(report)
      else process.stdout.write(formatHintReport(report))
      brain.close()
      return
    }
    case 'dream': {
      print(brain.dream())
      brain.close()
      return
    }
    case 'seed': {
      const facts = [
        {
          question: 'What is Synapse?',
          answer:
            'Synapse is a local, brain-like associative memory. It stores each knowledge fact as a neuron (a question and its answer) and joins related facts with weighted synapses. Similar questions are answered from memory; unknown questions are answered by an LLM and stored for next time.',
          tags: ['synapse', 'meta'],
          importance: 0.9,
        },
        {
          question: 'Which tools does Synapse expose over MCP?',
          answer:
            'recall, remember, search, relate, stats, dream, forget, feedback, review and traverse, on the MCP server you register with `synapse init`.',
          tags: ['synapse', 'mcp'],
          importance: 0.8,
        },
        {
          question: 'Where is Synapse knowledge stored?',
          answer:
            'In a SQLite database at <synapse>/data/synapse.db, with a WAL journal so the MCP process and the dashboard can share it safely.',
          tags: ['synapse', 'storage'],
          importance: 0.7,
        },
        {
          question: 'How does Synapse recall a fact?',
          answer:
            'It combines a hashed bag-of-features cosine similarity with IDF-weighted lexical overlap, then spreads activation one hop across synapses. A match above the answer threshold is reinforced (Hebbian potentiation); otherwise the LLM fallback answers and the answer is learned.',
          tags: ['synapse', 'retrieval'],
          importance: 0.8,
        },
        {
          question: 'How can Synapse be corrected?',
          answer:
            'Teach the corrected answer again with remember. A semantically identical question merges into the existing neuron, updates the answer and aliases, bumps the revision, and strengthens it.',
          tags: ['synapse', 'learning'],
          importance: 0.7,
        },
      ]
      const results = facts.map((fact) => brain.remember({ ...fact, source: 'seed' }))
      print({ seeded: results.length, ids: results.map((result) => result.id) })
      brain.close()
      return
    }
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${HELP}`)
      process.exit(1)
  }
}

async function runCloud() {
  const { createCloudServer } = await import('./cloud.js')
  const config = loadConfig({ llm: { enabled: false } })
  if (!process.env.BRAIN_DATA_DIR) {
    config.paths = { ...config.paths, dataDir: join(synapseHome(), 'cloud') }
    mkdirSync(config.paths.dataDir, { recursive: true })
  }
  const cloud = createCloudServer({
    config,
    options: {
      ...(process.env.PORT ? { port: Number(process.env.PORT) } : {}),
      ...(process.env.HOST ? { host: process.env.HOST } : {}),
      ...(process.env.SYNAPSE_PUBLIC_URL ? { publicUrl: process.env.SYNAPSE_PUBLIC_URL.replace(/\/+$/, '') } : {}),
      ...(/^(1|true|yes)$/i.test(process.env.SYNAPSE_TRUST_PROXY ?? '') ? { trustProxy: true } : {}),
    },
  })
  const { url } = await cloud.listen()
  process.stdout.write(`Synapse online service: ${url}\nData: ${config.paths.dataDir}\n`)
  if (!process.env.SYNAPSE_PUBLIC_URL) {
    process.stderr.write('[synapse] SYNAPSE_PUBLIC_URL is not set: memory links are built from each request\'s Host header. Set it in production.\n')
  }
  const stop = async () => {
    await cloud.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

function cloudDataDir() {
  return process.env.BRAIN_DATA_DIR ? loadConfig().paths.dataDir : join(synapseHome(), 'cloud')
}

async function runCloudAdmin([action, id], flags) {
  const { listAccounts, removeAccount } = await import('./cloud.js')
  const dataDir = cloudDataDir()
  if (action === 'remove') {
    if (!id) throw new Error('cloud remove needs an account id (see `synapse cloud accounts`)')
    process.stdout.write(removeAccount({ dataDir, id }) ? `Deleted ${id} and its folder.\n` : `No account ${id}.\n`)
    return
  }
  const days = Number(flags['inactive-days'] ?? 0)
  const accounts = listAccounts({ dataDir, inactiveDays: Number.isFinite(days) && days > 0 ? days : 0 })
  if (flags.json) {
    print(accounts)
    return
  }
  const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : 'never')
  process.stdout.write(`${accounts.length} memor${accounts.length === 1 ? 'y' : 'ies'} in ${dataDir}\n`)
  for (const account of accounts) {
    process.stdout.write(`  ${account.id}  last used ${day(account.lastSeenAt).padEnd(10)}  created ${day(account.createdAt)}  ${(account.bytes / 1024 / 1024).toFixed(1).padStart(7)} MB  ${account.name}\n`)
  }
}

async function runDemo({ open }) {
  const dir = join(synapseHome(), 'demo')
  const config = loadConfig({ llm: { enabled: false } })
  config.paths = {
    ...config.paths,
    dataDir: dir,
    dbPath: join(dir, 'synapse.db'),
    runtimePath: join(dir, 'runtime.json'),
    configPath: join(dir, 'config.json'),
  }
  config.configPath = config.paths.configPath
  config.embedding = { ...config.embedding, provider: 'none' }
  // Made-up facts: no key needed.
  config.http.token = false
  if (!process.env.BRAIN_HTTP_PORT) config.http.port = 4320
  mkdirSync(dir, { recursive: true })
  const brain = new Brain({ config })
  if (brain.store.countNeurons() === 0) {
    const loaded = await loadDemo(brain)
    process.stdout.write(`Loaded ${loaded.facts} demo facts into ${dir}\n`)
  }
  const http = await startHttpServer({ brain, config })
  if (!http) {
    brain.close()
    throw new Error(`could not open port ${config.http.port}; set BRAIN_HTTP_PORT to another port`)
  }
  process.stdout.write(`Demo memory map: ${http.url}\nTry asking it something in "Recall", or open Review. Ctrl+C to stop.\n`)
  if (open) openInBrowser(http.url)
  const stop = () => {
    http.server.close()
    brain.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

/**
 * Open the memory map with its key, which the browser then keeps. Uses the
 * one already running (an agent app's, or the login item's); otherwise runs
 * it here until Ctrl+C.
 */
async function runOpen({ open }) {
  const { dashboardKey } = await import('./http.js')
  const config = loadConfig()
  const key = config.http.token === false ? null : dashboardKey(config.paths.keyPath)
  const alive = async (url) => {
    try {
      const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) })
      return response.ok
    } catch {
      return false
    }
  }
  let url = null
  try {
    const runtime = JSON.parse(readFileSync(config.paths.runtimePath, 'utf8'))
    if (runtime?.url && (await alive(runtime.url))) url = runtime.url
  } catch {}
  const standard = `http://${config.http.host}:${config.http.port}`
  if (!url && (await alive(standard))) url = standard
  let brain = null
  let http = null
  if (!url) {
    brain = new Brain({ config })
    http = await startHttpServer({ brain, config })
    if (!http) {
      brain.close()
      throw new Error(`could not open port ${config.http.port}`)
    }
    url = http.url
  }
  const link = key ? `${url}/?key=${key}` : url
  process.stdout.write(`Memory map: ${link}\n`)
  if (key) process.stdout.write('The link holds your key; the browser keeps it, so next time the address alone works.\n')
  if (open) openInBrowser(link)
  if (!http) return
  process.stdout.write('Running here until Ctrl+C (an agent app or `init --dashboard-at-login` keeps it on).\n')
  const stop = () => {
    http.server.close()
    brain.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

function openInBrowser(url) {
  const [bin, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]]
  try {
    spawn(bin, args, { stdio: 'ignore', detached: true }).unref()
  } catch {
    // no browser available: the URL is printed above
  }
}

main().catch((error) => {
  console.error(`[synapse] ${error?.stack ?? error}`)
  process.exit(1)
})

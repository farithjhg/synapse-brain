/**
 * `synapse init`: register Synapse as an MCP server with the agent apps found
 * on this computer. Each config file is merged, never replaced: other servers
 * are kept, the old file is copied to <file>.bak, and a file that is not valid
 * JSON is left alone.
 */
import { execFileSync } from 'node:child_process'
import { windowsCommandLine } from './winshell.js'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, posix, sep, win32 } from 'node:path'
import { ROOT, synapseHome } from './config.js'
import { autostartPlan, doctorTimerPlan, setupAutostart, setupDoctorTimer } from './autostart.js'

/** The npm package name, from package.json, so a rename can't leave init behind. */
export const PACKAGE_NAME = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name

/** Where system tools live on macOS and Linux, after Node's own folder. */
const SYSTEM_PATH = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']

/** The first `name` on a PATH string, or null. */
function onPath(name, pathText, exists, separator = delimiter) {
  for (const dir of String(pathText ?? '').split(separator)) {
    if (dir && exists(join(dir, name))) return join(dir, name)
  }
  return null
}

/**
 * How an agent app should start Synapse: through npx when installed that way,
 * else this checkout.
 *
 * Apps opened from the Dock, Spotlight or a desktop menu don't get the
 * terminal's PATH, so a bare `npx` (and the `node` its scripts start with) is
 * not found when Node came from nvm, Homebrew or Volta, and Synapse silently
 * never starts. On macOS and Linux the npx found on the PATH now is saved by
 * its full path, with a PATH that has its folder. The folder is taken from the
 * PATH, not from the resolved node binary, so a Homebrew upgrade doesn't break
 * it. Windows apps get the system PATH and keep a bare npx.
 */
export function serverCommand({ root = ROOT, execPath = process.execPath, platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const viaPackageManager = root.includes(`${sep}_npx${sep}`) || root.includes(`${sep}node_modules${sep}`)
  if (!viaPackageManager) return { command: execPath, args: [join(root, 'src', 'cli.js'), 'mcp'] }
  const args = ['-y', PACKAGE_NAME, 'mcp']
  if (platform === 'win32') return { command: 'npx', args }
  // PATH is split as the target platform writes it, not as this one does.
  const npx = onPath('npx', env.PATH, exists, platform === 'win32' ? ';' : ':') ?? (exists(join(dirname(execPath), 'npx')) ? join(dirname(execPath), 'npx') : null)
  if (!npx) return { command: 'npx', args }
  const binDir = dirname(npx)
  return { command: npx, args, env: { PATH: [binDir, ...SYSTEM_PATH.filter((dir) => dir !== binDir)].join(':') } }
}

/** The apps Synapse knows how to set up, with where each keeps its MCP servers. */
export function knownClients({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  const desktopDir =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Claude')
      : platform === 'win32'
        ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude')
        : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Claude')
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const copilotDir = env.COPILOT_HOME || join(home, '.copilot')
  const codexDir = env.CODEX_HOME || join(home, '.codex')
  const vscodeDir =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Code')
      : platform === 'win32'
        ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Code')
        : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Code')
  return [
    {
      id: 'claude-code',
      name: 'Claude Code',
      kind: 'cli',
      bin: 'claude',
      // The installer puts `claude` here, and these folders are often missing from PATH.
      fallbacks: [join(home, '.local', 'bin', 'claude'), join(home, '.claude', 'local', 'claude')],
      claudeMd: join(claudeDir, 'CLAUDE.md'),
      settings: join(claudeDir, 'settings.json'),
      // Where `claude mcp add --scope user` keeps servers.
      stateFile: env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json'),
    },
    { id: 'claude-desktop', name: 'Claude Desktop', kind: 'json', dir: desktopDir, file: join(desktopDir, 'claude_desktop_config.json') },
    { id: 'cursor', name: 'Cursor', kind: 'json', dir: join(home, '.cursor'), file: join(home, '.cursor', 'mcp.json') },
    { id: 'windsurf', name: 'Windsurf', kind: 'json', dir: join(home, '.codeium', 'windsurf'), file: join(home, '.codeium', 'windsurf', 'mcp_config.json') },
    {
      // Copilot in VS Code and the Copilot CLI read one user file, ~/.copilot/mcp-config.json
      // (VS Code's profile mcp.json is the deprecated editor-managed format).
      id: 'copilot',
      name: 'GitHub Copilot',
      kind: 'json',
      dir: copilotDir,
      detect: [copilotDir, vscodeDir],
      file: join(copilotDir, 'mcp-config.json'),
      entry: (server) => ({ type: 'stdio', ...server, tools: ['*'] }),
      note: { label: 'Copilot note', file: join(copilotDir, 'copilot-instructions.md'), tools: 'plain' },
    },
    {
      // Codex CLI and its IDE extension share ~/.codex/config.toml (or $CODEX_HOME).
      id: 'codex',
      name: 'Codex',
      kind: 'toml',
      dir: codexDir,
      file: join(codexDir, 'config.toml'),
      note: { label: 'Codex AGENTS.md', file: join(codexDir, 'AGENTS.md'), tools: 'plain' },
      // Codex reads user hooks from hooks.json; it asks the user to trust a new one with /hooks.
      hook: { label: 'Codex hook', file: join(codexDir, 'hooks.json'), tools: 'plain', trust: 'trust it once with /hooks in Codex' },
    },
    {
      id: 'kiro',
      name: 'Kiro',
      kind: 'json',
      dir: join(home, '.kiro'),
      file: join(home, '.kiro', 'settings', 'mcp.json'),
      // A global steering file, always included; Synapse owns the whole file.
      note: { label: 'Kiro steering', file: join(home, '.kiro', 'steering', 'synapse.md'), tools: 'plain', frontMatter: 'inclusion: always' },
    },
  ]
}

function defaultRun(bin, args) {
  const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  // On Windows `claude` is a .cmd found through the shell, and the paths passed
  // to it (node, the checkout) can hold spaces: quote the line for cmd.exe. Only `synapse init`
  // runs this, with Claude Code's path and Synapse's own server command, never a tool's input.
  if (process.platform === 'win32') return execFileSync(windowsCommandLine(bin, args), { ...options, shell: true }) // nosemgrep: command-injection-js-shell-true
  return execFileSync(bin, args, options)
}

/** The first of `bin` and its fallback paths that runs, or null. */
function findBinary(bin, fallbacks, run) {
  for (const candidate of [bin, ...fallbacks]) {
    try {
      run(candidate, ['--version'])
      return candidate
    } catch {}
  }
  return null
}

function sameServer(a, b) {
  return Boolean(a && b && a.command === b.command && JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []) && JSON.stringify(a.env ?? {}) === JSON.stringify(b.env ?? {}))
}

/**
 * An entry an earlier `init` wrote: it starts this package through npx, or a
 * checkout's src/cli.js, in MCP mode. It is updated without --force; anything
 * else under the same name is someone else's and is left alone.
 */
export function isSynapseEntry(entry) {
  if (!entry || typeof entry.command !== 'string') return false
  const args = Array.isArray(entry.args) ? entry.args.map(String) : []
  if (args.at(-1) !== 'mcp') return false
  return args.includes(PACKAGE_NAME) || /(^|[\\/])src[\\/]cli\.js$/.test(args.at(-2) ?? '')
}

/**
 * The Synapse entry an app keeps now, as `init` would compare it, or null.
 * Reading never writes; a file that can't be read gives `{ error }`.
 */
export function readEntry(client, name = 'synapse') {
  try {
    if (client.kind === 'cli') return client.stateFile ? claudeEntry(client.stateFile, name) : null
    if (!existsSync(client.file)) return null
    const text = readFileSync(client.file, 'utf8')
    if (client.kind === 'toml') {
      const { existing } = tomlTable(text, name)
      return existing?.command ? existing : null
    }
    const entry = text.trim() ? JSON.parse(text)?.mcpServers?.[name] : null
    return entry && typeof entry.command === 'string' ? entry : null
  } catch (error) {
    return { error: `${client.file} could not be read (${String(error.message).split('\n')[0]})` }
  }
}

function setupJson(client, name, base, { dryRun, force }) {
  const server = client.entry ? client.entry(base) : base
  let file = {}
  if (existsSync(client.file)) {
    const text = readFileSync(client.file, 'utf8')
    try {
      file = text.trim() ? JSON.parse(text) : {}
    } catch (error) {
      return { status: 'error', detail: `${client.file} is not valid JSON, left unchanged (${error.message})` }
    }
  }
  const servers = file.mcpServers && typeof file.mcpServers === 'object' ? file.mcpServers : {}
  const existing = servers[name]
  if (sameServer(existing, server)) return { status: 'unchanged', detail: client.file }
  if (existing && !force && !isSynapseEntry(existing)) {
    return { status: 'skipped', detail: `"${name}" already points somewhere else in ${client.file}; rerun with --force to replace it` }
  }
  if (dryRun) return { status: existing ? 'would-replace' : 'would-add', detail: client.file }
  file.mcpServers = { ...servers, [name]: server }
  mkdirSync(dirname(client.file), { recursive: true })
  if (existsSync(client.file)) copyFileSync(client.file, `${client.file}.bak`)
  const temp = `${client.file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`)
  renameSync(temp, client.file)
  return { status: existing ? 'replaced' : 'added', detail: client.file }
}

/** A TOML basic string; JSON's escapes are valid TOML. */
const tomlString = (value) => JSON.stringify(String(value))

/**
 * Codex keeps MCP servers as `[mcp_servers.<name>]` tables in config.toml.
 * Only Synapse's own table is read or written; the rest of the file is kept
 * as it is, comments included.
 */
/** Synapse's table in a Codex config.toml: where it is, and the entry it holds. */
function tomlTable(text, name) {
  const lines = text.split(/\r?\n/)
  const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:${name}|"${name}")\\s*\\]\\s*(#.*)?$`)
  const start = lines.findIndex((line) => header.test(line))
  if (start === -1) return { lines, start, end: start, existing: null }
  let end = start + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1
  const value = (key) => {
    const line = lines.slice(start + 1, end).find((entry) => new RegExp(`^\\s*${key}\\s*=`).test(entry))
    try {
      return line ? JSON.parse(line.slice(line.indexOf('=') + 1).trim()) : undefined
    } catch {
      return undefined
    }
  }
  // Only the env table init writes is read back: { KEY = "value", ... }.
  const envLine = lines.slice(start + 1, end).find((entry) => /^\s*env\s*=/.test(entry))
  let env
  if (envLine) {
    env = {}
    for (const match of envLine.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("(?:[^"\\]|\\.)*")/g)) {
      if (match[1] === 'env') continue
      try {
        env[match[1]] = JSON.parse(match[2])
      } catch {}
    }
  }
  return { lines, start, end, existing: { command: value('command'), args: value('args'), ...(env ? { env } : {}) } }
}

function setupToml(client, name, server, { dryRun, force }) {
  const text = existsSync(client.file) ? readFileSync(client.file, 'utf8') : ''
  const { lines, start, end: tableEnd, existing } = tomlTable(text, name)
  const table = [`[mcp_servers.${name}]`, `command = ${tomlString(server.command)}`, `args = [${server.args.map(tomlString).join(', ')}]`]
  if (server.env) table.push(`env = { ${Object.entries(server.env).map(([key, value]) => `${key} = ${tomlString(value)}`).join(', ')} }`)
  let next
  let replaced = false
  if (start === -1) {
    next = `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text ? '\n' : ''}${table.join('\n')}\n`
  } else {
    let end = tableEnd
    if (sameServer(existing, server)) return { status: 'unchanged', detail: client.file }
    if (!force && !isSynapseEntry(existing)) return { status: 'skipped', detail: `"${name}" already points somewhere else in ${client.file}; rerun with --force to replace it` }
    // Keep a blank line that separated this table from the next one.
    while (end > start + 1 && lines[end - 1].trim() === '') end -= 1
    next = [...lines.slice(0, start), ...table, ...lines.slice(end)].join('\n')
    replaced = true
  }
  if (dryRun) return { status: replaced ? 'would-replace' : 'would-add', detail: client.file }
  writeKeepingBackup(client.file, next)
  return { status: replaced ? 'replaced' : 'added', detail: client.file }
}

/** `claude mcp add` arguments for a user-scope server. */
function claudeAddArgs(name, server) {
  const env = Object.entries(server.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`])
  return ['mcp', 'add', '--scope', 'user', name, ...env, '--', server.command, ...server.args]
}

/** The user-scope entry Claude Code keeps for `name`, or null. */
function claudeEntry(stateFile, name) {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'))?.mcpServers?.[name] ?? null
  } catch {
    return null
  }
}

function setupClaudeCode(client, name, server, { dryRun, force, run }) {
  const add = claudeAddArgs(name, server)
  const shown = `claude ${add.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ')}`
  const existing = client.stateFile ? claudeEntry(client.stateFile, name) : null
  if (existing && sameServer(existing, server)) return { status: 'unchanged', detail: 'user scope (all projects)' }
  if (dryRun) return { status: existing ? 'would-replace' : 'would-add', detail: shown }
  try {
    run(client.bin, add)
    return { status: 'added', detail: 'user scope (all projects)' }
  } catch (error) {
    const message = `${error.stderr ?? ''}${error.stdout ?? ''}${error.message ?? ''}`
    if (/already exists/i.test(message)) {
      // One an earlier init wrote (a bare npx, say) is updated; anything else needs --force.
      if (!force && !isSynapseEntry(existing)) return { status: 'skipped', detail: `"${name}" already exists in Claude Code; rerun with --force to replace it` }
      try {
        run(client.bin, ['mcp', 'remove', '--scope', 'user', name])
        run(client.bin, add)
        return { status: 'replaced', detail: 'user scope (all projects)' }
      } catch (retry) {
        return { status: 'error', detail: String(retry.message).split('\n')[0] }
      }
    }
    return { status: 'error', detail: `${String(error.message).split('\n')[0]}. Run it yourself: ${shown}` }
  }
}

const START = '<!-- synapse:start -->'
const END = '<!-- synapse:end -->'

/**
 * The note `init` keeps in Claude Code's user CLAUDE.md. Measured on fresh
 * Claude Code sessions with project conventions stored only in Synapse: with
 * the MCP server alone they consulted memory in 2 of 10 tasks; with this
 * note, in 9 of 10.
 */
export function memoryNote(name = 'synapse', { tools = 'claude-code' } = {}) {
  const tool = (verb) => (tools === 'claude-code' ? `mcp__${name}__${verb}` : verb)
  const where = tools === 'claude-code' ? 'MCP tools' : `the tools of the \`${name}\` MCP server:`
  return [
    START,
    '## Memory',
    '',
    `Your long-term memory is Synapse (${where} \`${tool('recall')}\` and \`${tool('search')}\`). Before starting a task, recall the user's preferences and the project's conventions, decisions and people that apply to it, one question per recall: a combined question matches no single fact. When you learn a durable fact, \`${tool('remember')}\` it, one fact per call, with a status that will change kept apart from what lasts.`,
    '',
    `Recall also brings hints left by earlier sessions: the next step, ideas and tips. Start from the next step, mention ideas to the user, follow tips. Leave hints with \`${tool('hint')}\`, in the user's language: when the user says what is done or what comes next, or you stop with work unfinished, kind \`next\`; a use case or improvement the user brings up (even if a similar one is noted) or you see, kind \`idea\`; a lesson that will save the next agent time, kind \`tip\`.`,
    '',
    `If no tool of the \`${name}\` MCP server is available (count tools you can search for or load), say once in this session, not in every reply, that the Synapse tools did not load and that \`npx synapse-brain doctor\` shows why, then work without them. Don't save what you would have remembered to another memory or instructions file instead, unless the user asks for that: list it in your reply under **For Synapse**, one durable fact per line as a question and its answer (no one-off task details), so it can be taught once Synapse works. With nothing to keep, leave the list out.`,
    END,
  ].join('\n')
}

/** Write `next` to `file` atomically, keeping a .bak of what was there. */
function writeKeepingBackup(file, next) {
  mkdirSync(dirname(file), { recursive: true })
  if (existsSync(file)) copyFileSync(file, `${file}.bak`)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, next)
  renameSync(temp, file)
}

/**
 * Add or refresh Synapse's note in an app's instructions file, between its
 * markers, leaving the rest of the file alone. With frontMatter (Kiro), a new
 * file starts with it.
 */
export function setupNote({ file, name = 'synapse', tools = 'claude-code', frontMatter = null, dryRun = false }) {
  const note = memoryNote(name, { tools })
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const start = text.indexOf(START)
  const end = text.indexOf(END, start)
  let next
  if (start !== -1 && end !== -1) {
    if (text.slice(start, end + END.length) === note) return { status: 'unchanged', detail: file }
    next = `${text.slice(0, start)}${note}${text.slice(end + END.length)}`
  } else if (!text && frontMatter) {
    next = `---\n${frontMatter}\n---\n\n${note}\n`
  } else {
    next = `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text ? '\n' : ''}${note}\n`
  }
  if (dryRun) return { status: start !== -1 ? 'would-replace' : 'would-add', detail: file }
  writeKeepingBackup(file, next)
  return { status: start !== -1 ? 'replaced' : 'added', detail: file }
}

/** Add or refresh Synapse's note in ~/.claude/CLAUDE.md, leaving the rest of the file alone. */
export function setupClaudeMd({ home = homedir(), file = join(home, '.claude', 'CLAUDE.md'), name = 'synapse', dryRun = false } = {}) {
  return setupNote({ file, name, dryRun })
}

/**
 * What the Claude Code hook puts in front of Claude with every prompt. The
 * CLAUDE.md note is read once, at the start of a session, and can be lost in
 * a long one; this reminder arrives with each message.
 */
export function hookReminder(name = 'synapse', { tools = 'claude-code' } = {}) {
  const lookup = tools === 'claude-code' ? `mcp__${name}__recall or mcp__${name}__search` : `recall (or search) from the ${name} MCP server`
  const store = tools === 'claude-code' ? `mcp__${name}__remember` : 'its remember tool'
  const hint = tools === 'claude-code' ? `mcp__${name}__hint` : 'its hint tool'
  return `Synapse memory: when this message starts a task, or a step needs something the user may have told you before, call ${lookup} for the preferences, conventions, decisions and people that apply to it, one question per call. A reply that needs none of that needs no recall. Use the hints recall brings (next step, ideas, tips). When this message says what is done or what comes next, or you stop with work unfinished, call ${hint} with kind next; a use case the user brings up or a lesson worth keeping is kind idea or tip. Write hints in the language of the user. When you learn a durable fact, call ${store}, one fact per call. If no ${name} tool is available (count tools you can search for or load), say once in this session, not in every reply, that the Synapse tools did not load and that npx synapse-brain doctor shows why, then work without them: list what you would have remembered in your reply under For Synapse, one durable fact per line as a question and its answer (no one-off task details; no list when there is none), not in another memory or instructions file unless the user asks for that.`
}

/**
 * The hook command. Claude Code runs it in sh/Git Bash, or PowerShell on
 * Windows without Git Bash; a single-quoted echo prints the text unchanged
 * in all of them, and starts no Node process on every prompt.
 */
export function hookCommand(name = 'synapse', options = {}) {
  const text = hookReminder(name, options)
  if (/['"`$\\%!]/.test(text)) throw new Error(`hook text cannot be quoted safely: ${text}`)
  return `echo '${text}'`
}

export const isSynapseHook = (hook) => typeof hook?.command === 'string' && hook.command.startsWith("echo 'Synapse memory:")
// `synapse hook prompt` / `synapse hook stop`, however Synapse is launched.
export const isSynapseRunHook = (hook, kind) => typeof hook?.command === 'string' && hook.command.endsWith(` hook ${kind}`) && /synapse-brain|cli\.js/.test(hook.command)

/**
 * The shell command that runs `synapse hook <kind>` the way the app starts
 * Synapse (`server`, from serverCommand): this checkout's cli.js, or npx,
 * with the PATH saved for it. Claude Code runs hooks in sh (Git Bash on
 * Windows). null when a path can't be quoted safely; the reminder still works.
 *
 * npx takes most of a second to start, on every message, so when init runs
 * from an installed package (npx's cache or node_modules) the hook runs that
 * package's cli.js with node directly, about 100 ms. Rerunning init with
 * @latest updates that copy in place. In sh, if the copy is gone (the npm
 * cache was cleared), the hook falls back to npx; Windows, where the hook may
 * run in PowerShell, gets node alone, and doctor says when the copy is gone.
 */
export function hookRunCommand(server, kind, { root = ROOT, platform = process.platform, exists = existsSync } = {}) {
  if (!server?.command || !Array.isArray(server.args) || server.args.at(-1) !== 'mcp') return null
  const viaNpx = /(^|[\\/])npx(\.cmd)?$/i.test(server.command)
  // PowerShell (Windows without Git Bash) can't start a quoted path: a Windows node runs bare.
  const command = /^[a-z]:\\/i.test(server.command) && /node(\.exe)?$/i.test(server.command) ? 'node' : server.command
  // npx would ask the registry on every message; the cached package will do.
  const parts = [command, ...(viaNpx ? ['--prefer-offline'] : []), ...server.args.slice(0, -1), 'hook', kind]
  const unsafe = (part) => /["`$\n]/.test(part)
  // Inside double quotes sh still expands $ and ` and ends at ": refuse those.
  if ([...parts, server.env?.PATH ?? ''].some(unsafe)) return null
  const quote = (part) => (/^[\w@./:=+-]+$/.test(part) ? part : `"${part}"`)
  const path = server.env?.PATH ? `PATH=${quote(server.env.PATH)} ` : ''
  const cli = viaNpx && /[\\/](_npx|node_modules)[\\/]/.test(root) ? (platform === 'win32' ? win32 : posix).join(root, 'src', 'cli.js') : null
  if (cli && exists(cli) && !unsafe(cli)) {
    const direct = `node ${quote(cli)} hook ${kind}`
    if (platform === 'win32') return direct
    return `[ -f ${quote(cli)} ] && ${path}${direct} || ${path}${parts.map(quote).join(' ')}`
  }
  return `${path}${parts.map(quote).join(' ')}`
}

/** The package copy a hook runs directly (see hookRunCommand), or null. */
export function hookCliPath(command) {
  const match = /node ("[^"]+cli\.js"|\S+cli\.js) hook (?:prompt|stop)/.exec(String(command ?? ''))
  if (!match) return null
  const path = match[1].replace(/^"|"$/g, '')
  return /[\\/](_npx|node_modules)[\\/]/.test(path) ? path : null
}

/**
 * Add or refresh a UserPromptSubmit hook that reminds the agent to use Synapse
 * with every prompt: in Claude Code's user settings.json, or in Codex's
 * hooks.json, which has the same shape ({ hooks: { UserPromptSubmit: [...] } })
 * and also adds a command's output to the model's context. Other settings and
 * hooks are kept; a file that is not valid JSON is left alone.
 */
export function setupClaudeHook({ file, name = 'synapse', dryRun = false, tools = 'claude-code', server = null }) {
  let settings = {}
  if (existsSync(file)) {
    const text = readFileSync(file, 'utf8')
    try {
      settings = text.trim() ? JSON.parse(text) : {}
    } catch (error) {
      return { status: 'error', detail: `${file} is not valid JSON, left unchanged (${error.message})` }
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { status: 'error', detail: `${file} is not a JSON object, left unchanged` }
  }
  // Claude Code also gets the hooks that do the work themselves: recall with
  // each message, and a next step asked for before a session that changed
  // files stops. The reminder stays, apart, in case Node can't start.
  const prompt = tools === 'claude-code' ? hookRunCommand(server, 'prompt') : null
  const stop = tools === 'claude-code' ? hookRunCommand(server, 'stop') : null
  const wanted = {
    UserPromptSubmit: [{ type: 'command', command: hookCommand(name, { tools }) }, ...(prompt ? [{ type: 'command', command: prompt, timeout: 5 }] : [])],
    Stop: stop ? [{ type: 'command', command: stop, timeout: 5 }] : [],
  }
  const ours = (hook, event) => isSynapseHook(hook) || isSynapseRunHook(hook, event === 'Stop' ? 'stop' : 'prompt')
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}
  const current = (event) => (Array.isArray(hooks[event]) ? hooks[event] : []).flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : [])).filter((hook) => ours(hook, event))
  const same = Object.entries(wanted).every(([event, list]) => JSON.stringify(current(event)) === JSON.stringify(list))
  if (same) return { status: 'unchanged', detail: file }
  const had = Object.keys(wanted).some((event) => current(event).length)
  if (dryRun) return { status: had ? 'would-replace' : 'would-add', detail: file }
  const next = { ...hooks }
  for (const [event, list] of Object.entries(wanted)) {
    // Drop any older Synapse hook (an earlier wording), keep everyone else's.
    const kept = (Array.isArray(hooks[event]) ? hooks[event] : [])
      .map((group) => (Array.isArray(group?.hooks) ? { ...group, hooks: group.hooks.filter((hook) => !ours(hook, event)) } : group))
      .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length)
    const groups = [...kept, ...list.map((hook) => ({ hooks: [hook] }))]
    if (groups.length) next[event] = groups
    else delete next[event]
  }
  settings.hooks = next
  writeKeepingBackup(file, `${JSON.stringify(settings, null, 2)}\n`)
  return { status: had ? 'replaced' : 'added', detail: file }
}

/**
 * Set up every detected app, or the ones named in `only`. With `all`, apps
 * that were not detected are included too (useful with dryRun).
 */
export function runInit(options = {}) {
  const {
    name = 'synapse',
    only = [],
    all = false,
    dryRun = false,
    force = false,
    claudeMd = true,
    hook = true,
    dashboardAtLogin = false,
    run = defaultRun,
    server = serverCommand(),
  } = options
  const clients = knownClients(options)
  const unknown = only.filter((id) => !clients.some((client) => client.id === id))
  if (unknown.length) throw new Error(`unknown app: ${unknown.join(', ')}. Known: ${clients.map((c) => c.id).join(', ')}`)

  const results = []
  for (const client of clients) {
    if (only.length && !only.includes(client.id)) continue
    let detected
    if (client.kind === 'cli') {
      const found = findBinary(client.bin, client.fallbacks ?? [], run)
      if (found) client.bin = found
      detected = Boolean(found)
    } else {
      detected = (client.detect ?? [client.dir]).some((dir) => existsSync(dir))
    }
    if (!detected && !all && !only.length) {
      results.push({ id: client.id, name: client.name, status: 'not-found' })
      continue
    }
    const result =
      client.kind === 'cli'
        ? detected
          ? setupClaudeCode(client, name, server, { dryRun, force, run })
          : { status: dryRun ? 'would-add' : 'not-found', detail: `claude ${claudeAddArgs(name, server).join(' ')}` }
        : client.kind === 'toml'
          ? setupToml(client, name, server, { dryRun, force })
          : setupJson(client, name, server, { dryRun, force })
    results.push({ id: client.id, name: client.name, ...result })
    // Agents rarely reach for memory on their own; a note in their user
    // instructions fixes that. Only where Synapse is actually set up.
    const ready = ['added', 'replaced', 'unchanged', 'would-add', 'would-replace'].includes(result.status)
    if (claudeMd && detected && ready) {
      if (client.id === 'claude-code') {
        results.push({ id: 'claude-md', name: 'CLAUDE.md', ...setupClaudeMd({ file: client.claudeMd, name, dryRun }) })
      } else if (client.note) {
        results.push({ id: `${client.id}-note`, name: client.note.label, ...setupNote({ file: client.note.file, tools: client.note.tools, frontMatter: client.note.frontMatter, name, dryRun }) })
      }
    }
    // The note can be skipped or lost in a long session; a hook reminds
    // Claude Code with every prompt.
    if (client.id === 'claude-code' && hook && detected && ready) {
      results.push({ id: 'claude-hook', name: 'Claude Code hook', ...setupClaudeHook({ file: client.settings, name, dryRun, server }) })
    } else if (client.hook && hook && detected && ready) {
      const outcome = setupClaudeHook({ file: client.hook.file, name, dryRun, tools: client.hook.tools })
      const fresh = ['added', 'replaced', 'would-add', 'would-replace'].includes(outcome.status)
      results.push({ id: `${client.id}-hook`, name: client.hook.label, ...outcome, ...(fresh && client.hook.trust ? { detail: `${outcome.detail} (${client.hook.trust})` } : {}) })
    }
  }
  // The login items are refreshed like the app entries: a plist or unit an
  // earlier init wrote (before 0.3.0, with a bare `npx` launchd can't find)
  // is brought up to date without --dashboard-at-login. Only that flag adds
  // one where there is none.
  const login = {
    server,
    home: options.home ?? homedir(),
    platform: options.platform ?? process.platform,
    env: options.env ?? process.env,
    logDir: options.logDir ?? synapseHome(),
    uid: options.uid,
  }
  const installed = (plan) => Boolean(plan) && (plan.files ?? [plan]).some(({ file }) => existsSync(file))
  if (dashboardAtLogin || installed(autostartPlan(login))) {
    results.push({ id: 'dashboard-login', name: 'Memory map', ...setupAutostart({ ...login, dryRun, run }) })
  }
  // A server that dies after a Node or system update, with nobody looking,
  // is found by a check on a timer, which shows on the memory map.
  if (dashboardAtLogin || installed(doctorTimerPlan(login))) {
    results.push({ id: 'doctor-timer', name: 'Health check', ...setupDoctorTimer({ ...login, dryRun, run }) })
  }
  return { server, results }
}

const LABEL = {
  added: 'added',
  replaced: 'replaced',
  unchanged: 'already set up',
  'would-add': 'would add',
  'would-replace': 'would replace',
  skipped: 'skipped',
  error: 'error',
  'not-found': 'not found',
}

export function formatInit({ server, results }, { dryRun = false, dashboard = 'http://127.0.0.1:4319' } = {}) {
  const lines = [dryRun ? 'Synapse init (dry run, nothing written)' : 'Synapse init', '']
  lines.push(`  server: ${server.command} ${server.args.join(' ')}`, '')
  for (const result of results) {
    const mark = { added: '✓', replaced: '✓', unchanged: '✓', 'would-add': '•', 'would-replace': '•', skipped: '!', error: '✗', 'not-found': '–' }[result.status]
    lines.push(`  ${mark} ${result.name.padEnd(17)} ${LABEL[result.status]}${result.detail ? `  ${result.detail}` : ''}`)
  }
  const changed = results.some((result) => ['added', 'replaced'].includes(result.status))
  lines.push('')
  if (changed) lines.push('Next: restart those apps, then ask your agent to remember something.')
  if (!results.some((result) => result.status !== 'not-found')) {
    lines.push(`No supported app found. Name one with --client ${knownClients().map((client) => client.id).join('|')}.`)
  }
  const timer = results.find((result) => result.id === 'doctor-timer')
  if (timer?.remove) lines.push(`Health check: every six hours, shown on the memory map. To stop it: ${timer.remove}`)
  lines.push('Better recall: install Ollama and run `ollama pull embeddinggemma`. Synapse uses it automatically.')
  // Last, and set apart: the one thing to try after setup. People who never
  // open the map don't know it exists.
  const login = results.find((result) => result.id === 'dashboard-login')
  lines.push('', 'See what your agents remember:  npx synapse-brain open')
  lines.push(`  The memory map (${dashboard}): every fact and how they link, the notes agents leave each other, and what waits for your review. Private to your account.`)
  if (login?.remove) lines.push(`  Started at every login. To stop that: ${login.remove}`)
  else if (!login) lines.push('  `open` starts it when no agent app has it running; init with --dashboard-at-login keeps it on.')
  return `${lines.join('\n')}\n`
}

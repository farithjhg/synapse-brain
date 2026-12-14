import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

/**
 * Standing rules: facts that kept helping, written into an agent app's
 * instructions file so they apply every time instead of depending on recall.
 * They live in a marked section of the file; everything else is left alone.
 * Removing a line from the section makes the fact a plain memory again.
 */

const START = '<!-- synapse:rules:start -->'
const END = '<!-- synapse:rules:end -->'
const HEADER = [
  '## Rules learned by Synapse',
  '',
  'These facts helped again and again, so they apply every time. Delete a line to make it a memory again.',
  '',
]

const marker = (id) => `<!-- synapse:${id} -->`

/**
 * Folders that hold temporary clones: the system temp folder (and, on macOS,
 * the per-user temp folders under /var/folders). Orchestrators such as
 * Symphony run each task in a fresh clone there and delete it afterwards, so
 * a rule written there would be lost, or slip into that task's pull request.
 */
export function temporaryRoots({ platform = process.platform, temp = tmpdir() } = {}) {
  const roots = new Set([resolve(temp)])
  try {
    roots.add(realpathSync(temp))
  } catch {}
  if (platform !== 'win32') for (const root of ['/tmp', '/private/tmp', '/var/tmp']) roots.add(root)
  if (platform === 'darwin') for (const root of ['/var/folders', '/private/var/folders']) roots.add(root)
  return [...roots]
}

/** Whether a folder is inside one of `roots`. */
export function isTemporaryFolder(folder, roots = temporaryRoots()) {
  if (!folder) return false
  const path = resolve(String(folder))
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  return roots.some((root) => {
    const base = fold(resolve(root))
    const target = fold(path)
    return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep)
  })
}

/** The instructions file of a project folder: CLAUDE.md, else an existing AGENTS.md, else a new CLAUDE.md. */
export function rulesFileFor(folder) {
  const claude = join(folder, 'CLAUDE.md')
  if (existsSync(claude)) return claude
  const agents = join(folder, 'AGENTS.md')
  return existsSync(agents) ? agents : claude
}

/** The user's own instructions file, for global facts: Claude Code's CLAUDE.md. */
export function globalRulesFile({ env = process.env, home = homedir() } = {}) {
  return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'CLAUDE.md')
}

/**
 * Where a global rule is also written, so it reaches every app the user has,
 * not only Claude Code: Codex's global AGENTS.md (its AGENTS.override.md when
 * that is the one Codex reads), and a Kiro steering file that is always
 * included. Only for apps that are installed (their folder exists).
 */
export function globalRuleMirrors({ env = process.env, home = homedir() } = {}) {
  const mirrors = []
  const codex = env.CODEX_HOME || join(home, '.codex')
  if (existsSync(codex)) {
    const override = join(codex, 'AGENTS.override.md')
    const useOverride = existsSync(override) && readFileSync(override, 'utf8').trim() !== ''
    mirrors.push({ app: 'Codex', file: useOverride ? override : join(codex, 'AGENTS.md') })
  }
  const kiro = join(home, '.kiro')
  if (existsSync(kiro)) mirrors.push({ app: 'Kiro', file: join(kiro, 'steering', 'synapse-rules.md'), frontMatter: 'inclusion: always' })
  return mirrors
}

/** One line of the section: the question and its answer, on one line. */
export function ruleLine(neuron) {
  const flat = (text, max) => {
    const value = String(text ?? '').replace(/\s+/g, ' ').replace(/<!--|-->/g, '').trim()
    return value.length > max ? `${value.slice(0, max - 1)}…` : value
  }
  return `- ${flat(neuron.question, 200)} ${flat(neuron.answer, 400)} ${marker(neuron.id)}`
}

function read(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  if (existsSync(file)) copyFileSync(file, `${file}.bak`)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text)
  renameSync(temp, file)
}

function section(text) {
  const start = text.indexOf(START)
  const end = start === -1 ? -1 : text.indexOf(END, start)
  return start === -1 || end === -1 ? null : { start, end: end + END.length, body: text.slice(start, end + END.length) }
}

/** Whether the file's rules section still holds the fact's line. */
export function hasRule(file, id) {
  const found = section(read(file))
  return Boolean(found && found.body.includes(marker(id)))
}

/** Add (or refresh) a fact's line in the rules section, creating the section if needed. */
export function addRule(file, neuron, { frontMatter = null } = {}) {
  const text = read(file)
  const line = ruleLine(neuron)
  const found = section(text)
  let next
  if (found) {
    const lines = found.body.split('\n').filter((row) => !row.includes(marker(neuron.id)))
    lines.splice(lines.length - 1, 0, line)
    next = `${text.slice(0, found.start)}${lines.join('\n')}${text.slice(found.end)}`
  } else {
    const block = [START, ...HEADER, line, END].join('\n')
    const start = !text.trim() && frontMatter ? `---\n${frontMatter}\n---\n` : text
    next = `${start}${start && !start.endsWith('\n') ? '\n' : ''}${start ? '\n' : ''}${block}\n`
  }
  if (next !== text) write(file, next)
  return { file, line }
}

/** Take a fact's line out of the rules section; the section goes when its last line does. */
export function removeRule(file, id) {
  const text = read(file)
  const found = section(text)
  if (!found || !found.body.includes(marker(id))) return false
  const lines = found.body.split('\n').filter((row) => !row.includes(marker(id)))
  const empty = !lines.some((row) => /<!-- synapse:(?!rules:)/.test(row))
  let next
  if (empty) {
    const before = text.slice(0, found.start).replace(/\n+$/, '')
    const after = text.slice(found.end).replace(/^\n+/, '')
    next = before && after ? `${before}\n\n${after}` : `${before}${after}${before || after ? '\n' : ''}`
    next = next.replace(/\n+$/, '\n')
  } else {
    next = `${text.slice(0, found.start)}${lines.join('\n')}${text.slice(found.end)}`
  }
  // Nothing left but front matter (a steering file Synapse made): remove it.
  if (/^---\n[^]*?\n---\s*$/.test(next) || !next.trim()) {
    if (existsSync(file)) copyFileSync(file, `${file}.bak`)
    rmSync(file, { force: true })
    return true
  }
  write(file, next)
  return true
}

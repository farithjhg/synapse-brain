/**
 * Which project a fact belongs to. A project is keyed by its git remote
 * (github.com/owner/repo), so every clone of a repository shares one memory;
 * a repository without a remote is keyed by its folder. Outside a git
 * repository there is no project and every fact is global.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const MAX_KEY = 200

/** The folder holding `.git` at or above `start`, or null. */
export function gitRoot(start) {
  let dir = resolve(start)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * The branch checked out at a repository root, read from HEAD without running
 * git; a worktree has a HEAD of its own. '' for a detached HEAD, no root, or no git.
 */
export function gitBranch(root) {
  if (!root) return ''
  try {
    let gitDir = join(root, '.git')
    if (!statSync(gitDir).isDirectory()) {
      // A worktree or submodule: ".git" is a file that says "gitdir: <path>".
      const pointer = readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
      if (!pointer) return ''
      gitDir = isAbsolute(pointer) ? pointer : resolve(root, pointer)
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8')
    return head.match(/^ref:\s*refs\/heads\/(.+)$/m)?.[1]?.trim().slice(0, MAX_KEY) ?? ''
  } catch {
    return ''
  }
}

/** The git config file of a repository: .git/config, or a worktree's common dir. */
function gitConfigFile(root) {
  const dotGit = join(root, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return join(dotGit, 'config')
    // A worktree or submodule: ".git" is a file that says "gitdir: <path>".
    const pointer = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
    if (!pointer) return null
    const gitDir = isAbsolute(pointer) ? pointer : resolve(root, pointer)
    const common = existsSync(join(gitDir, 'commondir')) ? resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()) : gitDir
    return join(common, 'config')
  } catch {
    return null
  }
}

/** The URL of the `origin` remote (else the first remote) in a git config, or null. */
export function remoteUrl(configText) {
  const remotes = []
  let current = null
  for (const line of String(configText).split(/\r?\n/)) {
    const section = line.match(/^\s*\[\s*remote\s+"([^"]+)"\s*\]/)
    if (section) {
      current = section[1]
      continue
    }
    if (/^\s*\[/.test(line)) {
      current = null
      continue
    }
    const url = current && line.match(/^\s*url\s*=\s*(.+?)\s*$/)?.[1]
    if (url) remotes.push({ name: current, url })
  }
  return (remotes.find((remote) => remote.name === 'origin') ?? remotes[0])?.url ?? null
}

/**
 * A remote URL as a project key: host/path, lowercase, with no scheme, user,
 * port or ".git". git@github.com:Owner/Repo.git and
 * https://github.com/owner/repo give the same key.
 */
export function normalizeRemote(url) {
  let text = String(url ?? '').trim()
  if (!text) return null
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '') // scheme
  text = text.replace(/^[^@/]+@/, '') // user@
  text = text.replace(/^([^/:]+):(?!\d+\/)/, '$1/') // scp-like host:path
  text = text.replace(/^([^/:]+):\d+\//, '$1/') // port
  text = text.replace(/\.git\/?$/i, '').replace(/\/+$/, '')
  return text.toLowerCase().slice(0, MAX_KEY) || null
}

/** A folder path as a key: forward slashes, no trailing slash. */
const pathKey = (path) => resolve(path).replace(/\\/g, '/').replace(/\/+$/, '').slice(0, MAX_KEY)

/** The project key of a git repository root. */
/**
 * The main worktree of a linked one, so a repository with no remote is one
 * project in all its worktrees: the folder holding the common ".git" the
 * config file is in. Null when that isn't a ".git" folder (a submodule).
 */
function mainWorktree(root, config) {
  if (!config) return null
  const common = dirname(config)
  if (basename(common) !== '.git') return null
  const main = dirname(common)
  return main === resolve(root) ? null : main
}

function keyOfRoot(root) {
  const config = gitConfigFile(root)
  let url = null
  try {
    url = config ? remoteUrl(readFileSync(config, 'utf8')) : null
  } catch {}
  return normalizeRemote(url) ?? pathKey(mainWorktree(root, config) ?? root)
}

/**
 * The project a folder belongs to, or null outside a git repository (a home
 * folder, a scratch folder). Used for the folder an agent app starts Synapse in.
 */
export function projectOfFolder(folder) {
  if (!folder) return null
  const root = gitRoot(folder)
  return root ? keyOfRoot(root) : null
}

/**
 * The project an agent named: a folder on this computer (resolved to its
 * repository), a remote URL, or a plain name. 'global' or '' means none.
 */
export function resolveProject(value) {
  const text = String(value ?? '').trim()
  if (!text || /^global$/i.test(text)) return null
  if ((isAbsolute(text) || /^~[\\/]/.test(text)) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const path = text.startsWith('~') ? join(process.env.HOME || process.env.USERPROFILE || '', text.slice(2)) : text
    if (existsSync(path)) {
      const root = gitRoot(path)
      return root ? keyOfRoot(root) : pathKey(path)
    }
    return pathKey(path)
  }
  if (/[:@]/.test(text) || /\.git$/i.test(text)) return normalizeRemote(text)
  return text.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase().slice(0, MAX_KEY)
}

/** How a project key is shown: owner/repo for a hosted remote, else the key. */
export function projectLabel(key) {
  if (!key) return 'global'
  const parts = key.split('/')
  return parts.length >= 3 && parts[0].includes('.') ? parts.slice(1).join('/') : key
}

/**
 * Online mode: one server, many people, each with a private memory.
 *
 * - An account is a name plus a secret token. Only a hash of the token is
 *   stored, so a leaked database does not leak access.
 * - Each account has its own SQLite file under <dataDir>/users/<id>/, opened
 *   when used and closed when idle. Accounts never share a database.
 * - Agents connect to /mcp/<token> (or /mcp with "Authorization: Bearer
 *   <token>") using MCP's Streamable HTTP transport with JSON replies.
 * - People open their memory map at /m/<token>/. Server settings cannot be
 *   changed from there.
 * - Tokens in URLs never leave the page: Referrer-Policy is no-referrer, and
 *   request logs redact them.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, statfsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { ownerOnly } from './db.js'
import { extname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Brain } from './brain.js'
import { Embedder } from './embedder.js'
import { handleApi } from './http.js'
import { createMcpHandler } from './mcp.js'

export const CLOUD_DEFAULTS = {
  host: '0.0.0.0',
  port: 8787,
  publicUrl: '',
  maxOpenMemories: 200,
  idleCloseMs: 10 * 60_000,
  maxFactsPerMemory: 20_000,
  signupsPerHourPerIp: 10,
  // Sign-up stops (503) past this many memories, or with less free disk than
  // this, so a public server can't fill its disk. Existing memories keep
  // working; nothing is deleted on its own.
  maxAccounts: 1000,
  minFreeMb: 1024,
  requestsPerMinutePerMemory: 240,
  // A memory with a live map open is never closed, so one token must not be
  // able to hold it (and the open-memory cap) with endless streams.
  maxEventStreamsPerMemory: 5,
  maxBodyBytes: 1_000_000,
  maxBatch: 50,
  // Only behind a reverse proxy you run: then the address it appends to
  // X-Forwarded-For, and its X-Forwarded-Proto, are believed.
  trustProxy: false,
}

/** A path part decoded, or '' when it is malformed (%zz): an unknown token, not a server error. */
function safeDecode(part) {
  try {
    return decodeURIComponent(part)
  } catch {
    return ''
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

const TOKEN_RE = /^syn_[A-Za-z0-9_-]{43}$/

export const hashToken = (token) => createHash('sha256').update(token).digest('hex')
export const newToken = () => `syn_${randomBytes(32).toString('base64url')}`
const redact = (text) => String(text).replace(/syn_[A-Za-z0-9_-]{8,}/g, 'syn_…')

function send(response, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body)
  const payload = isJson ? JSON.stringify(body) : body
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  })
  response.end(payload)
}

async function readBody(request, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('request body too large'), { status: 413 })
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { status: 400 })
  }
}

/**
 * Fixed-window counters, enough to stop a runaway agent or a signup flood.
 * `cost` counts a batch of N messages as N requests. When too many keys are
 * tracked, expired windows go first, then the oldest; live counts are never
 * reset wholesale, so a flood of new keys cannot wipe everyone's limits.
 */
export class RateLimiter {
  constructor(limit, windowMs, maxKeys = 50_000) {
    this.limit = limit
    this.windowMs = windowMs
    this.maxKeys = maxKeys
    this.counts = new Map()
  }

  allow(key, now = Date.now(), cost = 1) {
    const entry = this.counts.get(key)
    if (!entry || now - entry.start >= this.windowMs) {
      this.counts.delete(key)
      this.counts.set(key, { start: now, n: cost })
      if (this.counts.size > this.maxKeys) this.prune(now)
      return cost <= this.limit
    }
    entry.n += cost
    return entry.n <= this.limit
  }

  prune(now) {
    for (const [key, entry] of this.counts) if (now - entry.start >= this.windowMs) this.counts.delete(key)
    // Map order is insertion order, so the first keys are the oldest windows.
    for (const key of this.counts.keys()) {
      if (this.counts.size <= this.maxKeys) break
      this.counts.delete(key)
    }
  }
}

/** The client address: the socket's, or the one a trusted proxy appended last. */
export function clientIp(request, trustProxy) {
  if (trustProxy) {
    const hops = String(request.headers['x-forwarded-for'] ?? '').split(',').map((hop) => hop.trim()).filter(Boolean)
    if (hops.length > 0) return hops[hops.length - 1]
  }
  return request.socket.remoteAddress || '?'
}

/** Free disk space under `dir`, in MB; Infinity when the system won't say. */
export function freeMb(dir) {
  try {
    const stats = statfsSync(dir)
    return (Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024)
  } catch {
    return Infinity
  }
}

/** Bytes used by a folder and everything under it. */
function folderBytes(dir) {
  let total = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      total += entry.isDirectory() ? folderBytes(path) : statSync(path).size
    }
  } catch {}
  return total
}

/**
 * The memories on a server, for its operator: least recently used first,
 * with their size. `inactiveDays` keeps those unused for that long.
 */
export function listAccounts({ dataDir, inactiveDays = 0, now = Date.now() }) {
  const accounts = new AccountStore(join(dataDir, 'accounts.db'))
  try {
    const cutoff = now - inactiveDays * 24 * 60 * 60 * 1000
    return accounts
      .list()
      .filter((account) => !inactiveDays || (account.lastSeenAt ?? account.createdAt) < cutoff)
      .map((account) => ({ ...account, bytes: folderBytes(join(dataDir, 'users', account.id)) }))
  } finally {
    accounts.close()
  }
}

/** Delete one memory: its account and its folder. Stop the server first. */
export function removeAccount({ dataDir, id }) {
  if (!/^u_[A-Za-z0-9_-]+$/.test(String(id))) throw new Error(`not an account id: ${id}`)
  const accounts = new AccountStore(join(dataDir, 'accounts.db'))
  try {
    if (!accounts.list().some((account) => account.id === id)) return false
    accounts.remove(id)
    rmSync(join(dataDir, 'users', id), { recursive: true, force: true })
    return true
  } finally {
    accounts.close()
  }
}

/** Accounts: id, display name, token hash. */
export class AccountStore {
  constructor(path) {
    if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600))
    ownerOnly(path)
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    this.db.exec(`CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER
    )`)
  }

  create(name, now = Date.now()) {
    const token = newToken()
    const id = `u_${randomBytes(9).toString('base64url')}`
    this.db.prepare('INSERT INTO accounts (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(id, name, hashToken(token), now)
    return { id, name, token }
  }

  byToken(token) {
    if (!TOKEN_RE.test(String(token ?? ''))) return null
    const hash = hashToken(token)
    const row = this.db.prepare('SELECT id, name, token_hash, created_at FROM accounts WHERE token_hash = ?').get(hash)
    // Found by the token's SHA-256: no comparison of the token itself can leak.
    if (!row) return null
    return { id: row.id, name: row.name, createdAt: row.created_at }
  }

  touch(id, now = Date.now()) {
    this.db.prepare('UPDATE accounts SET last_seen_at = ? WHERE id = ?').run(now, id)
  }

  remove(id) {
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
  }

  count() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n
  }

  /** Every account, least recently used first. */
  list() {
    return this.db
      .prepare('SELECT id, name, created_at, last_seen_at FROM accounts ORDER BY COALESCE(last_seen_at, created_at), id')
      .all()
      .map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at, lastSeenAt: row.last_seen_at ?? null }))
  }

  close() {
    this.db.close()
  }
}

/**
 * The online server. `config` is a normal Synapse config (embedding and
 * retrieval settings apply to everyone); `options` override CLOUD_DEFAULTS.
 */
export function createCloudServer({ config, options = {} }) {
  const settings = { ...CLOUD_DEFAULTS, ...(config.cloud ?? {}), ...options }
  const dataDir = config.paths.dataDir
  mkdirSync(join(dataDir, 'users'), { recursive: true })
  const accounts = new AccountStore(join(dataDir, 'accounts.db'))
  const webDir = config.paths.webDir
  const cloudDir = join(webDir, 'cloud')
  const open = new Map() // account id -> { brain, mcp, lastUsed }
  const signups = new RateLimiter(settings.signupsPerHourPerIp, 3_600_000)
  let lastFullWarning = 0

  /** Why sign-up is closed now, or null. Logged at most once an hour. */
  function signupClosed(now = Date.now()) {
    const reason =
      accounts.count() >= settings.maxAccounts
        ? `it holds ${settings.maxAccounts} memories, the most it is set to hold (cloud.maxAccounts)`
        : freeMb(dataDir) < settings.minFreeMb
          ? `less than ${settings.minFreeMb} MB of disk is free (cloud.minFreeMb)`
          : null
    if (reason && now - lastFullWarning > 3_600_000) {
      lastFullWarning = now
      console.error(`[synapse] sign-up is closed: ${reason}. See \`synapse cloud accounts\` for inactive memories.`)
    }
    return reason
  }
  const calls = new RateLimiter(settings.requestsPerMinutePerMemory, 60_000)
  let publicUrl = settings.publicUrl
  // One embedder for every memory: one connection to Ollama, one availability check.
  const embedder = options.embedder ?? new Embedder(config.embedding)

  function memoryFor(account) {
    let entry = open.get(account.id)
    if (!entry) {
      if (open.size >= settings.maxOpenMemories) closeIdle(settings.idleCloseMs, open.size - settings.maxOpenMemories + 1)
      const dir = join(dataDir, 'users', account.id)
      mkdirSync(dir, { recursive: true })
      const tenantConfig = {
        ...config,
        llm: { ...config.llm, enabled: false },
        limits: { ...(config.limits ?? {}), maxFacts: settings.maxFactsPerMemory },
        paths: {
          ...config.paths,
          dataDir: dir,
          dbPath: join(dir, 'synapse.db'),
          runtimePath: join(dir, 'runtime.json'),
        },
        runtime: {},
      }
      const brain = new Brain({ config: tenantConfig, embedder, rulesFiles: false })
      // Hosted memories never show server file paths.
      const stats = brain.stats.bind(brain)
      brain.stats = () => {
        const value = stats()
        delete value.brain.dbPath
        delete value.brain.dashboardUrl
        return value
      }
      entry = { brain, config: tenantConfig, mcp: createMcpHandler({ brain }), lastUsed: Date.now(), busy: 0 }
      open.set(account.id, entry)
    }
    entry.lastUsed = Date.now()
    return entry
  }

  /**
   * Close memories idle for idleMs, and if `atLeast` is set, close that many
   * more, least recently used first. A memory that is answering a request, or
   * that has a live map open, is never closed. If every memory is in use, the
   * cap is exceeded for a moment rather than breaking a request.
   */
  function closeIdle(idleMs = settings.idleCloseMs, atLeast = 0) {
    const now = Date.now()
    const byAge = [...open.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    let closed = 0
    for (const [id, entry] of byAge) {
      if (entry.busy > 0 || entry.brain.events.listenerCount('event') > 0) continue
      if (now - entry.lastUsed < idleMs && closed >= atLeast) continue
      entry.brain.close()
      open.delete(id)
      closed += 1
    }
    return closed
  }

  /** Run fn with an open memory that cannot be closed until fn finishes. */
  async function withMemory(account, fn) {
    const entry = memoryFor(account)
    entry.busy += 1
    try {
      return await fn(entry)
    } finally {
      entry.busy -= 1
      entry.lastUsed = Date.now()
    }
  }
  const sweeper = setInterval(() => closeIdle(), 60_000)
  sweeper.unref()

  // Behind a proxy (most hosts), X-Forwarded-Proto says whether links are https.
  const base = (request) => {
    if (publicUrl) return publicUrl
    const forwarded = settings.trustProxy ? String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() : ''
    const proto = forwarded === 'https' ? 'https' : 'http'
    return `${proto}://${request.headers.host ?? `localhost:${settings.port}`}`
  }
  const linksFor = (request, token) => {
    const root = base(request).replace(/\/+$/, '')
    return { mcpUrl: `${root}/mcp/${token}`, mapUrl: `${root}/m/${token}/`, connectUrl: `${root}/m/${token}/connect` }
  }

  async function serveFile(response, dir, relative, transform, status = 200) {
    const filePath = resolve(dir, `.${sep}${relative}`)
    if (!filePath.startsWith(resolve(dir) + sep)) return send(response, 403, { error: 'forbidden' })
    try {
      let body = await readFile(filePath)
      if (transform) body = Buffer.from(transform(body.toString('utf8')))
      send(response, status, body, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' })
    } catch {
      send(response, 404, { error: 'not found' })
    }
  }

  async function handleMcp(request, response, account) {
    if (request.method === 'GET') return send(response, 405, { error: 'This server replies to POST only (no server-sent stream).' }, { allow: 'POST, DELETE' })
    if (request.method === 'DELETE') return send(response, 200, { ok: true })
    if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' }, { allow: 'POST, DELETE' })
    const message = await readBody(request, settings.maxBodyBytes)
    const items = Array.isArray(message) ? message : [message]
    if (items.length > settings.maxBatch) return send(response, 413, { error: `A batch may hold at most ${settings.maxBatch} messages.` })
    // Every message in a batch counts against the limit, not just the request.
    if (!calls.allow(account.id, Date.now(), Math.max(1, items.length))) {
      return send(response, 429, { error: 'Too many requests for this memory; slow down.' }, { 'retry-after': '30' })
    }
    // An initialize opens a session: its id comes back in Mcp-Session-Id and
    // the client sends it with each later message, so a recall can be put
    // down to the client that initialize named. Nothing else depends on it.
    const opens = items.some((item) => item?.method === 'initialize')
    const session = opens ? randomBytes(16).toString('hex') : String(request.headers['mcp-session-id'] ?? '').slice(0, 128)
    const replies = await withMemory(account, async ({ mcp }) => {
      const out = []
      for (const item of items) {
        const reply = await mcp(item, { session })
        if (reply) out.push(reply)
      }
      return out
    })
    accounts.touch(account.id)
    if (replies.length === 0) {
      response.writeHead(202, SECURITY_HEADERS)
      return response.end()
    }
    return send(response, 200, Array.isArray(message) ? replies : replies[0], opens ? { 'mcp-session-id': session } : {})
  }

  async function handleMemoryPage(request, response, account, token, rest, url) {
    if (rest === '') return send(response, 308, '', { location: `/m/${token}/` })
    if (rest.startsWith('/api/')) {
      if (!calls.allow(account.id)) return send(response, 429, { error: 'Too many requests; slow down.' })
      if (rest === '/api/account' && request.method === 'DELETE') {
        entryClose(account.id)
        accounts.remove(account.id)
        rmSync(join(dataDir, 'users', account.id), { recursive: true, force: true })
        return send(response, 200, { deleted: true })
      }
      if (request.method === 'POST') {
        const type = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
        if (type !== 'application/json') return send(response, 415, { error: 'content-type must be application/json' })
      }
      if (rest === '/api/events' && request.method === 'GET') {
        const streams = open.get(account.id)?.brain.events.listenerCount('event') ?? 0
        if (streams >= settings.maxEventStreamsPerMemory) {
          return send(response, 429, { error: `This memory already has ${settings.maxEventStreamsPerMemory} live maps open; close one first.` }, { 'retry-after': '30' })
        }
      }
      return withMemory(account, async ({ brain, config: tenantConfig }) => {
        if (rest === '/api/account' && request.method === 'GET') {
          return send(response, 200, { name: account.name, createdAt: account.createdAt, ...linksFor(request, token), facts: brain.store.countNeurons() })
        }
        if (await handleApi(request, response, { brain, config: tenantConfig, url, pathname: rest, online: true })) return
        return send(response, 404, { error: 'not found' })
      })
    }
    if (request.method !== 'GET') return send(response, 405, { error: 'method not allowed' })
    if (rest === '/') return serveFile(response, webDir, 'index.html', (html) => html.replace('<body', '<body data-online="1"'))
    if (rest === '/connect') return serveFile(response, cloudDir, 'connect.html')
    if (rest === '/settings') return send(response, 308, '', { location: `/m/${token}/connect` })
    return serveFile(response, webDir, rest.slice(1))
  }

  function entryClose(id) {
    const entry = open.get(id)
    if (!entry) return
    entry.brain.close()
    open.delete(id)
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://local')
    const path = url.pathname
    try {
      if (path === '/health') return send(response, 200, { ok: true, memoriesOpen: open.size })

      if (path === '/api/signup') {
        if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' })
        const type = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
        if (type !== 'application/json') return send(response, 415, { error: 'content-type must be application/json' })
        const ip = clientIp(request, settings.trustProxy)
        if (signupClosed()) return send(response, 503, { error: 'This server is not taking new memories right now. Existing memories still work. Try again later, or run your own: npx synapse-brain init.' })
        if (!signups.allow(ip)) return send(response, 429, { error: 'Too many new memories from this address; try again in an hour.' })
        const body = await readBody(request, 10_000)
        const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
        if (!name) return send(response, 400, { error: 'Give your memory a name.' })
        const account = accounts.create(name)
        return send(response, 201, { name: account.name, token: account.token, ...linksFor(request, account.token) })
      }

      // MCP: /mcp/<token>, or /mcp with a bearer token.
      if (path === '/mcp' || path.startsWith('/mcp/')) {
        const fromPath = path.startsWith('/mcp/') ? safeDecode(path.slice(5)) : ''
        const bearer = String(request.headers.authorization ?? '').match(/^Bearer\s+(\S+)$/i)?.[1] ?? ''
        const account = accounts.byToken(fromPath || bearer)
        if (!account) {
          return send(response, 401, { error: 'Unknown or missing memory token.' }, { 'www-authenticate': 'Bearer realm="synapse"' })
        }
        return await handleMcp(request, response, account)
      }

      // A person's memory map and connect page: /m/<token>/...
      const memoryMatch = path.match(/^\/m\/([^/]+)(\/.*)?$/)
      if (memoryMatch) {
        const token = safeDecode(memoryMatch[1])
        const account = accounts.byToken(token)
        if (!account) return serveFile(response, cloudDir, 'missing.html', null, 404)
        return await handleMemoryPage(request, response, account, token, memoryMatch[2] ?? '', url)
      }

      if (request.method !== 'GET') return send(response, 404, { error: 'not found' })
      if (path === '/') return serveFile(response, cloudDir, 'index.html')
      if (path === '/favicon.ico') return serveFile(response, webDir, 'assets/favicon.ico')
      if (path === '/manifest.json') return serveFile(response, webDir, 'manifest.json')
      if (path === '/style.css') return serveFile(response, webDir, 'style.css')
      if (path.startsWith('/assets/')) return serveFile(response, webDir, path.slice(1))
      if (path.startsWith('/cloud/')) return serveFile(response, cloudDir, path.slice('/cloud/'.length))
      return send(response, 404, { error: 'not found' })
    } catch (error) {
      const status = Number(error?.status) || 500
      if (status >= 500) console.error(`[synapse] ${request.method} ${redact(path)} failed: ${redact(error?.stack ?? error)}`)
      if (!response.headersSent) send(response, status, { error: status >= 500 ? 'internal error' : error.message })
    }
  })

  return {
    server,
    accounts,
    open,
    closeIdle,
    async listen(port = settings.port, host = settings.host) {
      await new Promise((resolvePromise, reject) => {
        server.once('error', reject)
        server.listen(port, host, resolvePromise)
      })
      const address = server.address()
      if (!settings.publicUrl && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
        // Links are then built from each request's Host header, which a client chooses.
        console.error('[synapse] cloud.publicUrl (SYNAPSE_PUBLIC_URL) is not set: memory links are built from the Host header of each request. Set it to the address people use.')
      }
      return { port: address.port, url: settings.publicUrl || `http://${host === '0.0.0.0' ? 'localhost' : host}:${address.port}` }
    },
    async close() {
      clearInterval(sweeper)
      server.closeAllConnections?.()
      await new Promise((resolvePromise) => server.close(resolvePromise))
      for (const id of [...open.keys()]) entryClose(id)
      accounts.close()
    },
  }
}

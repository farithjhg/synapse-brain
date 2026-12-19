import { randomBytes, timingSafeEqual } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { readHealth } from './doctor.js'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

const MAX_BODY = 1_000_000

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) throw Object.assign(new Error('request body too large'), { status: 413 })
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { status: 400 })
  }
}

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]']

/**
 * The API has no login, so it must only answer the dashboard it serves.
 * - Host must be a loopback name (or the configured host) on our port, which
 *   blocks DNS-rebinding pages that resolve their own domain to 127.0.0.1.
 * - A browser Origin, when present, must be that same host; there are no CORS
 *   headers, so other sites cannot read replies either.
 * - Sec-Fetch-Site "cross-site" is refused, for browsers that omit Origin,
 *   except a top-level visit to a page (a link clicked in a chat or a doc):
 *   it gets only the HTML, and the page's own API calls are same-origin.
 *   A frame is not a top-level visit, so no other site can embed the page.
 * - POST bodies must be application/json, so plain HTML forms cannot post.
 * Returns an error message, or null when the request may proceed.
 */
export function rejectForeign(request, { host, port, pathname = '' }) {
  const names = new Set([...LOOPBACK_NAMES, host])
  const allowed = new Set([...names].map((name) => `${name}:${port}`))
  const hostHeader = String(request.headers.host ?? '').toLowerCase()
  if (!allowed.has(hostHeader)) return 'host not allowed'
  const origin = request.headers.origin
  if (origin !== undefined && origin !== `http://${hostHeader}`) {
    let originHost = ''
    try {
      const parsed = new URL(origin)
      originHost = parsed.protocol === 'http:' ? parsed.host.toLowerCase() : ''
    } catch {
      originHost = ''
    }
    if (!allowed.has(originHost)) return 'cross-origin requests are not allowed'
  }
  const pageVisit =
    request.method === 'GET' &&
    request.headers['sec-fetch-mode'] === 'navigate' &&
    request.headers['sec-fetch-dest'] === 'document' &&
    !pathname.startsWith('/api/')
  if (request.headers['sec-fetch-site'] === 'cross-site' && !pageVisit) return 'cross-site requests are not allowed'
  if (request.method === 'POST') {
    const type = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (type !== 'application/json') return 'content-type must be application/json'
  }
  return null
}

/**
 * The memory map's key: other accounts on a shared computer can reach
 * 127.0.0.1, so the map asks for a key that only this account can read. It is
 * made once and kept, readable by its owner only, so every Synapse process on
 * this account (each app starts its own) asks for the same one.
 */
const MIN_KEY_LENGTH = 32

/** The key in `file`, or null when it is missing, empty or too short to be one. */
function readKey(file) {
  try {
    const value = readFileSync(file, 'utf8').trim()
    return value.length >= MIN_KEY_LENGTH ? value : null
  } catch {
    return null
  }
}

/**
 * The key is written in full to a private temp file, then put in place in one
 * step, so no other process ever reads a half-written key. An empty key would
 * let any request through, so a key shorter than MIN_KEY_LENGTH (an empty or
 * damaged file) is replaced, never used.
 */
export function dashboardKey(file) {
  const existing = readKey(file)
  if (existing) return existing
  mkdirSync(dirname(file), { recursive: true })
  const key = randomBytes(24).toString('base64url')
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temp, `${key}\n`, { mode: 0o600 })
  try {
    try {
      // Fails if the file exists: the first process to get here wins.
      linkSync(temp, file)
      return key
    } catch {
      // Another process made a good key first: use theirs.
      const theirs = readKey(file)
      if (theirs) return theirs
      // A file that is empty or too short to be a key (or a disk with no
      // hard links): replace it.
      renameSync(temp, file)
      return readKey(file) ?? key
    }
  } finally {
    rmSync(temp, { force: true })
  }
}

export const KEY_COOKIE = 'synapse_key'
const ONE_YEAR = 365 * 24 * 60 * 60

function sameKey(given, key) {
  const a = Buffer.from(String(given ?? ''))
  const b = Buffer.from(key)
  return a.length === b.length && timingSafeEqual(a, b)
}

function cookieValue(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return null
}

const LOCKED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Synapse memory map</title><link rel="icon" href="/favicon.ico">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1117;color:#d6e2ea;font:15px/1.55 system-ui,sans-serif}
main{max-width:520px;padding:28px}h1{font-size:19px;margin:0 0 10px}code{background:#16212b;padding:2px 6px;border-radius:5px;font-size:14px}p{color:#9fb1bd}</style></head>
<body><main><h1>This memory map is private to your account</h1>
<p>It holds what your AI remembers, so it asks for a key only your account can read. Open it from a terminal:</p>
<p><code>npx synapse-brain open</code></p>
<p>Your browser keeps the key after that, so this address works on its own.</p></main></body></html>
`

/**
 * Whether a request may go on without the key: the health check (doctor uses
 * it) and the page's own code and icons, which hold no memory.
 */
function isPublic(request, pathname) {
  if (pathname === '/api/health') return true
  if (request.method !== 'GET' || pathname.startsWith('/api/')) return false
  return !['/', '/index.html', '/settings', '/settings.html'].includes(pathname)
}

/**
 * Check the memory map's key. Returns true when the request was answered
 * here: a link with ?key= sets the cookie and comes back without it; without
 * the key, pages get an explanation and the API a 401.
 */
function checkKey(request, response, { key, url, pathname }) {
  const fromLink = url.searchParams.get('key')
  if (fromLink !== null && request.method === 'GET' && !pathname.startsWith('/api/') && sameKey(fromLink, key)) {
    url.searchParams.delete('key')
    response.writeHead(303, {
      location: `${pathname}${url.search}`,
      'set-cookie': `${KEY_COOKIE}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ONE_YEAR}`,
      'cache-control': 'no-store',
    })
    response.end()
    return true
  }
  const given = request.headers['x-synapse-key'] ?? cookieValue(request.headers.cookie, KEY_COOKIE)
  if (isPublic(request, pathname) || sameKey(given, key)) return false
  if (pathname.startsWith('/api/') || request.method !== 'GET') {
    json(response, 401, { error: 'This memory map is private. Open it with: npx synapse-brain open', locked: true })
  } else {
    response.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    response.end(LOCKED_PAGE)
  }
  return true
}

async function serveStatic(response, webDir, pathname) {
  const pages = { '/': 'index.html', '/settings': 'settings.html' }
  const relative = pages[pathname] ?? normalize(pathname)
  const filePath = resolve(webDir, `.${sep}${relative}`)
  if (!filePath.startsWith(resolve(webDir) + sep)) {
    json(response, 403, { error: 'forbidden' })
    return
  }
  try {
    const body = await readFile(filePath)
    response.writeHead(200, {
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-store',
    })
    response.end(body)
  } catch {
    json(response, 404, { error: 'not found' })
  }
}

/**
 * The dashboard API for one memory. Returns true when it handled the request.
 * `online` is set when Synapse serves many people (see cloud.js): settings
 * that change the server for everyone are refused, and server paths are hidden.
 */
export async function handleApi(request, response, { brain, config, url, pathname, online = false }) {
  if (online && pathname.startsWith('/api/settings')) {
    json(response, 403, { error: 'Server settings cannot be changed from a hosted memory.' })
    return true
  }
  if (pathname === '/api/health') {
    json(response, 200, { ok: true, brain: config.brain.name, uptimeMs: Date.now() - brain.startedAt })
    return true
  }
  if (pathname === '/api/stats' && request.method === 'GET') {
    const stats = brain.stats()
    if (online) {
      delete stats.brain.dbPath
      delete stats.brain.dashboardUrl
    } else if (config.paths?.doctorPath) {
      stats.health = readHealth(config.paths.doctorPath)
    }
    json(response, 200, stats)
    return true
  }
  if (pathname === '/api/graph' && request.method === 'GET') {
    json(response, 200, brain.graph({ limit: Number(url.searchParams.get('limit') ?? 400), entities: url.searchParams.get('entities') === '1' }))
    return true
  }
  if (pathname === '/api/events' && request.method === 'GET') {
    // Server-sent events: live recall / remember / feedback / review / dream.
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    })
    response.write('retry: 3000\n\n')
    const onEvent = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`)
    const heartbeat = setInterval(() => response.write(': ping\n\n'), 25_000)
    brain.events.on('event', onEvent)
    request.on('close', () => {
      clearInterval(heartbeat)
      brain.events.off('event', onEvent)
    })
    return true
  }
  if (pathname === '/api/traverse' && request.method === 'GET') {
    json(response, 200, brain.traverse({
      start: url.searchParams.get('start') ?? '',
      depth: Number(url.searchParams.get('depth') ?? 1),
      limit: Number(url.searchParams.get('limit') ?? 40),
    }))
    return true
  }
  if (pathname === '/api/proposals' && request.method === 'GET') {
    json(response, 200, brain.review({ action: 'list', status: url.searchParams.get('status') ?? 'pending' }))
    return true
  }
  if (pathname === '/api/hints' && request.method === 'GET') {
    json(response, 200, brain.hint({ action: 'list', kind: url.searchParams.get('kind') ?? undefined, status: url.searchParams.get('status') ?? 'open', limit: 50 }))
    return true
  }
  if (pathname === '/api/hints' && request.method === 'POST') {
    const body = await readJson(request)
    json(response, 200, brain.hint({ action: 'resolve', id: body.id, status: body.status, note: body.note }))
    return true
  }
  if (pathname === '/api/review' && request.method === 'POST') {
    const body = await readJson(request)
    json(response, 200, brain.review({ action: body.action, id: body.id, keep: body.keep }))
    return true
  }
  if (pathname === '/api/feedback' && request.method === 'POST') {
    const body = await readJson(request)
    // The memory map's buttons: a person's verdict, which counts at once.
    json(response, 200, brain.feedback(body, { byPerson: true }))
    return true
  }
  if (pathname === '/api/settings' && request.method === 'GET') {
    json(response, 200, brain.settingsOverview())
    return true
  }
  if (pathname === '/api/settings/config' && request.method === 'POST') {
    const body = await readJson(request)
    const result = brain.updateConfig(body)
    json(response, result.ok ? 200 : 400, result)
    return true
  }
  if (pathname === '/api/settings/embedding' && request.method === 'POST') {
    await readJson(request)
    const result = await brain.testEmbedding()
    json(response, result.ok ? 200 : 400, result)
    return true
  }
  if (pathname === '/api/settings/llm' && request.method === 'GET') {
    json(response, 200, brain.llmSettings())
    return true
  }
  if (pathname === '/api/settings/llm' && request.method === 'POST') {
    const body = await readJson(request)
    const result = await brain.setLlmKey({ action: body.action, apiKey: body.apiKey, verify: body.verify !== false })
    json(response, result.ok ? 200 : 400, result)
    return true
  }
  if (pathname === '/api/search' && request.method === 'GET') {
    json(response, 200, await brain.search(url.searchParams.get('q') ?? '', { limit: Number(url.searchParams.get('limit') ?? 20), allProjects: true }))
    return true
  }
  if (pathname === '/api/episodes' && request.method === 'GET') {
    json(response, 200, { episodes: brain.episodes(Number(url.searchParams.get('limit') ?? 20)) })
    return true
  }
  if (pathname === '/api/recall' && request.method === 'POST') {
    const body = await readJson(request)
    json(response, 200, await brain.recall(body.query, { topK: body.topK, minScore: body.minScore, raiseOnly: true }))
    return true
  }
  if (pathname === '/api/remember' && request.method === 'POST') {
    const body = await readJson(request)
    json(response, 200, brain.remember(body))
    return true
  }
  if (pathname === '/api/dream' && request.method === 'POST') {
    json(response, 200, brain.dream())
    return true
  }
  if (pathname.startsWith('/api/neurons/') && request.method === 'GET') {
    const id = decodeURIComponent(pathname.slice('/api/neurons/'.length))
    const detail = brain.neuronDetail(id)
    json(response, detail ? 200 : 404, detail ?? { error: 'neuron not found' })
    return true
  }
  if (pathname.startsWith('/api/neurons/') && request.method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/neurons/'.length))
    const result = brain.forget(id)
    json(response, result.deleted ? 200 : 404, result)
    return true
  }
  return false
}

/**
 * Start the dashboard/HTTP API. Returns { url, port } or null when the port is
 * occupied by another Synapse instance. HTTP failure never stops MCP service.
 */
export async function startHttpServer({ brain, config, attempts = 8 }) {
  const { host, port } = config.http
  const webDir = config.paths.webDir
  const key = config.http.token !== false && config.paths.keyPath ? dashboardKey(config.paths.keyPath) : null

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? `${host}:${port}`}`)
    const pathname = url.pathname

    const refusal = rejectForeign(request, { host, port: server.address()?.port ?? port, pathname })
    if (refusal) {
      json(response, request.method === 'POST' && refusal.startsWith('content-type') ? 415 : 403, { error: refusal })
      return
    }

    try {
      if (key && checkKey(request, response, { key, url, pathname })) return
      if (pathname === '/favicon.ico') {
        await serveStatic(response, webDir, '/assets/favicon.ico')
        return
      }

      if (await handleApi(request, response, { brain, config, url, pathname })) return

      if (request.method === 'GET') {
        await serveStatic(response, webDir, pathname)
        return
      }
      json(response, 404, { error: 'not found' })
    } catch (error) {
      // A malformed %-escape in the path is a bad request, not a server error.
      const status = Number(error?.status) || (error instanceof URIError ? 400 : 500)
      if (status >= 500) console.error(`[synapse] http error: ${error?.stack ?? error}`)
      // A server error's message can hold file paths: it goes to the log, not the browser.
      json(response, status, { error: status >= 500 ? 'internal error' : (error?.message ?? 'bad request') })
    }
  })

  const listen = (candidate) =>
    new Promise((resolvePromise, reject) => {
      const onError = (error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolvePromise()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(candidate, host)
    })

  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await listen(port)
      lastError = null
      break
    } catch (error) {
      lastError = error
      if (error.code !== 'EADDRINUSE') break
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 350 + attempt * 150))
    }
  }

  if (lastError) {
    console.error(`[synapse] dashboard unavailable: ${lastError.message}`)
    return null
  }

  const actualPort = server.address().port
  const url = `http://${host}:${actualPort}`
  config.runtime = { ...(config.runtime ?? {}), dashboardUrl: url, port: actualPort, pid: process.pid }
  brain.config.runtime = config.runtime
  try {
    await writeFile(
      config.paths.runtimePath,
      JSON.stringify({ pid: process.pid, url, port: actualPort, startedAt: new Date().toISOString() }, null, 2),
    )
  } catch (error) {
    console.error(`[synapse] could not write runtime file: ${error.message}`)
  }
  console.error(`[synapse] dashboard ${url}`)
  return { url, port: actualPort, server }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Brain } from '../src/brain.js'
import { dashboardKey, startHttpServer } from '../src/http.js'
import { tempDir, testBrain } from './helpers.js'

test('dashboard and REST API', async () => {
  const { brain, config } = testBrain(tempDir())
  const http = await startHttpServer({ brain, config })
  assert.ok(http?.url)
  try {
    const health = await fetch(`${http.url}/api/health`).then((response) => response.json())
    assert.equal(health.ok, true)

    const page = await fetch(`${http.url}/`).then((response) => response.text())
    assert.match(page, /Synapse/)
    assert.match(page, /app\.js/)

    const favicon = await fetch(`${http.url}/favicon.ico`)
    assert.equal(favicon.status, 200)
    assert.equal(favicon.headers.get('content-type'), 'image/x-icon')
    assert.ok((await favicon.arrayBuffer()).byteLength > 0)

    const svgIcon = await fetch(`${http.url}/assets/favicon.svg`)
    assert.equal(svgIcon.status, 200)
    assert.equal(svgIcon.headers.get('content-type'), 'image/svg+xml')

    const manifest = await fetch(`${http.url}/manifest.json`).then((response) => response.json())
    assert.equal(manifest.name, 'synapse-brain')

    const stored = await fetch(`${http.url}/api/remember`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'What is HTTP?', answer: 'An application protocol.', tags: ['web'] }),
    }).then((response) => response.json())
    assert.equal(stored.created, true)

    const recalled = await fetch(`${http.url}/api/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'What is HTTP?' }),
    }).then((response) => response.json())
    assert.equal(recalled.known, true)

    // A person's click on the memory map counts at once, even on a new fact.
    const clicked = await fetch(`${http.url}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: stored.id, verdict: 'helpful' }),
    }).then((response) => response.json())
    assert.equal(clicked.counted, undefined)
    assert.equal(clicked.feedback.helpful, 1)

    const graph = await fetch(`${http.url}/api/graph`).then((response) => response.json())
    assert.equal(graph.nodes.length, 1)

    const detail = await fetch(`${http.url}/api/neurons/${stored.id}`).then((response) => response.json())
    assert.equal(detail.id, stored.id)

    const deleted = await fetch(`${http.url}/api/neurons/${stored.id}`, { method: 'DELETE' }).then((response) =>
      response.json(),
    )
    assert.equal(deleted.deleted, true)

    const bad = await fetch(`${http.url}/api/remember`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad json',
    })
    assert.equal(bad.status, 400)
  } finally {
    await new Promise((resolve) => http.server.close(resolve))
    brain.close()
  }
})

test('the HTTP port is shared with a second process through the runtime file', async () => {
  const { brain, config } = testBrain(tempDir())
  const http = await startHttpServer({ brain, config })
  // A second process on the same memory, without the port, still reports the running dashboard.
  const second = new Brain({ config: { ...config, runtime: undefined } })
  try {
    assert.ok(http.port > 0)
    const fs = await import('node:fs')
    const runtime = JSON.parse(fs.readFileSync(config.paths.runtimePath, 'utf8'))
    assert.equal(runtime.port, http.port)
    assert.equal(second.stats().brain.dashboardUrl, http.url)
    fs.writeFileSync(config.paths.runtimePath, JSON.stringify({ ...runtime, pid: 2 ** 22 + 12345 }))
    assert.equal(second.stats().brain.dashboardUrl, null, 'a stopped process is no dashboard')
  } finally {
    second.close()
    await new Promise((resolve) => http.server.close(resolve))
    brain.close()
  }
})

function rawRequest(port, { method = 'GET', path = '/api/stats', headers = {}, body } = {}) {
  return import('node:http').then(
    ({ request }) =>
      new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method, path, headers }, (response) => {
          let text = ''
          response.on('data', (chunk) => {
            text += chunk
          })
          response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }))
        })
        req.on('error', reject)
        if (body) req.write(body)
        req.end()
      }),
  )
}

test('the API refuses other websites, rebinding hosts and form posts', async () => {
  const { brain, config } = testBrain(tempDir())
  const http = await startHttpServer({ brain, config })
  const port = http.port
  try {
    const same = await rawRequest(port, { headers: { origin: `http://127.0.0.1:${port}` } })
    assert.equal(same.status, 200)
    assert.equal(same.headers['access-control-allow-origin'], undefined)

    const evil = await rawRequest(port, { headers: { origin: 'https://evil.example' } })
    assert.equal(evil.status, 403)

    const planted = await rawRequest(port, {
      method: 'POST',
      path: '/api/remember',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Planted?', answer: 'Yes.' }),
    })
    assert.equal(planted.status, 403)

    const rebound = await rawRequest(port, { headers: { host: `evil.example:${port}` } })
    assert.equal(rebound.status, 403)

    const crossSite = await rawRequest(port, { headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(crossSite.status, 403)

    // A link to the dashboard clicked in a chat or a doc opens it; the API stays closed to such visits, and so does a frame.
    const visit = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
    const page = await rawRequest(port, { path: '/', headers: visit })
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /text\/html/)
    assert.equal((await rawRequest(port, { path: '/api/stats', headers: visit })).status, 403)
    assert.equal((await rawRequest(port, { path: '/', headers: { ...visit, 'sec-fetch-dest': 'iframe' } })).status, 403)

    const form = await rawRequest(port, {
      method: 'POST',
      path: '/api/remember',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ question: 'Planted?', answer: 'Yes.' }),
    })
    assert.equal(form.status, 415)

    const preflight = await rawRequest(port, {
      method: 'OPTIONS',
      path: '/api/neurons/x',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'DELETE' },
    })
    assert.equal(preflight.status, 403)
    assert.equal(brain.stats().counts.neurons, 0)
  } finally {
    await new Promise((resolve) => http.server.close(resolve))
    brain.close()
  }
})

test('a malformed escape in the path is a bad request, not a server error', async () => {
  const { brain, config } = testBrain(tempDir())
  const http = await startHttpServer({ brain, config })
  try {
    const bad = await rawRequest(http.port, { path: '/api/neurons/%zz' })
    assert.equal(bad.status, 400)
  } finally {
    await new Promise((resolve) => http.server.close(resolve))
    brain.close()
  }
})

test('http: the memory map asks for the key; a link with it sets a cookie', async () => {
  const dir = tempDir()
  const { brain, config } = testBrain(dir, { http: { token: true } })
  const http = await startHttpServer({ brain, config })
  const second = await startHttpServer({ brain, config })
  try {
    const key = readFileSync(join(dir, 'dashboard.key'), 'utf8').trim()
    assert.ok(key.length >= 32)
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'dashboard.key')).mode & 0o777, 0o600)

    const page = await fetch(`${http.url}/`)
    assert.equal(page.status, 401)
    assert.match(await page.text(), /npx synapse-brain open/)
    const api = await fetch(`${http.url}/api/stats`)
    assert.equal(api.status, 401)
    assert.equal((await api.json()).locked, true)
    assert.equal((await fetch(`${http.url}/api/health`)).status, 200, 'doctor checks health without the key')
    assert.equal((await fetch(`${http.url}/app.js`)).status, 200, 'the page code holds no memory')
    assert.equal((await fetch(`${http.url}/?key=wrong`, { redirect: 'manual' })).status, 401)
    const post = await fetch(`${http.url}/api/remember`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'q?', answer: 'a' }) })
    assert.equal(post.status, 401)

    const link = await fetch(`${http.url}/settings?key=${key}&tab=a`, { redirect: 'manual' })
    assert.equal(link.status, 303)
    assert.equal(link.headers.get('location'), '/settings?tab=a')
    const cookie = link.headers.get('set-cookie')
    assert.match(cookie, /^synapse_key=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/)
    const withCookie = await fetch(`${http.url}/api/stats`, { headers: { cookie: cookie.split(';')[0] } })
    assert.equal(withCookie.status, 200)
    assert.equal((await fetch(`${http.url}/`, { headers: { cookie: cookie.split(';')[0] } })).status, 200)
    assert.equal((await fetch(`${http.url}/api/stats`, { headers: { 'x-synapse-key': key } })).status, 200)
    // Every Synapse process of this account uses the same key.
    assert.equal((await fetch(`${second.url}/api/stats`, { headers: { cookie: cookie.split(';')[0] } })).status, 200)
  } finally {
    await new Promise((resolve) => http.server.close(resolve))
    await new Promise((resolve) => second.server.close(resolve))
    brain.close()
  }
})

test('http: the memory map shows the last doctor report', async () => {
  const dir = tempDir()
  const { brain, config } = testBrain(dir)
  writeFileSync(join(dir, 'doctor.json'), JSON.stringify({ checkedAt: '2026-12-15T10:00:00.000Z', results: [{ name: 'Cursor', status: 'fail', detail: 'npx is missing', fix: 'npx synapse-brain@latest init' }] }))
  const http = await startHttpServer({ brain, config })
  try {
    const stats = await (await fetch(`${http.url}/api/stats`)).json()
    assert.deepEqual(stats.health.problems, [{ name: 'Cursor', detail: 'npx is missing', fix: 'npx synapse-brain@latest init', app: true }])
  } finally {
    await new Promise((resolve) => http.server.close(resolve))
    brain.close()
  }
})

test('dashboardKey makes one long key and keeps it', () => {
  const file = join(tempDir(), 'dashboard.key')
  const first = dashboardKey(file)
  assert.ok(first.length >= 32)
  assert.equal(readFileSync(file, 'utf8').trim(), first)
  assert.equal(dashboardKey(file), first)
})

test('dashboardKey never uses an empty or short key file', () => {
  for (const content of ['', '\n', 'short']) {
    const file = join(tempDir(), 'dashboard.key')
    writeFileSync(file, content)
    const key = dashboardKey(file)
    assert.ok(key.length >= 32, `content ${JSON.stringify(content)} gave a short key`)
    assert.equal(readFileSync(file, 'utf8').trim(), key)
  }
})

test('dashboardKey leaves no temp files behind and every caller gets the same key', () => {
  const dir = tempDir()
  const file = join(dir, 'dashboard.key')
  const keys = new Set(Array.from({ length: 20 }, () => dashboardKey(file)))
  assert.equal(keys.size, 1)
  assert.deepEqual(readdirSync(dir), ['dashboard.key'])
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { Brain } from '../src/brain.js'
import { startHttpServer } from '../src/http.js'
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

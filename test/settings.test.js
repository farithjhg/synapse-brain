import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { startHttpServer } from '../src/http.js'
import { Brain } from '../src/brain.js'
import { maskKey, validateKey } from '../src/credentials.js'
import { tempDir, testBrain } from './helpers.js'

const GOOD = `sk-ant-api03-${'a'.repeat(40)}good`
const BAD = `sk-ant-api03-${'b'.repeat(40)}nope`

/** A stand-in for api.anthropic.com: /v1/models accepts only GOOD, /v1/messages answers. */
async function mockAnthropic() {
  const seen = []
  const server = createServer((request, response) => {
    seen.push({ path: request.url, key: request.headers['x-api-key'] })
    if (request.headers['x-api-key'] !== GOOD) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end('{"type":"error","error":{"type":"authentication_error"}}')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    if (request.url.startsWith('/v1/models')) response.end('{"data":[{"id":"mock"}]}')
    else response.end('{"model":"mock","content":[{"type":"text","text":"Mock answer."}]}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen, close: () => { server.closeAllConnections(); server.close() } }
}

test('validateKey and maskKey', () => {
  assert.equal(validateKey('').ok, false)
  assert.equal(validateKey('sk-proj-123456789012345678901234').ok, false)
  assert.equal(validateKey('sk-ant-short').ok, false)
  assert.equal(validateKey(`${GOOD} x`).ok, false)
  assert.equal(validateKey(`  ${GOOD}\n`).key, GOOD)
  assert.equal(maskKey(GOOD), 'sk-ant-…good')
})

test('dashboard key: save, use, test, remove — never echoed back', async () => {
  const anthropic = await mockAnthropic()
  const dir = tempDir()
  const { brain, config } = testBrain(dir, { llm: { enabled: true, baseURL: anthropic.url } })
  const http = await startHttpServer({ brain, config })
  const post = (body) =>
    fetch(`${http.url}/api/settings/llm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (response) => ({ status: response.status, body: await response.json(), text: JSON.stringify(body) }))
  try {
    const initial = await fetch(`${http.url}/api/settings/llm`).then((response) => response.json())
    assert.equal(initial.configured, false)
    assert.equal(initial.keyHint, null)

    const rejected = await post({ action: 'save', apiKey: BAD })
    assert.equal(rejected.status, 400)
    assert.match(rejected.body.error, /401/)
    assert.equal(existsSync(join(dir, 'credentials.json')), false, 'a rejected key is not stored')

    const malformed = await post({ action: 'save', apiKey: 'hello' })
    assert.equal(malformed.status, 400)
    assert.match(malformed.body.error, /sk-ant-/)

    const saved = await post({ action: 'save', apiKey: GOOD })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.settings.configured, true)
    assert.equal(saved.body.settings.keySource, 'dashboard')
    assert.equal(saved.body.settings.keyHint, 'sk-ant-…good')
    assert.ok(!JSON.stringify(saved.body).includes(GOOD), 'the key is never sent back')

    const file = join(dir, 'credentials.json')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).anthropicApiKey, GOOD)
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)

    const stats = await fetch(`${http.url}/api/stats`).then((response) => response.text())
    assert.ok(!stats.includes(GOOD), 'stats never include the key')
    assert.match(stats, /sk-ant-…good/)

    // The saved key is used for the fallback right away, without a restart.
    const recalled = await brain.recall('What is the capital of Atlantis?')
    assert.equal(recalled.source, 'llm')
    assert.equal(anthropic.seen.at(-1).path, '/v1/messages')
    assert.equal(anthropic.seen.at(-1).key, GOOD)

    // Another process sharing the data folder (the MCP server) sees it too.
    const other = new Brain({ config })
    assert.equal(other.apiKey, GOOD)
    other.close()

    const tested = await post({ action: 'test' })
    assert.equal(tested.body.ok, true)

    const removed = await post({ action: 'remove' })
    assert.equal(removed.body.ok, true)
    assert.equal(removed.body.settings.configured, false)
    assert.equal(existsSync(file), false)
    assert.equal(brain.apiKey, null)

    const unknown = await post({ action: 'steal' })
    assert.equal(unknown.status, 400)

    const foreign = await fetch(`${http.url}/api/settings/llm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ action: 'save', apiKey: GOOD }),
    })
    assert.equal(foreign.status, 403, 'other websites cannot set the key')
    assert.equal(existsSync(file), false)
  } finally {
    http.server.closeAllConnections()
    await new Promise((resolve) => http.server.close(resolve))
    anthropic.close()
    brain.close()
  }
})

test('Config & Security page: served at /settings, overview has no secrets', async () => {
  const anthropic = await mockAnthropic()
  const { brain, config } = testBrain(tempDir(), { llm: { baseURL: anthropic.url } })
  const http = await startHttpServer({ brain, config })
  try {
    const page = await fetch(`${http.url}/settings`)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /settings\.js/)
    assert.match(html, /id="key-form"/)

    const main = await fetch(`${http.url}/`).then((response) => response.text())
    assert.ok(!main.includes('id="key-form"'), 'the key form lives only on the settings page')
    assert.match(main, /href="settings"/)

    await fetch(`${http.url}/api/settings/llm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'save', apiKey: GOOD }),
    })
    const overviewText = await fetch(`${http.url}/api/settings`).then((response) => response.text())
    assert.ok(!overviewText.includes(GOOD), 'the overview never includes the key')
    const overview = JSON.parse(overviewText)
    assert.equal(overview.llm.keyHint, 'sk-ant-…good')
    assert.equal(overview.embedding.provider, 'none')
    assert.equal(overview.retrieval.mode, 'keyword')
    assert.equal(overview.curation.lookalikes, 'review')
    assert.equal(overview.storage.credentialsSaved, true)
    assert.ok(overview.security.protections.length >= 4)

    const embedding = await fetch(`${http.url}/api/settings/embedding`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(embedding.status, 400)
    assert.match((await embedding.json()).error, /Embeddings are off/)
  } finally {
    http.server.closeAllConnections()
    await new Promise((resolve) => http.server.close(resolve))
    anthropic.close()
    brain.close()
  }
})

test('the settings validator and curation accept the same policies', async () => {
  const { POLICY_VALUES, CURATION_DEFAULTS, policy } = await import('../src/context.js')
  const { validatePatch } = await import('../src/settings-store.js')
  const kind = Object.keys(CURATION_DEFAULTS)[0]
  for (const value of POLICY_VALUES) {
    const { values, errors } = validatePatch({ curation: { [kind]: value } })
    assert.deepEqual(errors, {}, value)
    assert.equal(values.curation[kind], value)
    assert.equal(policy({ curation: { [kind]: value } }, kind), value)
  }
  assert.ok(validatePatch({ curation: { [kind]: 'maybe' } }).errors[`curation.${kind}`])
  assert.equal(policy({ curation: { [kind]: 'maybe' } }, kind), CURATION_DEFAULTS[kind])
})

/**
 * Gaps found in review: places where a secret, a low bar or an open stream
 * slipped past the guarantees the README makes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCloudServer } from '../src/cloud.js'
import { startHttpServer } from '../src/http.js'
import { createMcpHandler } from '../src/mcp.js'
import { tempDir, testBrain, testConfig } from './helpers.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SECRET = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123'

/** Everything on disk for a memory, as text: the database and its write-ahead log. */
function storedText(dbPath) {
  return [dbPath, `${dbPath}-wal`].filter(existsSync).map((file) => readFileSync(file).toString('latin1')).join('\n')
}

test('secrets: a feedback note or query is never stored with a key in it', async () => {
  const { brain, config } = testBrain(tempDir())
  const fact = brain.remember({ question: 'Where is the staging API key kept?', answer: 'In 1Password, item Staging API.' })
  brain.feedback({ id: fact.id, verdict: 'helpful', query: `is it ${SECRET}?` })
  brain.feedback({ id: fact.id, verdict: 'wrong', note: `the key is actually ${SECRET}` })
  brain.close()
  assert.equal(storedText(config.paths.dbPath).includes(SECRET), false)
})

test('secrets: a recall question with a key in it is not logged or broadcast', async () => {
  const { brain, config } = testBrain(tempDir())
  brain.remember({ question: 'Where are the runbooks?', answer: 'infra repo, runbooks/' })
  const events = []
  brain.events.on('event', (event) => events.push(JSON.stringify(event)))
  await brain.recall(`does ${SECRET} still work?`)
  brain.close()
  assert.equal(storedText(config.paths.dbPath).includes(SECRET), false)
  assert.equal(events.some((event) => event.includes(SECRET)), false)
})

test('secrets: a recall question with a key in it is not sent to the LLM fallback', async () => {
  let asked = 0
  const { brain } = testBrain(tempDir(), { llm: { enabled: true, apiKey: 'sk-ant-test-key-for-mock-0000', baseURL: 'http://127.0.0.1:9' } })
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    asked += 1
    throw new Error('no network in tests')
  }
  try {
    await brain.recall(`does ${SECRET} still work?`)
  } finally {
    globalThis.fetch = original
    brain.close()
  }
  assert.equal(asked, 0)
})

test('secrets: a tag that holds a key is refused like the rest of the fact', () => {
  const { brain } = testBrain(tempDir())
  const ghToken = 'ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'
  assert.throws(() => brain.remember({ question: 'Which repo holds the infra code?', answer: 'acme/infra', tags: [ghToken] }), /Not stored/)
  brain.close()
})

test('recall over MCP: minScore can raise the bar but never lower it', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({ question: 'What is a quark?', answer: 'A fundamental particle.' })
  brain.remember({ question: 'Where are the runbooks?', answer: 'infra repo, runbooks/' })
  const mcp = createMcpHandler({ brain })
  const call = async (args) => JSON.parse((await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: args } })).result.content[0].text)
  // Without the fix, this answers "infra repo, runbooks/".
  const loose = await call({ query: 'Where are the backups?', minScore: 0 })
  assert.equal(loose.known, false, 'minScore 0 must not make memory answer a question it does not know')
  const strict = await call({ query: 'What is a quark?', minScore: 0.9 })
  assert.equal(strict.known, true, 'an exact match still clears a raised bar')
  brain.close()
})

test('recall over the dashboard API: minScore cannot lower the bar either', async () => {
  const { brain, config } = testBrain(tempDir())
  brain.remember({ question: 'Where are the runbooks?', answer: 'infra repo, runbooks/' })
  const http = await startHttpServer({ brain, config })
  try {
    const reply = await fetch(`${http.url}/api/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'Where are the backups?', minScore: 0 }),
    }).then((response) => response.json())
    assert.equal(reply.known, false)
  } finally {
    http.server.close()
    brain.close()
  }
})

test('local dashboard: a server error does not send its message to the browser', async () => {
  const { brain, config } = testBrain(tempDir())
  brain.stats = () => {
    throw new Error('ENOENT: /home/someone/private/path')
  }
  const originalError = console.error
  console.error = () => {}
  const http = await startHttpServer({ brain, config })
  try {
    const response = await fetch(`${http.url}/api/stats`)
    assert.equal(response.status, 500)
    assert.equal((await response.json()).error, 'internal error')
  } finally {
    console.error = originalError
    http.server.close()
    brain.close()
  }
})

async function withCloud(options, fn) {
  const dir = tempDir()
  const cloud = createCloudServer({ config: testConfig(dir), options: { host: '127.0.0.1', port: 0, ...options } })
  const { port } = await cloud.listen(0, '127.0.0.1')
  try {
    await fn({ base: `http://127.0.0.1:${port}`, cloud })
  } finally {
    await cloud.close()
  }
}

test('cloud: one memory cannot hold open more live-update streams than the cap', () =>
  withCloud({ maxEventStreamsPerMemory: 3 }, async ({ base }) => {
    const { token } = await fetch(`${base}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Ana' }) }).then((r) => r.json())
    const controllers = []
    // Keep every response: fetch cancels an unread body once its Response is
    // garbage-collected, which would close that stream and free a place.
    const responses = []
    const open = async () => {
      const controller = new AbortController()
      controllers.push(controller)
      const response = await fetch(`${base}/m/${token}/api/events`, { signal: controller.signal })
      responses.push(response)
      return response
    }
    try {
      for (let i = 0; i < 3; i += 1) assert.equal((await open()).status, 200)
      const extra = await open()
      assert.equal(extra.status, 429)
    } finally {
      for (const controller of controllers) controller.abort()
    }
  }))

test('cloud: listening on a public address without publicUrl warns the operator', async () => {
  const dir = tempDir()
  const cloud = createCloudServer({ config: testConfig(dir), options: { port: 0 } })
  const warnings = []
  const originalError = console.error
  console.error = (...args) => warnings.push(args.join(' '))
  try {
    await cloud.listen(0, '0.0.0.0')
  } finally {
    console.error = originalError
    await cloud.close()
  }
  assert.ok(warnings.some((line) => /publicUrl/.test(line)), `expected a publicUrl warning, got: ${warnings.join(' | ')}`)
})

test('package: the minimum Node version is one where node:sqlite needs no flag (22.13)', () => {
  const { engines } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const [major, minor] = engines.node.replace(/^>=\s*/, '').split('.').map(Number)
  assert.ok(major > 22 || (major === 22 && minor >= 13), `engines.node is ${engines.node}`)
})

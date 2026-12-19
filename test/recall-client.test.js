import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCloudServer } from '../src/cloud.js'
import { Store } from '../src/db.js'
import { clientLabel, createMcpHandler } from '../src/mcp.js'
import { tempDir, testBrain, testConfig } from './helpers.js'

let nextId = 0
const call = (handle, method, params, context) => handle({ jsonrpc: '2.0', id: ++nextId, method, params }, context)
const tool = async (handle, name, args, context) => JSON.parse((await call(handle, 'tools/call', { name, arguments: args }, context)).result.content[0].text)

test('clientLabel: name and version, cleaned and capped', () => {
  assert.equal(clientLabel({ name: 'claude-code', version: '2.1.3' }), 'claude-code 2.1.3')
  assert.equal(clientLabel({ name: 'cursor' }), 'cursor')
  assert.equal(clientLabel({ name: '  ', version: '1' }), '')
  assert.equal(clientLabel(undefined), '')
  assert.equal(clientLabel({ name: 'evil\nname\u0000', version: '1' }), 'evil name 1')
  assert.equal(clientLabel({ name: 'x'.repeat(200) }).length, 60)
})

test('each recall records the MCP client that initialize named, per connection', async () => {
  const { brain } = testBrain(tempDir())
  try {
    const handle = createMcpHandler({ brain })
    await call(handle, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.3' } }, { session: 'a' })
    await call(handle, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cursor', version: '1.7' } }, { session: 'b' })
    await tool(handle, 'remember', { question: 'Which shell does the user prefer?', answer: 'fish' }, { session: 'a' })

    await tool(handle, 'recall', { query: 'Which shell does the user prefer?' }, { session: 'a' })
    await tool(handle, 'recall', { query: 'Which shell does the user prefer?' }, { session: 'b' })
    await tool(handle, 'recall', { query: 'What is the capital of Atlantis?' }, { session: 'b' })
    // A connection that never initialized is not put down to another client.
    await tool(handle, 'recall', { query: 'Which shell does the user prefer?' }, { session: 'never-initialized' })

    const clients = brain.episodes(10).map((episode) => episode.client).sort()
    assert.deepEqual(clients, ['', 'claude-code 2.1.3', 'cursor 1.7', 'cursor 1.7'])

    const stats = await tool(handle, 'stats', {}, { session: 'a' })
    assert.deepEqual(stats.activity.byClient['claude-code 2.1.3'], { recalls: 1, memory: 1 })
    assert.equal(stats.activity.byClient['cursor 1.7'].recalls, 2)
    assert.equal(stats.activity.byClient['cursor 1.7'].memory, 1)
    assert.equal(stats.activity.byClient.unknown.recalls, 1)
  } finally {
    brain.close()
  }
})

test('stdio: one connection, so the last initialize names the client', async () => {
  const { brain } = testBrain(tempDir())
  try {
    const handle = createMcpHandler({ brain })
    await call(handle, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0.50.0' } })
    await tool(handle, 'recall', { query: 'Where are the deploy steps?' })
    assert.equal(brain.episodes(1)[0].client, 'codex-mcp-client 0.50.0')
  } finally {
    brain.close()
  }
})

test('a memory made before 0.3.5 gains the client column; old recalls count as unknown', () => {
  const dir = tempDir()
  const path = join(dir, 'old.db')
  const old = new DatabaseSync(path)
  old.exec(`CREATE TABLE episodes (
    id TEXT PRIMARY KEY, query TEXT NOT NULL, matched_id TEXT, score REAL,
    source TEXT NOT NULL, latency_ms INTEGER NOT NULL, created_at INTEGER NOT NULL)`)
  old.prepare('INSERT INTO episodes VALUES (?, ?, ?, ?, ?, ?, ?)').run('e_old', 'q', null, 0, 'miss', 1, Date.now())
  old.close()

  const store = new Store(path)
  try {
    assert.equal(store.recentEpisodes(5)[0].client, '')
    assert.deepEqual(store.episodesByClient(), { unknown: { recalls: 1, miss: 1 } })
  } finally {
    store.close()
  }
})

test('cloud: initialize opens a session, and its recalls carry the client', async () => {
  const dir = tempDir()
  const cloud = createCloudServer({ config: testConfig(dir), options: { host: '127.0.0.1', port: 0 } })
  const { port } = await cloud.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${port}`
  try {
    const account = await (await fetch(`${base}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"Ana"}' })).json()
    const post = (body, headers = {}) =>
      fetch(account.mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++nextId, ...body }) })

    const open = async (name) => {
      const response = await post({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } } })
      const session = response.headers.get('mcp-session-id')
      assert.match(session, /^[0-9a-f]{32}$/)
      return session
    }
    const claude = await open('claude-ai')
    const cursor = await open('cursor')
    assert.notEqual(claude, cursor)

    const recall = (session) => post({ method: 'tools/call', params: { name: 'recall', arguments: { query: 'Which editor does Ana use?' } } }, session ? { 'mcp-session-id': session } : {})
    await recall(claude)
    await recall(cursor)
    await recall(cursor)
    await recall(null) // a client that does not send the session back

    const stats = await (await fetch(`${account.mapUrl}api/stats`)).json()
    assert.equal(stats.activity.byClient['claude-ai 1'].recalls, 1)
    assert.equal(stats.activity.byClient['cursor 1'].recalls, 2)
    assert.equal(stats.activity.byClient.unknown.recalls, 1)

    // Only initialize hands out a session id.
    const listed = await post({ method: 'tools/list' }, { 'mcp-session-id': claude })
    assert.equal(listed.headers.get('mcp-session-id'), null)
  } finally {
    await cloud.close()
  }
})

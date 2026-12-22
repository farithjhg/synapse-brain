import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './helpers.js'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js')

function startServer(dir) {
  writeFileSync(join(dir, 'mcp-config.json'), JSON.stringify({ http: { host: '127.0.0.1', port: 0 } }))
  const child = spawn(process.execPath, [CLI, 'mcp'], {
    env: {
      ...process.env,
      BRAIN_CONFIG: join(dir, 'mcp-config.json'),
      BRAIN_DATA_DIR: dir,
      BRAIN_HTTP_PORT: '0',
      // An empty value stops config.js from loading a real key from .env.
      ANTHROPIC_API_KEY: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  const stderr = []
  createInterface({ input: child.stderr }).on('line', (line) => stderr.push(line))
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      throw new Error(`non-JSON stdout line: ${line}`)
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message)
      pending.delete(message.id)
    }
  })
  let nextId = 1
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId
      nextId += 1
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5000)
      pending.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  const close = () =>
    new Promise((resolve) => {
      child.once('exit', resolve)
      child.stdin.end()
    })
  return { child, request, notify, close, stderr }
}

const payload = (response) => {
  if (response.result?.isError) {
    throw new Error(`tool returned an error: ${response.result.content[0]?.text ?? '(no message)'}`)
  }
  return JSON.parse(response.result.content[0].text)
}

test('MCP handshake, tool list and tool calls over stdio', async () => {
  const dir = tempDir()
  const server = startServer(dir)
  const init = await server.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'synapse-test', version: '1.0.0' },
  })
  assert.equal(init.result.protocolVersion, '2025-11-25')
  assert.equal(init.result.serverInfo.name, 'synapse-brain')
  assert.match(init.result.instructions, /recall/)
  // A bundled fact answers only questions about its main subject.
  assert.match(init.result.instructions, /One fact per remember\. When you learn several things at once, store each with its own question, and keep a status that will change/)
  server.notify('notifications/initialized')

  const list = await server.request('tools/list')
  const names = list.result.tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, ['dream', 'feedback', 'forget', 'hint', 'recall', 'relate', 'remember', 'review', 'search', 'stats', 'traverse'])
  assert.match(list.result.tools.find((tool) => tool.name === 'remember').description, /^Store one durable fact .* Several facts go in separate calls/)

  const remember = await server.request('tools/call', {
    name: 'remember',
    arguments: { question: 'What is the MCP test fact?', answer: 'It proves the bridge works.', tags: ['test'] },
  })
  assert.equal(remember.result.isError, false)
  assert.equal(payload(remember).created, true)

  const recall = await server.request('tools/call', {
    name: 'recall',
    arguments: { query: 'What is the MCP test fact?' },
  })
  const recalled = payload(recall)
  assert.equal(recalled.known, true)
  assert.equal(recalled.answer, 'It proves the bridge works.')
  // Same data in structuredContent, for clients that read only that field.
  assert.deepEqual(recall.result.structuredContent, recalled)

  const stats = payload(await server.request('tools/call', { name: 'stats', arguments: {} }))
  assert.equal(stats.counts.neurons, 1)

  const missing = await server.request('tools/call', {
    name: 'remember',
    arguments: { question: '', answer: 'x' },
  })
  assert.equal(missing.result.isError, true)
  assert.match(missing.result.content[0].text, /question/)
  assert.equal(missing.result.structuredContent, undefined)

  await server.close()
})

test('MCP server answers the 2026 discover probe with an error (legacy fallback)', async () => {
  const dir = tempDir()
  const server = startServer(dir)
  const probe = await server.request('server/discover', {})
  assert.equal(probe.error.code, -32601)
  await server.close()
})

test('unknown MCP tools fail visibly', async () => {
  const dir = tempDir()
  const server = startServer(dir)
  await server.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'synapse-test', version: '1.0.0' },
  })
  const response = await server.request('tools/call', { name: 'nope', arguments: {} })
  assert.equal(response.result.isError, true)
  assert.match(response.result.content[0].text, /unknown tool/)
  await server.close()
})

test('the fixture itself is a valid module', () => {
  assert.ok(readFileSync(CLI, 'utf8').includes('startMcpServer'))
})

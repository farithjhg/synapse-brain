import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCloudServer } from '../src/cloud.js'
import { tempDir, testConfig } from './helpers.js'

async function withCloud(options, fn) {
  const dir = tempDir()
  const config = testConfig(dir)
  const cloud = createCloudServer({ config, options: { host: '127.0.0.1', port: 0, ...options } })
  const { port } = await cloud.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${port}`
  const signup = (name = 'Test memory') =>
    fetch(`${base}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) })
  let rpcId = 0
  const rpc = async (url, method, params, headers = {}) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    })
    return { status: response.status, body: await response.json().catch(() => null) }
  }
  const tool = async (url, name, args, headers) => {
    const { body } = await rpc(url, 'tools/call', { name, arguments: args }, headers)
    return { isError: body.result.isError, value: body.result.isError ? body.result.content[0].text : JSON.parse(body.result.content[0].text) }
  }
  try {
    await fn({ base, dir, cloud, signup, rpc, tool })
  } finally {
    await cloud.close()
  }
}

test('cloud: sign up, then use the memory over remote MCP', () =>
  withCloud({}, async ({ base, signup, rpc, tool }) => {
    const created = await signup('Ana')
    assert.equal(created.status, 201)
    const account = await created.json()
    assert.match(account.token, /^syn_/)
    assert.equal(account.mcpUrl, `${base}/mcp/${account.token}`)
    assert.equal(account.mapUrl, `${base}/m/${account.token}/`)

    const init = await rpc(account.mcpUrl, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    assert.equal(init.status, 200)
    assert.equal(init.body.result.protocolVersion, '2025-06-18')
    assert.match(init.body.result.instructions, /remember/)

    const listed = await rpc(account.mcpUrl, 'tools/list')
    assert.ok(listed.body.result.tools.some((t) => t.name === 'recall'))

    const note = await fetch(account.mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
    assert.equal(note.status, 202)

    const stored = await tool(account.mcpUrl, 'remember', { question: 'Which editor does Ana use?', answer: 'Neovim with the LazyVim setup.' })
    assert.equal(stored.isError, false)
    const recalled = await tool(account.mcpUrl, 'recall', { query: 'Which editor does Ana use?' })
    assert.equal(recalled.value.source, 'memory')
    assert.match(recalled.value.answer, /Neovim/)

    // The same memory through a bearer token.
    const viaBearer = await tool(`${base}/mcp`, 'recall', { query: 'Which editor does Ana use?' }, { authorization: `Bearer ${account.token}` })
    assert.equal(viaBearer.value.source, 'memory')

    const stats = await tool(account.mcpUrl, 'stats', {})
    assert.equal(stats.value.brain.dbPath, undefined, 'server paths stay hidden')
  }))

test('cloud: memories are isolated, and bad tokens are refused', () =>
  withCloud({}, async ({ base, signup, rpc, tool }) => {
    const a = await (await signup('A')).json()
    const b = await (await signup('B')).json()
    await tool(a.mcpUrl, 'remember', { question: 'What is the vault door code?', answer: 'Blue heron at dawn.' })
    const fromB = await tool(b.mcpUrl, 'recall', { query: 'What is the vault door code?' })
    assert.notEqual(fromB.value.source, 'memory')
    assert.equal(fromB.value.matches.length, 0)

    const bad = await rpc(`${base}/mcp/syn_${'x'.repeat(43)}`, 'tools/list')
    assert.equal(bad.status, 401)
    const none = await rpc(`${base}/mcp`, 'tools/list')
    assert.equal(none.status, 401)
    const page = await fetch(`${base}/m/nope/`)
    assert.equal(page.status, 404)
  }))

test('cloud: the memory map works under the secret link, server settings do not', () =>
  withCloud({}, async ({ base, signup, tool }) => {
    const account = await (await signup('Map')).json()
    const redirect = await fetch(`${base}/m/${account.token}`, { redirect: 'manual' })
    assert.equal(redirect.status, 308)
    const page = await fetch(account.mapUrl)
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
    assert.match(await page.text(), /<body[^>]*data-online="1"/)
    const css = await fetch(`${account.mapUrl}style.css`)
    assert.equal(css.status, 200)
    const rootFavicon = await fetch(`${base}/favicon.ico`)
    assert.equal(rootFavicon.status, 200)
    assert.equal(rootFavicon.headers.get('content-type'), 'image/x-icon')
    const rootLogo = await fetch(`${base}/assets/logo-mark.svg`)
    assert.equal(rootLogo.status, 200)
    assert.equal(rootLogo.headers.get('content-type'), 'image/svg+xml')
    const rootManifest = await fetch(`${base}/manifest.json`)
    assert.equal(rootManifest.status, 200)

    await tool(account.mcpUrl, 'remember', { question: 'What is our deploy day?', answer: 'Tuesdays.' })
    const stats = await (await fetch(`${account.mapUrl}api/stats`)).json()
    assert.equal(stats.counts.neurons, 1)
    assert.equal(stats.brain.dbPath, undefined)

    const settings = await fetch(`${account.mapUrl}api/settings`)
    assert.equal(settings.status, 403)
    const key = await fetch(`${account.mapUrl}api/settings/llm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"save","apiKey":"sk-ant-x"}' })
    assert.equal(key.status, 403)

    const info = await (await fetch(`${account.mapUrl}api/account`)).json()
    assert.equal(info.name, 'Map')
    assert.equal(info.facts, 1)
    const connect = await fetch(`${account.mapUrl}connect`)
    assert.equal(connect.status, 200)

    // The map's own calls (fact details, links, delete) work under the link.
    const factId = (await (await fetch(`${account.mapUrl}api/search?q=deploy`)).json()).results?.[0]?.id ?? stats.strongest?.[0]?.id
    const graph = await (await fetch(`${account.mapUrl}api/graph?limit=10`)).json()
    const id = factId ?? graph.nodes[0].id
    assert.equal((await fetch(`${account.mapUrl}api/neurons/${id}`)).status, 200)
    assert.equal((await fetch(`${account.mapUrl}api/traverse?start=${id}`)).status, 200)
    assert.equal((await fetch(`${account.mapUrl}api/neurons/${id}`, { method: 'DELETE' })).status, 200)
    assert.equal((await (await fetch(`${account.mapUrl}api/stats`)).json()).counts.neurons, 0)
  }))

test('cloud: deleting a memory removes its data and its link', () =>
  withCloud({}, async ({ dir, signup, tool, cloud }) => {
    const account = await (await signup('Temp')).json()
    await tool(account.mcpUrl, 'remember', { question: 'Temporary?', answer: 'Yes.' })
    const id = cloud.accounts.byToken(account.token).id
    assert.ok(existsSync(join(dir, 'users', id, 'synapse.db')))
    const deleted = await fetch(`${account.mapUrl}api/account`, { method: 'DELETE' })
    assert.equal(deleted.status, 200)
    assert.equal(existsSync(join(dir, 'users', id)), false)
    assert.equal(cloud.accounts.byToken(account.token), null)
    const after = await fetch(account.mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })
    assert.equal(after.status, 401)
  }))

test('cloud: limits on sign-ups, request rate and memory size', () =>
  withCloud({ signupsPerHourPerIp: 2, requestsPerMinutePerMemory: 4, maxFactsPerMemory: 1 }, async ({ signup, rpc, tool }) => {
    const account = await (await signup('One')).json()
    assert.equal((await signup('Two')).status, 201)
    assert.equal((await signup('Three')).status, 429)

    const first = await tool(account.mcpUrl, 'remember', { question: 'First fact?', answer: 'One.' })
    assert.equal(first.isError, false)
    const second = await tool(account.mcpUrl, 'remember', { question: 'Second fact about something else?', answer: 'Two.' })
    assert.equal(second.isError, true)
    assert.match(second.value, /full/)

    let limited = false
    for (let i = 0; i < 4; i += 1) if ((await rpc(account.mcpUrl, 'ping')).status === 429) limited = true
    assert.ok(limited, 'a runaway client is slowed down')
  }))

test('cloud: idle memories are closed and reopen on demand', () =>
  withCloud({}, async ({ signup, tool, cloud }) => {
    const account = await (await signup('Idle')).json()
    await tool(account.mcpUrl, 'remember', { question: 'Does it persist?', answer: 'Yes, on disk.' })
    assert.equal(cloud.open.size, 1)
    assert.equal(cloud.closeIdle(0), 1)
    assert.equal(cloud.open.size, 0)
    const again = await tool(account.mcpUrl, 'recall', { query: 'Does it persist?' })
    assert.equal(again.value.source, 'memory')
  }))

test('cloud: over the open-memory cap, only the least recently used memory closes', () =>
  withCloud({ maxOpenMemories: 3 }, async ({ signup, tool, cloud }) => {
    const accounts = []
    for (const name of ['one', 'two', 'three', 'four']) accounts.push(await (await signup(name)).json())
    for (const account of accounts.slice(0, 3)) await tool(account.mcpUrl, 'stats', {})
    assert.equal(cloud.open.size, 3)
    const ids = [...cloud.open.keys()]
    await tool(accounts[3].mcpUrl, 'stats', {})
    assert.equal(cloud.open.size, 3, 'opening a fourth closes one, not all')
    assert.ok(!cloud.open.has(ids[0]), 'the oldest one is closed')
    assert.ok(cloud.open.has(ids[1]) && cloud.open.has(ids[2]))
  }))

test('cloud: a memory answering a request is never closed under it', () =>
  withCloud({ maxOpenMemories: 1 }, async ({ signup, tool, cloud }) => {
    const a = await (await signup('A')).json()
    const b = await (await signup('B')).json()
    await tool(a.mcpUrl, 'stats', {})
    const [id] = cloud.open.keys()
    cloud.open.get(id).busy = 1 // as if a request were in flight
    await tool(b.mcpUrl, 'stats', {})
    assert.ok(cloud.open.has(id), 'busy memory stays open')
    assert.equal(cloud.open.size, 2, 'the cap is exceeded briefly instead')
    cloud.open.get(id).busy = 0
    assert.equal(cloud.closeIdle(0), 2)
  }))

test('cloud: every message in a batch counts against the rate limit', () =>
  withCloud({ requestsPerMinutePerMemory: 5, maxBatch: 10 }, async ({ signup }) => {
    const account = await (await signup('Batch')).json()
    const batch = (n) => fetch(account.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(Array.from({ length: n }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' }))),
    })
    assert.equal((await batch(11)).status, 413, 'over maxBatch')
    assert.equal((await batch(5)).status, 200)
    assert.equal((await batch(1)).status, 429, 'the batch of 5 used up the minute')
  }))

test('cloud: X-Forwarded-For is ignored unless the proxy is trusted', async () => {
  await withCloud({ signupsPerHourPerIp: 1 }, async ({ base }) => {
    const signupFrom = (ip) => fetch(`${base}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: '{"name":"x"}' })
    assert.equal((await signupFrom('1.1.1.1')).status, 201)
    assert.equal((await signupFrom('2.2.2.2')).status, 429, 'a spoofed header does not reset the limit')
  })
  await withCloud({ signupsPerHourPerIp: 1, trustProxy: true }, async ({ base }) => {
    const signupFrom = (xff) => fetch(`${base}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: '{"name":"x"}' })
    assert.equal((await signupFrom('9.9.9.9, 1.1.1.1')).status, 201)
    assert.equal((await signupFrom('8.8.8.8, 1.1.1.1')).status, 429, 'the address the proxy appended counts, not one the client sent')
    assert.equal((await signupFrom('2.2.2.2')).status, 201)
  })
})

test('cloud: the rate limiter prunes instead of resetting everyone', async () => {
  const { RateLimiter } = await import('../src/cloud.js')
  const limiter = new RateLimiter(1, 1000, 3)
  assert.equal(limiter.allow('victim', 0), true)
  assert.equal(limiter.allow('victim', 1), false)
  for (const key of ['a', 'b']) limiter.allow(key, 2)
  limiter.allow('c', 3) // over maxKeys: the oldest key goes
  assert.equal(limiter.counts.size, 3)
  limiter.allow('victim', 4)
  assert.equal(limiter.allow('c', 5), false, 'newer counts survive')
})

test('a malformed token in the path is an unknown memory, not a server error', async () => {
  await withCloud({}, async ({ base, rpc }) => {
    assert.equal((await fetch(`${base}/m/%zz`)).status, 404)
    assert.equal((await rpc(`${base}/mcp/%zz`, 'tools/list', {})).status, 401)
  })
})

test('cloud: sign-up closes past the account cap or low disk; existing memories keep working', () =>
  withCloud({ maxAccounts: 2 }, async ({ signup, tool }) => {
    const first = await (await signup('One')).json()
    assert.equal((await signup('Two')).status, 201)
    const full = await signup('Three')
    assert.equal(full.status, 503)
    assert.match((await full.json()).error, /not taking new memories right now\. Existing memories still work/)
    const stored = await tool(first.mcpUrl, 'remember', { question: 'Still works?', answer: 'Yes.' })
    assert.equal(stored.isError, false)
  }))

test('cloud: low free disk closes sign-up too', () =>
  withCloud({ minFreeMb: Number.MAX_SAFE_INTEGER }, async ({ signup }) => {
    assert.equal((await signup('One')).status, 503)
  }))

test('cloud: the operator lists inactive memories and removes one', async () => {
  const { listAccounts, removeAccount, AccountStore } = await import('../src/cloud.js')
  const dir = tempDir()
  const store = new AccountStore(join(dir, 'accounts.db'))
  const day = 24 * 60 * 60 * 1000
  const now = Date.UTC(2026, 11, 15)
  const old = store.create('Old one', now - 200 * day)
  const recent = store.create('Recent one', now - 300 * day)
  store.touch(recent.id, now - day)
  store.close()
  mkdirSync(join(dir, 'users', old.id), { recursive: true })
  writeFileSync(join(dir, 'users', old.id, 'synapse.db'), Buffer.alloc(2048))

  const all = listAccounts({ dataDir: dir, now })
  assert.deepEqual(all.map((account) => account.name), ['Old one', 'Recent one'], 'least recently used first')
  assert.equal(all[0].bytes, 2048)
  assert.deepEqual(listAccounts({ dataDir: dir, inactiveDays: 90, now }).map((account) => account.id), [old.id])

  assert.equal(removeAccount({ dataDir: dir, id: old.id }), true)
  assert.equal(existsSync(join(dir, 'users', old.id)), false)
  assert.equal(removeAccount({ dataDir: dir, id: old.id }), false)
  assert.throws(() => removeAccount({ dataDir: dir, id: '../etc' }), /not an account id/)
  assert.deepEqual(listAccounts({ dataDir: dir, now }).map((account) => account.id), [recent.id])
})

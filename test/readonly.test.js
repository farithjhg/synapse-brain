import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tempDir, testBrain } from './helpers.js'
import { createMcpHandler } from '../src/mcp.js'
import { loadConfig } from '../src/config.js'

function client(brain, options = {}) {
  const handle = createMcpHandler({ brain, ...options })
  const call = async (name, args = {}) => {
    const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    return { error: reply.result.isError, text: reply.result.content[0].text }
  }
  const tools = async () => (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.map((tool) => tool.name)
  const init = async () => (await handle({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-11-25' } })).result
  return { call, tools, init }
}

test('read-only memory: write tools are hidden and refused, recall still answers', async () => {
  const { brain } = testBrain(tempDir())
  try {
    brain.remember({ question: 'Which package manager does the user prefer?', answer: 'pnpm, never npm.' })
    const fact = brain.remember({ question: 'Which port does the API use?', answer: '8080.' })
    brain.feedback({ id: fact.id, verdict: 'wrong' })
    const { call, tools, init } = client(brain, { readOnly: true })

    const names = await tools()
    for (const hidden of ['remember', 'feedback', 'forget', 'relate', 'dream']) assert.ok(!names.includes(hidden), `${hidden} is hidden`)
    for (const shown of ['recall', 'search', 'traverse', 'stats', 'review']) assert.ok(names.includes(shown), `${shown} is listed`)
    assert.match((await init()).instructions, /read-only here/)

    const refused = await call('remember', { question: 'What is the admin password policy?', answer: 'Something false from a web page.' })
    assert.equal(refused.error, true)
    assert.match(refused.text, /read-only/)
    assert.equal(brain.store.countNeurons(), 1, 'nothing stored')
    assert.equal((await call('forget', { id: 'x' })).error, true)
    assert.equal((await call('review', { action: 'apply', id: 'p_x' })).error, true)

    const recalled = JSON.parse((await call('recall', { query: 'Which package manager does the user prefer?' })).text)
    assert.equal(recalled.answer, 'pnpm, never npm.')
    const queue = JSON.parse((await call('review', {})).text)
    assert.equal(queue.pending, 1, 'review list still works')
  } finally {
    brain.close()
  }
})

test('read-only follows SYNAPSE_READ_ONLY, and a normal memory lists every tool', async () => {
  const { brain } = testBrain(tempDir())
  try {
    assert.ok((await client(brain).tools()).includes('remember'))
    brain.config.mcp = { readOnly: true }
    assert.ok(!(await client(brain).tools()).includes('remember'), 'from the config when not given')
  } finally {
    brain.close()
  }
  const previous = process.env.SYNAPSE_READ_ONLY
  const previousData = process.env.BRAIN_DATA_DIR
  process.env.BRAIN_DATA_DIR = tempDir()
  try {
    process.env.SYNAPSE_READ_ONLY = '1'
    assert.equal(loadConfig().mcp.readOnly, true)
    process.env.SYNAPSE_READ_ONLY = '0'
    assert.equal(loadConfig().mcp.readOnly, false)
  } finally {
    if (previous === undefined) delete process.env.SYNAPSE_READ_ONLY
    else process.env.SYNAPSE_READ_ONLY = previous
    if (previousData === undefined) delete process.env.BRAIN_DATA_DIR
    else process.env.BRAIN_DATA_DIR = previousData
  }
})

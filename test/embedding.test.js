import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { tempDir, testBrain } from './helpers.js'

// Concepts the mock model "understands": synonyms land on the same dimension,
// so a paraphrase with no shared words still embeds close to the original.
const CONCEPTS = [
  ['refund', 'money back', 'reimburse', 'charged'],
  ['password', 'log in', 'login', 'sign in', 'locked out'],
  ['ship', 'delivery', 'package', 'arrive'],
  ['capital', 'city'],
]
function mockVector(text) {
  const lower = text.toLowerCase().replace(/^(task: search result \| query: |title: none \| text: )/, '')
  const vec = new Array(CONCEPTS.length + 1).fill(0)
  CONCEPTS.forEach((words, i) => {
    for (const word of words) if (lower.includes(word)) vec[i] += 1
  })
  vec[CONCEPTS.length] = 0.15 // a little shared mass, like real models have
  return vec
}

async function mockOllama({ fail = false } = {}) {
  const calls = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const { input, model } = JSON.parse(body || '{}')
    calls.push({ path: request.url, model, n: input?.length ?? 0, input })
    if (fail) {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end('{"error":"model not loaded"}')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ model, embeddings: input.map(mockVector) }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const embeddingConfig = (url) => ({ embedding: { provider: 'ollama', model: 'mock-embed', url, retryAfterMs: 60000 } })

test('embeddings: a paraphrase with no shared words is recalled from memory', async () => {
  const ollama = await mockOllama()
  const { brain } = testBrain(tempDir(), embeddingConfig(ollama.url))
  try {
    brain.remember({ question: 'How do I request a refund?', answer: 'Open Orders, pick the order, choose Refund.' })
    brain.remember({ question: 'How do I reset my password?', answer: 'Use Forgot password on the sign-in page.' })
    brain.remember({ question: 'When will my package arrive?', answer: 'Standard delivery takes 3-5 business days.' })

    const hit = await brain.recall('I want my money back')
    assert.equal(hit.known, true)
    assert.match(hit.answer, /Refund/)
    assert.equal(hit.basis.scoring, 'embedding+keyword')
    assert.ok(hit.basis.margin > 0.1, `margin ${hit.basis.margin}`)

    const other = await brain.recall("I'm locked out of my account")
    assert.equal(other.known, true)
    assert.match(other.answer, /Forgot password/)

    // Something unrelated to every fact stays unknown.
    const miss = await brain.recall('What is the capital of Colombia?')
    assert.equal(miss.known, false)

    const status = brain.stats().embedding
    assert.equal(status.state, 'ready')
    assert.equal(status.vectors, 3)
    assert.equal(status.facts, 3)
  } finally {
    ollama.close()
    brain.close()
  }
})

test('embeddings: two facts with different answers that match equally are reported as uncertain', async () => {
  const ollama = await mockOllama()
  const { brain } = testBrain(tempDir(), embeddingConfig(ollama.url))
  try {
    brain.remember({ question: 'Refund for a damaged item', answer: 'Ask for a photo, then refund in full.' })
    brain.remember({ question: 'Refund after 30 days', answer: 'Offer store credit instead of a refund.' })
    const result = await brain.recall('reimburse me please')
    assert.equal(result.known, false)
    assert.equal(result.uncertain, true)
    assert.ok(result.basis.margin < 0.022)
    assert.equal(result.matches.length, 2)
  } finally {
    ollama.close()
    brain.close()
  }
})

test('embeddings: vectors are stored once and redone only when a fact changes', async () => {
  const ollama = await mockOllama()
  const dir = tempDir()
  const { brain, config } = testBrain(dir, embeddingConfig(ollama.url))
  try {
    const fact = brain.remember({ question: 'How do I request a refund?', answer: 'Open Orders, choose Refund.' })
    await brain.recall('money back')
    const docCalls = () => ollama.calls.filter((call) => call.input.some((text) => text.startsWith('title: none'))).length
    assert.equal(docCalls(), 1)

    await brain.recall('reimburse')
    assert.equal(docCalls(), 1, 'no re-embedding when nothing changed')

    brain.remember({ question: 'How do I request a refund?', answer: 'Open Orders, choose Refund, then confirm by email.' })
    await brain.recall('money back')
    assert.equal(docCalls(), 2, 'a changed answer is embedded again')

    // A second Brain on the same data reuses stored vectors.
    brain.close()
    const { brain: again } = testBrain(dir, embeddingConfig(ollama.url))
    const result = await again.recall('money back')
    assert.equal(result.neuron.id, fact.id)
    assert.equal(docCalls(), 2)
    again.close()
    void config
  } finally {
    ollama.close()
  }
})

test('embeddings: when Ollama fails, recall falls back to keyword scoring', async () => {
  const ollama = await mockOllama({ fail: true })
  const { brain } = testBrain(tempDir(), embeddingConfig(ollama.url))
  try {
    brain.remember({ question: 'How do I request a refund?', answer: 'Open Orders, choose Refund.' })
    const exact = await brain.recall('How do I request a refund?')
    assert.equal(exact.known, true)
    assert.equal(exact.basis.scoring, 'keyword')
    const status = brain.stats().embedding
    assert.equal(status.state, 'unavailable')
    assert.match(status.lastError, /500/)
    // While unavailable it does not call Ollama on every recall.
    const before = ollama.calls.length
    await brain.recall('money back')
    assert.equal(ollama.calls.length, before)
  } finally {
    ollama.close()
    brain.close()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { tempDir, testBrain } from './helpers.js'

async function mockLlm(answer = 'Frank Herbert wrote Dune.') {
  const calls = []
  const paths = []
  const server = createServer((request, response) => {
    paths.push(request.url)
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      calls.push(JSON.parse(body))
      response.writeHead(200, { 'content-type': 'application/json' })
      // Anthropic Messages API response shape.
      response.end(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'mock-model',
          content: [{ type: 'text', text: answer }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 8 },
        }),
      )
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}/v1`, paths, calls, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('remember then recall an exact question', async () => {
  const { brain } = testBrain(tempDir())
  const stored = brain.remember({
    question: 'What is the capital of France?',
    answer: 'Paris is the capital of France.',
    tags: ['geography'],
  })
  assert.equal(stored.created, true)
  const hit = await brain.recall('What is the capital of France?')
  assert.equal(hit.known, true)
  assert.equal(hit.source, 'memory')
  assert.equal(hit.answer, 'Paris is the capital of France.')
  assert.equal(brain.stats().counts.neurons, 1)
  brain.close()
})

test('a close paraphrase recalls the same fact', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({
    question: 'What is the capital of France?',
    answer: 'Paris is the capital of France.',
  })
  const hit = await brain.recall('France capital')
  assert.equal(hit.known, true)
  assert.equal(hit.confidence > 0.5, true)
  // An added word lowers the keyword score below the answer threshold: the
  // fact is still the top match, but keyword mode does not answer with it.
  const looser = await brain.recall('capital city of France')
  assert.equal(looser.matches[0].question, 'What is the capital of France?')
  brain.close()
})

test('a different named entity does not recall', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({
    question: 'What is the capital of France?',
    answer: 'Paris is the capital of France.',
  })
  const hit = await brain.recall('What is the capital of Italy?')
  assert.equal(hit.known, false)
  assert.equal(hit.matches.length > 0, true)
  assert.ok(hit.matches[0].score < 0.52)
  brain.close()
})

test('an unknown fact without an LLM returns guidance', async () => {
  const { brain } = testBrain(tempDir())
  const hit = await brain.recall('Who painted the ceiling of the Sistine Chapel?')
  assert.equal(hit.known, false)
  assert.equal(hit.source, 'none')
  assert.match(hit.hint, /remember/)
  brain.close()
})

test('an unknown fact is answered by the LLM and then remembered', async () => {
  const llm = await mockLlm('Frank Herbert wrote Dune.')
  const dir = tempDir()
  // 'apply' stores LLM answers as unverified memory (the default holds them for review).
  const { brain } = testBrain(dir, { curation: { llmAnswers: 'apply' }, llm: { enabled: true, apiKey: 'test-key', baseURL: llm.url, model: 'mock-model' } })
  const first = await brain.recall('Who wrote the novel Dune?')
  assert.equal(first.known, true)
  assert.equal(first.source, 'llm')
  assert.equal(first.answer, 'Frank Herbert wrote Dune.')
  assert.equal(first.learned, true)
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].model, 'mock-model')

  assert.equal(first.verified, false)
  assert.equal(llm.paths[0], '/v1/messages')

  const second = await brain.recall('Who wrote the novel Dune?')
  assert.equal(second.known, true)
  assert.equal(second.source, 'memory')
  assert.equal(second.verified, false)
  assert.match(second.note, /not been confirmed/)

  brain.remember({ question: 'Who wrote the novel Dune?', answer: 'Frank Herbert wrote Dune.', source: 'agent' })
  const confirmed = await brain.recall('Who wrote the novel Dune?')
  assert.equal(confirmed.verified, true)
  assert.equal(brain.stats().counts.neurons, 1)
  assert.equal(llm.calls.length, 1)
  await llm.close()
  brain.close()
})

test('an LLM failure is reported without storing anything', async () => {
  const llm = await mockLlm('')
  const { brain } = testBrain(tempDir(), { llm: { enabled: true, apiKey: 'test-key', baseURL: llm.url } })
  const hit = await brain.recall('Who wrote the novel Dune?')
  assert.equal(hit.known, false)
  assert.match(hit.llmError, /empty answer/)
  assert.equal(brain.stats().counts.neurons, 0)
  await llm.close()
  brain.close()
})

test('semantically identical facts merge instead of duplicating', async () => {
  const { brain } = testBrain(tempDir())
  const first = brain.remember({ question: 'What is the capital of France?', answer: 'Paris.' })
  const second = brain.remember({
    question: 'What is the capital city of France?',
    answer: 'Paris is the capital and largest city of France.',
  })
  assert.equal(second.created, false)
  assert.equal(second.id, first.id)
  assert.equal(second.neuron.revisions, 2)
  assert.equal(brain.stats().counts.neurons, 1)
  assert.deepEqual(second.neuron.aliases, ['What is the capital city of France?'])
  const hit = await brain.recall('What is the capital city of France?')
  assert.equal(hit.answer, 'Paris is the capital and largest city of France.')
  brain.close()
})

test('acronyms and aliases find the expanded question', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({
    question: 'What is the Model Context Protocol?',
    answer: 'The Model Context Protocol (MCP) is an open JSON-RPC protocol.',
  })
  const acronym = await brain.recall('What is MCP?')
  assert.equal(acronym.known, true)
  assert.equal(acronym.confidence, 0.86)

  brain.remember({
    question: 'Which city is the capital of Japan?',
    answer: 'Tokyo is the capital of Japan.',
    aliases: ['What is the capital of Japan?'],
  })
  const alias = await brain.recall('What is the capital of Japan?')
  assert.equal(alias.known, true)
  assert.equal(alias.confidence, 1)
  brain.close()
})

test('search browses without the LLM fallback and can filter by tag', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({ question: 'What is Kubernetes?', answer: 'A container orchestrator.', tags: ['devops'] })
  brain.remember({ question: 'What is CSS?', answer: 'A stylesheet language.', tags: ['web'] })
  const all = await brain.search('Kubernetes CSS', { limit: 10 })
  assert.equal(all.matches.length, 2)
  const filtered = await brain.search('Kubernetes CSS', { tags: ['devops'] })
  assert.equal(filtered.matches.length, 1)
  assert.equal(filtered.matches[0].tags[0], 'devops')
  brain.close()
})

test('dream decays, prunes and links', () => {
  const dir = tempDir()
  const { brain } = testBrain(dir)
  brain.remember({ question: 'What is a neuron?', answer: 'A cell that transmits signals.', importance: 0.8, tags: ['neuroscience'] })
  brain.remember({ question: 'What is a synapse?', answer: 'A junction between neurons.', importance: 0.8, tags: ['neuroscience'] })
  brain.remember({ question: 'What is a dendrite?', answer: 'A branch that receives signals.', importance: 0.8, tags: ['neuroscience'] })
  const result = brain.dream()
  assert.ok(result.decayed >= 3)
  assert.ok(result.newSynapses >= 1)
  assert.equal(brain.stats().lastDreamAt > 0, true)
  brain.close()
})

test('forget removes a fact and its synapses', async () => {
  const { brain } = testBrain(tempDir())
  const stored = brain.remember({ question: 'What is a neuron?', answer: 'A cell.' })
  assert.equal(brain.forget(stored.id).deleted, true)
  assert.equal(brain.store.getNeuron(stored.id), null)
  assert.equal((await brain.recall('What is a neuron?')).known, false)
  brain.close()
})

test('neuron views never contain the binary embedding blob', async () => {
  const { brain } = testBrain(tempDir())
  const stored = brain.remember({ question: 'What is a quark?', answer: 'A fundamental particle.' })
  // The remember() return value is a view.
  assert.equal('embedding' in stored.neuron, false)
  // recall() embeds the neuron view in its response.
  const hit = await brain.recall('What is a quark?')
  assert.equal('embedding' in hit.neuron, false)
  // neuronDetail() spreads _neuronView — must not expose the blob.
  const detail = brain.neuronDetail(stored.id)
  assert.equal('embedding' in detail, false)
  brain.close()
})

test('minScore: 0 matches everything above zero score', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({ question: 'What is a quark?', answer: 'A fundamental particle.' })
  // With the default threshold (0.52) a vague query returns known=false.
  const miss = await brain.recall('something completely unrelated xyz', { minScore: 0.99 })
  assert.equal(miss.known, false)
  // With minScore explicitly 0 the top-scoring neuron is always returned.
  const hit = await brain.recall('What is a quark?', { minScore: 0 })
  assert.equal(hit.known, true)
  brain.close()
})

test('a look-alike question with a different answer is kept, not overwritten', async () => {
  // A low dedupe threshold makes these two questions look like duplicates, so
  // this exercises the guard rather than the ordinary "different question" path.
  const { brain } = testBrain(tempDir(), { brain: { dedupeThreshold: 0.3 } })
  const stain = brain.remember({
    question: 'How do I return a shirt due to a stain?',
    answer: 'Verify the purchase, then offer a refund for the stained item.',
  })
  const color = brain.remember({
    question: 'How do I return a shirt due to the wrong size?',
    answer: 'Verify the purchase, then offer an exchange for another size.',
  })
  assert.equal(color.created, true)
  assert.equal(color.similarTo, stain.id)
  assert.equal(brain.stats().counts.neurons, 2)
  const hit = await brain.recall('How do I return a shirt due to a stain?')
  assert.equal(hit.answer, 'Verify the purchase, then offer a refund for the stained item.')

  // The same question with a new answer is still a correction.
  const fixed = brain.remember({
    question: 'How do I return a shirt due to a stain?',
    answer: 'Verify the purchase, then refund the stained item to the original card.',
  })
  assert.equal(fixed.created, false)
  assert.equal(fixed.neuron.revisions, 2)
  brain.close()
})

test('search finds facts by words that appear only in the answer', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({ question: 'What does Synapse do?', answer: 'It is a memory server for any agent that speaks MCP.' })
  brain.remember({ question: 'Which editor does the team use?', answer: 'Neovim.' })
  const found = await brain.search('memory server agent')
  assert.equal(found.matches[0]?.question, 'What does Synapse do?')
  assert.equal(found.matches.length, 1)
})

test('a well-used link never makes a sibling fact answer for an exact match', async () => {
  // Same-shaped questions about different dishes get linked, and recalls strengthen the links. Spreading
  // activation once lifted the most-used fact to the score of the exact match (and capped that match at 0.98),
  // so after 250 recalls "¿Qué es el Guatita?" was answered, at 0.98, as the Encebollado.
  const { brain } = testBrain(tempDir())
  const dishes = ['Encebollado', 'Guatita', 'Ceviche', 'Llapingachos', 'Bolón']
  for (const d of dishes) {
    brain.remember({ question: `What is the ${d}?`, answer: `${d} is a dish from Ecuador.` })
    brain.remember({ question: `¿Qué es el ${d}?`, answer: `El ${d} es un plato de Ecuador.` })
  }
  const asks = [...dishes.map((d) => `Tell me about the ${d}`), ...dishes.map((d) => `¿Qué es el ${d}?`), 'Do you have parking?']
  for (let i = 0; i < 250; i++) await brain.recall(asks[(i * 7 + (i % 3)) % asks.length])
  const results = []
  for (const d of dishes) results.push(await brain.recall(`¿Qué es el ${d}?`))
  assert.deepEqual(results.map((r) => r.answer), dishes.map((d) => `El ${d} es un plato de Ecuador.`))
  // An exact match keeps its full score: spreading never lowers one.
  assert.deepEqual(results.map((r) => r.confidence), dishes.map(() => 1))
  brain.close()
})

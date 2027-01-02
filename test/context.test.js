import test from 'node:test'
import assert from 'node:assert/strict'
import { tempDir, testBrain } from './helpers.js'
import { extractEntities } from '../src/embed.js'

test('entities are extracted from names, acronyms and connectors', () => {
  const names = (text) => extractEntities(text).map((entity) => entity.name)
  assert.deepEqual(names('Who wrote the novel Dune by Frank Herbert?'), ['Dune', 'Frank Herbert'])
  assert.deepEqual(names('What is the Model Context Protocol (MCP)?'), ['Model Context Protocol', 'MCP'])
  assert.deepEqual(names('Hello! I forgot my password.'), [])
  assert.deepEqual(names('Hi, my name is Ana Lee'), ['Ana Lee'])
  assert.deepEqual(names('Bank of America'), ['Bank of America'])
})

test('facts that mention the same entity can be traversed across', async () => {
  const { brain } = testBrain(tempDir())
  const dune = brain.remember({ question: 'Who wrote the novel Dune?', answer: 'Frank Herbert wrote Dune in 1965.' })
  const born = brain.remember({ question: 'Where was Frank Herbert born?', answer: 'Frank Herbert was born in Tacoma, Washington.' })
  brain.remember({ question: 'What is the capital of France?', answer: 'Paris.' })

  const walk = brain.traverse({ start: 'Frank Herbert', depth: 1 })
  assert.equal(walk.start.type, 'entity')
  const factIds = walk.nodes.filter((node) => node.type === 'fact').map((node) => node.id).sort()
  assert.deepEqual(factIds, [dune.id, born.id].sort())
  assert.ok(walk.edges.every((edge) => edge.relation === 'mentions'))

  // Two hops from one fact reach the other through the shared entity.
  const twoHops = brain.traverse({ start: dune.id, depth: 2 })
  assert.ok(twoHops.nodes.some((node) => node.id === born.id && node.depth === 2))
  assert.ok(brain.searchKeywords('Herbert').entities.some((entity) => entity.name === 'Frank Herbert'))
  brain.close()
})

test('dream resolves acronyms, links shared entities and flags contradictions', async () => {
  const { brain } = testBrain(tempDir(), { brain: { dedupeThreshold: 0.99, mergeCoverage: 1.01 } })
  brain.remember({ question: 'What does the Model Context Protocol do?', answer: 'It connects agents to tools.' })
  brain.remember({ question: 'Who maintains MCP?', answer: 'An open-source community.' })
  const old = brain.remember({ question: 'What port does the Synapse dashboard use?', answer: 'Port 4319 on localhost.' })
  const fresh = brain.remember({ question: 'What port does the Synapse dashboard use by default?', answer: 'It listens on 8080.' })
  brain.relate({ from: old.id, to: fresh.id, relation: 'associates' })

  const report = brain.dream().enrichment
  assert.ok(report.entitiesMerged >= 1, 'MCP merged into Model Context Protocol')
  const walk = brain.traverse({ start: 'MCP', depth: 1 })
  assert.equal(walk.start.label, 'Model Context Protocol')
  assert.equal(walk.nodes.filter((node) => node.type === 'fact').length, 2)

  assert.ok(report.contradictions >= 1)
  const queue = brain.review({ action: 'list' })
  const contradiction = queue.proposals.find((proposal) => proposal.kind === 'contradiction')
  assert.ok(contradiction)
  assert.throws(() => brain.review({ action: 'apply', id: contradiction.id }), /keep/)
  const applied = brain.review({ action: 'apply', id: contradiction.id, keep: fresh.id })
  assert.equal(applied.proposal.status, 'applied')
  assert.equal(applied.removed, old.id)
  brain.close()
})

test('look-alike facts are queued for review and can be merged', async () => {
  // A low dedupe threshold stands in for embeddings, which score paraphrases close.
  const { brain } = testBrain(tempDir(), { brain: { dedupeThreshold: 0.3 } })
  const editor = brain.remember({ question: 'Which editor does the user prefer?', answer: 'Vim' })
  const favorite = brain.remember({ question: "What is the user's favorite code editor?", answer: 'VS Code' })
  assert.ok(favorite.proposalId)
  const applied = brain.review({ action: 'apply', id: favorite.proposalId })
  assert.equal(applied.into, editor.id)
  assert.equal(brain.stats().counts.neurons, 1)
  brain.close()
})

test('parallel facts and other questions about the same thing queue no look-alike review', async () => {
  const pairs = [
    ['Who owns the inventory service?', 'Priya', 'Who owns the billing service?', 'Marta'],
    ["How often is the order-api service's database backed up?", 'Every 6 hours.', "How often is the user-api service's database backed up?", 'Every 12 hours.'],
    ["What is Ana's email address?", 'ana@acme.dev', "What is Luis's email address?", 'luis@acme.dev'],
    ['¿En qué puerto escucha el servicio de pagos?', '8010', '¿En qué puerto escucha el servicio de envíos?', '8011'],
    ['How do I return a shirt due to a stain?', 'Refund the stained item.', 'How do I return a shirt due to the wrong size?', 'Exchange it for another size.'],
    ['Which port does the search service listen on?', '8002', 'Who owns the search service?', 'Jorge'],
    ['Where does the chat service run?', 'Fly.io', 'Who owns the chat service?', 'Ana'],
  ]
  // One memory per pair. Known gap: the same question about another thing in
  // another language ("Which port…" and "¿En qué puerto…") still gets a review.
  for (const [q1, a1, q2, a2] of pairs) {
    const { brain } = testBrain(tempDir(), { brain: { dedupeThreshold: 0.3 } })
    const first = brain.remember({ question: q1, answer: a1 })
    const second = brain.remember({ question: q2, answer: a2 })
    assert.equal(second.created, true, q2)
    assert.equal(second.proposalId, undefined, q2)
    assert.doesNotMatch(String(second.note ?? ''), /similar question/, q2)
    assert.equal((await brain.recall(q1)).answer, a1, q1)
    assert.ok(first.id)
    assert.equal(brain.review({ action: 'list' }).proposals.filter((p) => p.kind === 'lookalike').length, 0, q2)
    brain.close()
  }
})

test('LLM answers can be held for review instead of stored', async () => {
  const { brain } = testBrain(tempDir(), { curation: { llmAnswers: 'review' }, llm: { enabled: true, apiKey: 'k' } })
  // Stub the network call: the policy, not the transport, is under test.
  const llm = await import('../src/llm.js')
  assert.ok(llm)
  brain.apiKey = 'k'
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'Frank Herbert.' }] }), { status: 200 })
  try {
    const answer = await brain.recall('Who wrote the novel Dune?')
    assert.equal(answer.source, 'llm')
    assert.ok(answer.proposalId)
    assert.equal(brain.stats().counts.neurons, 0)
    brain.review({ action: 'apply', id: answer.proposalId })
    const hit = await brain.recall('Who wrote the novel Dune?')
    assert.equal(hit.source, 'memory')
    assert.equal(hit.verified, true)
  } finally {
    globalThis.fetch = realFetch
    brain.close()
  }
})

test('recall explains itself and feedback adjusts the fact', async () => {
  const { brain } = testBrain(tempDir())
  const fact = brain.remember({ question: 'Who wrote the novel Dune?', answer: 'Frank Herbert.' })
  const events = []
  brain.events.on('event', (event) => events.push(event.type))
  const hit = await brain.recall('Who wrote the novel Dune?')
  assert.equal(hit.provenance.factId, fact.id)
  assert.equal(hit.provenance.match, 'exact question')
  assert.deepEqual(hit.provenance.sharedEntities, ['Dune'])
  assert.ok(events.includes('recall'))

  const before = hit.neuron.strength
  const tooSoon = brain.feedback({ id: fact.id, verdict: 'helpful' })
  assert.equal(tooSoon.counted, false, 'helpful right after teaching does not count')
  assert.equal(tooSoon.strength, before)
  brain.store.updateNeuron(fact.id, { taughtAt: Date.now() - 2 * 3_600_000 })
  const good = brain.feedback({ id: fact.id, verdict: 'helpful' })
  assert.ok(good.strength > before)
  assert.equal(good.counted, undefined)
  assert.throws(() => brain.feedback({ id: fact.id, verdict: 'meh' }), /verdict/)
  const bad = brain.feedback({ id: fact.id, verdict: 'wrong', note: 'It was a different author.' })
  assert.equal(bad.proposal.kind, 'flagged')
  assert.equal(bad.retired, true)
  assert.equal(brain.stats().counts.neurons, 0)
  const confirmed = brain.review({ action: 'apply', id: bad.proposal.id })
  assert.equal(confirmed.confirmed, fact.id)
  assert.equal(brain.stats().counts.neurons, 0)
  brain.close()
})

test('a fact marked wrong stops answering at once, and a person can restore it', async () => {
  const { brain } = testBrain(tempDir())
  try {
    const fact = brain.remember({ question: 'Which package manager does this repo use?', answer: 'pnpm.', importance: 0.7 })
    assert.equal((await brain.recall('Which package manager does this repo use?')).neuron.id, fact.id)
    const before = brain.store.getNeuron(fact.id)
    const bad = brain.feedback({ id: fact.id, verdict: 'wrong', note: 'We moved to npm.' })
    assert.equal(bad.retired, true)
    const again = await brain.recall('Which package manager does this repo use?')
    assert.notEqual(again.neuron?.id, fact.id, 'a similar question no longer brings it back')
    assert.equal(brain.searchHistory('package manager').length, 1, 'kept as history')

    const restored = brain.review({ action: 'discard', id: bad.proposal.id })
    assert.equal(restored.restored, fact.id)
    const back = brain.store.getNeuron(fact.id)
    assert.equal(back.strength, before.strength, 'restored as it was')
    assert.equal(back.confidence, before.confidence)

    // A restored fact is not flagged again by dream.
    brain.dream()
    assert.equal(brain.review({ action: 'list' }).pending, 0)
  } finally {
    brain.close()
  }
})

test('wrongFeedback discard only lowers the fact, apply retires it without a proposal', async () => {
  const dir = tempDir()
  const { brain } = testBrain(dir, { curation: { wrongFeedback: 'discard' } })
  try {
    const fact = brain.remember({ question: 'Which branch do we deploy from?', answer: 'main.' })
    const before = brain.store.getNeuron(fact.id)
    const bad = brain.feedback({ id: fact.id, verdict: 'wrong' })
    assert.equal(bad.retired, undefined)
    assert.equal(bad.proposal, null)
    assert.ok(brain.store.getNeuron(fact.id).strength < before.strength)

    brain.config.curation = { ...brain.config.curation, wrongFeedback: 'apply' }
    const gone = brain.feedback({ id: fact.id, verdict: 'wrong' })
    assert.equal(gone.retired, true)
    assert.equal(gone.proposal, null)
    assert.equal(brain.store.getNeuron(fact.id), null)
  } finally {
    brain.close()
  }
})

test('irrelevant feedback is recorded but never counts against the fact', async () => {
  const { brain } = testBrain(tempDir())
  try {
    const fact = brain.remember({ question: 'Which CI do we use?', answer: 'GitHub Actions.', importance: 0.5 })
    const before = brain.store.getNeuron(fact.id)
    for (let i = 0; i < 3; i += 1) {
      const result = brain.feedback({ id: fact.id, verdict: 'irrelevant', query: 'How do I rename a column?' })
      assert.equal(result.proposal, null, 'nothing is queued for review')
      assert.equal(result.retired, undefined)
    }
    const after = brain.store.getNeuron(fact.id)
    assert.equal(after.strength, before.strength)
    assert.equal(after.confidence, before.confidence)
    assert.deepEqual(brain.store.feedbackCounts().get(fact.id), { helpful: 0, wrong: 0, outdated: 0, irrelevant: 3 })

    // It still answers at full rank, and does not fade faster when consolidating.
    const hit = await brain.recall('Which CI do we use?')
    assert.equal(hit.provenance.factId, fact.id)
    assert.equal(hit.provenance.feedback.irrelevant, 3)
    const other = brain.remember({ question: 'Which cloud region do we deploy to?', answer: 'eu-west-1.', importance: 0.5 })
    const start = { fact: brain.store.getNeuron(fact.id).strength, other: brain.store.getNeuron(other.id).strength }
    brain.dream()
    const loss = (id, from) => 1 - brain.store.getNeuron(id).strength / from
    assert.ok(Math.abs(loss(fact.id, start.fact) - loss(other.id, start.other)) < 0.02, 'decays like a fact with no feedback')
  } finally {
    brain.close()
  }
})

test('helpful counts from a later use: not right after teaching, and once per fact per hour', () => {
  const { brain } = testBrain(tempDir())
  try {
    // Found testing in Xirp: an agent remembered a fact, recalled it and marked it helpful at once.
    const fact = brain.remember({ question: 'What is the Xirp test word?', answer: 'blue-falcon.' })
    const start = brain.store.getNeuron(fact.id).strength
    const own = brain.feedback({ id: fact.id, verdict: 'helpful' })
    assert.equal(own.counted, false)
    assert.match(own.why, /taught less than 60 minutes ago/)
    assert.equal(brain.store.getNeuron(fact.id).strength, start, 'strength unchanged')
    assert.equal(brain.store.feedbackCounts().get(fact.id), undefined, 'not counted toward a standing rule')

    // Two hours later it counts once; again in the same hour it does not.
    brain.store.updateNeuron(fact.id, { taughtAt: Date.now() - 2 * 3_600_000 })
    assert.equal(brain.feedback({ id: fact.id, verdict: 'helpful' }).counted, undefined)
    const again = brain.feedback({ id: fact.id, verdict: 'helpful' })
    assert.equal(again.counted, false)
    assert.match(again.why, /already marked helpful/)
    assert.equal(brain.store.feedbackCounts().get(fact.id).helpful, 1)

    // Wrong and outdated always count: a correction is never too soon.
    const fresh = brain.remember({ question: 'Which port does staging use?', answer: '8080.' })
    assert.equal(brain.feedback({ id: fresh.id, verdict: 'wrong' }).retired, true)
  } finally {
    brain.close()
  }
})

test('helpful: brain.helpfulAfterMinutes 0 counts every one', () => {
  const { brain } = testBrain(tempDir(), { brain: { helpfulAfterMinutes: 0 } })
  try {
    const fact = brain.remember({ question: 'What is the Xirp test word?', answer: 'blue-falcon.' })
    assert.equal(brain.feedback({ id: fact.id, verdict: 'helpful' }).counted, undefined)
    assert.equal(brain.feedback({ id: fact.id, verdict: 'helpful' }).counted, undefined)
    assert.equal(brain.store.feedbackCounts().get(fact.id).helpful, 2)
  } finally {
    brain.close()
  }
})

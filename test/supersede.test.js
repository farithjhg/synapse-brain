import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tempDir, testBrain } from './helpers.js'
import { findSuperseded, questionKind } from '../src/supersede.js'
import { wordTokens } from '../src/embed.js'

const fact = (question, answer) => ({ question, answer, words: wordTokens(question) })

test('findSuperseded: a change about the same subject, asked the same way', () => {
  const facts = [
    fact('Where does Luis live?', 'New York'),
    fact('Where does Luis work?', 'Acme, in Boston'),
    fact('Which database does the billing service use?', 'Postgres'),
    fact('Who owns the billing service?', 'Ana'),
    fact('Which package manager does the user prefer?', 'pnpm'),
  ]
  const replaced = (question, answer) => findSuperseded({ question, answer }, facts)?.question ?? null
  assert.equal(replaced('Where did Luis move to?', 'Luis moved to San Francisco'), 'Where does Luis live?')
  // A bare answer: the question "did ... move" says it changed.
  assert.equal(replaced('Where did Luis move to?', 'San Francisco.'), 'Where does Luis live?')
  assert.equal(replaced('Where did Luis relocate?', 'San Francisco'), 'Where does Luis live?')
  // A how-to names the task; it is not a change.
  assert.equal(replaced('How do I change where Luis lives?', 'Ask HR'), null)
  assert.equal(replaced('¿Dónde vive Luis ahora?', 'Se mudó a Madrid'), 'Where does Luis live?')
  assert.equal(replaced('Where does Luis work now?', 'Globex'), 'Where does Luis work?')
  assert.equal(replaced('What did billing switch to?', 'Billing switched to MySQL'), 'Which database does the billing service use?')
  assert.equal(replaced('Who is the new owner of billing?', 'Luis, since March'), 'Who owns the billing service?')
  // No change, another subject, or another kind of question: nothing.
  assert.equal(replaced('Which editor does the user prefer?', 'VS Code'), null)
  assert.equal(replaced("What is Luis's favourite food?", 'Pizza'), null)
  assert.equal(replaced('Where is the new office?', 'Madrid'), null)
  assert.equal(replaced('When did Luis move?', 'In March'), null)
  // The new answer naming the old one is enough, even without a change word.
  assert.equal(replaced('Which city is Luis in?', 'San Francisco, not New York'), 'Where does Luis live?')
  assert.equal(questionKind('¿Qué usa?'), 'what')
  assert.equal(questionKind('How many seats?'), 'how-many')
})

test('a newer fact in other words: remember warns, recall holds back, applying makes it the answer', async () => {
  const { brain } = testBrain(tempDir())
  try {
    const home = brain.remember({ question: 'Where does Luis live?', answer: 'New York' })
    brain.remember({ question: 'Where does Luis work?', answer: 'Acme, in Boston' })
    const moved = brain.remember({ question: 'Where did Luis move to?', answer: 'Luis moved to San Francisco' })
    assert.equal(moved.mayReplace.id, home.id)
    assert.match(moved.note, /may replace "Where does Luis live\?"/)

    // Before 0.3.1 this answered "New York" with confidence.
    const before = await brain.recall('Where does Luis live now?')
    assert.equal(before.known, false)
    assert.equal(before.uncertain, true)
    assert.equal(before.matches[0].id, moved.id, 'the newer fact first')
    assert.equal(before.matches[1].id, home.id)
    assert.match(before.note, /may replace/)
    assert.equal((await brain.recall('Where does Luis work?')).answer, 'Acme, in Boston', 'another subject is untouched')

    const offer = brain.review({ action: 'list' }).proposals.find((p) => p.kind === 'conflict')
    assert.equal(offer.neuronId, home.id)
    const applied = brain.review({ action: 'apply', id: offer.id })
    assert.equal(applied.replaced, home.id)
    assert.equal(brain.store.getNeuron(home.id), null)
    assert.equal(brain.store.historyOf(home.id, 5)[0].answer, 'New York', 'the old answer stays as history')
    const after = await brain.recall('Where does Luis live?')
    assert.equal(after.answer, 'Luis moved to San Francisco')
  } finally {
    brain.close()
  }
})

test('discarding the conflict keeps both, and the older fact answers again', async () => {
  const { brain } = testBrain(tempDir())
  try {
    brain.remember({ question: 'Which database does the billing service use?', answer: 'Postgres' })
    const newer = brain.remember({ question: 'What did billing switch to?', answer: 'Billing switched its reports to BigQuery' })
    assert.ok(newer.mayReplace)
    const offer = brain.review({ action: 'list' }).proposals.find((p) => p.kind === 'conflict')
    brain.review({ action: 'discard', id: offer.id })
    const hit = await brain.recall('Which database does the billing service use?')
    assert.equal(hit.answer, 'Postgres')
  } finally {
    brain.close()
  }
})

test('remember with replaces settles the conflict, and the newer fact answers the old question', async () => {
  const { brain } = testBrain(tempDir())
  try {
    const home = brain.remember({ question: 'Where does Luis live?', answer: 'New York' })
    const moved = brain.remember({ question: 'Where did Luis move to?', answer: 'Luis moved to San Francisco' })
    const again = brain.remember({ question: 'Where did Luis move to?', answer: 'Luis moved to San Francisco', replaces: moved.mayReplace.id })
    assert.equal(again.replaced.id, home.id)
    assert.equal(brain.review({ action: 'list' }).pending, 0)
    assert.equal((await brain.recall('Where does Luis live?')).answer, 'Luis moved to San Francisco')
  } finally {
    brain.close()
  }
})

test('no conflict across projects, for unrelated facts, or when the policy discards contradictions', () => {
  const { brain } = testBrain(tempDir())
  try {
    brain.remember({ question: 'Which port does the API use?', answer: '8080', project: 'github.com/acme/a' })
    const other = brain.remember({ question: 'Which port does the API use now?', answer: 'It changed to 9090', project: 'github.com/acme/b' })
    assert.equal(other.mayReplace, undefined)
    brain.remember({ question: 'Which editor does the user prefer?', answer: 'VS Code' })
    const unrelated = brain.remember({ question: 'Which terminal does the user prefer?', answer: 'Ghostty' })
    assert.equal(unrelated.mayReplace, undefined)

    brain.config.curation = { ...brain.config.curation, contradictions: 'discard' }
    brain.remember({ question: 'Where does Eva live?', answer: 'Lisbon' })
    const quiet = brain.remember({ question: 'Where did Eva move to?', answer: 'Eva moved to Porto' })
    assert.equal(quiet.mayReplace, undefined)
  } finally {
    brain.close()
  }
})

test('how-to facts that name a change are not taken as replacing anything', () => {
  const facts = [fact('How does the customer update the shipping address?', 'Verify the order, then enter the address in the admin panel.')]
  const replaced = (question, answer) => findSuperseded({ question, answer }, facts)?.question ?? null
  assert.equal(replaced('How does the customer change the shipping address?', 'Open the order, click Change, then enter the new address.'), null)
  assert.equal(replaced('How does the customer move an order to express shipping?', 'Now click Upgrade and confirm.'), null)
  assert.equal(replaced('How does the customer update the shipping address now?', 'It moved to the account page: Settings, Addresses.'), 'How does the customer update the shipping address?')
})

test('a bare answer to "Where did Luis move to?" still flags the older fact', async () => {
  const { brain } = testBrain(tempDir())
  try {
    const home = brain.remember({ question: 'Where does Luis live?', answer: 'New York.' })
    const moved = brain.remember({ question: 'Where did Luis move to?', answer: 'San Francisco.' })
    assert.equal(moved.mayReplace?.id, home.id)
    // Until settled, recall does not give the old answer as a sure one.
    const recalled = await brain.recall('Where does Luis live?')
    assert.notEqual(recalled.answer, 'New York.')
  } finally {
    brain.close()
  }
})

test('a fact queued for review says where it waits, so the agent can tell the user', () => {
  const { brain } = testBrain(tempDir())
  try {
    brain.remember({ question: 'Where does Luis live?', answer: 'New York' })
    const moved = brain.remember({ question: 'Where did Luis move to?', answer: 'Luis moved to San Francisco' })
    assert.ok(moved.mayReplace)
    assert.match(moved.review, /user's review on the memory map \(.*npx synapse-brain open, then Review\)/)
    assert.match(moved.review, /tell the user in one line/)
    // Nothing queued, nothing said.
    const plain = brain.remember({ question: 'What does Luis drink?', answer: 'Coffee' })
    assert.equal(plain.review, undefined)
  } finally {
    brain.close()
  }
})

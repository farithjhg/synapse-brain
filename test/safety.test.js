import test from 'node:test'
import assert from 'node:assert/strict'
import { findSecret } from '../src/secrets.js'
import { Embedder } from '../src/embedder.js'
import { tempDir, testBrain } from './helpers.js'

test('secrets: credentials are recognised', () => {
  const cases = {
    'my key is sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv': 'an Anthropic API key',
    'export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456': 'an API key',
    'AKIAIOSFODNN7EXAMPLE': 'an AWS access key',
    'token ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789': 'a GitHub token',
    '-----BEGIN OPENSSH PRIVATE KEY-----': 'a private key',
    'The wifi password is hunter22': 'a password',
    'postgres://admin:s3cret@db.internal:5432/app': 'a connection string with a password',
    'card 4111 1111 1111 1111 exp 12/29': 'a card number',
    'la contraseña es Gato$2024': 'a password',
    'DefaultEndpointsProtocol=https;AccountName=acme;AccountKey=Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5d2FsZG8=': 'an Azure storage key',
    'https://acme.blob.core.windows.net/c/f?sv=2022&sig=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789%2Babc': 'an Azure shared access signature',
    'AZURE_OPENAI_API_KEY=3f2a9c8d7e6b5a4f3e2d1c0b9a8f7e6d': 'an API key',
    'subscription key: 0123456789abcdef0123456789abcdef': 'an API key',
    // Found testing in Xirp: a passphrase got past the password check.
    'the Xirp cross-agent test passphrase is blue-falcon-42': 'a password',
    'my passphrase: "correct horse battery staple"': 'a password',
    'api secret is Zx9!kq2Lm': 'a password',
    'the password is "hunter two"': 'a password',
    'the PIN is 4821': 'a PIN',
    'PIN code: 123456': 'a PIN',
  }
  for (const [text, kind] of Object.entries(cases)) assert.equal(findSecret(text), kind, text)
})

test('secrets: ordinary facts are not mistaken for secrets', () => {
  for (const text of [
    'What is our password policy? At least 12 characters and rotated yearly.',
    'Where is the staging DB password kept? In 1Password, item "Staging DB".',
    'Order 1234567890123 ships Tuesday.',
    'Call +1 415 555 0199 for support.',
    'The API lives at https://api.example.com/v2/users',
    'Use sk-learn style naming for the model files.',
    // "clave" is also "the key point" in Spanish.
    'La clave: probar siempre en staging antes de desplegar.',
    'La clave es pasarlo por review.',
    'The secret: always run the tests first.',
    'token: use the GitHub App, not a personal token.',
    'tokenizer: sentencepiece_model_v2_final_large',
    'The secret is in 1Password, item "Deploy key".',
    'The secret is consistency.',
    'Where is the passphrase kept? In the team vault.',
    'Node pin is 22.13 in CI.',
    'The pin is 2 inches long.',
    'La clave es "probar en staging".',
  ]) assert.equal(findSecret(text), null, text)
})

test('secrets: remember refuses them and stores nothing', () => {
  const { brain } = testBrain(tempDir())
  try {
    assert.throws(
      () => brain.remember({ question: 'What is the staging database password?', answer: 'password: Tr0ub4dor&3' }),
      /Not stored: this looks like a password/,
    )
    assert.equal(brain.store.countNeurons(), 0)
    brain.remember({ question: 'Where is the staging database password kept?', answer: 'In 1Password, item "Staging DB".' })
    assert.equal(brain.store.countNeurons(), 1)
  } finally {
    brain.close()
  }
})

test('feedback: with wrongFeedback discard, facts marked wrong stay but fade faster', async () => {
  // The default takes a wrong fact out of recall at once; "discard" only lowers it.
  const { brain } = testBrain(tempDir(), { curation: { wrongFeedback: 'discard' } })
  try {
    const good = brain.remember({ question: 'Which CI do we use?', answer: 'GitHub Actions.', importance: 0.5 })
    const bad = brain.remember({ question: 'Which cloud region do we deploy to?', answer: 'us-west-1.', importance: 0.5 })
    const before = { good: brain.store.getNeuron(good.id).strength, bad: brain.store.getNeuron(bad.id).strength }
    brain.feedback({ id: bad.id, verdict: 'wrong' })
    brain.feedback({ id: bad.id, verdict: 'wrong' })
    const afterFeedback = brain.store.getNeuron(bad.id).strength
    brain.dream()
    // Compare the share of strength each lost in this consolidation.
    const goodLoss = 1 - brain.store.getNeuron(good.id).strength / before.good
    const badLoss = 1 - brain.store.getNeuron(bad.id).strength / afterFeedback
    assert.ok(badLoss > goodLoss * 3, `wrong fact should decay faster (${badLoss} vs ${goodLoss})`)
  } finally {
    brain.close()
  }
})

test('embeddings: auto mode falls back to keywords quietly when Ollama is missing', async () => {
  const errors = []
  const original = console.error
  console.error = (...args) => errors.push(args.join(' '))
  try {
    const embedder = new Embedder({ provider: 'auto', retryAfterMs: 60_000 }, {
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11434')
      },
    })
    assert.equal(embedder.enabled, true)
    assert.equal(await embedder.embedQuery('hello'), null)
    assert.equal(embedder.usable(), false, 'waits before trying again')
    assert.equal(embedder.status().state, 'unavailable')
    assert.equal(embedder.modelId, 'ollama:embeddinggemma', 'shares vectors with provider "ollama"')
    assert.deepEqual(errors, [], 'a missing Ollama is not reported as an error in auto mode')
  } finally {
    console.error = original
  }
})

test('recall: a question about a different subject is not answered with a look-alike fact', async () => {
  const { brain } = testBrain(tempDir())
  brain.remember({ question: 'What is the boiling point of water?', answer: '100 °C at sea level.' })
  brain.remember({ question: 'Where are the runbooks?', answer: 'infra repo, runbooks/' })
  // A low bar, so keyword mode would answer with the water fact without the guard.
  const swapped = await brain.recall('what is the boiling point of tungsten', { minScore: 0.3 })
  assert.equal(swapped.known, false)
  assert.equal(swapped.uncertain, true)
  assert.deepEqual(swapped.basis.subjectSwap, { asked: 'tungsten', stored: 'water' })
  assert.match(swapped.matches[0].answer, /100/, 'the close match carries its answer so the agent can judge')
  const same = await brain.recall('boiling point of water')
  assert.equal(same.known, true)
})

test('embedder: auto mode uses an installed variant of the model', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null
    calls.push(body?.model ?? url)
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest' }, { name: 'embeddinggemma-2:latest' }] }))
    if (body.model === 'embeddinggemma') return new Response('{"error":"model \'embeddinggemma\' not found"}', { status: 404 })
    return new Response(JSON.stringify({ embeddings: [[3, 4]] }))
  }
  const embedder = new Embedder({ provider: 'auto' }, { fetchImpl })
  const vector = await embedder.embedQuery('hello')
  assert.ok(vector)
  assert.equal(embedder.options.model, 'embeddinggemma-2')
  assert.equal(embedder.modelId, 'ollama:embeddinggemma-2')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acronymPairs,
  cosine,
  embedText,
  phraseKey,
  properNouns,
  stem,
  tokenize,
  wordTokens,
} from '../src/embed.js'

test('tokenization keeps content words and drops stopwords', () => {
  const tokens = wordTokens('What is the capital of France?')
  assert.ok(tokens.has('w:capital'))
  assert.ok(tokens.has(`w:${stem('france')}`))
  assert.ok(!tokens.has('w:the'))
  assert.ok(!tokens.has('w:what'))
})

test('stemming lets word forms meet, and leaves short words and names alone', () => {
  for (const word of ['deploys', 'deployed', 'deploying', 'deployment']) assert.equal(stem(word), 'deploy')
  assert.equal(stem('configuration'), stem('configure'))
  assert.equal(stem('apis'), 'apis')
  assert.equal(stem('c++'), 'c++')
})

test('hashing gives similar questions a higher cosine than unrelated ones', () => {
  const a = embedText('How do I deploy a Kubernetes pod?')
  const b = embedText('deploy a pod on Kubernetes')
  const c = embedText('What is the boiling point of water?')
  assert.ok(cosine(a, b) > cosine(a, c))
})

test('proper nouns are found for entity matching', () => {
  const nouns = properNouns('What is the capital of Italy?')
  assert.deepEqual([...nouns], ['italy'])
  assert.equal(properNouns('what is the capital of italy').size, 0)
})

test('acronym definitions are extracted in both directions', () => {
  const pairs = acronymPairs('The Model Context Protocol (MCP) is open.')
  assert.equal(pairs.get('mcp'), 'Model Context Protocol')
  const reverse = acronymPairs('MCP (Model Context Protocol)')
  assert.equal(reverse.get('mcp'), 'Model Context Protocol')
})

test('phrase keys are normalized', () => {
  assert.equal(phraseKey('  What IS the Capital of France?! '), 'capital france')
  assert.ok(tokenize('hello world').size > 0)
})

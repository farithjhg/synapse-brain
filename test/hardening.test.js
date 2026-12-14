import { test } from 'node:test'
import assert from 'node:assert/strict'
import { statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir, testBrain } from './helpers.js'
import { bounded } from '../src/bounds.js'
import { Store } from '../src/db.js'

test('bounded: missing, NaN and out-of-range numbers fall back or are clamped', () => {
  assert.equal(bounded(undefined, 20, 1, 200), 20)
  assert.equal(bounded('abc', 20, 1, 200), 20)
  assert.equal(bounded(NaN, 20, 1, 200), 20)
  assert.equal(bounded('', 20, 1, 200), 20)
  assert.equal(bounded('99999999', 20, 1, 200), 200)
  assert.equal(bounded(-5, 20, 1, 200), 1)
  assert.equal(bounded('7', 20, 1, 200), 7)
})

test('bad numbers from outside never reach SQL or a slice', async () => {
  const { brain } = testBrain(tempDir())
  try {
    brain.remember({ question: 'Which package manager does the user prefer?', answer: 'pnpm.' })
    assert.equal(brain.graph({ limit: NaN }).nodes.filter((node) => node.type !== 'entity').length, 1)
    assert.ok(Array.isArray(brain.episodes('abc')))
    assert.equal((await brain.recall('Which package manager does the user prefer?', { topK: 'x', minScore: 'y' })).answer, 'pnpm.')
    assert.ok((await brain.search('package manager', { limit: NaN })).matches.length >= 1)
  } finally {
    brain.close()
  }
})

test('the memory database is readable by its owner only', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir()
  const path = join(dir, 'synapse.db')
  const store = new Store(path)
  store.close()
  assert.equal(statSync(path).mode & 0o777, 0o600)
  // An older memory created world-readable is tightened when opened.
  const old = join(dir, 'old.db')
  writeFileSync(old, '', { mode: 0o644 })
  new Store(old).close()
  assert.equal(statSync(old).mode & 0o777, 0o600)
})

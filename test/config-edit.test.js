import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { startHttpServer } from '../src/http.js'
import { Brain } from '../src/brain.js'
import { tempDir, testBrain } from './helpers.js'

async function withServer(fn) {
  const { brain, config } = testBrain(tempDir())
  const http = await startHttpServer({ brain, config })
  const post = (body) =>
    fetch(`${http.url}/api/settings/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (response) => ({ status: response.status, body: await response.json() }))
  try {
    await fn({ brain, config, http, post, path: config.configPath })
  } finally {
    http.server.closeAllConnections()
    await new Promise((resolve) => http.server.close(resolve))
    brain.close()
  }
}

test('config: saving recall and curation settings writes config.json and applies at once', () =>
  withServer(async ({ brain, post, path }) => {
    const before = JSON.parse(readFileSync(path, 'utf8'))
    const saved = await post({ retrieval: { topK: 7, marginThreshold: 0.03 }, curation: { lookalikes: 'apply' } })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.equal(saved.body.ok, true)

    const file = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(file.retrieval.topK, 7)
    assert.equal(file.retrieval.marginThreshold, 0.03)
    assert.equal(file.curation.lookalikes, 'apply')
    assert.deepEqual(file.http, before.http, 'the rest of the file is kept')
    assert.ok(existsSync(`${path}.bak`), 'the previous file is backed up')

    assert.equal(brain.config.retrieval.topK, 7)
    assert.equal(brain.config.retrieval.answerThreshold, 0.65, 'unchanged values keep their defaults')
    assert.equal(saved.body.settings.retrieval.topK, 7)
    assert.equal(saved.body.settings.curation.lookalikes, 'apply')
    assert.equal(saved.body.settings.editing.defaults.retrieval.topK, 5)
  }))

test('config: invalid values and non-editable settings are refused, nothing is written', () =>
  withServer(async ({ post, path }) => {
    const original = readFileSync(path, 'utf8')
    const bad = await post({ retrieval: { topK: 0, marginThreshold: 'lots', semanticFloor: 2 }, curation: { lookalikes: 'maybe' } })
    assert.equal(bad.status, 400)
    assert.match(bad.body.errors['retrieval.topK'], /between 1 and 20/)
    assert.match(bad.body.errors['retrieval.marginThreshold'], /number/)
    assert.match(bad.body.errors['retrieval.semanticFloor'], /between 0 and 1/)
    assert.match(bad.body.errors['curation.lookalikes'], /apply, review, discard/)

    const fraction = await post({ retrieval: { topK: 2.5 } })
    assert.match(fraction.body.errors['retrieval.topK'], /whole number/)

    const order = await post({ retrieval: { highConfidence: 0.3 } })
    assert.match(order.body.errors['retrieval.highConfidence'], /at least/)

    const secret = await post({ llm: { apiKey: 'sk-ant-nope' }, http: { port: 80 } })
    assert.equal(secret.status, 400)
    assert.ok(secret.body.errors.llm && secret.body.errors.http)

    const nothing = await post({})
    assert.equal(nothing.status, 400)

    assert.equal(readFileSync(path, 'utf8'), original, 'config.json is untouched')
  }))

test('config: restore defaults removes the saved values', () =>
  withServer(async ({ brain, post, path }) => {
    await post({ retrieval: { topK: 9 }, curation: { corrections: 'review' } })
    const reset = await post({ reset: ['retrieval', 'curation'] })
    assert.equal(reset.body.ok, true)
    const file = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(file.retrieval, undefined)
    assert.equal(file.curation, undefined)
    assert.ok(file.http, 'other sections stay')
    assert.equal(brain.config.retrieval.topK, 5)
    assert.equal(reset.body.settings.curation.corrections, 'apply')
  }))

test('config: another process using the same config.json picks up a change', () =>
  withServer(async ({ config, post }) => {
    const other = new Brain({ config: { ...config, retrieval: { ...config.retrieval }, curation: {} } })
    try {
      assert.equal(other.settingsOverview().retrieval.topK, 5)
      await new Promise((resolve) => setTimeout(resolve, 15)) // a distinct file mtime
      await post({ retrieval: { topK: 4 }, curation: { llmAnswers: 'review' } })
      const seen = other.settingsOverview()
      assert.equal(seen.retrieval.topK, 4)
      assert.equal(seen.curation.llmAnswers, 'review')
    } finally {
      other.close()
    }
  }))

test('config: a config.json that is not valid JSON is never overwritten', () =>
  withServer(async ({ post, path }) => {
    writeFileSync(path, '{ "http": { "port": 0 }, oops')
    const result = await post({ retrieval: { topK: 6 } })
    assert.equal(result.status, 409)
    assert.match(result.body.error, /not valid JSON/)
    assert.equal(readFileSync(path, 'utf8'), '{ "http": { "port": 0 }, oops')
  }))

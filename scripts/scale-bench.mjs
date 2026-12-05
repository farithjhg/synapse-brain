#!/usr/bin/env node
// How Synapse behaves as memory grows. Builds synthetic memories of each size
// in a temp folder (never your real one) and times the operations agents use.
//
//   node scripts/scale-bench.mjs [sizes=1000,10000,50000] [--embeddings] [--no-dream]
//
// --embeddings uses a fake, deterministic 768-dimension embedder, so it
// measures Synapse's own cost, not Ollama's.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { loadConfig } from '../src/config.js'
import { Brain } from '../src/brain.js'
import { indexNeuron } from '../src/context.js'
import { EMBEDDING_DIM, embedTokens, toBlob, tokenize } from '../src/embed.js'
import { normalizeText, phraseKey } from '../src/embed.js'

const args = process.argv.slice(2)
const sizes = (args.find((arg) => /^\d/.test(arg)) ?? '1000,10000,50000').split(',').map(Number)
const withEmbeddings = args.includes('--embeddings')
const withDream = !args.includes('--no-dream')
const profileDir = args.find((arg) => arg.startsWith('--profile='))?.slice(10)

// A deterministic pseudo-random source, so runs are comparable.
let seed = 42
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
const pick = (list) => list[Math.floor(rand() * list.length) % list.length]

const SYL = ['ka', 'lo', 'mi', 'ren', 'tas', 'vo', 'dun', 'bel', 'cor', 'fin', 'gal', 'hep', 'jor', 'lin', 'mon', 'nor', 'pra', 'quo', 'sel', 'tur']
const VOCAB = Array.from({ length: 6000 }, (_, i) => `${SYL[i % 20]}${SYL[Math.floor(i / 20) % 20]}${SYL[Math.floor(i / 400) % 20]}`)
// Zipf-like: common words much more frequent than rare ones.
const word = () => VOCAB[Math.floor(VOCAB.length * rand() ** 2.2)]
const TEMPLATES = [
  (a, b, c) => `How do I configure ${a} for the ${b} ${c}?`,
  (a, b, c) => `Where is the ${a} ${b} stored?`,
  (a, b, c) => `Who owns the ${a} ${b} service?`,
  (a, b, c) => `What is the ${a} limit for ${b} ${c}?`,
  (a, b, c) => `Why did we choose ${a} over ${b}?`,
  (a, b, c) => `When does the ${a} ${b} job run?`,
]
const fact = () => {
  const [a, b, c] = [word(), word(), word()]
  return { question: pick(TEMPLATES)(a, b, c), answer: `Use ${word()} ${word()} with ${word()}; see ${word()} ${word()} for details.` }
}

function fakeFetch() {
  return async (_url, init) => {
    const { input } = JSON.parse(init.body)
    const embeddings = input.map((text) => {
      const v = new Array(768)
      let h = createHash('sha1').update(text).digest()
      for (let i = 0; i < 768; i += 1) {
        if (i % 20 === 0) h = createHash('sha1').update(h).digest()
        v[i] = h[i % 20] / 255 - 0.5
      }
      return v
    })
    return { ok: true, json: async () => ({ embeddings }) }
  }
}

const time = async (fn) => {
  const started = performance.now()
  const value = await fn()
  return { ms: performance.now() - started, value }
}
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
const fmt = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`)

const rows = []
for (const size of sizes) {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-scale-'))
  process.env.BRAIN_CONFIG = join(dir, 'config.json')
  process.env.BRAIN_DATA_DIR = dir
  const config = loadConfig({
    llm: { enabled: false, apiKeyEnv: 'SYNAPSE_BENCH_NO_KEY' },
    embedding: { provider: withEmbeddings ? 'ollama' : 'none', retryAfterMs: 1 },
    http: { port: 0 },
  })
  const brain = new Brain({ config })
  if (withEmbeddings) brain.embedder.fetch = fakeFetch()

  // Bulk-load size-50 facts straight into the store, then add the last 50
  // through remember() to time the normal write path at that size.
  seed = 42
  const facts = Array.from({ length: size }, fact)
  const now = Date.now()
  const bulk = await time(() =>
    brain.store.transaction(() => {
      facts.slice(0, size - 50).forEach((f, i) => {
        const neuron = {
          id: `n_bench${i}`, question: f.question, normalizedQuestion: normalizeText(f.question), phraseKey: phraseKey(f.question),
          answer: f.answer, tags: [word()], aliases: [], embedding: toBlob(embedTokens(tokenize(f.question), EMBEDDING_DIM)), dim: EMBEDDING_DIM,
          strength: 0.5, importance: 0.5, confidence: 0.7, hits: 0, misses: 0, revisions: 1, source: 'bench',
          createdAt: now - i * 1000, updatedAt: now - i * 1000, lastFiredAt: null,
        }
        brain.store.insertNeuron(neuron)
        indexNeuron(brain.store, neuron, now)
      })
    }),
  )
  brain.invalidate()
  if (withEmbeddings) await brain._ensureVectors()

  const rememberMs = []
  for (const f of facts.slice(size - 50)) rememberMs.push((await time(() => brain.remember({ ...f, source: 'bench' }))).ms)

  let session = null
  if (profileDir) {
    const { Session } = await import('node:inspector/promises')
    session = new Session()
    session.connect()
    await session.post('Profiler.enable')
    await session.post('Profiler.start')
  }
  const firstRecall = await time(() => brain.recall(facts[7].question))
  const warm = []
  for (let i = 0; i < 20; i += 1) warm.push((await time(() => brain.recall(facts[Math.floor(rand() * size)].question))).ms)
  // The usual agent loop: remember something, then recall.
  const afterWrite = []
  for (let i = 0; i < 5; i += 1) {
    brain.remember({ ...fact(), source: 'bench' })
    afterWrite.push((await time(() => brain.recall(facts[Math.floor(rand() * size)].question))).ms)
  }
  const hit = await brain.recall(facts[size - 3].question)
  if (session) {
    const { profile } = await session.post('Profiler.stop')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(profileDir, `recall-${size}.cpuprofile`), JSON.stringify(profile))
  }
  const heapMB = Math.round(process.memoryUsage().heapUsed / 1e6)

  let dreamMs = null
  if (withDream) {
    const dream = await time(() => brain.dream())
    dreamMs = dream.ms
  }
  const rss = process.memoryUsage().rss / 1e6
  rows.push({
    facts: size,
    load: fmt(bulk.ms),
    remember: fmt(median(rememberMs)),
    firstRecall: fmt(firstRecall.ms),
    recall: fmt(median(warm)),
    recallAfterWrite: fmt(median(afterWrite)),
    dream: dreamMs == null ? '–' : fmt(dreamMs),
    exactHit: hit.source === 'memory',
    heapMB,
    rssMB: Math.round(rss),
  })
  console.error(`[bench] ${size} facts done`)
  brain.close()
  rmSync(dir, { recursive: true, force: true })
}
console.log(`scoring: ${withEmbeddings ? 'embedding+keyword (fake 768-d embedder)' : 'keyword'}`)
console.table(rows)

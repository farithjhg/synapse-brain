/**
 * Semantic embeddings from a local model served by Ollama (EmbeddingGemma by default).
 *
 * Optional: with provider "none", or while Ollama is unreachable, Synapse keeps
 * working on its built-in lexical scoring. Failures never throw; they mark the
 * embedder unavailable and it tries again after `retryAfterMs`.
 */
import { createHash } from 'node:crypto'

export const EMBEDDING_DEFAULTS = {
  // "auto": use Ollama when it is running with the model, keywords otherwise
  // (checked again every retryAfterMs). "ollama": always try. "none": keywords only.
  provider: 'auto',
  model: 'embeddinggemma',
  url: 'http://127.0.0.1:11434',
  timeoutMs: 15000,
  batchSize: 32,
  maxChars: 2000,
  // EmbeddingGemma task prompts; set both to "" for models that don't use them.
  queryPrefix: 'task: search result | query: ',
  docPrefix: 'title: none | text: ',
  // What is embedded for each fact: "question" or "question+answer".
  text: 'question+answer',
  // Share of the final score that comes from embeddings; the rest is keyword scoring.
  weight: 0.85,
  retryAfterMs: 60000,
}

export function factText(neuron, mode = 'question+answer', maxChars = 2000) {
  const question = String(neuron.question ?? '')
  const text = mode === 'question' ? question : `${question}\n\n${String(neuron.answer ?? '')}`
  return text.replace(/\s+/g, ' ').trim().slice(0, maxChars)
}

export const textHash = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16)

export function cosine(a, b) {
  let sum = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i += 1) sum += a[i] * b[i]
  return sum
}

function normalize(values) {
  const out = Float32Array.from(values)
  let norm = 0
  for (const x of out) norm += x * x
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < out.length; i += 1) out[i] /= norm
  return out
}

export class Embedder {
  constructor(options = {}, { fetchImpl = globalThis.fetch } = {}) {
    this.options = { ...EMBEDDING_DEFAULTS, ...options }
    this.fetch = fetchImpl
    this.available = null // null = not tried yet
    this.retryAt = 0
    this.lastError = null
    this.calls = 0
    this.texts = 0
    this.totalMs = 0
  }

  get enabled() {
    return this.options.provider === 'ollama' || this.options.provider === 'auto'
  }

  /** In auto mode a missing Ollama is normal, so it is not reported as an error. */
  get quiet() {
    return this.options.provider === 'auto'
  }

  /** The model id stored next to each vector, so a model change re-embeds. */
  get modelId() {
    // auto and ollama produce the same vectors, so they share stored ones.
    return `ollama:${this.options.model}`
  }

  usable(now = Date.now()) {
    return this.enabled && (this.available !== false || now >= this.retryAt)
  }

  status() {
    return {
      provider: this.options.provider,
      model: this.enabled ? this.options.model : null,
      active: this.enabled && this.available === true,
      state: !this.enabled ? 'off' : this.available === null ? 'not used yet' : this.available ? 'ready' : 'unavailable',
      lastError: this.lastError,
      // Only after a few texts: the first call includes loading the model.
      msPerText: this.texts >= 10 ? Number((this.totalMs / this.texts).toFixed(1)) : null,
    }
  }

  async embedQuery(text) {
    const [vector] = (await this._embed([`${this.options.queryPrefix}${text}`])) ?? []
    return vector ?? null
  }

  /** Embeds documents in batches; returns an array of vectors, or null if unavailable. */
  async embedDocuments(texts) {
    const out = []
    for (let i = 0; i < texts.length; i += this.options.batchSize) {
      const batch = texts.slice(i, i + this.options.batchSize).map((text) => `${this.options.docPrefix}${text}`)
      const vectors = await this._embed(batch)
      if (!vectors) return null
      out.push(...vectors)
    }
    return out
  }

  /**
   * In auto mode, a missing model may be installed under a variant name
   * (embeddinggemma-2, embeddinggemma:300m). Switch to the first installed
   * model whose name starts with the configured one. Returns true on a switch.
   */
  async _adoptInstalledVariant() {
    if (this.options.provider !== 'auto' || this._variantChecked) return false
    this._variantChecked = true
    try {
      const response = await this.fetch(`${String(this.options.url).replace(/\/+$/, '')}/api/tags`)
      if (!response.ok) return false
      const names = ((await response.json())?.models ?? []).map((model) => String(model.name ?? model.model ?? ''))
      const base = String(this.options.model).split(':')[0]
      const found = names.find((name) => name.split(':')[0] === base) ?? names.find((name) => name.startsWith(base))
      if (!found || found === this.options.model) return false
      this.options.model = found.endsWith(':latest') ? found.slice(0, -':latest'.length) : found
      return true
    } catch {
      return false
    }
  }

  async _embed(inputs, retried = false) {
    if (!this.usable()) return null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs)
    const started = performance.now()
    try {
      const response = await this.fetch(`${String(this.options.url).replace(/\/+$/, '')}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.options.model, input: inputs, truncate: true }),
        signal: controller.signal,
      })
      if (!response.ok) {
        const body = await response.text().catch(() => '')
        if (response.status === 404 && !retried && /not found/i.test(body) && (await this._adoptInstalledVariant())) {
          clearTimeout(timer)
          return this._embed(inputs, true)
        }
        throw new Error(`Ollama HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`)
      }
      const payload = await response.json()
      const vectors = payload?.embeddings
      if (!Array.isArray(vectors) || vectors.length !== inputs.length) throw new Error('Ollama returned no embeddings')
      this.calls += 1
      this.texts += inputs.length
      this.totalMs += performance.now() - started
      if (this.available !== true) console.error(`[synapse] embeddings ready: ${this.options.model} via ${this.options.url}`)
      this.available = true
      this.lastError = null
      return vectors.map(normalize)
    } catch (error) {
      const message = error?.name === 'AbortError' ? `Ollama did not answer within ${this.options.timeoutMs} ms` : error?.message ?? String(error)
      if (this.available !== false && !this.quiet) console.error(`[synapse] embeddings unavailable, using keyword scoring: ${message}`)
      this.available = false
      this.lastError = message
      this.retryAt = Date.now() + this.options.retryAfterMs
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Fact vectors in one growing block of memory, one row per fact. Rows are
 * written in place when a fact is added or re-embedded, so recall never copies
 * the whole set, and scanning it is a tight loop over contiguous floats.
 */
export class VectorIndex {
  constructor() {
    this.dim = 0
    this.rows = 0
    this.data = new Float32Array(0)
    this.rowOf = new Map()
    this.ids = []
    this.hashes = []
  }

  get size() {
    return this.rowOf.size
  }

  set(id, hash, vec) {
    if (!this.dim) this.dim = vec.length
    if (vec.length !== this.dim) return false
    let row = this.rowOf.get(id)
    if (row === undefined) {
      row = this.rows
      if ((row + 1) * this.dim > this.data.length) {
        const grown = new Float32Array(Math.max(this.dim * 64, this.data.length * 2))
        grown.set(this.data)
        this.data = grown
      }
      this.rows += 1
      this.rowOf.set(id, row)
      this.ids[row] = id
    }
    this.data.set(vec, row * this.dim)
    this.hashes[row] = hash
    return true
  }

  hash(id) {
    const row = this.rowOf.get(id)
    return row === undefined ? undefined : this.hashes[row]
  }

  get(id) {
    const row = this.rowOf.get(id)
    return row === undefined ? undefined : this.data.subarray(row * this.dim, (row + 1) * this.dim)
  }

  /** Dot product of a unit query with every row (= cosine): Float32Array indexed by row. */
  scan(query) {
    const { dim, data, rows } = this
    const out = new Float32Array(rows)
    if (!dim || query.length !== dim) return out.fill(-1)
    for (let row = 0, offset = 0; row < rows; row += 1, offset += dim) {
      let sum = 0
      for (let k = 0; k < dim; k += 1) sum += query[k] * data[offset + k]
      out[row] = sum
    }
    return out
  }
}

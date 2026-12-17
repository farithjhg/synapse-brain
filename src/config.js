import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EMBEDDING_DEFAULTS } from './embedder.js'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Load .env from the package root if it exists. We do this once at import time
// so every subsequent process.env read picks up the values. We intentionally
// do not overwrite variables already set in the environment (CI, production).
const envPath = join(ROOT, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const key = trimmed.slice(0, eq).trim()
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (key && !(key in process.env)) process.env[key] = val
  }
}

export const DEFAULTS = {
  brain: {
    name: 'Synapse',
    dedupeThreshold: 0.93,
    mergeCoverage: 0.7,
    linkThreshold: 0.34,
    decay: 0.99,
    pruneNeuronBelow: 0.06,
    pruneSynapseBelow: 0.08,
    pruneAfterDays: 14,
    maxAutoLinksPerDream: 200,
    // A fact helpful this many times, never marked wrong or outdated, and
    // taught at least this many days ago is offered as a standing rule.
    promoteAfterHelpful: 5,
    promoteAfterDays: 14,
    // "Helpful" counts only this many minutes after the fact was taught, and
    // once per fact in that time. 0 counts every one.
    helpfulAfterMinutes: 60,
  },
  retrieval: {
    answerThreshold: 0.65,
    highConfidence: 0.72,
    topK: 5,
    maxCandidates: 4000,
    // With embeddings on, recall answers from memory only when the best fact
    // leads the best fact with a different answer by this much (calibrated on
    // ABCD's dev split) and scores at least semanticFloor.
    marginThreshold: 0.022,
    semanticFloor: 0.5,
    // Spreading activation strength when embeddings are on (0 = display only).
    semanticSpread: 0,
  },
  embedding: { ...EMBEDDING_DEFAULTS },
  llm: {
    // Off by default: the agent calling Synapse is already an LLM, and memory
    // should only hold what someone actually taught it.
    enabled: false,
    model: 'claude-haiku-4-5',
    apiKey: '',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    timeoutMs: 30000,
    maxTokens: 700,
    temperature: 0.2,
    systemPrompt:
      'You are the answering cortex of a persistent personal memory. Answer the question directly, accurately and concisely. Prefer a complete short answer over a long essay. If you are not sure, say what is uncertain.',
  },
  http: {
    host: '127.0.0.1',
    port: 4319,
    // The memory map asks for a key kept in ~/.synapse/dashboard.key, so other
    // accounts on a shared computer can't read it. `synapse open` passes it.
    token: true,
  },
  mcp: {
    // Read-only for agents (SYNAPSE_READ_ONLY=1): recall and browse, never
    // store or change. For agents that read outside content (email, web pages,
    // webhooks), which could otherwise teach memory something false.
    readOnly: false,
  },
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function merge(base, override) {
  if (!isPlainObject(override)) return base
  const out = { ...base }
  for (const [key, value] of Object.entries(override)) {
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? merge(base[key], value) : value
  }
  return out
}

/**
 * Resolve configuration from (lowest to highest priority): defaults,
 * config.json next to the package root, an explicit BRAIN_CONFIG path,
 * and programmatic overrides (used by tests).
 */
export function loadConfig(overrides = {}) {
  // A checkout that already has config.json or data/ next to the code keeps
  // using them. Everyone else (npx, a global install, a fresh clone) gets a
  // home folder, so memory survives package updates and cache clean-ups.
  // An explicit SYNAPSE_HOME always wins over the checkout.
  const home = synapseHome()
  const useCheckout = !process.env.SYNAPSE_HOME
  const configPath = process.env.BRAIN_CONFIG
    ? resolve(process.env.BRAIN_CONFIG)
    : useCheckout && existsSync(join(ROOT, 'config.json'))
      ? join(ROOT, 'config.json')
      : join(home, 'config.json')

  let fileConfig = {}
  if (existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch (error) {
      console.error(`[synapse] could not read ${configPath}: ${error.message}`)
    }
  }

  const config = merge(merge(DEFAULTS, fileConfig), overrides)
  if (process.env.BRAIN_HTTP_PORT) config.http.port = Number(process.env.BRAIN_HTTP_PORT)
  if (process.env.BRAIN_HTTP_HOST) config.http.host = String(process.env.BRAIN_HTTP_HOST)
  if (process.env.SYNAPSE_EMBEDDING) config.embedding.provider = String(process.env.SYNAPSE_EMBEDDING)
  if (process.env.SYNAPSE_OLLAMA_URL) config.embedding.url = String(process.env.SYNAPSE_OLLAMA_URL)
  if (process.env.SYNAPSE_EMBEDDING_MODEL) config.embedding.model = String(process.env.SYNAPSE_EMBEDDING_MODEL)
  if (process.env.SYNAPSE_READ_ONLY !== undefined && process.env.SYNAPSE_READ_ONLY !== '') {
    config.mcp = { ...config.mcp, readOnly: /^(1|true|yes|on)$/i.test(process.env.SYNAPSE_READ_ONLY) }
  }
  const dataDir = resolve(
    process.env.BRAIN_DATA_DIR || (useCheckout && existsSync(join(ROOT, 'data', 'synapse.db')) ? join(ROOT, 'data') : join(home, 'data')),
  )
  mkdirSync(dataDir, { recursive: true })

  config.paths = {
    root: ROOT,
    dataDir,
    dbPath: join(dataDir, 'synapse.db'),
    runtimePath: join(dataDir, 'runtime.json'),
    configPath,
    webDir: join(ROOT, 'web'),
    // The last `synapse doctor` report, shown on the memory map.
    doctorPath: join(home, 'doctor.json'),
    keyPath: join(home, 'dashboard.key'),
  }
  config.configPath = configPath
  return config
}

/** Where Synapse keeps config and memory when not run from a checkout: SYNAPSE_HOME or ~/.synapse. */
export function synapseHome() {
  return resolve(process.env.SYNAPSE_HOME || join(homedir(), '.synapse'))
}

/** The API key used for the LLM fallback, or null when unavailable. */
export function resolveApiKey(llm) {
  if (llm.apiKey && String(llm.apiKey).trim()) return String(llm.apiKey).trim()
  const envName = llm.apiKeyEnv || 'ANTHROPIC_API_KEY'
  const fromEnv = process.env[envName]
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  return null
}

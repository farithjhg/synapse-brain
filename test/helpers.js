import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadConfig } from '../src/config.js'
import { Brain } from '../src/brain.js'

export function tempDir() {
  return mkdtempSync(join(tmpdir(), 'synapse-test-'))
}

/** A config rooted in a temp directory, with a free dashboard port. */
export function testConfig(dir, overrides = {}) {
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ http: { host: '127.0.0.1', port: 0 } }))
  // Point loadConfig at the temp file so tests are isolated from the workspace
  // config.json and from each other.
  const prev = process.env.BRAIN_CONFIG
  process.env.BRAIN_CONFIG = configPath
  // Never pick up a real key from the environment or .env: a test that wants
  // the LLM passes llm.apiKey (and a mock baseURL) explicitly.
  // Embeddings stay off unless a test turns them on with a mock server.
  const config = loadConfig({ ...overrides, llm: { apiKeyEnv: 'SYNAPSE_TEST_NO_KEY', ...overrides.llm }, embedding: { provider: 'none', ...overrides.embedding } })
  if (prev === undefined) delete process.env.BRAIN_CONFIG
  else process.env.BRAIN_CONFIG = prev
  // The memory map's key is off unless a test turns it on.
  config.http = { ...config.http, host: '127.0.0.1', port: 0, token: overrides.http?.token ?? false }
  config.paths = {
    ...config.paths,
    keyPath: join(dir, 'dashboard.key'),
    doctorPath: join(dir, 'doctor.json'),
    root: dir,
    dataDir: dir,
    dbPath: join(dir, 'synapse.db'),
    runtimePath: join(dir, 'runtime.json'),
  }
  return config
}

export function testBrain(dir, overrides = {}) {
  const config = testConfig(dir, overrides)
  const brain = new Brain({ config })
  return { brain, config }
}

/**
 * The Anthropic API key saved from the dashboard.
 *
 * It lives in <dataDir>/credentials.json, readable only by the owner (0600),
 * and is never sent back to the browser: callers get a masked hint instead.
 * Every Synapse process using the same data folder re-reads the file when it
 * changes, so a key saved from the dashboard reaches the MCP server too.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { messagesUrl } from './llm.js'

const FILE = 'credentials.json'
const ANTHROPIC_VERSION = '2023-06-01'

export function credentialsPath(dataDir) {
  return join(dataDir, FILE)
}

/** Basic shape check, so typos and pasted junk are caught before saving. */
export function validateKey(value) {
  const key = String(value ?? '').trim()
  if (!key) return { ok: false, error: 'Paste an API key first.' }
  if (/\s/.test(key)) return { ok: false, error: 'The key must not contain spaces or line breaks.' }
  if (!key.startsWith('sk-ant-')) return { ok: false, error: 'Anthropic API keys start with "sk-ant-".' }
  if (key.length < 24 || key.length > 400) return { ok: false, error: 'That does not look like a complete API key.' }
  return { ok: true, key }
}

/** "sk-ant-…abcd": enough to recognise a key, useless to anyone who sees it. */
export function maskKey(key) {
  if (!key) return null
  return `sk-ant-…${String(key).slice(-4)}`
}

export function readSavedKey(dataDir) {
  const path = credentialsPath(dataDir)
  if (!existsSync(path)) return null
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))?.anthropicApiKey
    return typeof value === 'string' && value.trim() ? value.trim() : null
  } catch {
    return null
  }
}

export function saveKey(dataDir, key) {
  const path = credentialsPath(dataDir)
  const temp = `${path}.${process.pid}.tmp`
  const body = JSON.stringify({ anthropicApiKey: key, savedAt: new Date().toISOString() }, null, 2)
  writeFileSync(temp, `${body}\n`, { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, path)
}

export function removeSavedKey(dataDir) {
  rmSync(credentialsPath(dataDir), { force: true })
}

/** Modification time of the credentials file, or 0 when there is none. */
export function savedKeyVersion(dataDir) {
  try {
    return statSync(credentialsPath(dataDir)).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Check a key against the API without spending tokens: list models.
 * Never throws: returns `{ ok: true }` or `{ ok: false, error }`.
 */
export async function verifyKey({ key, llm, fetchImpl = fetch, timeoutMs = 10000 }) {
  const url = messagesUrl(llm).replace(/\/messages$/, '/models?limit=1')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
      signal: controller.signal,
    })
    if (response.ok) return { ok: true }
    if (response.status === 401) return { ok: false, error: 'Anthropic rejected this key (401). Check that it is complete and not revoked.' }
    if (response.status === 403) return { ok: false, error: 'This key is not allowed to use the API (403).' }
    if (response.status === 429) return { ok: false, error: 'Rate limited (429). The key may be fine; try again shortly.' }
    return { ok: false, error: `Anthropic answered HTTP ${response.status}.` }
  } catch (error) {
    if (error?.name === 'AbortError') return { ok: false, error: `No answer from Anthropic within ${Math.round(timeoutMs / 1000)} s.` }
    return { ok: false, error: `Could not reach Anthropic: ${error?.message ?? error}` }
  } finally {
    clearTimeout(timer)
  }
}

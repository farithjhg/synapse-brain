import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../src/config.js'
import { tempDir, testBrain } from './helpers.js'

test('many agents on one memory: no lost writes, no "database is locked"', () => {
  const out = execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts', 'many-agents.mjs'), '8', '15', tempDir()], { encoding: 'utf8', timeout: 120000 })
  const summary = JSON.parse(out)
  assert.deepEqual(summary.errors, [])
  assert.equal(summary.stored, 8 * 15)
  assert.equal(summary.foundOwn, 8 * 15)
})

test('a link another process made between our read and our write is strengthened, not an error', () => {
  const { brain } = testBrain(tempDir())
  const a = brain.remember({ question: 'Which database does the billing service use?', answer: 'PostgreSQL 16.' })
  const b = brain.remember({ question: 'Where are the billing service backups kept?', answer: 'In the backups bucket, for 30 days.' })
  const made = brain._link(a.id, b.id, 'co-activates', 0.3, Date.now())
  // The other process's link exists, but this one read before it was written.
  const getSynapse = brain.store.getSynapse.bind(brain.store)
  let first = true
  brain.store.getSynapse = (...args) => {
    if (first) {
      first = false
      return null
    }
    return getSynapse(...args)
  }
  const again = brain._link(a.id, b.id, 'co-activates', 0.3, Date.now())
  assert.equal(again.id, made.id)
  assert.ok(again.weight > made.weight)
  brain.close()
})

test('many processes opening a brand-new memory at once: none fails with "database is locked"', async () => {
  // Each one switches the new file to WAL. Two doing it at the same moment is
  // a lock upgrade SQLite refuses at once, without waiting for busy_timeout,
  // so the switch itself must wait and retry.
  const store = pathToFileURL(join(ROOT, 'src', 'db.js')).href
  const opener = `const { Store } = await import(${JSON.stringify(store)})
const [db, startAt] = process.argv.slice(-2)
while (Date.now() < Number(startAt)) {}
try { new Store(db).close(); process.stdout.write('ok') } catch (error) { process.stdout.write(error.message) }`
  const failures = []
  for (let round = 0; round < 8; round += 1) {
    const db = join(tempDir(), 'synapse.db')
    const startAt = String(Date.now() + 600)
    const outputs = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve) => {
      let out = ''
      const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', opener, db, startAt])
      child.stdout.on('data', (chunk) => (out += chunk))
      child.on('exit', () => resolve(out))
    })))
    failures.push(...outputs.filter((out) => out !== 'ok'))
  }
  assert.deepEqual(failures, [])
})

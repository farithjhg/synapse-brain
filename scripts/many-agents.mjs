#!/usr/bin/env node
/**
 * Many agents on one memory: N processes remember and recall on the same
 * synapse.db at once, as parallel Codex or Claude Code runs do (each app
 * starts its own Synapse). Prints a JSON summary: facts written and found,
 * errors, and recall times.
 *
 *   node scripts/many-agents.mjs [processes=10] [facts per process=30] [dir]
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
/** A module of this checkout, as import() takes it on every system (Windows paths aren't URLs). */
const source = (name) => pathToFileURL(join(ROOT, 'src', name)).href

/** A word only this fact uses, so no two facts look alike (keyword mode ignores word order). */
const word = (index, n) => `zeta${index}q${n}`

async function worker(index, count) {
  const { loadConfig } = await import(source('config.js'))
  const { Brain } = await import(source('brain.js'))
  const config = loadConfig({ llm: { enabled: false }, embedding: { provider: 'none' } })
  const brain = new Brain({ config })
  const errors = []
  const times = []
  let found = 0
  for (let n = 0; n < count; n += 1) {
    try {
      brain.remember({ question: `Which port does the ${word(index, n)} service listen on?`, answer: `Port ${10000 + index * 100 + n}.`, source: 'agent' })
    } catch (error) {
      errors.push(`remember: ${error.message}`)
    }
    try {
      const other = (index + 1) % Number(process.env.AGENTS)
      const started = performance.now()
      await brain.recall(`Which port does the ${word(other, n)} service listen on?`, { learn: false })
      times.push(performance.now() - started)
      const mine = await brain.recall(`Which port does the ${word(index, n)} service listen on?`, { learn: false })
      if (String(mine.answer ?? '').includes(`Port ${10000 + index * 100 + n}.`)) found += 1
    } catch (error) {
      errors.push(`recall: ${error.message}`)
    }
  }
  brain.close()
  process.stdout.write(JSON.stringify({ index, found, errors, times }))
}

async function main() {
  const agents = Number(process.argv[2] ?? 10)
  const count = Number(process.argv[3] ?? 30)
  const dir = process.argv[4] ?? mkdtempSync(join(tmpdir(), 'synapse-agents-'))
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ http: { port: 0 } }))
  const env = { ...process.env, SYNAPSE_HOME: dir, BRAIN_CONFIG: join(dir, 'config.json'), BRAIN_DATA_DIR: join(dir, 'data'), AGENTS: String(agents) }
  delete env.SYNAPSE_PROJECT
  const started = performance.now()
  const runs = await Promise.all(
    Array.from({ length: agents }, (_, index) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), '--worker', String(index), String(count)], { env, cwd: dir })
        let out = ''
        let err = ''
        child.stdout.on('data', (chunk) => (out += chunk))
        child.stderr.on('data', (chunk) => (err += chunk))
        child.on('exit', (code) => {
          try {
            resolve(JSON.parse(out))
          } catch {
            resolve({ index, found: 0, errors: [`exited ${code}: ${err.trim().split('\n').filter((line) => /Error/.test(line)).slice(0, 2).join(' / ') || err.trim().split('\n').at(-1)}`], times: [] })
          }
        })
      }),
    ),
  )
  const { loadConfig } = await import(source('config.js'))
  const { Brain } = await import(source('brain.js'))
  process.env.BRAIN_CONFIG = env.BRAIN_CONFIG
  process.env.BRAIN_DATA_DIR = env.BRAIN_DATA_DIR
  const brain = new Brain({ config: loadConfig({ llm: { enabled: false }, embedding: { provider: 'none' } }) })
  const stored = brain.store.countNeurons()
  brain.close()
  const times = runs.flatMap((run) => run.times).sort((a, b) => a - b)
  const at = (q) => (times.length ? Math.round(times[Math.min(times.length - 1, Math.floor(q * times.length))]) : null)
  const summary = {
    agents,
    factsPerAgent: count,
    stored,
    expected: agents * count,
    foundOwn: runs.reduce((sum, run) => sum + run.found, 0),
    errors: runs.flatMap((run) => run.errors),
    recallMs: { median: at(0.5), p95: at(0.95), max: times.length ? Math.round(times.at(-1)) : null },
    seconds: Math.round((performance.now() - started) / 100) / 10,
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  if (summary.errors.length || summary.stored !== summary.expected) process.exitCode = 1
}

if (process.argv[2] === '--worker') await worker(Number(process.argv[3]), Number(process.argv[4]))
else await main()

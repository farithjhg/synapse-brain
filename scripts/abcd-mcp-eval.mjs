// End-to-end test of the Synapse MCP server (stdio JSON-RPC) using the ABCD dataset.
// Usage: node abcd_mcp_test.mjs <synapse root> <abcd data dir> <work dir>
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { join } from 'node:path'

const [ROOT, DATA, WORK] = process.argv.slice(2)
rmSync(WORK, { recursive: true, force: true })
mkdirSync(WORK, { recursive: true })
// EMBED=ollama turns on semantic embeddings (model from EMBED_MODEL, default embeddinggemma; the published numbers used EMBED_MODEL=embeddinggemma-2).
const embedding = process.env.EMBED === 'ollama' ? { provider: 'ollama', model: process.env.EMBED_MODEL || 'embeddinggemma' } : { provider: 'none' }
const retrieval = process.env.ANSWER_THRESHOLD ? { answerThreshold: Number(process.env.ANSWER_THRESHOLD) } : {}
writeFileSync(join(WORK, 'config.json'), JSON.stringify({ llm: { enabled: false }, embedding, retrieval, http: { host: '127.0.0.1', port: 0 } }))

const results = { checks: [], phases: {} }
const check = (name, ok, detail) => {
  results.checks.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

// ---------- MCP client ----------
const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.js'), 'mcp'], {
  env: { ...process.env, BRAIN_CONFIG: join(WORK, 'config.json'), BRAIN_DATA_DIR: WORK, BRAIN_HTTP_PORT: '0', ANTHROPIC_API_KEY: '' },
  stdio: ['pipe', 'pipe', 'pipe'],
})
const stderr = []
createInterface({ input: child.stderr }).on('line', (l) => stderr.push(l))
const pending = new Map()
const stray = []
createInterface({ input: child.stdout }).on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) } else stray.push(msg)
})
let nextId = 1
const rpc = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++
  const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 20000)
  pending.set(id, (m) => { clearTimeout(t); resolve(m) })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
})
const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args })
  const text = r.result?.content?.[0]?.text ?? ''
  if (r.result?.isError) return { __error: text }
  return JSON.parse(text)
}

// ---------- ABCD data ----------
const guidelines = JSON.parse(readFileSync(join(DATA, 'guidelines.json'), 'utf8'))
const kb = JSON.parse(readFileSync(join(DATA, 'kb.json'), 'utf8'))
const convos = JSON.parse(gunzipSync(readFileSync(join(DATA, 'abcd_v1.1.json.gz'))).toString('utf8'))

const snake = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
const TITLE_TO_SUB = {
  'Initiate Refund': 'refund_initiate', 'Update Refund': 'refund_update', 'Refund Status': 'refund_status',
  'Return Due to Stain': 'return_stain', 'Return Due to Color': 'return_color', 'Return Due to Size': 'return_size',
  'Reset Two-Factor Auth': 'reset_2fa', 'Invalid Credit Card': 'credit_card', 'Cart Not Updating': 'shopping_cart',
  'Search Not Working': 'search_results', 'Website Too Slow': 'slow_speed', 'Out-of-Stock General': 'out_of_stock_general',
  'Out-of-Stock One Item': 'out_of_stock_one_item', 'Shipping Status': 'status', 'Manage Shipping': 'manage',
  'Missing Item': 'missing', 'Shipping Cost': 'cost', 'Boots FAQ': 'boots', 'Shirt FAQ': 'shirt', 'Jeans FAQ': 'jeans',
  'Jacket FAQ': 'jacket', 'Pricing FAQ': 'pricing', 'Membership FAQ': 'membership', 'Timing FAQ': 'timing', 'Policy FAQ': 'policy',
}
// Normalise conversation labels onto the ontology subflows (FAQ items like "boots_how_3" -> "boots").
const normSub = (flow, sub) => {
  if (flow === 'single_item_query' || flow === 'storewide_query') return sub.split('_')[0]
  if (sub === 'status_delivery_date') return 'status_delivery_time'
  return sub
}

const procedureText = (flowName, flow, subName, sub, subKey) => {
  const steps = (sub.actions ?? []).map((a, i) => `${i + 1}. ${a.button && a.button !== 'N/A' ? `[${a.button}] ` : ''}${a.text}${a.subtext?.length ? ` (${a.subtext.join('; ')})` : ''}`)
  const notes = (sub.instructions ?? []).join(' ')
  const req = kb[subKey] ? `Required agent actions: ${kb[subKey].join(' -> ')}.` : ''
  return `${flowName} / ${subName} (${flow.description}). ${notes} Steps: ${steps.join(' ')} ${req}`.replace(/\s+/g, ' ').trim()
}

const entries = []
for (const [flowName, flow] of Object.entries(guidelines)) {
  const flowKey = snake(flowName)
  for (const [subName, sub] of Object.entries(flow.subflows)) {
    const subKey = TITLE_TO_SUB[subName] ?? snake(subName)
    entries.push({ flowKey, subKey, flowName, subName, answer: procedureText(flowName, flow, subName, sub, subKey), instructions: (sub.instructions ?? []).join(' ') })
  }
}

const STRIP = process.env.STRIP_NAMES === '1'
const customerOpener = (convo, turns = 2) => {
  let t = convo.original.filter(([who]) => who === 'customer').slice(0, turns).map(([, t]) => t).join(' ').slice(0, 600)
  if (STRIP) for (const part of (convo.scenario.personal.customer_name ?? '').split(' ').filter((w) => w.length > 1))
    t = t.replace(new RegExp(`\\b${part}\\b`, 'gi'), '')
  return t
}

// Stratified test sample: every test conversation (1004) — recall is cheap.
const testSet = convos.test.map((c) => ({ flow: c.scenario.flow, sub: normSub(c.scenario.flow, c.scenario.subflow), query: customerOpener(c) })).filter((x) => x.query)

async function evaluate(label) {
  let flowHit = 0, subHit = 0, top3Sub = 0, known = 0, knownCorrect = 0, latency = 0
  const perFlow = {}
  for (const ex of testSet) {
    const t0 = performance.now()
    const r = await call('recall', { query: ex.query, topK: 3 })
    latency += performance.now() - t0
    const tags = r.matches?.[0]?.tags ?? []
    const fOk = tags.includes(ex.flow)
    const sOk = fOk && tags.includes(`sf:${ex.sub}`)
    flowHit += fOk; subHit += sOk
    top3Sub += (r.matches ?? []).some((m) => m.tags.includes(ex.flow) && m.tags.includes(`sf:${ex.sub}`))
    if (r.known) { known++; knownCorrect += sOk }
    if (!sOk && r.known && (results.misses ??= {})[label]?.length !== 6) ((results.misses[label] ??= [])).push({ expected: `${ex.flow}/${ex.sub}`, query: ex.query.slice(0, 140), got: r.matches[0]?.tags.join(','), gotQ: r.matches[0]?.question.slice(0, 140), score: r.matches[0]?.score })
    if (process.env.DUMP === '1') ((results.records ??= {})[label] ??= []).push([r.matches?.[0]?.score ?? 0, sOk ? 1 : 0])
    perFlow[ex.flow] ??= { n: 0, flow: 0, sub: 0 }
    perFlow[ex.flow].n++; perFlow[ex.flow].flow += fOk; perFlow[ex.flow].sub += sOk
  }
  const n = testSet.length
  const pct = (x, d = n) => +(100 * x / Math.max(1, d)).toFixed(1)
  const summary = {
    n, flowTop1: pct(flowHit), subflowTop1: pct(subHit), subflowTop3: pct(top3Sub),
    answeredFromMemory: pct(known), precisionWhenAnswered: pct(knownCorrect, known),
    avgRoundTripMs: +(latency / n).toFixed(2),
    perFlow: Object.fromEntries(Object.entries(perFlow).map(([k, v]) => [k, { n: v.n, flowTop1: pct(v.flow, v.n), subflowTop1: pct(v.sub, v.n) }])),
  }
  results.phases[label] = summary
  console.log(`\n== ${label} ==\n${JSON.stringify(summary, null, 2)}\n`)
  return summary
}

// ---------- run ----------
try {
  // 1. Protocol
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'abcd-test', version: '1' } })
  check('initialize negotiates 2025-11-25', init.result?.protocolVersion === '2025-11-25', init.result?.serverInfo?.name)
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const oldInit = await rpc('initialize', { protocolVersion: '1999-01-01' })
  check('unknown protocol version falls back to latest', oldInit.result?.protocolVersion === '2025-11-25')
  const list = await rpc('tools/list')
  const names = list.result.tools.map((t) => t.name).sort()
  check('tools/list exposes 11 tools', names.join() === 'dream,feedback,forget,hint,recall,relate,remember,review,search,stats,traverse', names.join(','))
  check('ping', (await rpc('ping')).result !== undefined)
  const unk = await rpc('server/discover')
  check('server/discover -> -32601', unk.error?.code === -32601)
  const bad = await call('nope', {})
  check('unknown tool -> isError', !!bad.__error, bad.__error)
  const empty = await call('recall', { query: '   ' })
  check('empty recall query -> isError', !!empty.__error, empty.__error)
  const coldRecall = await call('recall', { query: 'How do I reset my two factor authentication?' })
  check('recall on empty brain, no LLM -> known=false with hint', coldRecall.known === false && coldRecall.llmConfigured === false)

  // 2. Phase A: teach the ABCD agent guidelines (one neuron per subflow)
  const ids = {}
  for (const e of entries) {
    const r = await call('remember', {
      question: `Customer issue: ${e.subName} (${e.flowName}). ${e.instructions}`.slice(0, 900),
      answer: e.answer, tags: ['abcd', e.flowKey, `sf:${e.subKey}`], importance: 0.7, source: 'abcd-guidelines',
    })
    ids[`${e.flowKey}/${e.subKey}`] = r.id
    if (!r.created) console.log(`  note: ${e.subName} merged into ${r.mergedInto} (score ${r.score})`)
  }
  const statsA = await call('stats', {})
  check(`remembered ${entries.length} guideline subflows`, Object.keys(ids).length === entries.length, `neurons=${JSON.stringify(statsA.counts ?? statsA.neurons ?? '')}`)
  await evaluate('A_guidelines_only')

  // 3. Phase B: learn from 5 real customer openers per subflow from the TRAIN split
  const perSub = {}
  let taught = 0, merged = 0
  for (const c of convos.train) {
    const flow = c.scenario.flow, sub = normSub(flow, c.scenario.subflow)
    const key = `${flow}/${sub}`
    perSub[key] ??= 0
    if (perSub[key] >= 5) continue
    const q = customerOpener(c)
    if (!q) continue
    const e = entries.find((x) => x.flowKey === flow && x.subKey === sub)
    if (!e) continue
    perSub[key]++
    const r = await call('remember', { question: q, answer: e.answer, tags: ['abcd', flow, `sf:${sub}`], importance: 0.5, source: 'abcd-train' })
    taught++; if (!r.created) merged++
  }
  check('taught train examples', taught > 0, `${taught} examples, ${merged} merged into existing neurons`)
  await evaluate('B_guidelines_plus_5_train_examples_per_subflow')

  // 4. Other tools
  const s = await call('search', { query: 'promo code expired', limit: 5, tags: ['purchase_dispute'] })
  check('search with tag filter returns only that flow', s.matches.length > 0 && s.matches.every((m) => m.tags.includes('purchase_dispute')), s.matches[0]?.question.slice(0, 80))
  const rel = await call('relate', { from: ids['account_access/recover_username'], to: ids['account_access/recover_password'], relation: 'associates', weight: 0.7 })
  check('relate two neurons', !rel.__error, JSON.stringify(rel).slice(0, 120))
  const corr = await call('remember', { question: entries[0] && `Customer issue: ${entries[0].subName} (${entries[0].flowName}). ${entries[0].instructions}`.slice(0, 900), answer: entries[0].answer + ' Always confirm the refund amount with the customer.', tags: ['abcd', entries[0].flowKey, `sf:${entries[0].subKey}`] })
  check('re-teaching a corrected answer merges and bumps revision', corr.created === false && corr.updated === true, `revisions=${corr.neuron?.revisions}`)
  const walk = await call('traverse', { start: 'Manage Account', depth: 1, limit: 20 })
  check('traverse from an ABCD entity reaches its facts', walk.start?.type === 'entity' && walk.nodes.some((n) => n.type === 'fact'), `${walk.nodes?.length} nodes from ${walk.start?.label}`)
  const queue = await call('review', { action: 'list' })
  check('look-alike procedures are queued for review', queue.pending > 0, `${queue.pending} pending: ${[...new Set(queue.proposals.map((p) => p.kind))].join(',')}`)
  const rated = await call('feedback', { id: ids['account_access/recover_username'], verdict: 'helpful' })
  check('feedback strengthens a fact', !rated.__error && rated.strength > 0, `strength ${rated.strength}`)
  const dream = await call('dream', {})
  check('dream consolidation', !dream.__error, JSON.stringify(dream).slice(0, 160))
  const f = await call('forget', { id: ids['troubleshoot_site/slow_speed'] })
  check('forget existing neuron', f.deleted === true)
  const f2 = await call('forget', { id: 'n_doesnotexist' })
  check('forget unknown id -> deleted=false', f2.deleted === false)
  const statsEnd = await call('stats', {})
  results.statsEnd = statsEnd
  check('stats', !statsEnd.__error, JSON.stringify(statsEnd).slice(0, 200))
  check('no stray stdout messages', stray.length === 0, `${stray.length}`)
} catch (e) {
  check('harness completed', false, e.stack)
} finally {
  child.stdin.end()
  await new Promise((r) => child.once('exit', r))
  results.stderrTail = stderr.slice(-10)
  console.log(JSON.stringify(results.misses, null, 1)); writeFileSync(join(WORK, 'results.json'), JSON.stringify(results, null, 2))
  const failed = results.checks.filter((c) => !c.ok).length
  console.log(`\n${results.checks.length - failed}/${results.checks.length} checks passed. Results: ${join(WORK, 'results.json')}`)
}

/* Synapse · Config & Security page. Reads /api/settings; never receives the API key itself. */

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const state = { settings: null, busy: false }

async function getJson(path) {
  const response = await fetch(path, { headers: { accept: 'application/json' } })
  const body = await response.json().catch(() => null)
  if (response.status === 401 && body?.locked) location.reload()
  if (!response.ok) throw new Error(body?.error ?? `request failed (${response.status})`)
  return body
}

async function postJson(path, body = {}) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => ({ ok: false, error: `request failed (${response.status})` }))
  if (!response.ok && result.ok === undefined) result.ok = false
  return result
}

function message(id, text, kind = '') {
  const node = $(id)
  node.className = `key-msg ${kind}`
  node.textContent = text
}

/** Fill a <dl> with [label, value, note?] rows. */
function facts(id, rows) {
  const list = $(id)
  list.replaceChildren()
  for (const [label, value, note] of rows) {
    if (value === undefined) continue
    const row = el('div', 'fact-row')
    row.append(el('dt', '', label))
    const dd = el('dd', '', value === null || value === '' ? '—' : String(value))
    if (note) dd.append(el('span', 'fact-note', note))
    row.append(dd)
    list.append(row)
  }
}

function status(id, on, text) {
  const node = $(id)
  node.className = `key-status ${on === true ? 'on' : on === false ? 'off' : ''}`
  node.textContent = text
}

const formatBytes = (bytes) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`

const when = (ms) => (ms ? new Date(ms).toLocaleString() : 'never')

/* ------------------------------------------------------------ LLM fallback */

function renderLlm(llm) {
  const active = llm.configured
  status('#key-status', active, active ? `on · ${llm.keyHint}` : llm.enabled ? 'no key' : 'turned off')
  const source = {
    dashboard: 'saved on this page',
    'config.json': 'set in config.json',
    runtime: 'set for this session',
  }[llm.keySource] ?? (llm.keySource ? `from the ${llm.keySource}` : null)
  $('#key-text').textContent = !llm.enabled
    ? 'Off (the default). When memory doesn’t know something, your AI answers it and can teach memory the answer. To have Claude answer and store it instead, set llm.enabled to true in config.json and add a key.'
    : active
      ? `When memory has no answer, ${llm.model} answers using the key ${llm.keyHint}, ${source}.`
      : `The fallback is on but has no key, so it does nothing. Add a key so ${llm.model} can answer what memory doesn’t know.`
  $('#key-remove').hidden = !llm.savedInDashboard
  if (!state.busy) $('#key-test').disabled = !llm.hasKey
  facts('#llm-facts', [
    ['Model', llm.model],
    ['Endpoint', llm.baseURL],
    ['Key source', source ?? 'none'],
    ['Fallback key', llm.fallbackAvailable ? 'config.json or environment has one' : 'none', llm.savedInDashboard ? 'used if you remove the saved key' : undefined],
  ])
}

async function keyAction(body, button) {
  const buttons = $$('#key-form button')
  for (const item of buttons) item.disabled = true
  state.busy = true
  const label = button.textContent
  button.textContent = body.action === 'remove' ? 'Removing…' : 'Checking…'
  message('#key-msg', '')
  try {
    const result = await postJson('api/settings/llm', body)
    state.busy = false
    if (result.settings) renderLlm(result.settings)
    if (result.ok) {
      message('#key-msg', result.message ?? (body.action === 'remove' ? 'Saved key removed.' : 'Done.'), 'ok')
      if (body.action === 'save') $('#key-input').value = ''
    } else {
      message('#key-msg', result.error ?? 'Something went wrong.', 'error')
    }
  } catch (error) {
    message('#key-msg', error.message, 'error')
  } finally {
    state.busy = false
    button.textContent = label
    for (const item of buttons) item.disabled = false
    if (state.settings) $('#key-test').disabled = !state.settings.llm.hasKey
  }
}

/* -------------------------------------------------------------- embeddings */

function renderEmbedding(emb) {
  const on = emb.provider !== 'none'
  const ready = emb.state === 'ready'
  status('#emb-status', on ? (emb.state === 'unavailable' ? false : ready ? true : null) : false, on ? `${emb.model} · ${emb.state}` : 'off')
  $('#emb-text').textContent = !on
    ? 'Embeddings are off, so recall matches by keywords only. To turn them on, set embedding.provider to "ollama" in config.json and restart Synapse.'
    : emb.state === 'unavailable'
      ? emb.provider === 'auto'
        ? `Recall is using keywords. For recall by meaning, install Ollama and run "ollama pull ${emb.model}"; Synapse picks it up within a minute.`
        : `Synapse cannot reach ${emb.model}, so recall is using keywords only until it can. Check that Ollama is running and the model is pulled.`
      : `Recall matches by meaning with ${emb.model}, running locally through Ollama. Nothing leaves this computer.`
  facts('#emb-facts', [
    ['Provider', emb.provider],
    ['Model', emb.model],
    ['Ollama address', emb.url],
    ['Facts with vectors', emb.vectors !== undefined ? `${emb.vectors} of ${emb.facts}` : undefined],
    ['Time per text', emb.msPerText ? `${emb.msPerText} ms` : on ? 'not measured yet' : undefined],
    ['Share of score from meaning', on && emb.weight != null ? `${Math.round(emb.weight * 100)}%` : undefined],
    ['Last error', emb.lastError ?? undefined],
  ])
  $('#emb-test').disabled = !on
}

/* ------------------------------------------------------ recall & curation */

const RETRIEVAL_FIELDS = [
  {
    key: 'marginThreshold', mode: 'embedding', step: 0.001,
    label: 'Lead over the next-best answer',
    help: 'Answers only when the best fact beats the best fact with a different answer by this much. Higher means fewer, safer answers. 0.022 was right about 85% of the time on ABCD.',
  },
  {
    key: 'semanticFloor', mode: 'embedding', step: 0.01,
    label: 'Minimum match score',
    help: 'Below this score it never answers from memory, however large the lead.',
  },
  {
    key: 'answerThreshold', mode: 'keyword', step: 0.01,
    label: 'Minimum score',
    help: 'Answers from memory when the best keyword score reaches this.',
  },
  {
    key: 'highConfidence', mode: 'keyword', step: 0.01,
    label: 'Minimum score for unverified LLM answers',
    help: 'Answers the LLM wrote earlier need this stronger match before they are reused.',
  },
  { key: 'topK', mode: 'both', step: 1, label: 'Matches returned', help: 'How many candidate facts recall lists with its result.' },
]

// What each value really does for each kind (some kinds treat two values alike).
const CURATION_FIELDS = [
  {
    key: 'llmAnswers', label: 'Answers from the LLM',
    options: { apply: 'Store them, marked unverified', review: 'Hold them for my review', discard: "Don't store them" },
  },
  {
    key: 'corrections', label: 'Same question taught with a new answer',
    options: { apply: 'Replace the old answer', review: 'Hold the new answer for my review', discard: 'Keep the old answer' },
  },
  {
    key: 'lookalikes', label: 'Look-alike question with a different answer',
    options: { review: 'Keep both and ask me', apply: 'Keep both without asking' },
  },
  {
    key: 'contradictions', label: 'Contradictions found by Consolidate',
    options: { review: 'Flag them for my review', discard: "Don't look for them" },
  },
  {
    key: 'staleness', label: 'Outdated facts',
    options: { review: 'Take them out of recall; let me restore them', apply: 'Take them out of recall (kept as history)', discard: 'Only lower their weight' },
  },
  {
    key: 'wrongFeedback', label: 'Facts marked wrong',
    options: { review: 'Take them out of recall; let me restore them', apply: 'Take them out of recall (kept as history)', discard: 'Only lower their weight' },
  },
]

const configState = { saved: null, defaults: null, rules: null }

function fieldShell(id, label, help, isDefault) {
  const wrap = el('div', 'field')
  const head = el('div', 'field-head')
  const name = el('label', 'field-label', label)
  name.htmlFor = id
  head.append(name)
  const badge = el('span', 'field-default', 'default')
  badge.hidden = !isDefault
  head.append(badge)
  wrap.append(head)
  return { wrap, badge, help: el('p', 'field-help', help) }
}

function renderRecall(retrieval, curation, editing) {
  const semantic = retrieval.mode !== 'keyword'
  $('#recall-mode').textContent = `matching: ${retrieval.mode}`
  if (editing?.configPath) $('#config-path').textContent = editing.configPath
  // Unsaved edits (judged against the values they started from) are kept if an update arrives.
  const editing_ = isDirty()
  configState.saved = {
    retrieval: Object.fromEntries(RETRIEVAL_FIELDS.map((f) => [f.key, retrieval[f.key]])),
    curation: { ...curation },
  }
  configState.defaults = editing?.defaults ?? null
  configState.rules = editing?.rules ?? null
  if (editing_) {
    updateFormState()
    return
  }

  const rgrid = $('#retrieval-fields')
  rgrid.replaceChildren()
  for (const field of RETRIEVAL_FIELDS) {
    const id = `cfg-${field.key}`
    const rule = configState.rules?.retrieval?.[field.key] ?? {}
    const value = retrieval[field.key]
    const isDefault = configState.defaults && value === configState.defaults.retrieval[field.key]
    const inactive = (field.mode === 'embedding' && !semantic) || (field.mode === 'keyword' && semantic)
    const shell = fieldShell(id, field.label, field.help, isDefault)
    if (inactive) {
      shell.wrap.classList.add('inactive')
      shell.help.textContent += field.mode === 'keyword' ? ' Used only when embeddings are off.' : ' Used only when embeddings are on.'
    }
    const input = el('input')
    Object.assign(input, { id, type: 'number', step: String(field.step), value: String(value) })
    if (rule.min != null) input.min = String(rule.min)
    if (rule.max != null) input.max = String(rule.max)
    input.dataset.section = 'retrieval'
    input.dataset.key = field.key
    input.setAttribute('aria-describedby', `${id}-help`)
    shell.help.id = `${id}-help`
    const range = el('span', 'field-range', `${rule.min ?? ''}–${rule.max ?? ''}${configState.defaults ? ` · default ${configState.defaults.retrieval[field.key]}` : ''}`)
    const row = el('div', 'field-input')
    row.append(input, range)
    shell.wrap.append(row, shell.help, el('p', 'field-error'))
    rgrid.append(shell.wrap)
  }

  const cgrid = $('#curation-fields')
  cgrid.replaceChildren()
  for (const field of CURATION_FIELDS) {
    const id = `cfg-${field.key}`
    const value = curation[field.key]
    const isDefault = configState.defaults && value === configState.defaults.curation[field.key]
    const shell = fieldShell(id, field.label, '', isDefault)
    const select = el('select')
    select.id = id
    select.dataset.section = 'curation'
    select.dataset.key = field.key
    const options = { ...field.options }
    if (!(value in options)) options[value] = value
    for (const [optionValue, text] of Object.entries(options)) {
      const option = el('option', '', text + (configState.defaults?.curation[field.key] === optionValue ? ' (default)' : ''))
      option.value = optionValue
      option.selected = optionValue === value
      select.append(option)
    }
    if (field.deletes) select.dataset.deletes = field.deletes
    shell.wrap.append(select, el('p', 'field-error'))
    cgrid.append(shell.wrap)
  }
  updateFormState()
}

function formValues() {
  const values = { retrieval: {}, curation: {} }
  for (const input of $$('#config-form [data-section]')) {
    const raw = input.value
    values[input.dataset.section][input.dataset.key] = input.dataset.section === 'retrieval' ? (raw.trim() === '' ? raw : Number(raw)) : raw
  }
  return values
}

function changes() {
  if (!configState.saved) return {}
  const current = formValues()
  const out = {}
  for (const section of ['retrieval', 'curation']) {
    for (const [key, value] of Object.entries(current[section])) {
      if (value !== configState.saved[section][key]) (out[section] ??= {})[key] = value
    }
  }
  return out
}

function isDirty() {
  return $$('#config-form [data-section]').length > 0 && Object.keys(changes()).length > 0
}

function updateFormState() {
  const changed = changes()
  for (const input of $$('#config-form [data-section]')) {
    const dirty = changed[input.dataset.section]?.[input.dataset.key] !== undefined
    input.closest('.field').classList.toggle('changed', dirty)
  }
  const dirty = Object.keys(changed).length > 0
  $('#config-save').disabled = !dirty
  $('#config-undo').disabled = !dirty
}

function showFieldErrors(errors = {}) {
  for (const input of $$('#config-form [data-section]')) {
    const message = errors[`${input.dataset.section}.${input.dataset.key}`] ?? ''
    const node = input.closest('.field').querySelector('.field-error')
    node.textContent = message
    input.setAttribute('aria-invalid', message ? 'true' : 'false')
  }
}

async function saveConfig(body, button, busyText) {
  const buttons = $$('#config-form .form-actions button')
  for (const item of buttons) item.disabled = true
  const label = button.textContent
  button.textContent = busyText
  message('#config-msg', '')
  try {
    const result = await postJson('api/settings/config', body)
    showFieldErrors(result.errors)
    if (result.ok) {
      message('#config-msg', result.message, 'ok')
      if (result.settings) {
        state.settings = result.settings
        $('#retrieval-fields').replaceChildren()
        $('#curation-fields').replaceChildren()
        renderRecall(result.settings.retrieval, result.settings.curation, result.settings.editing)
      }
    } else {
      message('#config-msg', result.error ?? 'Could not save.', 'error')
    }
  } catch (error) {
    message('#config-msg', error.message, 'error')
  } finally {
    button.textContent = label
    $('#config-reset').disabled = false
    updateFormState()
  }
}

function setupConfigForm() {
  const form = $('#config-form')
  form.addEventListener('input', () => {
    updateFormState()
    message('#config-msg', '')
  })
  form.addEventListener('change', updateFormState)
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const changed = changes()
    if (!Object.keys(changed).length) return
    const deleting = $$('#config-form select[data-deletes]').filter(
      (select) => changed.curation?.[select.dataset.key] === select.dataset.deletes,
    )
    if (deleting.length) {
      const names = deleting.map((select) => select.closest('.field').querySelector('.field-label').textContent.toLowerCase())
      const ok = window.confirm(`With this setting, ${names.join(' and ')} are deleted immediately, without review. Deleted facts cannot be recovered. Save anyway?`)
      if (!ok) return
    }
    saveConfig(changed, $('#config-save'), 'Saving…')
  })
  $('#config-undo').addEventListener('click', () => {
    showFieldErrors({})
    message('#config-msg', '')
    $('#retrieval-fields').replaceChildren()
    $('#curation-fields').replaceChildren()
    const s = state.settings
    if (s) renderRecall(s.retrieval, s.curation, s.editing)
  })
  $('#config-reset').addEventListener('click', (event) => {
    const ok = window.confirm('Restore the default recall and curation settings? Your values in config.json for these settings are removed.')
    if (ok) saveConfig({ reset: ['retrieval', 'curation'] }, event.currentTarget, 'Restoring…')
  })
}

/* -------------------------------------------------------------- security */

function renderSecurity(security) {
  $('#sec-listen').textContent = `listening on ${security.listen}`
  const list = $('#sec-list')
  list.replaceChildren()
  for (const item of security.protections) list.append(el('li', '', item))
  list.append(el('li', '', `Accepted host names: ${security.allowedHosts.join(', ')}.`))
}

/* ------------------------------------------------- storage & maintenance */

function renderStorage(storage, maintenance) {
  $('#mnt-size').textContent = formatBytes(storage.dbBytes)
  facts('#storage-facts', [
    ['Facts', storage.counts.facts],
    ['Synapses', storage.counts.synapses],
    ['Waiting for review', storage.counts.pendingReviews],
    ['Data folder', storage.dataDir],
    ['Database', storage.dbPath],
    ['Config file', storage.configPath],
    ['Saved API key', storage.credentialsSaved ? 'credentials.json in the data folder' : 'none'],
  ])
  $('#dream-last').textContent = `Last run: ${when(maintenance.lastDreamAt)}.`
}

/* ------------------------------------------------------------------- load */

async function load() {
  try {
    const settings = await getJson('api/settings')
    state.settings = settings
    renderLlm(settings.llm)
    renderEmbedding(settings.embedding)
    renderRecall(settings.retrieval, settings.curation, settings.editing)
    renderSecurity(settings.security)
    renderStorage(settings.storage, settings.maintenance)
    $('#live').classList.remove('offline')
  } catch (error) {
    $('#live').classList.add('offline')
    message('#key-msg', `Could not load settings: ${error.message}`, 'error')
  }
}

function setup() {
  setupConfigForm()
  $('#key-form').addEventListener('submit', (event) => {
    event.preventDefault()
    const apiKey = $('#key-input').value.trim()
    if (!apiKey) {
      message('#key-msg', 'Paste an API key first.', 'error')
      $('#key-input').focus()
      return
    }
    keyAction({ action: 'save', apiKey }, $('#key-save'))
  })
  $('#key-test').addEventListener('click', (event) => keyAction({ action: 'test' }, event.currentTarget))
  $('#key-remove').addEventListener('click', (event) => {
    const ok = window.confirm('Remove the key saved on this page? Synapse then uses config.json or the environment, if either has a key.')
    if (ok) keyAction({ action: 'remove' }, event.currentTarget)
  })

  $('#emb-test').addEventListener('click', async (event) => {
    const button = event.currentTarget
    button.disabled = true
    const label = button.textContent
    button.textContent = 'Checking…'
    message('#emb-msg', '')
    try {
      const result = await postJson('api/settings/embedding')
      if (result.embedding) renderEmbedding({ ...state.settings?.embedding, ...result.embedding })
      message('#emb-msg', result.ok ? result.message : result.error ?? 'The check failed.', result.ok ? 'ok' : 'error')
      await load()
    } catch (error) {
      message('#emb-msg', error.message, 'error')
    } finally {
      button.textContent = label
      button.disabled = false
    }
  })

  $('#dream-btn').addEventListener('click', async (event) => {
    const button = event.currentTarget
    button.disabled = true
    const label = button.textContent
    button.textContent = 'Consolidating…'
    message('#dream-msg', '')
    try {
      const result = await postJson('api/dream')
      if (result.error) throw new Error(result.error)
      const enrichment = result.enrichment ?? {}
      const flagged = (enrichment.contradictions ?? 0) + (enrichment.stale ?? 0) + (enrichment.flagged ?? 0)
      message(
        '#dream-msg',
        `Done: ${result.decayed} decayed, ${result.prunedNeurons} facts and ${result.prunedSynapses} links pruned, ${result.newSynapses} new links${flagged ? `, ${flagged} flagged for review` : ''}.`,
        'ok',
      )
      await load()
    } catch (error) {
      message('#dream-msg', error.message, 'error')
    } finally {
      button.textContent = label
      button.disabled = false
    }
  })

  // Stay current when an agent or the other page changes something.
  try {
    const events = new EventSource('api/events')
    let timer = null
    events.addEventListener('message', (message) => {
      let event = null
      try {
        event = JSON.parse(message.data)
      } catch {
        return
      }
      if (['settings', 'dream', 'remember', 'forget', 'review'].includes(event.type)) {
        clearTimeout(timer)
        timer = setTimeout(load, 300)
      }
    })
    events.addEventListener('open', () => $('#live').classList.remove('offline'))
    events.addEventListener('error', () => $('#live').classList.add('offline'))
  } catch {
    // live updates are optional
  }
}

setup()
// The sections fill in after loading, so a #section link is honoured once they have.
load().then(() => {
  const target = location.hash && document.getElementById(location.hash.slice(1))
  if (target) target.scrollIntoView({ block: 'start' })
})

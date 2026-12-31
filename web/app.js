/* Synapse dashboard — vanilla canvas force graph over the local HTTP API. */

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

// A hosted memory (synapse cloud) has no server settings page; the header
// link goes to the page for connecting apps instead.
const ONLINE = document.body.dataset.online === '1'
if (ONLINE) {
  const link = document.getElementById('settings-link')
  link.href = 'connect'
  for (const node of link.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) node.textContent = ' Connect apps '
  }
  link.title = 'Connect your AI apps, or delete this memory'
}

const PALETTE = ['#5eead4', '#7dd3fc', '#a78bfa', '#f0abfc', '#fbbf24', '#34d399', '#f472b6']
const RELATION_COLOR = {
  associates: '94, 234, 212',
  'co-activates': '167, 139, 250',
  consolidates: '251, 191, 36',
  'shares-entity': '125, 211, 252',
  'similar-to': '251, 113, 133',
  mentions: '226, 232, 240',
}
const ENTITY_COLOR = '#e2e8f0'
const BIRTH_MS = 900
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches

const state = {
  nodes: new Map(),
  links: [],
  total: 0,
  selectedId: null,
  hoverId: null,
  tagFilter: null,
  view: { scale: 1, tx: 0, ty: 0 },
  alpha: 0,
  pulses: new Map(),
  drag: null,
  pan: null,
  fitted: false,
  fitPending: false,
  loaded: false,
  refreshing: false,
  offline: false,
  // Live animation and exploration.
  mode: 'map',
  showFacts: true,
  showEntities: true,
  particles: [],
  explore: null,
  refreshTimer: null,
}

const canvas = $('#graph')
const ctx = canvas.getContext('2d')
const stage = $('#stage')
let width = 0
let height = 0
let dpr = 1

/* ------------------------------------------------------------------ utils */

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function hashString(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function colorFor(node) {
  if (node.type === 'entity') return ENTITY_COLOR
  const tag = node.tags?.[0] ?? node.question ?? node.id
  return PALETTE[hashString(String(tag)) % PALETTE.length]
}

function radiusFor(node) {
  if (node.type === 'entity') return 4.5 + Math.min(6, Math.sqrt(node.mentions ?? 1) * 1.4)
  return 4 + node.strength * 9 + Math.min(node.hits ?? 0, 20) * 0.18
}

function timeAgo(timestamp) {
  if (!timestamp) return 'never'
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (seconds < 45) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(timestamp).toISOString().slice(0, 10)
}

function formatNumber(value) {
  if (value === null || value === undefined) return '—'
  return new Intl.NumberFormat('en', { notation: value > 9999 ? 'compact' : 'standard' }).format(value)
}

function showToast(message, kind = 'ok') {
  const stack = $('#toasts')
  const toast = el('div', `toast${kind === 'error' ? ' error' : ''}`, message)
  stack.append(toast)
  setTimeout(() => {
    toast.style.opacity = '0'
    toast.style.transition = 'opacity 240ms ease'
    setTimeout(() => toast.remove(), 260)
  }, 3200)
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  })
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  // The key is gone (a new browser profile, cleared cookies): the page explains.
  if (response.status === 401 && payload?.locked) location.reload()
  if (!response.ok) {
    throw new Error(payload?.error ?? `request failed (${response.status})`)
  }
  return payload
}

/* --------------------------------------------------------------- viewport */

function resize() {
  const rect = stage.getBoundingClientRect()
  width = Math.max(1, rect.width)
  height = Math.max(1, rect.height)
  dpr = Math.min(2.5, window.devicePixelRatio || 1)
  canvas.width = Math.round(width * dpr)
  canvas.height = Math.round(height * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
}

function screenToWorld(px, py) {
  return { x: (px - state.view.tx) / state.view.scale, y: (py - state.view.ty) / state.view.scale }
}

function fitView() {
  const nodes = [...state.nodes.values()]
  if (nodes.length === 0) {
    state.view = { scale: 1, tx: width / 2, ty: height / 2 }
    state.alpha = 0
    return
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const node of nodes) {
    minX = Math.min(minX, node.x)
    minY = Math.min(minY, node.y)
    maxX = Math.max(maxX, node.x)
    maxY = Math.max(maxY, node.y)
  }
  const bw = Math.max(80, maxX - minX)
  const bh = Math.max(80, maxY - minY)
  const padding = 110
  const scale = Math.min(2, Math.max(0.22, Math.min((width - 40) / (bw + padding), (height - 90) / (bh + padding))))
  state.view = {
    scale,
    tx: width / 2 - ((minX + maxX) / 2) * scale,
    ty: height / 2 - ((minY + maxY) / 2) * scale,
  }
  state.fitted = true
}

/* ------------------------------------------------------------------ graph */

function setGraph(data, { origin = null } = {}) {
  const previous = state.nodes
  const now = performance.now()
  const animate = state.loaded && !reduceMotion
  // A newborn node appears next to something it is linked to (or the node
  // being expanded), then the force layout carries it out to its place.
  const anchorOf = new Map()
  for (const link of data.links) {
    if (!previous.has(link.source) && previous.has(link.target)) anchorOf.set(link.source, previous.get(link.target))
    if (!previous.has(link.target) && previous.has(link.source)) anchorOf.set(link.target, previous.get(link.source))
  }
  const born = new Set()
  const nodes = data.nodes.map((raw, index) => {
    const old = previous.get(raw.id)
    if (old) {
      Object.assign(old, raw)
      old.r = radiusFor(raw)
      old.color = colorFor(raw)
      return old
    }
    const anchor = (origin && previous.get(origin)) || anchorOf.get(raw.id)
    if (animate) born.add(raw.id)
    if (anchor) {
      const angle = (hashString(raw.id) % 360) * (Math.PI / 180)
      return {
        ...raw,
        x: anchor.x + Math.cos(angle) * 6,
        y: anchor.y + Math.sin(angle) * 6,
        vx: Math.cos(angle) * 9,
        vy: Math.sin(angle) * 9,
        r: radiusFor(raw),
        color: colorFor(raw),
        bornAt: animate ? now : null,
      }
    }
    const angle = index * 2.399963229728653
    const spread = 20 + Math.sqrt(index + 1) * 46
    return {
      ...raw,
      bornAt: animate ? now : null,
      x: Math.cos(angle) * spread + (hashString(raw.id) % 40) - 20,
      y: Math.sin(angle) * spread * 0.72 + (hashString(raw.id + 'y') % 40) - 20,
      vx: 0,
      vy: 0,
      r: radiusFor(raw),
      color: colorFor(raw),
    }
  })
  state.nodes = new Map(nodes.map((node) => [node.id, node]))
  const oldLinks = new Map(state.links.map((link) => [link.id ?? `${link.source}|${link.target}`, link]))
  state.links = data.links
    .map((link) => {
      const key = link.id ?? `${link.source}|${link.target}`
      const old = oldLinks.get(key)
      const fresh = !old && animate && (born.has(link.source) || born.has(link.target) || previous.size > 0)
      return { ...link, a: state.nodes.get(link.source), b: state.nodes.get(link.target), bornAt: old?.bornAt ?? (fresh ? now + 250 : null) }
    })
    .filter((link) => link.a && link.b)
  state.total = data.total ?? nodes.length
  state.alpha = Math.max(state.alpha, 0.9)
  if (!state.fitted) {
    state.fitPending = true
  } else if (nodes.length !== previous.size) {
    state.fitPending = true
  }
  if (state.selectedId && !state.nodes.has(state.selectedId)) {
    state.selectedId = null
    $('#detail').classList.add('hidden')
  }
  $('#empty').classList.toggle('hidden', nodes.length > 0)
}

function tick() {
  if (state.alpha <= 0.002) return
  const nodes = [...state.nodes.values()]
  const cx = (width / 2 - state.view.tx) / state.view.scale
  const cy = (height / 2 - state.view.ty) / state.view.scale
  const alpha = state.alpha

  for (const node of nodes) {
    node.vx += (cx - node.x) * 0.0016 * alpha
    node.vy += (cy - node.y) * 0.0016 * alpha
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i]
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j]
      let dx = b.x - a.x
      let dy = b.y - a.y
      let d2 = dx * dx + dy * dy
      if (d2 < 1) {
        dx = (Math.random() - 0.5) * 2
        dy = (Math.random() - 0.5) * 2
        d2 = dx * dx + dy * dy
      }
      const distance = Math.sqrt(d2)
      const force = Math.min(6, 3600 / d2)
      const fx = (dx / distance) * force
      const fy = (dy / distance) * force
      a.vx -= fx * alpha
      a.vy -= fy * alpha
      b.vx += fx * alpha
      b.vy += fy * alpha
    }
  }

  for (const link of state.links) {
    const dx = link.b.x - link.a.x
    const dy = link.b.y - link.a.y
    const distance = Math.max(1, Math.hypot(dx, dy))
    const target = 96 - link.weight * 26
    const force = (distance - target) * 0.008 * (0.35 + link.weight) * alpha
    const fx = (dx / distance) * force
    const fy = (dy / distance) * force
    link.a.vx += fx
    link.a.vy += fy
    link.b.vx -= fx
    link.b.vy -= fy
  }

  for (const node of nodes) {
    if (state.drag && state.drag.id === node.id) {
      node.vx = 0
      node.vy = 0
      continue
    }
    node.vx = Math.max(-24, Math.min(24, node.vx * 0.82))
    node.vy = Math.max(-24, Math.min(24, node.vy * 0.82))
    node.x += node.vx
    node.y += node.vy
  }

  state.alpha *= 0.98
  if (state.alpha < 0.02) state.alpha = 0
}

/* ------------------------------------------------------------------- draw */

function draw(timestamp) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  const { scale, tx, ty } = state.view
  ctx.save()
  ctx.translate(tx, ty)
  ctx.scale(scale, scale)

  const selected = state.selectedId
  const hovered = state.hoverId

  const now = timestamp ?? performance.now()
  const visible = (node) => (node.type === 'entity' ? state.showEntities : state.showFacts)
  for (const link of state.links) {
    if (!visible(link.a) || !visible(link.b)) continue
    const active = selected && (link.source === selected || link.target === selected)
    const hover = hovered && (link.source === hovered || link.target === hovered)
    const rgb = RELATION_COLOR[link.relation] ?? RELATION_COLOR.associates
    const alpha = active ? 0.75 : hover ? 0.5 : 0.07 + link.weight * 0.2
    ctx.strokeStyle = `rgba(${rgb}, ${alpha})`
    ctx.lineWidth = (active ? 1.8 : 0.7 + link.weight * 0.9) / scale
    let grow = 1
    if (link.bornAt) {
      grow = Math.max(0, Math.min(1, (now - link.bornAt) / 700))
      if (grow >= 1) link.bornAt = null
    }
    // A new link draws itself from the older node toward the newer one.
    const [from, to] = link.b.bornAt && !link.a.bornAt ? [link.a, link.b] : link.a.bornAt && !link.b.bornAt ? [link.b, link.a] : [link.a, link.b]
    if (link.relation === 'mentions') ctx.setLineDash([3 / scale, 3 / scale])
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(from.x + (to.x - from.x) * grow, from.y + (to.y - from.y) * grow)
    ctx.stroke()
    ctx.setLineDash([])
  }

  const nodes = [...state.nodes.values()].sort((a, b) => a.r - b.r)
  const fontSize = 10.5 / scale

  for (const node of nodes) {
    if (!visible(node)) continue
    let birth = 1
    if (node.bornAt) {
      const t = Math.max(0, Math.min(1, (now - node.bornAt) / BIRTH_MS))
      // ease-out-back: overshoots slightly, then settles
      birth = 1 + 2.2 * (t - 1) ** 3 + 1.2 * (t - 1) ** 2
      if (t >= 1) node.bornAt = null
    }
    const r = Math.max(0.1, node.r * birth)
    const dimmed = state.tagFilter && node.type !== 'entity' && !node.tags?.includes(state.tagFilter)
    const isSelected = node.id === selected
    const isHovered = node.id === hovered
    const firing = state.pulses.has(node.id)
    const glow = isSelected || firing || node.strength > 0.78
    ctx.globalAlpha = dimmed ? 0.13 : 1

    if (glow) {
      ctx.shadowColor = node.color
      ctx.shadowBlur = isSelected ? 26 : 16
    }
    ctx.beginPath()
    if (node.type === 'entity') {
      ctx.moveTo(node.x, node.y - r * 1.25)
      ctx.lineTo(node.x + r * 1.25, node.y)
      ctx.lineTo(node.x, node.y + r * 1.25)
      ctx.lineTo(node.x - r * 1.25, node.y)
      ctx.closePath()
    } else {
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2)
    }
    ctx.fillStyle = node.color
    ctx.fill()
    ctx.shadowBlur = 0
    if (node.bornAt) {
      const t = (now - node.bornAt) / BIRTH_MS
      ctx.beginPath()
      ctx.arc(node.x, node.y, node.r + t * 30, 0, Math.PI * 2)
      ctx.strokeStyle = `rgba(167, 139, 250, ${0.7 * (1 - t)})`
      ctx.lineWidth = 1.6 / scale
      ctx.stroke()
    }
    if (state.mode === 'explore' && !state.explore?.expanded.has(node.id)) {
      // Not expanded yet: a dashed halo invites a double-click.
      ctx.setLineDash([2 / scale, 3 / scale])
      ctx.strokeStyle = 'rgba(203, 224, 255, .45)'
      ctx.lineWidth = 1 / scale
      ctx.beginPath()
      ctx.arc(node.x, node.y, r + 5 / scale, 0, Math.PI * 2)
      ctx.stroke()
      ctx.setLineDash([])
    }

    if (isSelected || isHovered) {
      ctx.strokeStyle = 'rgba(255,255,255,.9)'
      ctx.lineWidth = 1.8 / scale
      ctx.beginPath()
      ctx.arc(node.x, node.y, node.r + 3.5 / scale, 0, Math.PI * 2)
      ctx.stroke()
    } else if (node.source === 'llm') {
      ctx.strokeStyle = 'rgba(251, 191, 36, .75)'
      ctx.lineWidth = 1.2 / scale
      ctx.beginPath()
      ctx.arc(node.x, node.y, node.r + 2.4 / scale, 0, Math.PI * 2)
      ctx.stroke()
    }

    const showLabel =
      isSelected ||
      isHovered ||
      (state.mode === 'explore' && scale > 0.45) ||
      (node.type === 'entity' && scale > 0.9 && (node.mentions ?? 0) >= 3) ||
      (scale > 0.55 && (node.strength > 0.74 || node.hits >= 3))
    if (showLabel && !dimmed) {
      const question = node.question ?? ''
      const label = question.length > 46 ? `${question.slice(0, 45)}…` : question
      ctx.font = `${fontSize}px "SF Mono", ui-monospace, Menlo, monospace`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      ctx.fillStyle = isSelected ? 'rgba(255,255,255,.95)' : 'rgba(203, 224, 255, .72)'
      if (node.type === 'entity') ctx.fillStyle = 'rgba(226, 232, 240, .85)'
      ctx.fillText(label, node.x, node.y + r + 5 / scale)
    }
    ctx.globalAlpha = 1
  }

  drawParticles(now, scale)
  for (const [id, start] of state.pulses) {
    const node = state.nodes.get(id)
    const progress = (now - start) / 1300
    if (!node || progress >= 1) {
      state.pulses.delete(id)
      continue
    }
    ctx.beginPath()
    ctx.arc(node.x, node.y, node.r + progress * 44, 0, Math.PI * 2)
    ctx.strokeStyle = `rgba(94, 234, 212, ${0.55 * (1 - progress)})`
    ctx.lineWidth = 1.4 / scale
    ctx.stroke()
  }

  ctx.restore()
}

function loop(timestamp) {
  tick()
  if (state.fitPending && state.alpha === 0 && state.nodes.size > 0) {
    state.fitPending = false
    fitView()
  }
  draw(timestamp)
  requestAnimationFrame(loop)
}

/* --------------------------------------------------------------- selection */

function pulse(ids) {
  const now = performance.now()
  for (const id of ids) {
    if (id && state.nodes.has(id)) state.pulses.set(id, now)
  }
}

async function openDetail(id) {
  state.selectedId = id
  state.alpha = Math.max(state.alpha, 0.25)
  const card = $('#detail')
  card.classList.remove('hidden')
  const node = state.nodes.get(id)
  if (node?.type === 'entity' || id.startsWith('e_')) {
    renderEntityDetail(node ?? { id, question: id, kind: 'entity', mentions: 0 })
    return
  }
  card.replaceChildren(el('p', 'feed-empty', 'Loading fact…'))
  try {
    const neuron = await api(`api/neurons/${encodeURIComponent(id)}`)
    renderDetail(neuron)
  } catch (error) {
    card.replaceChildren(el('p', 'result-note warn', error.message))
  }
}

function renderDetail(neuron) {
  const card = $('#detail')
  card.replaceChildren()

  const head = el('div', 'detail-head')
  head.append(el('h3', null, 'fact'))
  const close = el('button', 'icon-btn', '×')
  close.type = 'button'
  close.setAttribute('aria-label', 'Close fact details')
  close.addEventListener('click', () => {
    card.classList.add('hidden')
    state.selectedId = null
  })
  head.append(close)
  card.append(head)

  card.append(el('p', 'detail-q', neuron.question))
  card.append(el('p', 'detail-a', neuron.answer))
  const where = neuron.project && neuron.project !== 'global' ? `project ${neuron.project}` : 'global'
  if (neuron.taught) card.append(el('p', 'detail-taught', `taught ${neuron.taught} · ${where}${neuron.rule ? ` · rule in ${neuron.rule}` : ''}`))

  const grid = el('div', 'meta-grid')
  const cells = [
    [formatNumber(neuron.hits), 'hits'],
    [Math.round(neuron.strength * 100) + '%', 'strength'],
    [Math.round(neuron.confidence * 100) + '%', 'confidence'],
    [String(neuron.revisions), 'revisions'],
  ]
  for (const [value, label] of cells) {
    const cell = el('div', 'meta-cell')
    cell.append(el('b', null, value), el('span', null, label))
    grid.append(cell)
  }
  card.append(grid)

  if (neuron.tags?.length) {
    const tags = el('div', 'detail-tags')
    for (const tag of neuron.tags) {
      const chip = el('button', 'tag', `#${tag}`)
      chip.type = 'button'
      chip.addEventListener('click', () => toggleTag(tag))
      tags.append(chip)
    }
    card.append(tags)
  }

  if (neuron.synapses?.length) {
    card.append(el('p', 'detail-sub', `links · ${neuron.synapses.length}`))
    const list = el('div', 'synapse-list')
    for (const synapse of neuron.synapses) {
      const row = el('button', 'synapse-row')
      row.type = 'button'
      row.append(el('b', null, synapse.relation))
      row.append(el('span', null, synapse.other?.question ?? 'unknown'))
      row.append(el('em', null, Math.round(synapse.weight * 100) + '%'))
      row.addEventListener('click', () => {
        if (synapse.other) openDetail(synapse.other.id)
      })
      list.append(row)
    }
    card.append(list)
  }

  if (neuron.history?.length) {
    // Earlier answers and the facts this one replaced: out of recall, kept for reference.
    card.append(el('p', 'detail-sub', `history · ${neuron.history.length}`))
    const list = el('div', 'synapse-list')
    for (const entry of neuron.history) {
      const row = el('div', 'synapse-row history-row')
      row.append(el('b', null, entry.reason))
      row.append(el('span', null, entry.factId === neuron.id ? entry.answer : `${entry.question} → ${entry.answer}`))
      row.append(el('em', null, entry.retired))
      list.append(row)
    }
    card.append(list)
  }

  const actions = el('div', 'detail-actions')
  const forget = el('button', 'btn danger', 'Forget')
  forget.type = 'button'
  forget.addEventListener('click', async () => {
    if (!confirm('Delete this fact, its links and its history? This cannot be undone.')) return
    forget.disabled = true
    try {
      await api(`api/neurons/${encodeURIComponent(neuron.id)}`, { method: 'DELETE' })
      card.classList.add('hidden')
      state.selectedId = null
      showToast('Neuron forgotten')
      await refresh({ silent: true })
    } catch (error) {
      showToast(error.message, 'error')
      forget.disabled = false
    }
  })
  const explore = el('button', 'btn subtle', 'Explore from here')
  explore.type = 'button'
  explore.addEventListener('click', () => enterExplore(neuron.id))
  actions.prepend(explore)
  actions.append(forget)
  card.append(feedbackRow(neuron.id))
  card.append(actions)
}

/* ----------------------------------------------------------------- results */

function renderResult(data, query) {
  const card = $('#result')
  card.classList.remove('hidden')
  card.replaceChildren()

  const head = el('div', 'result-head')
  const source = data.known ? (data.source === 'llm' ? 'llm' : 'memory') : 'miss'
  head.append(el('span', `badge ${source}`, source === 'miss' ? 'unknown' : source))
  if (data.known) {
    head.append(el('span', 'conf', `confidence ${Math.round((data.confidence ?? 0) * 100)}% · ${data.elapsedMs ?? 0}ms`))
  } else {
    head.append(el('span', 'conf', 'no confident memory'))
  }
  head.append(el('span', 'spacer'))
  const close = el('button', 'icon-btn', '×')
  close.type = 'button'
  close.setAttribute('aria-label', 'Close result')
  close.addEventListener('click', () => card.classList.add('hidden'))
  head.append(close)
  card.append(head)

  card.append(el('p', 'result-q', `“${query}”`))

  if (data.known) {
    card.append(el('p', 'result-a', data.answer))
    const track = el('div', 'conf-track')
    const fill = el('i')
    fill.style.width = `${Math.round((data.confidence ?? 0) * 100)}%`
    if (source === 'llm') fill.style.background = 'linear-gradient(90deg, #7c3aed, #a78bfa)'
    track.append(fill)
    card.append(track)
    if (data.note) card.append(el('p', 'result-note', data.note))
    if (data.taught) {
      const earlier = data.earlier?.[0]
      card.append(el('p', 'result-note', `Taught ${data.taught}.${earlier ? ` Earlier answer: “${earlier.answer}” (${earlier.reason} ${earlier.retired}).` : ''}`))
    }
    if (data.provenance) card.append(provenanceView(data.provenance))
    if (data.neuron?.id) card.append(feedbackRow(data.neuron.id, query))
  } else {
    const title = data.llmError
      ? 'Memory could not reach its LLM fallback.'
      : 'Memory doesn’t know this yet.'
    card.append(el('p', 'result-a', title))
    if (data.llmError) card.append(el('p', 'result-note warn', data.llmError))
    if (data.hint) card.append(el('p', 'result-note', data.hint))
    if (!ONLINE && data.llmError) {
      const add = el('a', 'btn subtle', data.llmError ? 'Check the API key' : 'Add an Anthropic API key')
      add.href = 'settings#llm'
      card.append(add)
    }
  }

  if (data.matches?.length) {
    const chips = el('div', 'match-chips')
    for (const match of data.matches.slice(0, 5)) {
      const chip = el('button', 'chip')
      chip.type = 'button'
      chip.append(el('b', null, `${Math.round(match.score * 100)}%`), document.createTextNode(` ${match.question}`))
      chip.addEventListener('click', () => openDetail(match.id))
      chips.append(chip)
    }
    card.append(chips)
  }

  pulse([data.neuron?.id, ...(data.matches ?? []).map((match) => match.id)])
}

/* ------------------------------------------------------------------ panels */

function renderStats(stats) {
  const { counts } = stats
  $('#stat-neurons').textContent = formatNumber(counts.neurons)
  $('#stat-synapses').textContent = formatNumber(counts.synapses)
  $('#stat-hits').textContent = formatNumber(counts.covered)
  const coverage = counts.neurons ? Math.round((counts.covered / counts.neurons) * 100) : 0
  $('#stat-coverage').textContent = counts.neurons ? `${coverage}%` : '—'

  const tags = $('#tags')
  tags.replaceChildren()
  if (!stats.tags?.length) {
    tags.append(el('span', 'tags-empty', 'Tag facts to grow regions.'))
  } else {
    for (const item of stats.tags) {
      const chip = el('button', `tag${state.tagFilter === item.tag ? ' active' : ''}`, `#${item.tag} ${item.count}`)
      chip.type = 'button'
      chip.addEventListener('click', () => toggleTag(item.tag))
      tags.append(chip)
    }
  }
}

function renderFeed(episodes) {
  const feed = $('#feed')
  feed.replaceChildren()
  if (!episodes.length) {
    feed.append(el('li', 'feed-empty', 'Nothing recalled yet.'))
    return
  }
  for (const episode of episodes) {
    const item = el('li')
    const button = el('button')
    button.type = 'button'
    const dot = el('i', episode.source)
    const body = el('div', 'feed-body')
    body.append(el('span', 'feed-query', episode.query || '(empty query)'))
    const score = episode.score ? ` · ${Math.round(episode.score * 100)}%` : ''
    body.append(el('time', null, `${episode.source}${score} · ${timeAgo(episode.createdAt)}`))
    button.append(dot, body)
    button.addEventListener('click', () => {
      if (episode.matchedId) {
        openDetail(episode.matchedId)
      } else {
        $('#ask-input').value = episode.query ?? ''
        $('#ask-input').focus()
      }
    })
    item.append(button)
    feed.append(item)
  }
}

function toggleTag(tag) {
  state.tagFilter = state.tagFilter === tag ? null : tag
  for (const chip of $$('#tags .tag')) {
    const name = chip.textContent.replace(/^#/, '').split(' ')[0]
    chip.classList.toggle('active', name === state.tagFilter)
  }
  const current = $('#feed-hint')
  if (current) current.textContent = state.tagFilter ? `filter: #${state.tagFilter}` : ''
}

/* ------------------------------------------------- settings attention dot */

/** Amber dot on the Config & security link when the LLM key or embeddings need attention. */
function renderAttention(stats) {
  if (ONLINE) return
  const llm = stats.llm
  const emb = stats.embedding
  const reasons = []
  if (llm?.enabled && !llm.configured) reasons.push('no LLM fallback key')
  if (emb && emb.provider === 'ollama' && emb.state === 'unavailable') reasons.push('embeddings unavailable')
  const dot = $('#settings-attention')
  dot.hidden = reasons.length === 0
  $('#settings-link').title = reasons.length
    ? `Needs attention: ${reasons.join(', ')}`
    : 'LLM key, embeddings, security and maintenance'
}

/* ---------------------------------------------------------- keyword banner */

/**
 * Recall by keywords answers about a tenth as often as recall by meaning: say
 * so on the main page, not only on the Config page, with how to fix it.
 */
/**
 * The last `synapse doctor` check, when it found a problem: an app that
 * couldn't start Synapse (it works without memory), or one with Claude
 * Code's hooks or the memory map at login (`app: false`; the apps still have memory).
 */
function renderHealthBanner(stats) {
  const banner = $('#health-banner')
  const health = !ONLINE && stats.health
  banner.hidden = !health?.problems?.length
  if (banner.hidden) return
  const list = (names) => (names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)
  const apps = health.problems.filter((problem) => problem.app !== false).map((problem) => problem.name)
  const others = health.problems.filter((problem) => problem.app === false).map((problem) => problem.name)
  const issue = `found ${others.length === 1 ? 'a problem' : 'problems'} with ${list(others)}`
  const when = health.checkedAt ? new Date(health.checkedAt).toLocaleString() : 'the last check'
  const fix = health.problems.find((problem) => problem.fix)?.fix ?? 'npx synapse-brain doctor'
  const found = !apps.length
    ? `The check at ${when} ${issue}.`
    : `Synapse didn't start in ${list(apps)} at ${when}, so ${apps.length === 1 ? 'that app works' : 'those apps work'} without memory${others.length ? `, and the check ${issue}` : ''}.`
  banner.replaceChildren(
    `${found} Run `,
    Object.assign(document.createElement('code'), { textContent: fix }),
    !apps.length ? '. ' : apps.length === 1 ? ', then restart it. ' : ', then restart them. ',
    Object.assign(document.createElement('code'), { textContent: 'npx synapse-brain doctor' }),
    ' shows why and clears this once it is fixed.',
  )
  banner.title = health.problems.map((problem) => `${problem.name}: ${problem.detail}`).join('\n')
}

function renderKeywordBanner(stats) {
  const banner = $('#keyword-banner')
  const emb = stats.embedding
  if (ONLINE || !emb) {
    banner.hidden = true
    return
  }
  const off = emb.provider === 'none'
  const down = emb.state === 'unavailable'
  banner.hidden = !(off || down)
  if (banner.hidden) return
  banner.textContent = off
    ? 'Recall is matching by keywords only, so it answers far less often. To match by meaning, set embedding.provider to "ollama" in config.json and restart Synapse.'
    : emb.provider === 'auto'
      ? `Recall is matching by keywords only, so it answers far less often. To match by meaning, install Ollama and run "ollama pull ${emb.model}"; Synapse picks it up within a minute.`
      : `Recall is matching by keywords only until Synapse can reach ${emb.model}. Check that Ollama is running and the model is pulled.`
}

/* ---------------------------------------------------------------- refresh */

async function refresh({ silent = true } = {}) {
  if (state.refreshing) return
  state.refreshing = true
  try {
    const [stats, graph, feed, queue] = await Promise.all([
      api('api/stats'),
      state.mode === 'map' ? api('api/graph?limit=320&entities=1') : Promise.resolve(null),
      api('api/episodes?limit=14'),
      api('api/proposals'),
    ])
    renderProposals(queue)
    api('api/hints').then(renderHints, () => {})
    if (state.offline) {
      state.offline = false
      $('#live').classList.remove('offline')
    }
    const previousCount = state.total
    renderStats(stats)
    renderAttention(stats)
    renderHealthBanner(stats)
    renderKeywordBanner(stats)
    if (graph) setGraph(graph)
    renderFeed(feed.episodes ?? [])
    if (graph && state.loaded && graph.total > previousCount) {
      const learned = graph.total - previousCount
      if (!silent) showToast(`${learned} new fact${learned === 1 ? "" : "s"} learned`)
    }
    state.loaded = true
  } catch (error) {
    if (!state.offline) {
      state.offline = true
      $('#live').classList.add('offline')
      showToast(`Brain offline: ${error.message}`, 'error')
    }
  } finally {
    state.refreshing = false
  }
}

/* --------------------------------------------------------------- listeners */

$('#ask-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const input = $('#ask-input')
  const query = input.value.trim()
  if (!query) return
  const button = $('#ask-btn')
  button.disabled = true
  button.textContent = 'Recalling…'
  try {
    const data = await api('api/recall', { method: 'POST', body: JSON.stringify({ query }) })
    renderResult(data, query)
    if (state.mode === 'explore' && data.neuron?.id) {
      await expandNode(data.neuron.id, { add: true })
    } else if (data.known) {
      setTimeout(() => refresh({ silent: true }), 600)
    }
  } catch (error) {
    showToast(error.message, 'error')
  } finally {
    button.disabled = false
    button.textContent = 'Recall'
  }
})

$('#teach-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const question = $('#teach-q').value.trim()
  const answer = $('#teach-a').value.trim()
  if (!question || !answer) return
  const tags = $('#teach-tags')
    .value.split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
  const button = event.submitter
  if (button) button.disabled = true
  try {
    const result = await api('api/remember', {
      method: 'POST',
      body: JSON.stringify({ question, answer, tags, source: 'dashboard' }),
    })
    showToast(result.created ? 'New fact remembered' : 'Updated an existing fact')
    $('#teach-form').reset()
    await refresh({ silent: true })
    pulse([result.id])
  } catch (error) {
    showToast(error.message, 'error')
  } finally {
    if (button) button.disabled = false
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    $('#detail').classList.add('hidden')
    $('#result').classList.add('hidden')
    state.selectedId = null
  }
  if (event.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
    event.preventDefault()
    $('#ask-input').focus()
  }
})

/* ------------------------------------------------------------------ canvas */

function pointerPosition(event) {
  const rect = canvas.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function nodeAt(px, py) {
  const world = screenToWorld(px, py)
  let best = null
  let bestDistance = Infinity
  for (const node of state.nodes.values()) {
    const distance = Math.hypot(node.x - world.x, node.y - world.y)
    const threshold = Math.max(12 / state.view.scale, node.r + 7 / state.view.scale)
    if (distance < threshold && distance < bestDistance) {
      best = node
      bestDistance = distance
    }
  }
  return best
}

canvas.addEventListener('pointerdown', (event) => {
  canvas.setPointerCapture(event.pointerId)
  const point = pointerPosition(event)
  const node = nodeAt(point.x, point.y)
  if (node) {
    state.drag = { id: node.id, startX: point.x, startY: point.y, moved: false }
    state.alpha = Math.max(state.alpha, 0.35)
  } else {
    state.pan = { startX: point.x, startY: point.y, tx: state.view.tx, ty: state.view.ty }
    canvas.classList.add('dragging')
  }
})

canvas.addEventListener('pointermove', (event) => {
  const point = pointerPosition(event)
  if (state.drag) {
    const node = state.nodes.get(state.drag.id)
    if (node) {
      const world = screenToWorld(point.x, point.y)
      node.x = world.x
      node.y = world.y
      state.alpha = Math.max(state.alpha, 0.2)
    }
    if (Math.hypot(point.x - state.drag.startX, point.y - state.drag.startY) > 4) state.drag.moved = true
    return
  }
  if (state.pan) {
    state.view.tx = state.pan.tx + (point.x - state.pan.startX)
    state.view.ty = state.pan.ty + (point.y - state.pan.startY)
    return
  }
  const node = nodeAt(point.x, point.y)
  state.hoverId = node?.id ?? null
  canvas.style.cursor = node ? 'pointer' : 'grab'
})

canvas.addEventListener('pointerup', (event) => {
  const point = pointerPosition(event)
  if (state.drag) {
    const drag = state.drag
    state.drag = null
    if (!drag.moved) {
      const node = state.nodes.get(drag.id)
      if (node) openDetail(node.id)
    }
    return
  }
  state.pan = null
  canvas.classList.remove('dragging')
  if (event.detail === 0) fitView()
})

canvas.addEventListener('pointercancel', () => {
  state.drag = null
  state.pan = null
  canvas.classList.remove('dragging')
})

canvas.addEventListener('dblclick', (event) => {
  const point = pointerPosition(event)
  const node = nodeAt(point.x, point.y)
  if (!node) {
    fitView()
    return
  }
  if (state.mode === 'explore') expandNode(node.id)
  else enterExplore(node.id)
})

canvas.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault()
    const point = pointerPosition(event)
    const before = screenToWorld(point.x, point.y)
    const factor = Math.exp(-event.deltaY * 0.0015)
    const nextScale = Math.min(3, Math.max(0.2, state.view.scale * factor))
    state.view.scale = nextScale
    state.view.tx = point.x - before.x * nextScale
    state.view.ty = point.y - before.y * nextScale
  },
  { passive: false },
)

/* -------------------------------------------------------------------- boot */

new ResizeObserver(() => {
  resize()
  if (!state.fitted) fitView()
}).observe(stage)

resize()
fitView()
requestAnimationFrame(loop)
refresh({ silent: false })
connectEvents()
setInterval(() => {
  if (!document.hidden) refresh({ silent: true })
}, 5000)

/* ------------------------------------------------- live activity (SSE) */

/** A glowing pulse that travels along a synapse: activation spreading. */
function spawnParticle(fromId, toId, { delay = 0, rgb = '94, 234, 212', duration = 750 } = {}) {
  if (reduceMotion) return
  const a = state.nodes.get(fromId)
  const b = state.nodes.get(toId)
  if (!a || !b) return
  state.particles.push({ a, b, start: performance.now() + delay, duration, rgb })
}

function drawParticles(now, scale) {
  const alive = []
  for (const particle of state.particles) {
    const t = (now - particle.start) / particle.duration
    if (t < 0) {
      alive.push(particle)
      continue
    }
    if (t >= 1) {
      state.pulses.set(particle.b.id, now)
      continue
    }
    alive.push(particle)
    const ease = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
    const x = particle.a.x + (particle.b.x - particle.a.x) * ease
    const y = particle.a.y + (particle.b.y - particle.a.y) * ease
    const tail = Math.max(0, ease - 0.28)
    const gradient = ctx.createLinearGradient(
      particle.a.x + (particle.b.x - particle.a.x) * tail,
      particle.a.y + (particle.b.y - particle.a.y) * tail,
      x,
      y,
    )
    gradient.addColorStop(0, `rgba(${particle.rgb}, 0)`)
    gradient.addColorStop(1, `rgba(${particle.rgb}, .9)`)
    ctx.strokeStyle = gradient
    ctx.lineWidth = 2.4 / scale
    ctx.beginPath()
    ctx.moveTo(particle.a.x + (particle.b.x - particle.a.x) * tail, particle.a.y + (particle.b.y - particle.a.y) * tail)
    ctx.lineTo(x, y)
    ctx.stroke()
    ctx.shadowColor = `rgb(${particle.rgb})`
    ctx.shadowBlur = 14
    ctx.fillStyle = `rgba(${particle.rgb}, 1)`
    ctx.beginPath()
    ctx.arc(x, y, 3.2 / scale, 0, Math.PI * 2)
    ctx.fill()
    ctx.shadowBlur = 0
  }
  state.particles = alive
}

function scheduleRefresh(ms = 400) {
  clearTimeout(state.refreshTimer)
  state.refreshTimer = setTimeout(() => refresh({ silent: true }), ms)
}

function handleEvent(event) {
  if (event.type === 'recall') {
    // Seeds light up first, activation flows along synapses, the answer fires.
    pulse(event.seeds ?? [])
    ;(event.spread ?? []).forEach((edge, index) => spawnParticle(edge.from, edge.to, { delay: 120 + index * 70 }))
    if (event.matchedId) {
      for (const seed of event.seeds ?? []) {
        if (seed !== event.matchedId) spawnParticle(seed, event.matchedId, { delay: 60, rgb: '167, 139, 250' })
      }
      setTimeout(() => pulse([event.matchedId, ...(event.activated ?? [])]), reduceMotion ? 0 : 650)
    }
    if (event.source === 'llm') scheduleRefresh(500)
  } else if (event.type === 'settings') {
    scheduleRefresh(200)
  } else if (event.type === 'remember') {
    if (state.mode === 'map') scheduleRefresh(250)
    else if (state.explore?.nodes.has(event.id) || (event.links ?? []).some((id) => state.explore?.nodes.has(id))) {
      expandNode((event.links ?? []).find((id) => state.explore.nodes.has(id)) ?? event.id, { add: true })
    }
    setTimeout(() => pulse([event.id]), 300)
  } else if (event.type === 'feedback') {
    const node = state.nodes.get(event.id)
    if (node) {
      for (const link of state.links) {
        if (link.source === event.id) spawnParticle(event.id, link.target, { rgb: event.verdict === 'helpful' ? '52, 211, 153' : '251, 113, 133' })
      }
      pulse([event.id])
    }
    scheduleRefresh(500)
  } else if (['review', 'dream', 'forget', 'hint'].includes(event.type)) {
    scheduleRefresh(300)
  }
}

function connectEvents() {
  if (typeof EventSource === 'undefined') return
  const source = new EventSource('api/events')
  source.onmessage = (message) => {
    try {
      handleEvent(JSON.parse(message.data))
    } catch {
      // ignore malformed events
    }
  }
  source.onopen = () => $('#live').classList.add('streaming')
  source.onerror = () => $('#live').classList.remove('streaming')
}

/* ------------------------------------------------------------- explore */

const graphNode = (node) => ({
  id: node.id,
  type: node.type,
  question: node.label,
  answerPreview: node.answerPreview,
  tags: node.tags ?? [],
  strength: node.strength ?? 0.5,
  hits: node.hits ?? 0,
  source: node.source,
  kind: node.kind,
  mentions: node.mentions,
})

function setMode(mode) {
  state.mode = mode
  for (const button of $$('.modebar [data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode))
  $('#explore-hint').classList.toggle('hidden', mode !== 'explore')
}

async function enterExplore(id) {
  state.explore = { nodes: new Map(), links: new Map(), expanded: new Set() }
  setMode('explore')
  const seed = state.nodes.get(id)
  state.nodes = new Map(seed ? [[id, seed]] : [])
  state.links = []
  state.fitted = false
  await expandNode(id, { add: true })
  openDetail(id)
}

function exitExplore() {
  state.explore = null
  setMode('map')
  state.fitted = false
  refresh({ silent: true })
}

/** Fetch one hop around a node and grow it into the canvas. */
async function expandNode(id, { add = false } = {}) {
  if (!state.explore) return enterExplore(id)
  try {
    const data = await api(`api/traverse?start=${encodeURIComponent(id)}&depth=1&limit=30`)
    if (!data.start) return
    const before = new Set(state.explore.nodes.keys())
    if (add || !state.explore.nodes.has(data.start.id)) state.explore.nodes.set(data.start.id, graphNode(data.start))
    for (const node of data.nodes) if (!state.explore.nodes.has(node.id)) state.explore.nodes.set(node.id, graphNode(node))
    for (const edge of data.edges) {
      const key = `${edge.from}|${edge.to}|${edge.relation}`
      state.explore.links.set(key, { id: key, source: edge.from, target: edge.to, relation: edge.relation, weight: edge.weight })
    }
    state.explore.expanded.add(data.start.id)
    setGraph({ nodes: [...state.explore.nodes.values()], links: [...state.explore.links.values()], total: state.explore.nodes.size }, { origin: data.start.id })
    state.alpha = Math.max(state.alpha, 0.8)
    const grown = data.nodes.filter((node) => !before.has(node.id)).map((node) => node.id)
    grown.forEach((other, index) => spawnParticle(data.start.id, other, { delay: index * 40, rgb: '226, 232, 240', duration: 600 }))
    pulse([data.start.id])
    if (grown.length === 0 && !add) showToast('No further connections from here')
  } catch (error) {
    showToast(error.message, 'error')
  }
}

for (const button of $$('.modebar [data-mode]')) {
  button.addEventListener('click', () => {
    if (button.dataset.mode === state.mode) return
    if (button.dataset.mode === 'map') exitExplore()
    else {
      const start = state.selectedId ?? [...state.nodes.values()].filter((n) => n.type !== 'entity').sort((a, b) => b.strength - a.strength)[0]?.id
      if (start) enterExplore(start)
      else showToast('Teach a fact first, then explore from it', 'error')
    }
  })
}
for (const box of $$('.modebar input[type=checkbox]')) {
  box.addEventListener('change', () => {
    state[box.dataset.show] = box.checked
  })
}

/* --------------------------------------------- entities, feedback, review */

function renderEntityDetail(node) {
  const card = $('#detail')
  card.replaceChildren()
  const head = el('div', 'detail-head')
  head.append(el('h3', null, `entity · ${node.kind ?? 'name'}`))
  const close = el('button', 'icon-btn', '×')
  close.type = 'button'
  close.setAttribute('aria-label', 'Close entity details')
  close.addEventListener('click', () => {
    card.classList.add('hidden')
    state.selectedId = null
  })
  head.append(close)
  card.append(head)
  card.append(el('p', 'detail-q', node.question))
  card.append(el('p', 'detail-sub', `mentioned by ${node.mentions ?? 0} fact${node.mentions === 1 ? '' : 's'}`))
  const actions = el('div', 'detail-actions')
  const explore = el('button', 'btn subtle', state.mode === 'explore' ? 'Expand' : 'Explore from here')
  explore.type = 'button'
  explore.addEventListener('click', () => (state.mode === 'explore' ? expandNode(node.id) : enterExplore(node.id)))
  actions.append(explore)
  card.append(actions)
}

function feedbackRow(id, query = '') {
  const row = el('div', 'fb-row')
  row.append(el('span', 'fb-label', 'Was this right?'))
  for (const [verdict, label] of [['helpful', 'Helpful'], ['wrong', 'Wrong'], ['outdated', 'Outdated'], ['irrelevant', 'Not relevant']]) {
    const button = el('button', `fb ${verdict}`, label)
    button.type = 'button'
    button.addEventListener('click', async () => {
      for (const other of row.querySelectorAll('button')) other.disabled = true
      try {
        const result = await api('api/feedback', { method: 'POST', body: JSON.stringify({ id, verdict, query }) })
        showToast(result.proposal ? 'Thanks — queued for review' : verdict === 'irrelevant' ? 'Thanks — noted, the fact is unchanged' : verdict === 'helpful' ? (result.counted === false ? 'Thanks — noted' : 'Thanks — memory strengthened') : 'Thanks — memory weakened')
      } catch (error) {
        showToast(error.message, 'error')
        for (const other of row.querySelectorAll('button')) other.disabled = false
      }
    })
    row.append(button)
  }
  return row
}

function provenanceView(provenance) {
  const box = el('div', 'prov')
  box.append(el('b', null, 'Why this answer'))
  const parts = [`${provenance.match} · ${provenance.verified ? 'verified' : 'unverified'} · source ${provenance.source} · revision ${provenance.revisions}`]
  if (provenance.sharedEntities?.length) parts.push(`shares ${provenance.sharedEntities.join(', ')}`)
  const fb = provenance.feedback
  if (fb && fb.helpful + fb.wrong + fb.outdated + (fb.irrelevant ?? 0) > 0) {
    parts.push(`feedback ${fb.helpful} helpful, ${fb.wrong} wrong, ${fb.outdated} outdated${fb.irrelevant ? `, ${fb.irrelevant} not relevant` : ''}`)
  }
  box.append(el('span', null, parts.join(' · ')))
  if (provenance.path?.length > 1) {
    const path = el('span', 'prov-path')
    path.textContent = provenance.path.map((step) => step.relation ? `—${step.relation}→` : step.question).join(' ')
    box.append(path)
  }
  return box
}

const KIND_LABEL = {
  'llm-answer': 'LLM answer',
  correction: 'Correction',
  lookalike: 'Look-alike',
  contradiction: 'Contradiction',
  stale: 'Stale',
  outdated: 'Outdated',
  flagged: 'Flagged wrong',
  promote: 'Make it a rule',
  conflict: 'May be replaced',
}

const HINT_LABEL = { next: 'Next step', idea: 'Idea', tip: 'Tip' }
// What each kind can become: an idea is adopted or dropped, a next step or a tip is done.
const HINT_ACTIONS = { idea: [['adopted', 'Adopt'], ['dropped', 'Drop']], next: [['done', 'Done']], tip: [['done', 'No longer needed']] }

function renderHints(data) {
  const list = $('#hints')
  const hints = data?.hints ?? []
  $('#hints-hint').textContent = hints.length ? `${hints.length} open` : 'none'
  list.replaceChildren()
  if (!hints.length) {
    list.append(el('li', 'feed-empty', 'No open hints. Agents leave ideas, tips and the next step here.'))
    return
  }
  for (const hint of hints) {
    const item = el('li', 'review-item hint-item')
    item.append(el('span', `review-kind ${hint.kind}`, `${HINT_LABEL[hint.kind] ?? hint.kind} · ${hint.left}`))
    item.append(el('p', 'review-subject', hint.text))
    const actions = el('div', 'review-actions')
    for (const [status, label] of HINT_ACTIONS[hint.kind] ?? [['done', 'Done']]) {
      const button = el('button', 'btn subtle', label)
      button.type = 'button'
      button.addEventListener('click', async () => {
        for (const other of actions.querySelectorAll('button')) other.disabled = true
        try {
          await api('api/hints', { method: 'POST', body: JSON.stringify({ id: hint.id, status }) })
          showToast(label)
          renderHints(await api('api/hints'))
        } catch (error) {
          showToast(error.message, 'error')
          for (const other of actions.querySelectorAll('button')) other.disabled = false
        }
      })
      actions.append(button)
    }
    item.append(actions)
    list.append(item)
  }
}

const APPLY_LABEL = { stale: 'Move to history', flagged: 'Move to history', outdated: 'Confirm', lookalike: 'Same fact: merge', promote: 'Write the rule', conflict: 'Use the newer one' }
const DISCARD_LABEL = { stale: 'Keep', outdated: 'Restore', lookalike: 'Keep both', promote: 'Keep as memory', conflict: 'Keep both' }

function renderProposals(queue) {
  const list = $('#review')
  const pending = queue?.proposals ?? []
  $('#review-hint').textContent = pending.length ? `${queue.pending} pending` : 'clear'
  list.replaceChildren()
  if (!pending.length) {
    list.append(el('li', 'feed-empty', 'Nothing waiting for review.'))
    return
  }
  for (const proposal of pending.slice(0, 20)) {
    const item = el('li', 'review-item')
    item.append(el('span', `review-kind ${proposal.kind}`, KIND_LABEL[proposal.kind] ?? proposal.kind))
    item.append(el('p', 'review-subject', proposal.subject))
    item.append(el('p', 'review-reason', proposal.reason))
    const actions = el('div', 'review-actions')
    // Marked outdated or wrong: already out of recall, waiting to be confirmed or restored.
    const retiredAlready = proposal.kind === 'outdated' || (proposal.kind === 'flagged' && Boolean(proposal.payload?.historyId))
    const decide = async (action, keep) => {
      for (const button of actions.querySelectorAll('button')) button.disabled = true
      try {
        await api('api/review', { method: 'POST', body: JSON.stringify({ action, id: proposal.id, keep }) })
        showToast(action === 'apply' ? 'Applied' : 'Discarded')
        await refresh({ silent: true })
      } catch (error) {
        showToast(error.message, 'error')
        for (const button of actions.querySelectorAll('button')) button.disabled = false
      }
    }
    if (proposal.kind === 'contradiction') {
      for (const [id, answer] of [[proposal.payload.a, proposal.payload.answerA], [proposal.payload.b, proposal.payload.answerB]]) {
        const keep = el('button', 'btn subtle', `Keep: ${answer}`)
        keep.type = 'button'
        keep.addEventListener('click', () => decide('apply', id))
        actions.append(keep)
      }
    } else {
      const apply = el('button', 'btn subtle', retiredAlready ? 'Confirm' : proposal.kind === 'promote' && proposal.payload && !proposal.payload.file ? 'I added it' : (APPLY_LABEL[proposal.kind] ?? 'Apply'))
      apply.type = 'button'
      apply.addEventListener('click', () => decide('apply'))
      actions.append(apply)
    }
    const discard = el('button', 'btn ghost', retiredAlready ? 'Restore' : (DISCARD_LABEL[proposal.kind] ?? 'Discard'))
    discard.type = 'button'
    discard.addEventListener('click', () => decide('discard'))
    actions.append(discard)
    // An outdated or wrong fact is already out of the map; its review card says what it was.
    if (proposal.neuronId && !retiredAlready) {
      const look = el('button', 'btn ghost', 'Show')
      look.type = 'button'
      look.addEventListener('click', () => (state.nodes.has(proposal.neuronId) ? openDetail(proposal.neuronId) : enterExplore(proposal.neuronId)))
      actions.append(look)
    }
    item.append(actions)
    list.append(item)
  }
}

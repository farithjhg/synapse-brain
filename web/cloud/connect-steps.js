/* How to connect each AI app to a memory. Used by the landing and connect pages. */

const el = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

function copyRow(value, label = 'Copy') {
  const row = el('div', 'copy-row')
  const code = el('code', null, value)
  const button = el('button', null, label)
  button.type = 'button'
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(value)
      button.textContent = 'Copied'
    } catch {
      const range = document.createRange()
      range.selectNodeContents(code)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      button.textContent = 'Selected'
    }
    setTimeout(() => (button.textContent = label), 1600)
  })
  row.append(code, button)
  return row
}

export function renderConnect(container, { mcpUrl, mapUrl, name }) {
  container.replaceChildren()

  const secret = el('div', 'secret')
  secret.append(
    el('strong', null, 'This link is the key to your memory. '),
    document.createTextNode('Anyone who has it can read and change what it remembers, so don’t post it publicly. There is no password reset: save it somewhere safe, like a password manager.'),
  )
  container.append(secret)

  container.append(el('h2', null, name ? `Connect “${name}”` : 'Connect your AI apps'))
  container.append(el('p', 'hint-text', 'Your memory link for AI apps:'))
  container.append(copyRow(mcpUrl))

  const steps = el('ol', 'steps')
  const step = (title, text, extra) => {
    const item = el('li')
    item.append(el('h3', null, title), el('p', null, text))
    if (extra) item.append(extra)
    steps.append(item)
  }
  step('Claude (web, desktop, mobile)', 'Open Settings → Connectors, choose “Add custom connector”, name it Synapse and paste the link above. Then turn it on in a chat from the tools menu.')
  step('Claude Code', 'Run this once in a terminal:', copyRow(`claude mcp add --transport http synapse ${mcpUrl}`))
  step('Cursor', 'Add this to ~/.cursor/mcp.json (or Settings → MCP → Add server):', copyRow(JSON.stringify({ mcpServers: { synapse: { url: mcpUrl } } })))
  step('Any other app', 'Any app that supports remote MCP servers (“Streamable HTTP”) works: paste the same link.')
  container.append(steps)

  const tip = el('p', 'try')
  tip.textContent = 'Try it: tell your assistant “Remember that I prefer short answers and I work in TypeScript.” Then, in a new chat, ask “What do you know about how I like to work?” and watch it appear on your memory map.'
  container.append(tip)

  const actions = el('div', 'actions')
  const open = el('a', 'cta', 'Open my memory map')
  open.href = mapUrl
  actions.append(open)
  container.append(actions)
}

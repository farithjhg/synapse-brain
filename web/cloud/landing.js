import { renderConnect } from './connect-steps.js'

const form = document.getElementById('signup')
const input = document.getElementById('name')
const button = document.getElementById('create')
const msg = document.getElementById('msg')
const created = document.getElementById('created')

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const name = input.value.trim()
  if (!name) {
    msg.textContent = 'Give your memory a name.'
    msg.className = 'msg error'
    input.focus()
    return
  }
  button.disabled = true
  msg.className = 'msg'
  msg.textContent = 'Creating…'
  try {
    const response = await fetch('/api/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data.error || `Something went wrong (${response.status}).`)
    form.hidden = true
    created.hidden = false
    document.querySelector('.hero')?.classList.add('created')
    renderConnect(created, data)
    created.querySelector('h2')?.focus?.()
  } catch (error) {
    msg.textContent = error.message
    msg.className = 'msg error'
  } finally {
    button.disabled = false
  }
})

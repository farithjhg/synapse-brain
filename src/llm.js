/**
 * Anthropic Messages API used as the "unknown fact" fallback.
 * Compatible with claude-haiku-3-5 and any other Anthropic model.
 * The interface is identical to the previous OpenAI-compatible module so
 * nothing else in the codebase needs to change.
 */

const DEFAULT_BASE_URL = 'https://api.anthropic.com/v1'

/** The Messages endpoint: `<baseURL>/messages`, so tests and proxies can point elsewhere. */
export function messagesUrl(llm) {
  const base = String(llm?.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, '')
  return base.endsWith('/messages') ? base : `${base}/messages`
}
const ANTHROPIC_VERSION = '2023-06-01'

function trim(text, max = 400) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

export function llmStatus(config, apiKey) {
  return {
    configured: Boolean(config.llm.enabled && apiKey),
    enabled: Boolean(config.llm.enabled),
    hasKey: Boolean(apiKey),
    model: config.llm.model,
    baseURL: messagesUrl(config.llm),
    keySource: apiKey ? (config.llm.apiKey ? 'config' : config.llm.apiKeyEnv || 'ANTHROPIC_API_KEY') : null,
  }
}

/**
 * Ask the fallback model via the Anthropic Messages API.
 * Never throws: returns `{ ok: true, answer }` or `{ ok: false, error }`.
 */
export async function askLLM({ question, apiKey, config, context = [] }) {
  const llm = config.llm
  if (!apiKey) return { ok: false, error: 'no API key configured' }

  const timeoutMs = Math.max(1000, Number(llm.timeoutMs ?? 30000))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  // Build the user message, optionally prepending nearby memory context.
  let userContent = String(question)
  if (context.length > 0) {
    const hints = context
      .map((entry) => `- ${entry.question}: ${trim(entry.answer, 500)}`)
      .join('\n')
    userContent =
      `Related facts already in memory (may be incomplete or outdated):\n${hints}\n\nQuestion: ${userContent}`
  }

  const body = {
    model: llm.model,
    max_tokens: Number(llm.maxTokens ?? 700),
    system: llm.systemPrompt,
    messages: [{ role: 'user', content: userContent }],
  }

  // temperature is not supported on thinking models; only add when set
  if (llm.temperature != null) {
    body.temperature = Number(llm.temperature)
  }

  try {
    const response = await fetch(messagesUrl(llm), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return {
        ok: false,
        error: `LLM HTTP ${response.status}${text ? `: ${trim(text, 300)}` : ''}`,
      }
    }

    const payload = await response.json()
    // Anthropic returns content as an array of blocks; grab the first text block.
    const answer = payload?.content?.find((block) => block.type === 'text')?.text
    if (!answer || !String(answer).trim()) {
      return { ok: false, error: 'LLM returned an empty answer' }
    }
    return {
      ok: true,
      answer: String(answer).trim(),
      model: payload?.model ?? llm.model,
      usage: payload?.usage ?? null,
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { ok: false, error: `LLM request timed out after ${timeoutMs}ms` }
    }
    return { ok: false, error: `LLM request failed: ${error?.message ?? String(error)}` }
  } finally {
    clearTimeout(timer)
  }
}

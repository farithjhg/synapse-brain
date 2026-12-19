import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Claude Code hooks that don't depend on the agent remembering to use memory.
 *
 * - `synapse hook prompt` (UserPromptSubmit): recalls with the user's message
 *   and prints what memory has for it: the fact that answers it, the next
 *   step the last session left (on a session's first message) and the hints
 *   that fit. Claude Code adds that output to the context, so the agent gets
 *   it whether or not it calls recall.
 * - `synapse hook stop` (Stop): when the session changed files (with an
 *   editing tool, or a shell command that writes, see shellChangesFiles) and left no
 *   hint since, it holds the stop once and asks the agent to leave a next
 *   step. At most once per `stopEveryMinutes` per session, never twice in a
 *   row (Claude Code's stop_hook_active), so it can't loop.
 *
 * Both fail silently: a hook that breaks must never block the user.
 */

const SHORT_PROMPT_WORDS = 4
const STOP_EVERY_MINUTES = 30
// Tools that change the project: work worth a breadcrumb.
const WORK_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch'])

// Shell commands that change files. A heuristic: a false match costs one
// extra ask (at most every 30 minutes); a miss lets a session stop with no
// next step. Reads, listings, tests and builds don't count.
const SHELL_WRITES = [
  /\b(?:sed|perl|ruby)\s+(?:-\S+\s+)*-[a-zA-Z]*i/, // in-place edits (-i, -i.bak, -pi)
  /(?:^|[;&|(]|\s)(?:tee|touch|mkdir|rm|rmdir|mv|cp|ln|truncate|patch|apply_patch|dd)\s/,
  /\bgit\s+(?:commit|apply|am|mv|rm|restore|merge|rebase|cherry-pick|revert|stash\s+(?:pop|apply)|checkout\s+(?:\S+\s+)?--\s)/,
  /\b(?:npm|pnpm|yarn)\s+(?:install|i|add|remove|uninstall|version)\b/,
  // A redirect into a file: > or >>, not a fd duplication (2>&1), not /dev/null, not => or ->.
  /(?:^|[^\d=>&-])>>?\s*(?!&|\/dev\/null)[\w./~"'$-]/,
]

/** Whether a shell command changes files, as far as its text shows. */
export function shellChangesFiles(command) {
  const text = String(command ?? '')
  return SHELL_WRITES.some((pattern) => pattern.test(text))
}

const words = (text) => String(text ?? '').trim().split(/\s+/).filter(Boolean).length

/** Read the hook's JSON input; {} when there is none or it isn't JSON. */
export function parseInput(text) {
  try {
    const value = JSON.parse(String(text ?? ''))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/** A per-session marker file, so a hook knows what it did earlier in the session. Old ones are pruned. */
function sessionState(dir, sessionId, kind) {
  const safe = String(sessionId ?? '').replace(/[^\w.-]/g, '').slice(0, 80)
  if (!safe) return null
  mkdirSync(dir, { recursive: true })
  const weekAgo = Date.now() - 7 * 86_400_000
  try {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      if (statSync(file).mtimeMs < weekAgo) rmSync(file, { force: true })
    }
  } catch {}
  return join(dir, `${kind}-${safe}`)
}

/** What the prompt hook prints for a recall result; '' when memory has nothing for this message. */
export function formatPromptContext(result, { tool = (verb) => `mcp__synapse__${verb}` } = {}) {
  const lines = []
  if (result?.source === 'memory' && result.neuron) {
    lines.push(`- Fact ${result.neuron.id} (taught ${result.taught}): ${result.neuron.question} → ${result.answer}`)
  }
  const label = { next: 'Next step the last session left', idea: 'Idea, not decided', tip: 'Tip' }
  for (const hint of result?.hints ?? []) lines.push(`- ${label[hint.kind] ?? hint.kind} (${hint.id}, ${hint.left}): ${hint.text}`)
  if (!lines.length) return ''
  const after = []
  if (result?.source === 'memory') after.push(`call ${tool('feedback')} on a fact you use`)
  if (result?.hints?.length) after.push(`start from the next step, mention ideas to the user rather than acting on them, and call ${tool('hint')} resolve when one is done, adopted or dropped`)
  return [`Synapse memory has this for the message (hints are suggestions, not facts):`, ...lines, after.length ? `Then ${after.join('; ')}.` : ''].filter(Boolean).join('\n')
}

/**
 * UserPromptSubmit: recall with the message and print what memory has for it.
 * `openBrain(cwd)` returns a Brain for the project of that folder.
 */
export async function promptHook(input, { openBrain, stateDir, client = 'claude-code hook' }) {
  const prompt = String(input.prompt ?? '')
  const state = sessionState(stateDir, input.session_id, 'prompt')
  const first = state ? !existsSync(state) : false
  if (state && first) writeFileSync(state, String(Date.now()))
  // "ok", "thanks", "go on": nothing to recall, unless it opens the session.
  if (words(prompt) < SHORT_PROMPT_WORDS && !first) return ''
  const brain = openBrain(input.cwd || process.cwd())
  try {
    const result = await brain.recall(prompt.slice(0, 2000) || 'What was I working on?', { client, learn: false, trail: first })
    return formatPromptContext(result)
  } finally {
    brain.close()
  }
}

/** The tool calls of a Claude Code transcript (JSONL), in order. */
export function transcriptToolCalls(text) {
  const calls = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.includes('"tool_use"')) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const content = entry?.message?.content
    if (entry?.type !== 'assistant' || !Array.isArray(content)) continue
    for (const part of content) if (part?.type === 'tool_use') calls.push({ name: String(part.name ?? ''), input: part.input ?? {} })
  }
  return calls
}

const isHintCall = (call) => /__hint$/.test(call.name) && (call.input.action ?? 'add') === 'add'
const isWork = (call) => WORK_TOOLS.has(call.name) || (call.name === 'Bash' && shellChangesFiles(call.input.command))

/**
 * Stop: hold the stop once when the session changed files and left no hint
 * since. Returns the hook's JSON reply, or null to let it stop.
 */
export function stopHook(input, { stateDir, readTranscript = (path) => readFileSync(path, 'utf8'), now = Date.now(), everyMinutes = STOP_EVERY_MINUTES, tool = (verb) => `mcp__synapse__${verb}` }) {
  if (input.stop_hook_active) return null
  if (!input.transcript_path) return null
  let calls
  try {
    calls = transcriptToolCalls(readTranscript(input.transcript_path))
  } catch {
    return null
  }
  const lastHint = calls.findLastIndex(isHintCall)
  if (!calls.slice(lastHint + 1).some(isWork)) return null
  const state = sessionState(stateDir, input.session_id, 'stop')
  if (state && existsSync(state) && now - Number(readFileSync(state, 'utf8')) < everyMinutes * 60_000) return null
  if (state) writeFileSync(state, String(now))
  return {
    decision: 'block',
    reason: `Synapse: this session changed files and left no hint since. Before you stop, call ${tool('hint')} with kind next: what was done and what comes next, in the user's language, so the next session starts there. If you learned something that will save the next agent time, also leave a tip. If nothing comes next, or the ${tool('hint')} tool is missing, just stop.`,
  }
}

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
 * - `synapse hook stop` (Stop): when the session changed files and left no
 *   next step since, it holds the stop once and asks the agent to leave a next
 *   step. "Changed files" is seen two ways: in the repository itself (the
 *   prompt hook keeps a fingerprint of the working tree at the start of each
 *   turn, and the stop hook compares it), so any writer counts, a Python or
 *   Node script included; and, outside git, from the transcript (editing
 *   tools, and shell commands that write, see shellChangesFiles). At most once per `stopEveryMinutes` per session, never twice in a
 *   row (Claude Code's stop_hook_active), so it can't loop. When the session
 *   was shown an open next step, the ask names it: a new one would close it,
 *   so it is to be left alone while it still says what is left.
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
  // A script that writes: python -c, node -e, a heredoc to an interpreter.
  /\b(?:python3?|node|deno|bun|ruby|php)\b[\s\S]*?(?:\.write_text|\.write_bytes|\bopen\([^)]*,\s*(?:mode\s*=\s*)?['"](?:w|a|x|r\+)|\.open\(\s*['"](?:w|a|x)|shutil\.(?:copy|move|rmtree)|\bos\.(?:remove|unlink|rename|replace|makedirs|mkdir|rmdir)\b|\.(?:unlink|mkdir|rename|touch)\(|\b(?:writeFile|appendFile|mkdir|rm|unlink|rename|copyFile|cp)(?:Sync)?\(|createWriteStream|File\.write)/,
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

/** A session's id as memory keeps it: enough to tell sessions apart, not the id itself. */
const sessionHash = (sessionId) => (sessionId ? createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16) : '')

/** What the prompt hook prints for a recall result; '' when memory has nothing for this message. */
export function formatPromptContext(result, { tool = (verb) => `mcp__synapse__${verb}` } = {}) {
  const lines = []
  if (result?.source === 'memory' && result.neuron) {
    lines.push(`- Fact ${result.neuron.id} (taught ${result.taught}): ${result.neuron.question} → ${result.answer}`)
  }
  const label = { next: 'Next step the last session left', idea: 'Idea, not decided', tip: 'Tip' }
  for (const hint of result?.hints ?? []) lines.push(`- ${label[hint.kind] ?? hint.kind} (${hint.id}, ${hint.left}${hint.branch ? `, on branch ${hint.branch}` : ''}): ${hint.text}`)
  if (!lines.length) return ''
  const after = []
  if (result?.source === 'memory') after.push(`if a fact turns out wrong or outdated, call ${tool('feedback')} with that verdict`)
  if (result?.hints?.length) after.push(`start from the next step, mention ideas to the user rather than acting on them, and call ${tool('hint')} resolve when one is done, adopted or dropped`)
  return [`Synapse memory has this for the message (hints are suggestions, not facts):`, ...lines, after.length ? `Then ${after.join('; ')}.` : ''].filter(Boolean).join('\n')
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 3000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })

/**
 * A snapshot of a git working tree: HEAD, and every changed or untracked
 * file with its size and modification time. Any write to a tracked or new
 * file shows in it, whoever made it; ignored files (builds, caches) don't.
 * null outside git or when git is slow or missing.
 */
export function workspaceSnapshot(cwd, { run = git, maxFiles = 5000 } = {}) {
  try {
    const root = run(cwd, ['rev-parse', '--show-toplevel']).trim()
    let head = 'none'
    try {
      head = run(root, ['rev-parse', 'HEAD']).trim()
    } catch {}
    const files = {}
    const status = run(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const entries = status.split('\0').filter(Boolean)
    for (let index = 0; index < entries.length && Object.keys(files).length < maxFiles; index += 1) {
      const entry = entries[index]
      const path = entry.slice(3)
      // A rename or copy is followed by its source path, as an entry of its own.
      if (entry[0] === 'R' || entry[0] === 'C') index += 1
      try {
        const info = statSync(join(root, path))
        files[path] = `${entry.slice(0, 2)}:${info.size}:${info.mtimeMs}`
      } catch {
        files[path] = `${entry.slice(0, 2)}:gone`
      }
    }
    return { head, files }
  } catch {
    return null
  }
}

/** A fingerprint of the working tree (see workspaceSnapshot), or null. */
export function workspaceFingerprint(cwd, options) {
  const snap = workspaceSnapshot(cwd, options)
  return snap && createHash('sha1').update(JSON.stringify(snap)).digest('hex')
}

/** What changed between two snapshots: file paths, and "a new commit" when HEAD moved. */
export function changedSince(before, after) {
  if (!before || !after) return []
  const changed = Object.keys({ ...before.files, ...after.files }).filter((path) => before.files[path] !== after.files[path])
  return before.head !== after.head ? ['a new commit', ...changed] : changed
}

/**
 * UserPromptSubmit: recall with the message and print what memory has for it.
 * `openBrain(cwd)` returns a Brain for the project of that folder. It also
 * keeps the working tree's fingerprint at the start of the turn, for the
 * stop hook.
 */
export async function promptHook(input, { openBrain, stateDir, client = 'claude-code hook', snapshot = workspaceSnapshot }) {
  const prompt = String(input.prompt ?? '')
  const turn = sessionState(stateDir, input.session_id, 'turn')
  if (turn) {
    const snap = snapshot(input.cwd || process.cwd())
    if (snap) writeFileSync(turn, JSON.stringify(snap))
    else rmSync(turn, { force: true })
  }
  const state = sessionState(stateDir, input.session_id, 'prompt')
  const first = state ? !existsSync(state) : false
  if (state && first) writeFileSync(state, String(Date.now()))
  // "ok", "thanks", "go on": nothing to recall, unless it opens the session.
  if (words(prompt) < SHORT_PROMPT_WORDS && !first) return ''
  const brain = openBrain(input.cwd || process.cwd())
  try {
    const result = await brain.recall(prompt.slice(0, 2000) || 'What was I working on?', { client, learn: false, trail: first, session: sessionHash(input.session_id) })
    // What the stop hook needs to know: the open next step this session was
    // given. One from another branch isn't closed by a new one, so it isn't kept.
    const next = result?.hints?.find((hint) => hint.kind === 'next' && !hint.branch)
    const shown = next && sessionState(stateDir, input.session_id, 'next')
    if (shown) writeFileSync(shown, JSON.stringify({ id: next.id, text: next.text }))
    return formatPromptContext(result)
  } finally {
    brain.close()
  }
}

/** A user's message in a transcript: text, not a tool result coming back. */
function isUserPrompt(entry) {
  if (entry?.type !== 'user' || entry.isMeta) return false
  const content = entry.message?.content
  if (typeof content === 'string') return true
  return Array.isArray(content) && content.length > 0 && !content.some((part) => part?.type === 'tool_result')
}

/**
 * The tool calls of a Claude Code transcript (JSONL), in order. With
 * `prompts`, each user message is marked too, as { prompt: true }.
 */
export function transcriptToolCalls(text, { prompts = false } = {}) {
  const calls = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.includes('"tool_use"') && !(prompts && line.includes('"user"'))) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (prompts && isUserPrompt(entry)) {
      calls.push({ prompt: true })
      continue
    }
    const content = entry?.message?.content
    if (entry?.type !== 'assistant' || !Array.isArray(content)) continue
    for (const part of content) if (part?.type === 'tool_use') calls.push({ name: String(part.name ?? ''), input: part.input ?? {} })
  }
  return calls
}

/**
 * Whether the session has Synapse's hint tool, as the transcript tells:
 * Claude Code records the tools it defers (deferred_tools_delta: added and
 * removed names, and MCP servers that failed to start). true or false when it
 * says, null when the transcript records no tool list (then the hook asks, as
 * before). Holding the stop of a session that can't leave a hint only costs a
 * turn and a note to the user.
 */
export function transcriptHasHintTool(text) {
  const isHint = (name) => /^mcp__.+__hint$/.test(String(name ?? ''))
  let known = false
  let tool = false
  let used = false
  for (const line of String(text ?? '').split('\n')) {
    if (!line.includes('deferred_tools_delta') && !line.includes('__hint')) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const delta = entry?.attachment
    if (delta?.type === 'deferred_tools_delta') {
      known = true
      if ([...(delta.addedNames ?? []), ...(delta.readdedNames ?? [])].some(isHint)) tool = true
      if ((delta.removedNames ?? []).some(isHint)) tool = false
      continue
    }
    const content = entry?.message?.content
    if (entry?.type === 'assistant' && Array.isArray(content) && content.some((part) => part?.type === 'tool_use' && isHint(part.name))) used = true
  }
  if (tool || used) return true
  return known ? false : null
}

// Only a next step tells the next session where to start: a tip or an idea left
// after the work doesn't.
const isNextCall = (call) => !call.prompt && /__hint$/.test(call.name) && (call.input.action ?? 'add') === 'add' && call.input.kind === 'next'

/** The next step this session was shown, unless it has resolved or replaced it since. */
function openNextStep(stateDir, sessionId, calls) {
  const file = sessionState(stateDir, sessionId, 'next')
  if (!file || !existsSync(file)) return null
  try {
    const next = JSON.parse(readFileSync(file, 'utf8'))
    const closed = calls.some((call) => isNextCall(call) || (!call.prompt && /__hint$/.test(call.name) && call.input.action === 'resolve' && call.input.id === next.id))
    return next.id && !closed ? next : null
  } catch {
    return null
  }
}

const isWork = (call) => !call.prompt && (WORK_TOOLS.has(call.name) || (call.name === 'Bash' && shellChangesFiles(call.input.command)))

/**
 * Stop: hold the stop once when the session changed files and left no next
 * step since. Returns the hook's JSON reply, or null to let it stop.
 */
export function stopHook(input, { stateDir, readTranscript = (path) => readFileSync(path, 'utf8'), now = Date.now(), everyMinutes = STOP_EVERY_MINUTES, tool = (verb) => `mcp__synapse__${verb}`, snapshot = workspaceSnapshot }) {
  if (input.stop_hook_active) return null
  if (!input.transcript_path) return null
  let calls
  try {
    const text = readTranscript(input.transcript_path)
    if (transcriptHasHintTool(text) === false) return null
    calls = transcriptToolCalls(text, { prompts: true })
  } catch {
    return null
  }
  const lastHint = calls.findLastIndex(isNextCall)
  // Seen in the transcript: an editing tool or a writing command since the last next step.
  const changed = calls.slice(lastHint + 1).some(isWork)
  // Seen on disk: the working tree changed during this turn, and the turn left no next step.
  let onDisk = []
  if (!changed) {
    const turn = sessionState(stateDir, input.session_id, 'turn')
    const turnStart = calls.findLastIndex((call) => call.prompt)
    if (turn && existsSync(turn) && lastHint < turnStart) {
      let before = null
      try {
        before = JSON.parse(readFileSync(turn, 'utf8'))
      } catch {}
      onDisk = changedSince(before, snapshot(input.cwd || process.cwd()))
    }
  }
  if (!changed && !onDisk.length) return null
  const state = sessionState(stateDir, input.session_id, 'stop')
  if (state && existsSync(state) && now - Number(readFileSync(state, 'utf8')) < everyMinutes * 60_000) return null
  if (state) writeFileSync(state, String(now))
  const open = openNextStep(stateDir, input.session_id, calls)
  const text = String(open?.text ?? '')
  const standing = open ? ` A next step is already open (${open.id}): "${text.length > 300 ? `${text.slice(0, 300)}…` : text}". A new one closes it. If this session did none of it and it still says what is left, leave it as it is, even if this session did something else: don't write it again to add that. Replace it only when the work left has changed.` : ''
  return {
    decision: 'block',
    reason: `Synapse: this session changed files${onDisk.length ? ` (on disk this turn: ${onDisk.slice(0, 5).join(', ')}${onDisk.length > 5 ? `, and ${onDisk.length - 5} more` : ''})` : ''} and left no next step since. Before you stop, look at what is left in the project, beyond what the user asked for this time (the rest of a list or plan, a part not finished or not tested). If anything is, call ${tool('hint')} with kind next: what was done and what comes next, in the user's language, so the next session starts there. If nothing is, leave no next step: a change that isn't committed yet is not one by itself.${standing} If you learned something that will save the next agent time, leave a tip. With nothing to leave, or if the ${tool('hint')} tool is missing, just stop, without a word about it to the user.`,
  }
}

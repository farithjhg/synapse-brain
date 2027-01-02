import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { version: PKG_VERSION } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
)

/**
 * Minimal, dependency-free MCP server over stdio (newline-delimited JSON-RPC
 * 2.0). It serves the 2025 protocol revisions that current MCP clients offer;
 * a `server/discover` probe (2026 negotiation) is answered with Method not
 * found, which clients treat as the legacy handshake.
 */

const SERVER_INFO = { name: 'synapse-brain', version: PKG_VERSION }
const SUPPORTED_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
const LATEST = '2025-11-25'

const INSTRUCTIONS = `Synapse is the user's long-term memory, shared across their AI apps and sessions. The user can see and edit everything in it, so keep it accurate and useful.

When to recall:
- At the start of a task, and whenever the user refers to something they may have told you before (their preferences, projects, people, decisions, conventions), call recall with a self-contained question (resolve "it", "that project", etc.). One question per call: a fact answers one question, so when the user asks several things, recall each on its own; a combined question matches no single fact.
- source "memory" means a stored fact clearly matched: use it. "uncertain" means no fact clearly answers: the closest matches come with their answers; use one only if it really answers the question, otherwise ask.  Anything else means memory does not know: do not guess from it.

What to remember (call remember with a self-contained question and a complete answer):
- Durable facts: the user's preferences and how they like to work, project conventions and setup, decisions and their reasons, people and roles, recurring problems and their fixes.
- One fact per remember. When you learn several things at once, store each with its own question, and keep a status that will change (what is in progress or not done yet) apart from what lasts (setup, decisions, conventions). A fact that bundles them answers only questions about its main subject, and replacing the status later would retire the rest with it.
- When the user corrects something, remember the corrected answer with the same question; it replaces the old one, which stays as history.
- When a new fact supersedes an older one with a different question (a new deploy process, a changed owner), pass replaces with the old fact's id: the old one leaves recall and stays readable as history, and the new one also answers the old question. If remember says the new fact may replace another (mayReplace), and it does, remember it again with replaces set to that id; if both hold, leave them.
- Do not store: secrets (passwords, keys, tokens, card numbers; they are refused), one-off task details, chit-chat, or things you merely guessed.

Memory is kept per project. Facts about a project (its conventions, setup, decisions, fixes) belong to that project and answer only there; facts about the user (preferences, how they want you to work, people, general rules) are global and answer everywhere. remember picks one for you; pass scope to choose, and pass scope "global" for a fact about the user or how they want you to work. The project is the git repository Synapse was started in; if you work in another one, pass project with its folder path.

A recalled answer says how long ago it was taught. If it is old and about something that changes (versions, owners, processes, prices), check with the user before relying on it.

Hints (ideas, tips, next steps) sit next to the facts, for the agents that come later. They never answer recall; recall carries the open ones that fit the question in hints, and the first recall of a session also carries where the last one stopped. Leave them with hint add, written in the user's language:
- idea: a possible use case or improvement worth the user's decision: one the user brings up (even if a similar one is noted), or, for a new project once the basic flow works, a few you see.
- tip: practical advice that will save the next agent time.
- next: what was done and what comes next, when the user says so or you stop with work unfinished. A new next closes the one before on the same git branch.
Mention ideas to the user rather than acting on them. When a hint is adopted, dropped or done, call hint resolve; an adopted idea that became a decision is also worth remembering as a fact.

When a recalled fact turns out wrong or outdated, call feedback with its id and that verdict: it takes the fact out of recall at once. helpful (it was right and you used it) and irrelevant (this task did not need it) are optional: recall already strengthens the facts it returns, so skip them when they would cost an extra step. Use search or traverse to browse, forget to delete a fact the user wants gone, and review for changes waiting for the user's decision.`

const READ_ONLY_NOTE = `

This memory is read-only here: recall, search, traverse, stats and review (list) work; remember, feedback, forget, relate, dream and review's apply and discard are not available. Use what it holds, and tell the user about anything worth remembering instead of storing it.`

// Tools that store or change memory: hidden and refused when read-only.
const WRITE_TOOLS = new Set(['remember', 'feedback', 'forget', 'relate', 'dream'])

// The same data goes in both fields: some clients hand the model only the
// text block, others only structuredContent. structuredContent must be a JSON
// object, so anything else is wrapped as { result }.
const textResult = (value) => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  structuredContent: value !== null && typeof value === 'object' && !Array.isArray(value) ? value : { result: value ?? null },
  isError: false,
})

const errorResult = (message) => ({
  content: [{ type: 'text', text: `Synapse error: ${message}` }],
  isError: true,
})

const TOOLS = [
  {
    name: 'recall',
    title: 'Recall a fact',
    description:
      'Ask the user\'s memory a question. Returns a stored answer only when one fact clearly matches (source "memory"), with how long ago it was taught and any earlier answers; says "uncertain" when several facts are close; otherwise reports that memory does not know. Call it before answering anything the user may have told you before. One question per call: ask about several things in separate calls.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'One self-contained question or statement to recall: one thing, not several joined with "and".' },
        project: { type: 'string', description: 'Optional: the project to use, as the absolute path of its folder or its git remote URL; "global" for none. Defaults to the git repository Synapse was started in.' },
        topK: { type: 'number', description: 'Maximum related facts to return (default 5).' },
        minScore: {
          type: 'number',
          description: 'Optional stricter similarity needed to answer from memory, 0..1. It can only raise the configured bar; a lower value is ignored.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'remember',
    title: 'Teach a fact',
    description:
      'Store one durable fact as a self-contained question and its complete answer, e.g. question "Which package manager does the user prefer?", answer "pnpm, never npm or yarn." Several facts go in separate calls: bundled in one answer, they are found only by questions about its main subject. The same question again updates the fact instead of duplicating it, keeping the old answer as history. To supersede a different fact, pass replaces. Secrets (passwords, keys, tokens, card numbers) are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Canonical, self-contained question or fact statement.' },
        answer: { type: 'string', description: 'The complete answer to remember.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional regions/topics, e.g. ["work", "kubernetes"].',
        },
        importance: { type: 'number', description: '0..1, higher resists decay (default 0.5).' },
        source: { type: 'string', description: 'Provenance label (default "agent").' },
        confidence: { type: 'number', description: '0..1 confidence in the answer.' },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: 'Alternative phrasings of the question, e.g. an acronym and its expansion.',
        },
        scope: {
          type: 'string',
          enum: ['project', 'global'],
          description: 'project: holds only in the current project (its conventions, setup, decisions, fixes); refused when no project is known, so pass project then. global: holds everywhere (the user\'s preferences, how they want you to work, people, general rules). Default: global for facts about the user (or tagged preferences), otherwise the current project.',
        },
        project: { type: 'string', description: 'Optional: the project to use, as the absolute path of its folder or its git remote URL; "global" for none. Defaults to the git repository Synapse was started in.' },
        replaces: {
          type: 'string',
          description: 'Fact id (n_...) or exact question this fact supersedes. The old fact leaves recall and stays readable as history.',
        },
      },
      required: ['question', 'answer'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'search',
    title: 'Search memory',
    description:
      'Browse stored facts by similarity and tags. Returns ranked matches with short answer previews, plus entities (people, products, acronyms) whose names match the query; pass an entity name to traverse to see every fact about it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search for.' },
        limit: { type: 'number', description: 'Maximum matches (default 10).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Only facts with at least one of these tags.' },
        history: { type: 'boolean', description: 'Also search retired facts and earlier answers (default false).' },
        project: { type: 'string', description: 'Optional: the project to use, as the absolute path of its folder or its git remote URL; "global" for none. Defaults to the git repository Synapse was started in.' },
        allProjects: { type: 'boolean', description: 'Search every project, not only the current one and global facts (default false).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'relate',
    title: 'Connect two facts',
    description: 'Create or strengthen a synapse between two stored facts, given their ids or exact questions.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Neuron id (n_...) or exact question.' },
        to: { type: 'string', description: 'Neuron id (n_...) or exact question.' },
        relation: { type: 'string', description: 'Label such as "causes", "part-of", "associates".' },
        weight: { type: 'number', description: '0..1 initial synaptic weight (default 0.6).' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'stats',
    title: 'Memory health',
    description: 'Return counts, strongest facts, activity, tags/regions, LLM fallback status and the dashboard URL.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'dream',
    title: 'Consolidate memory',
    description:
      'Run consolidation: decay unused strength, prune weak stale neurons and synapses, and grow new associative synapses between similar facts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'traverse',
    title: 'Traverse the context graph',
    description:
      'Multi-hop walk from a fact, an entity (a name, product or acronym that facts mention) or a question. Returns the connected facts and entities with the relation on each edge, so you can answer questions that chain several facts.',
    inputSchema: {
      type: 'object',
      properties: {
        start: { type: 'string', description: 'Fact id (n_...), entity id (e_...), entity name, or a question.' },
        depth: { type: 'number', description: 'Hops to follow, 0..4 (default 2).' },
        limit: { type: 'number', description: 'Maximum nodes to return (default 40).' },
        relations: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only follow these relations, e.g. ["mentions", "associates", "shares-entity"].',
        },
      },
      required: ['start'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'review',
    title: 'Review held changes',
    description:
      'The curation queue. list shows changes the policy held for review (LLM answers, corrections, look-alike facts, contradictions, newer facts that may replace older ones, stale, outdated or flagged facts, and facts that kept helping, offered as standing rules for CLAUDE.md or AGENTS.md); apply or discard decides one. Applying a contradiction needs keep set to the fact id that is right. Discarding an outdated or wrong fact restores it.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'apply', 'discard'], description: 'Default list.' },
        id: { type: 'string', description: 'Proposal id (p_...) for apply or discard.' },
        keep: { type: 'string', description: 'For a contradiction: the fact id to keep.' },
        status: { type: 'string', enum: ['pending', 'applied', 'discarded', 'all'], description: 'For list (default pending).' },
        limit: { type: 'number', description: 'For list (default 50).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'feedback',
    title: 'Rate a recalled fact',
    description:
      'Tell the memory when a recalled fact was wrong or outdated; helpful and irrelevant are optional. helpful strengthens it, once per use: not right after the fact was taught, and once per fact per hour (otherwise the result says it was not counted); wrong and outdated take it out of recall at once and keep it as history (a person can restore it from review); irrelevant says the fact was not what this task needed, and changes nothing about it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Fact id (n_...) from recall.' },
        verdict: { type: 'string', enum: ['helpful', 'wrong', 'outdated', 'irrelevant'] },
        note: { type: 'string', description: 'Optional: what was wrong, or the right answer.' },
        query: { type: 'string', description: 'Optional: the question it was recalled for.' },
      },
      required: ['id', 'verdict'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'hint',
    title: 'Leave or resolve a hint',
    description: 'Ideas, tips and next steps for later agents, kept apart from facts. add: kind idea (a possible use case or improvement), tip (practical advice) or next (where work stopped; replaces the open one on this branch). list: open hints of this project. resolve: say a hint was adopted, dropped or done.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'resolve'], description: 'Default add.' },
        kind: { type: 'string', enum: ['idea', 'tip', 'next'], description: 'add: the kind of hint. list: only this kind.' },
        text: { type: 'string', description: 'add: the hint, self-contained, e.g. "Use case: dub the user\'s courses into English with their own cloned voice."' },
        about: { type: 'string', description: 'add, optional: the fact id (n_...) the hint is about; it then travels with that fact.' },
        id: { type: 'string', description: 'resolve: the hint id (t_...).' },
        status: { type: 'string', enum: ['open', 'adopted', 'dropped', 'done', 'replaced', 'all'], description: 'resolve: what became of it (open, adopted, dropped or done). list: which to show (default open; replaced: next steps closed by a later one).' },
        note: { type: 'string', description: 'resolve, optional: why.' },
        scope: { type: 'string', enum: ['project', 'global'], description: 'project: the hint holds only in the current project; add refuses it when no project is known, so pass project then. global: it holds everywhere. Default: the current project, or global when none is known.' },
        project: { type: 'string', description: 'Optional: the project folder or git remote; defaults to the repository Synapse was started in.' },
        limit: { type: 'number', description: 'list: how many (default 20).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'forget',
    title: 'Forget a fact',
    description: 'Permanently delete a fact with its synapses and history, or one history entry (h_...).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Fact id (n_...) or history entry id (h_...).' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
]

/** The tools an agent sees: without the ones that write when memory is read-only. */
function toolsFor(readOnly) {
  if (!readOnly) return TOOLS
  return TOOLS.filter((tool) => !WRITE_TOOLS.has(tool.name)).map((tool) =>
    tool.name === 'review'
      ? {
          ...tool,
          description: 'The curation queue, read-only here: list shows changes waiting for the user\'s decision. Applying or discarding is not available.',
          inputSchema: {
            ...tool.inputSchema,
            properties: Object.fromEntries(Object.entries(tool.inputSchema.properties).filter(([key]) => !['id', 'keep'].includes(key)).map(([key, value]) => [key, key === 'action' ? { ...value, enum: ['list'] } : value])),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        }
      : tool,
  )
}

async function callTool(name, args, brain, readOnly = false, client = '', trail = false, session = '') {
  const partly = (name === 'review' && (args.action ?? 'list') !== 'list') || (name === 'hint' && (args.action ?? 'add') !== 'list')
  if (readOnly && (WRITE_TOOLS.has(name) || partly)) {
    throw new Error(`memory is read-only here, so ${partly ? `${name} ${args.action ?? 'add'}` : name} is not available. Tell the user instead.`)
  }
  switch (name) {
    case 'recall':
      return brain.recall(args.query, { topK: args.topK, minScore: args.minScore, raiseOnly: true, project: args.project, client, trail, session, ...(readOnly ? { learn: false } : {}) })
    case 'remember':
      return brain.remember(args)
    case 'search':
      return brain.search(args.query, { limit: args.limit, tags: args.tags, history: args.history === true, project: args.project, allProjects: args.allProjects === true })
    case 'relate':
      return brain.relate(args)
    case 'stats':
      return brain.stats()
    case 'dream':
      return brain.dream()
    case 'hint':
      return brain.hint(args)
    case 'forget':
      return brain.forget(args.id)
    case 'traverse':
      return brain.traverse(args)
    case 'review':
      return brain.review(args)
    case 'feedback':
      return brain.feedback(args)
    default:
      throw new Error(`unknown tool: ${name}`)
  }
}

/** "claude-code 2.1.3" from an initialize's clientInfo; '' when it names no client. */
export function clientLabel(clientInfo) {
  const part = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60)
  const name = part(clientInfo?.name)
  if (!name) return ''
  const version = part(clientInfo?.version)
  return version ? `${name} ${version}` : name
}

/** At most this many HTTP sessions keep their client's name; the oldest is dropped first. */
const MAX_CLIENT_SESSIONS = 1000

/**
 * The JSON-RPC handler shared by the stdio and HTTP transports. Returns the
 * reply for a request, or null for a notification.
 *
 * `context.session` names the connection a message came on: nothing over
 * stdio (one client per process), the Mcp-Session-Id over HTTP. The client
 * that a connection's initialize names is recorded with each of its recalls.
 */
export function createMcpHandler({ brain, version = PKG_VERSION, instructions = INSTRUCTIONS, readOnly }) {
  const clients = new Map() // session ('' over stdio) -> client label
  const sessionIds = new Map() // session -> a random id, so what a session was shown can be told apart later
  const recalled = new Set() // sessions that already had their first recall (it carries the trail)
  const ok = (id, result) => ({ jsonrpc: '2.0', id, result })
  // Given here, or from the config (SYNAPSE_READ_ONLY, or mcp.readOnly), read live.
  const isReadOnly = () => (readOnly !== undefined ? Boolean(readOnly) : Boolean(brain?.config?.mcp?.readOnly))
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

  return async function handle(message, context = {}) {
    const session = String(context.session ?? '')
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return message?.id !== undefined ? fail(message.id, -32600, 'Invalid Request') : null
    }
    const { id, method, params } = message
    const isRequest = id !== undefined && id !== null
    if (!isRequest) return null // notifications need no reply

    switch (method) {
      case 'initialize': {
        clients.delete(session)
        clients.set(session, clientLabel(params?.clientInfo))
        sessionIds.set(session, randomUUID())
        recalled.delete(session)
        if (clients.size > MAX_CLIENT_SESSIONS) {
          const oldest = clients.keys().next().value
          clients.delete(oldest)
          sessionIds.delete(oldest)
          recalled.delete(oldest)
        }
        const requested = params?.protocolVersion
        return ok(id, {
          protocolVersion: SUPPORTED_VERSIONS.has(requested) ? requested : LATEST,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_INFO.name, version },
          instructions: isReadOnly() ? `${instructions}${READ_ONLY_NOTE}` : instructions,
        })
      }
      case 'ping':
      case 'logging/setLevel':
        return ok(id, {})
      case 'tools/list':
        return ok(id, { tools: toolsFor(isReadOnly()) })
      case 'tools/call': {
        const name = params?.name
        try {
          const trail = name === 'recall' && !recalled.has(session)
          if (trail) recalled.add(session)
          return ok(id, textResult(await callTool(name, params?.arguments ?? {}, brain, isReadOnly(), clients.get(session) ?? '', trail, sessionIds.get(session) ?? '')))
        } catch (error) {
          console.error(`[synapse] tool ${name} failed: ${error?.message ?? error}`)
          return ok(id, errorResult(error?.message ?? String(error)))
        }
      }
      case 'resources/list':
        return ok(id, { resources: [] })
      case 'prompts/list':
        return ok(id, { prompts: [] })
      default:
        // Includes the 2026 `server/discover` probe: an error makes an
        // auto-negotiating client fall back to the 2025 handshake.
        return fail(id, -32601, `Method not found: ${method}`)
    }
  }
}

export function startMcpServer({ brain, version = PKG_VERSION }) {
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
  const handle = createMcpHandler({ brain, version })

  const interface_ = createInterface({ input: process.stdin, crlfDelay: Infinity })
  interface_.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    handle(message)
      .then((reply) => reply && send(reply))
      .catch((error) => {
        console.error(`[synapse] fatal handler error: ${error?.stack ?? error}`)
        if (message?.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error' } })
      })
  })
  interface_.on('close', () => {
    brain.close()
    process.exit(0)
  })

  console.error(`[synapse] MCP server ready (${SERVER_INFO.name} v${version})`)
  return interface_
}

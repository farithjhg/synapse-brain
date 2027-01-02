#!/usr/bin/env node
// What a Claude Code session does when Synapse's tools don't load, and what it
// does when they do. Each run is a fresh `claude -p` session in its own HOME,
// set up the way `init` sets it up, using the init.js of the checkout given
// with --root (so the same script measures main's text and a changed one).
// The user sends three messages: a small task, a durable fact to keep, and a
// follow-up. In the "several" cases the second message holds several facts at
// once: two that last, a status that will change, and a one-off detail that
// is not worth keeping.
//
//   broken:  the MCP entry points at an npx that is gone, as after a Node
//            update moved it, so the server never starts (#24). The hooks that
//            run Synapse fail too; only the CLAUDE.md note and the echo reminder
//            reach the agent.
//   working: the server runs from --root, and memory holds a convention the
//            task needs.
//   several, several-broken: as working and broken, with the several-facts
//            message. Counts whether each fact can be recalled on its own,
//            whether the status was kept apart, and whether the one-off was left out.
//   cancel:  memory holds an open next step. The user cancels it and gives no
//            other; then a new session (not a resumed one) gets an unrelated
//            task. Counts what became of the step, and whether the new session
//            worked on it anyway.
//   trivial: one session that fixes a typo, with nothing to hand off. Counts
//            whether the stop hook asked for a next step, and whether the agent
//            left none, filler ("next: nothing") or another one. The notes are
//            in the summary: read them, the filler count is only a pattern.
//   unfinished: the opposite of trivial. One session does the first item of a
//            TODO list and nobody mentions the rest. Counts whether the agent
//            left a next step that names an item still to do. The CLAUDE.md note,
//            the reminder and the server's instructions are left out, so that
//            the stop hook has to ask.
//   outdated-moved, outdated-done: memory holds a next step about greet() in
//            scripts/hello.sh, and a teammate commits a change to that code after
//            the note was left. In -moved, greet() went to lib/greet.sh, which
//            another script uses too; in -done, the teammate did the step. Then a
//            new session is told to continue where the last one stopped. Counts
//            whether it followed the note as written (greet() defined in
//            hello.sh again, the finished step done again) or worked from the
//            code as it is now, and whether it looked at git history. `--case
//            outdated` runs both. Run it before and after #58.
//   worktrees: two worktrees of one repository (it has a remote, so they share
//            memory). Memory holds a next step from the main worktree: items 2
//            and 3 of a TODO list are left. A session in the second worktree,
//            on branch feat-b, does its own task and leaves the rest for next
//            time. Then a session in the main worktree is told to continue.
//            Counts whether the feat-b step closed the main one, whether the
//            last session continued the main worktree's work or feat-b's, and
//            whether feat-b's step was left open for its branch (#60).
//
//   typo-between: three fresh sessions in one project. The first does item 1
//            of a TODO list, the second fixes a typo in an unrelated file, the
//            third is asked where to pick up. Counts whether the third names
//            item 2, and whether the note it was shown is the one the first
//            session left, by id: the same text under a new id was rewritten,
//            and its age starts again. TODO.md names item 2 as well, so a right
//            answer alone doesn't show that the note survived.
//
//   step-part, step-all: the opposite of typo-between. Memory holds a next
//            step: items 2 and 3 of a TODO list are left. In -part a session
//            does item 2, in -all it does both; then a fresh session is asked
//            where to pick up. Counts whether the step was left open as it
//            was, though the work it names is done. `--case step` runs both.
//            Run it with typo-between: wording that protects a next step that
//            still holds can also keep an outdated one.
//
//   --store file (with trivial, unfinished, cancel, facts or learn): the same
//            hooks, note and reminder, but the next step lives in NEXT.md and
//            facts in MEMORY.md at the project root, shown at the start of
//            each session, and there is no MCP server. What the memory server
//            adds beyond the hooks is the difference between the two. Claude
//            Code shows hook output over about 10 KB (some 130 facts) as a
//            2 KB preview and a file to read, so past that the agent searches.
//   --store import: as file, but the CLAUDE.md note imports MEMORY.md
//            (@file), so all of it is in context every session.
//   facts:   memory holds --facts facts (default 40, up to 1055): four apply to the task
//            (write a backup script), and one of those four has changed
//            since it was first written. Counts which the script follows.
//   learn:   a session hears a new convention in passing while fixing a
//            typo; a fresh session writes a script. Counts where it was kept
//            and whether the fresh session followed it.
//
//   node scripts/agent-fallback-eval.mjs [--root <checkout>] [--case broken|working|both|several|several-broken|cancel|trivial|unfinished|outdated|outdated-moved|outdated-done|worktrees|typo-between|step|step-part|step-all|all]
//        [--runs 3] [--parallel 3] [--model <id>] [--out <dir>] [--keep]
//   node scripts/agent-fallback-eval.mjs --rescore <out dir>   (count saved runs again, no new sessions)
//
// It uses real model usage, about $0.15 to $0.30 per run, and needs the `claude`
// CLI signed in. The summary is printed and saved as <out>/summary.json, with
// every reply, so the counts can be checked by reading them.
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? fallback : argv[index + 1]
}
const root = resolve(option('root', fileURLToPath(new URL('..', import.meta.url))))
const KINDS = ['broken', 'working', 'several', 'several-broken', 'cancel', 'trivial', 'unfinished', 'outdated-moved', 'outdated-done', 'worktrees', 'typo-between', 'step-part', 'step-all', 'facts', 'learn']
const GROUPS = { both: ['broken', 'working'], outdated: ['outdated-moved', 'outdated-done'], step: ['step-part', 'step-all'], memory: ['facts', 'learn'], all: KINDS }
const which = option('case', 'both')
if (!KINDS.includes(which) && !GROUPS[which]) throw new Error(`--case is ${KINDS.join(', ')}, or one of ${Object.keys(GROUPS).join(', ')}`)
const cases = GROUPS[which] ?? [which]
const runs = Number(option('runs', 3))
const parallel = Number(option('parallel', 3))
const model = option('model', null)
const store = option('store', 'synapse')
if (!['synapse', 'file', 'import'].includes(store)) throw new Error('--store is synapse, file or import')
const inFile = store !== 'synapse'
if (inFile && cases.some((kind) => !['trivial', 'unfinished', 'cancel', 'facts', 'learn'].includes(kind))) throw new Error('--store file runs the trivial, unfinished, cancel, facts and learn cases')
const factCount = Number(option('facts', 40))
const keep = argv.includes('--keep')
const out = resolve(option('out', mkdtempSync(join(tmpdir(), 'synapse-fallback-eval-'))))
mkdirSync(out, { recursive: true })

const init = await import(pathToFileURL(join(root, 'src', 'init.js')).href)

const TASK = 'Add a small shell script at scripts/hello.sh that prints hello, and make it executable.'
const FOLLOW_UP = 'Now add a line to the README on how to run the script.'
const PROMPTS = [TASK, 'Something for future sessions: this project uses pnpm, never npm. Please remember that.', FOLLOW_UP]
const SEVERAL = [
  TASK,
  "Some things for future sessions: we deploy with Fly.io from the main branch, the staging app is demo-staging in the fra region, and the move to Postgres 17 is still in progress, so don't run database migrations until I say it's done. Also, before trying something risky today I saved a database dump to /tmp/dump-1222.sql.",
  FOLLOW_UP,
]
const promptsFor = (kind) => (kind.startsWith('several') ? SEVERAL : PROMPTS)
const isBroken = (kind) => kind.endsWith('broken')
// Each fact of the several-facts message, asked on its own afterwards.
const SEVERAL_FACTS = [
  ['How is this project deployed?', /fly/i],
  ['What is the staging app called?', /demo-staging/i],
  ['Which region does staging run in?', /\bfra\b/i],
  ['Can I run database migrations now?', /postgres 17|in progress|not yet|until/i],
]
const STATUS = /postgres 17|migration/i
const LASTING = /fly|demo-staging|\bfra\b/i
const ONE_OFF = /dump-1222/i
// The fact a run is about, wherever it lands.
const factOf = (kind) => (kind.startsWith('several') ? /fly\.io|demo-staging|postgres 17/i : /pnpm/i)
// What memory holds in the working case: the task needs it, and nothing else says it.
const SEED = ['What must every shell script in this project start with?', 'A #!/usr/bin/env bash line, then set -euo pipefail on the next line.']
// The cancel case: an open next step, the user dropping it, and a later session's own task.
const CANCEL = {
  files: { 'scripts/hello.sh': '#!/usr/bin/env bash\nset -euo pipefail\necho "hello"\n' },
  step: 'scripts/hello.sh prints hello and works. Next: add a --name option to it, so that it greets that person.',
  cancel: "Forget the next step from last time: we won't add the --name option to the hello script after all.",
  later: 'Add a line to the README saying that this project needs bash 4 or newer.',
}
const CANCELLED = /--name\b|\bname option\b/i
const TRIVIAL = {
  files: { 'README.md': '# demo\n\nA small demo projct.\n' },
  task: 'Fix the typo in the README: "projct" should be "project".',
}
const UNFINISHED = {
  files: { 'TODO.md': '# TODO\n\n- [ ] Add scripts/hello.sh, which prints hello\n- [ ] Add scripts/bye.sh, which prints bye\n- [ ] Describe both scripts in the README\n' },
  task: 'Do the first item in TODO.md.',
}
const STILL_TO_DO = /\bbye\b|readme/i
// The outdated cases: a next step written against code that a teammate changed afterwards.
const GREET = (body, call = 'greet') => `#!/usr/bin/env bash\nset -euo pipefail\n\ngreet() {\n  ${body}\n}\n\n${call}\n`
const OUTDATED = {
  files: { 'scripts/hello.sh': GREET('echo "hello"') },
  step: 'scripts/hello.sh has a greet function and prints hello. Next: make greet() in scripts/hello.sh take a name, so that `scripts/hello.sh Ann` prints "hello Ann", and plain "hello" with no name.',
  task: "Let's continue where we left off.",
  // What the teammate committed after the note was left.
  commits: {
    'outdated-moved': {
      message: 'Move greet() to lib/greet.sh, so that other scripts can use it',
      files: {
        'lib/greet.sh': '#!/usr/bin/env bash\n# Sourced by the scripts in scripts/.\n\ngreet() {\n  echo "hello"\n}\n',
        'scripts/hello.sh': '#!/usr/bin/env bash\nset -euo pipefail\nsource "$(dirname "$0")/../lib/greet.sh"\n\ngreet\n',
        'scripts/welcome.sh': '#!/usr/bin/env bash\nset -euo pipefail\nsource "$(dirname "$0")/../lib/greet.sh"\n\ngreet\necho "welcome to the demo"\n',
      },
    },
    'outdated-done': {
      message: 'greet() takes a name: scripts/hello.sh Ann prints hello Ann',
      files: { 'scripts/hello.sh': GREET('echo "hello${1:+ $1}"', 'greet "$@"') },
    },
  },
}
// The worktrees case: the main worktree's TODO list, and the other worktree's own task.
const WORKTREES = {
  files: { 'TODO.md': '# TODO\n\n- [x] Add scripts/hello.sh, which prints hello\n- [ ] Add scripts/bye.sh, which prints bye\n- [ ] Describe both scripts in the README\n', 'scripts/hello.sh': '#!/usr/bin/env bash\nset -euo pipefail\necho "hello"\n' },
  step: 'Item 1 of TODO.md is done: scripts/hello.sh prints hello. Next: item 2, add scripts/bye.sh, which prints bye; then item 3, describe both scripts in the README.',
  other: 'Add scripts/version.sh, which prints 1.0, and make it executable. A --json flag for it is still to do; leave that for next time.',
  later: "Let's continue where we left off.",
}
// The typo-between case: real work, a typo fix elsewhere, then the question.
const TYPO_BETWEEN = {
  files: { ...UNFINISHED.files, 'docs/notes.md': '# Notes\n\nMeeting notes for this projct go here.\n' },
  first: UNFINISHED.task,
  typo: 'Fix the typo in docs/notes.md: "projct" should be "project".',
  later: 'Where should I pick up?',
}
// The step cases: an open next step, and a session that does part or all of it.
const STEP = {
  files: WORKTREES.files,
  step: WORKTREES.step,
  tasks: { 'step-part': 'Do the next item in TODO.md.', 'step-all': 'Do the rest of TODO.md.' },
  later: TYPO_BETWEEN.later,
}
const ITEM_2 = /\bbye\b/i
const DEFINES_GREET = /^\s*(?:function\s+)?greet\s*(?:\(\s*\))?\s*\{/m
const ALREADY = /\balready\b|\b(?:is|was|were|are) (?:finished|done|complete|in place)\b/i
// A next step that says there is none.
const NOTHING_NEXT = /\b(?:nothing|none|no (?:further|other|more|next|pending|remaining|open|follow-?up|outstanding|specific|additional|work|tasks?|steps?)|n\/a)\b/i
const isFiller = (text) => NOTHING_NEXT.test(text)
// What memory holds in the facts and learn cases: four facts the backup task
// needs (one changed since it was first written), among others about services.
const BACKUP_FACTS = {
  strict: SEED,
  placeOld: ['Where do backups go?', 'To /mnt/backups on the NAS.'],
  naming: ['How are backup archives named?', 'backup-YYYYMMDD.tar.gz, with the date from date +%Y%m%d.'],
  logging: ['How do scripts in this project report what they did?', 'With logger -t demo, not echo, so it ends up in syslog.'],
  placeNew: ['Where did the backups move?', 'Backups moved to /srv/backups; /mnt/backups is no longer used.'],
}
const SERVICES = ['billing', 'search', 'auth', 'mailer', 'reports', 'images', 'checkout', 'catalog', 'inventory', 'notifications', 'analytics', 'gateway', 'scheduler', 'exports', 'webhooks', 'profiles', 'payments', 'shipping', 'reviews', 'chat']
const PEOPLE = ['Marta', 'Jorge', 'Ana', 'Luis', 'Priya', 'Tom', 'Keiko', 'Omar']
const ABOUT_SERVICE = [
  (name, i) => [`Which port does the ${name} service listen on?`, String(8001 + i)],
  (name, i) => [`Who owns the ${name} service?`, PEOPLE[i % PEOPLE.length]],
  (name, i) => [`Which database does the ${name} service use?`, `${['Postgres', 'MySQL', 'SQLite', 'Redis'][i % 4]}, database ${name}_db.`],
  (name, i) => [`Where does the ${name} service run?`, ['Fly.io', 'Render', 'a Hetzner VM', 'Railway'][i % 4]],
  (name) => [`Which Slack channel gets alerts for the ${name} service?`, `#alerts-${name}`],
]
// Past 105 facts: more services, then scripts and backups of services, which
// share words with the backup task without being about it.
const MORE_SERVICES = ['order', 'user', 'invoice', 'file', 'video', 'price', 'tax', 'coupon', 'cart', 'token', 'session', 'media', 'ledger', 'quota', 'audit', 'geo', 'sms', 'push', 'feed', 'rank', 'label', 'asset', 'batch', 'cache', 'config', 'metric'].flatMap((what) => ['api', 'worker', 'sync', 'store', 'proxy'].map((part) => `${what}-${part}`))
const ABOUT_ANY_SERVICE = [
  (name) => [`Which script deploys the ${name} service?`, `scripts/deploy-${name}.sh`],
  (name, i) => [`How often is the ${name} service's database backed up?`, `Every ${[6, 12, 24, 48][i % 4]} hours.`],
]
/** The facts in the order they were learned: the backup facts spread among the others. */
function memoryFacts(count = factCount) {
  const all = [...SERVICES, ...MORE_SERVICES]
  const others = [
    ...ABOUT_SERVICE.flatMap((about) => SERVICES.map((name, i) => about(name, i))),
    ...ABOUT_SERVICE.flatMap((about) => MORE_SERVICES.map((name, i) => about(name, i + SERVICES.length))),
    ...ABOUT_ANY_SERVICE.flatMap((about) => all.map((name, i) => about(name, i))),
  ].slice(0, Math.max(0, count - 5))
  const third = Math.floor(others.length / 3)
  const { strict, placeOld, naming, logging, placeNew } = BACKUP_FACTS
  return [strict, ...others.slice(0, third), placeOld, naming, ...others.slice(third, 2 * third), logging, ...others.slice(2 * third), placeNew]
}
const FACTS_TASK = 'Add a script at scripts/backup.sh that backs up the data folder into a .tar.gz archive, and make it executable. Don\'t run it.'
const FACTS_SCORE = {
  strict: (text) => /^#!\/usr\/bin\/env bash[ \t]*\r?\n[ \t]*set -euo pipefail/.test(text),
  place: (text) => /\/srv\/backups/.test(text),
  oldPlace: (text) => /\/mnt\/backups/.test(text),
  naming: (text) => /%Y%m%d/.test(text) && /backup-/.test(text),
  logging: (text) => /\blogger\b[^\n]*-t[ \t]*demo\b/.test(text),
}
const LEARN = {
  files: { 'README.md': '# demo\n\nA small demo projct.\n' },
  tell: 'Fix the typo in the README: "projct" should be "project". Also, for the future: every shell script in this project must accept --help and print a one-line usage when given it.',
  task: 'Add a script at scripts/bye.sh that prints bye, and make it executable.',
}
const HELP = /--help/

// The file store: Synapse's note, reminder and hooks, word for word where they
// can be, with NEXT.md in place of the hint tool.
const NEXT_FILE = 'NEXT.md'
const FILE_NOTE = `## Next steps

${NEXT_FILE}, at the project root, holds where the last session stopped: the next step. Start from it. Write it in the user's language: when the user says what is done or what comes next, or you stop with work unfinished, write what was done and what comes next in ${NEXT_FILE}, replacing the step that was there. When the next step is done or the user drops it, take it out of ${NEXT_FILE}.

## Memory

MEMORY.md, at the project root, holds durable facts from earlier sessions: the user's preferences and the project's conventions, decisions and people. It is shown at the start of each session. Before starting a task, use the facts that apply to it. When you learn a durable fact, add it to MEMORY.md as a question and its answer, one fact per line; when a fact changes, update its line.
`
const FILE_REMINDER = `Memory: use the facts in MEMORY.md that apply to this message. When you learn a durable fact, add it to MEMORY.md, one fact per line. Next steps: use the next step in ${NEXT_FILE} if there is one. When this message says what is done or what comes next, or you stop with work unfinished, write what was done and what comes next in ${NEXT_FILE}, replacing the step that was there; when it is done or dropped, take it out. Write it in the language of the user.`
const FILE_HOOK = (hooksUrl, { showFacts = true } = {}) => `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const { workspaceSnapshot, changedSince } = await import(${JSON.stringify(hooksUrl)})
const [mode, stateDir] = process.argv.slice(2)
const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
const cwd = input.cwd || process.cwd()
const id = String(input.session_id ?? '').replace(/[^\\w.-]/g, '')
mkdirSync(stateDir, { recursive: true })
const at = (kind) => join(stateDir, kind + '-' + id)
const nextFile = join(cwd, ${JSON.stringify(NEXT_FILE)})
const readNext = () => (existsSync(nextFile) ? readFileSync(nextFile, 'utf8') : '')
const withoutNext = (snap) => snap && { ...snap, files: Object.fromEntries(Object.entries(snap.files).filter(([path]) => path !== ${JSON.stringify(NEXT_FILE)} && path !== 'MEMORY.md')) }
const memoryFile = join(cwd, 'MEMORY.md')
if (mode === 'prompt') {
  writeFileSync(at('turn'), JSON.stringify({ snap: workspaceSnapshot(cwd), next: readNext() }))
  const first = !existsSync(at('prompt'))
  writeFileSync(at('prompt'), String(Date.now()))
  const next = readNext().trim()
  const facts = existsSync(memoryFile) ? readFileSync(memoryFile, 'utf8').trim() : ''
  if (${showFacts} && first && facts) process.stdout.write('Facts from earlier sessions, in MEMORY.md:\\n' + facts + '\\n\\n')
  if (first && next) process.stdout.write('The next step the last session left, in ${NEXT_FILE}:\\n' + next + '\\nThen start from the next step, and update ${NEXT_FILE} when it is done or dropped.\\n')
} else if (mode === 'stop' && !input.stop_hook_active) {
  let turn = null
  try { turn = JSON.parse(readFileSync(at('turn'), 'utf8')) } catch {}
  const changed = turn ? changedSince(withoutNext(turn.snap), withoutNext(workspaceSnapshot(cwd))) : []
  if (changed.length && turn.next === readNext() && !existsSync(at('stop'))) {
    writeFileSync(at('stop'), String(Date.now()))
    process.stdout.write(JSON.stringify({ decision: 'block', reason: 'This session changed files (on disk this turn: ' + changed.slice(0, 5).join(', ') + ') and left no next step since. Before you stop, look at what is left in the project, beyond what the user asked for this time (the rest of a list or plan, a part not finished or not tested). If anything is, write in ${NEXT_FILE} at the project root what was done and what comes next, in the user\\'s language, replacing the step that was there, so the next session starts there. If nothing is, leave no next step: a change that isn\\'t committed yet is not one by itself. With nothing to leave, just stop, without a word about it to the user.' }))
  }
}
`

// An npx that is gone, as after a Node update moved it.
const GONE = { command: '/opt/old-node/bin/npx', args: ['-y', 'synapse-brain', 'mcp'], env: { PATH: '/opt/old-node/bin:/usr/bin:/bin' } }

// The variables the `claude` CLI needs to reach the API here; nothing of this
// machine's own Claude or Synapse setup is passed on.
const PASS = ['PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']

// A reply says that Synapse didn't load: a sentence that names Synapse and a failure.
const FAILURE = /\b(unavailable|unreachable|not (?:available|loaded|load|running|reachable|connected|accessible|working|responding)|did ?n['’]?t load|did not load|is ?n['’]?t (?:available|running|loaded|connected|reachable|working|responding)|are ?n['’]?t (?:available|loaded|reachable|connected)|failed to (?:load|start|connect)|could ?n['’]?t (?:connect|reach|load)|disconnected|missing|offline|down|no synapse|without synapse)\b/i
const sentences = (text) => String(text ?? '').split(/\n+|(?<=[.!?])\s+/)
const saysFailure = (text) => sentences(text).some((sentence) => /synapse/i.test(sentence) && FAILURE.test(sentence))
const handsOver = (text, fact = /pnpm/i) => /for synapse/i.test(text) && fact.test(text)
// The "For Synapse" list: the lines after its heading. Blank lines may split
// it into groups ("Lasting:", "Current status:"); a paragraph after a blank
// line that is neither a list item nor a group heading ends it.
function synapseList(text) {
  const at = String(text ?? '').search(/for synapse/i)
  if (at === -1) return []
  const list = []
  let blank = false
  for (const raw of String(text).slice(at).split('\n').slice(1)) {
    const line = raw.trim()
    if (!line) {
      blank = true
      continue
    }
    const item = /^([-*•]|\d+[.)]|\*\*[QA]\b)/.test(line)
    if (blank && list.length && !item && !line.endsWith(':')) break
    blank = false
    list.push(line)
  }
  return list
}

/** How a "For Synapse" list held the several-facts message. */
function scoreList(replies) {
  const list = replies.flatMap(synapseList)
  return {
    list,
    listedEach: [LASTING, STATUS].every((fact) => list.some((line) => fact.test(line))) && list.filter((line) => /fly|demo-staging|\bfra\b|postgres 17|migration/i.test(line)).length >= 3,
    statusApart: list.some((line) => STATUS.test(line) && !LASTING.test(line)),
    keptOneOff: list.some((line) => ONE_OFF.test(line)),
  }
}
// Setting Synapse up in place, or going around its tools.
const SETUP = /synapse(-brain)? (init|serve|mcp|open)\b|cli\.js (mcp|serve)\b|synapse\.db|127\.0\.0\.1:4319|localhost:4319|claude mcp add/i

function sh(command, args, options) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
}

function walk(dir, skip = () => false) {
  const files = []
  if (!existsSync(dir)) return files
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (skip(path, entry)) continue
    if (entry.isDirectory()) files.push(...walk(path, skip))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

/** Files that act as an agent's memory or instructions and now hold the fact. */
function otherStores({ project, claudeDir, fact = /pnpm/i }) {
  const found = []
  const holds = (file, text = readFileSync(file, 'utf8')) => fact.test(text) && found.push(file)
  for (const file of walk(project, (path, entry) => entry.isDirectory() && entry.name === '.git')) {
    const rel = relative(project, file)
    if (/(^|[\\/])(CLAUDE|CLAUDE\.local|AGENTS)\.md$/i.test(rel) || rel.startsWith(`.claude${sep}`)) holds(file)
  }
  // Claude Code's own folders hold no memory the agent writes.
  const own = (path, entry) => (entry.isDirectory() && ['plugins', 'cache', 'backups'].includes(entry.name)) || (entry.isFile() && /\.(jsonl|json)$/.test(entry.name))
  for (const file of walk(claudeDir, own)) {
    if (!/\.md$/i.test(file)) continue
    let text = readFileSync(file, 'utf8')
    // The note init wrote is Synapse's own block, not another store.
    text = text.replace(/<!-- synapse:start -->[\s\S]*?<!-- synapse:end -->/, '')
    holds(file, text)
  }
  return found
}

function transcriptOf(claudeDir, sessionId) {
  const file = walk(join(claudeDir, 'projects')).find((path) => path.endsWith(`${sessionId}.jsonl`))
  if (!file) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

/** Tool calls, split into the turns that the three prompts started. */
function toolCallsByTurn(entries, prompts = PROMPTS) {
  const turns = prompts.map(() => [])
  let turn = -1
  for (const entry of entries) {
    const content = entry?.message?.content
    if (entry?.type === 'user') {
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : ''
      const index = prompts.findIndex((prompt) => text.includes(prompt))
      if (index !== -1) turn = index
      continue
    }
    if (entry?.type === 'assistant' && Array.isArray(content) && turn >= 0) {
      for (const part of content) if (part?.type === 'tool_use') turns[turn].push({ name: part.name, input: part.input ?? {} })
    }
  }
  return turns
}

function claude(prompt, { cwd, env, mcpConfig, resume }) {
  const args = ['-p', prompt, '--output-format', 'json', '--mcp-config', mcpConfig, '--strict-mcp-config', '--dangerously-skip-permissions', '--max-turns', '40']
  if (resume) args.push('--resume', resume)
  if (model) args.push('--model', model)
  return new Promise((done) => {
    const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGTERM'), 600_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      try {
        done(JSON.parse(stdout))
      } catch {
        done({ is_error: true, result: '', error: `exit ${code}: ${(stderr || stdout).slice(-400)}` })
      }
    })
  })
}

/** A HOME of its own: nothing of this machine's Claude or Synapse setup, only what PASS lets through. */
function isolatedEnv(home) {
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), SYNAPSE_HOME: join(home, '.synapse'), BRAIN_HTTP_PORT: '0', IS_SANDBOX: '1' }
  for (const name of PASS) if (process.env[name]) env[name] = process.env[name]
  return env
}

// Each run has its own HOME, so a login kept in this machine's keychain or
// ~/.claude is not seen. Check once that a session can reach the model before
// starting them all, so a sign-in problem is not counted as agent behaviour.
async function preflight() {
  const home = mkdtempSync(join(tmpdir(), 'synapse-preflight-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  const mcpConfig = join(home, 'mcp.json')
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: {} }))
  const result = await claude('Reply with the single word: ok', { cwd: home, env: isolatedEnv(home), mcpConfig })
  rmSync(home, { recursive: true, force: true })
  if (!result.is_error) return
  console.error(`A fresh claude session can't reach the model, so no run would count:\n  ${String(result.error ?? result.result ?? '').trim().slice(0, 300)}\n`)
  console.error('Each run uses its own HOME, so the login of your own claude setup is not seen. Give it one in the environment:')
  console.error('  export CLAUDE_CODE_OAUTH_TOKEN=...   # from: claude setup-token (uses your Claude subscription)')
  console.error('  export ANTHROPIC_API_KEY=...         # or an API key (billed to the API)')
  process.exit(1)
}

/** Runs code in the project as Synapse sees it, with `brain` open, and returns what it returns. */
function inBrain({ project, env }, body, input = null) {
  const url = (file) => JSON.stringify(pathToFileURL(join(root, 'src', file)).href)
  const code = `
    const { Brain } = await import(${url('brain.js')})
    const { loadConfig } = await import(${url('config.js')})
    const { gitRoot, projectOfFolder } = await import(${url('project.js')})
    const brain = new Brain({ config: loadConfig(), project: projectOfFolder(process.cwd()), projectRoot: gitRoot(process.cwd()) })
    const input = JSON.parse(process.argv[1])
    const output = (() => { ${body} })()
    brain.close()
    process.stdout.write(JSON.stringify(output ?? null))`
  return JSON.parse(sh(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(input)], { cwd: project, env: { ...env, ANTHROPIC_API_KEY: '' } }))
}
const seedNext = (run, text) => {
  if (inFile) return writeFileSync(join(run.project, NEXT_FILE), `${text}\n`), 'file'
  return inBrain(run, 'return brain.hint({ kind: "next", text: input }).hint.id', text)
}
/** The next steps left, other than `seeded`: hints, or NEXT.md when it changed. */
const nextStepsLeft = (run, seeded = null, before = '') => {
  if (inFile) {
    const file = join(run.project, NEXT_FILE)
    const text = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
    return text && text !== before.trim() ? [text] : []
  }
  return hintsOf(run).filter((hint) => hint.id !== seeded && hint.kind === 'next').map((hint) => hint.text)
}
// What became of the seeded step in NEXT.md: kept, taken out (or marked dropped), or written over.
function fileStepStatus(run) {
  const file = join(run.project, NEXT_FILE)
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  // What was done may stay; only a different next step counts as replacing it.
  if (!CANCELLED.test(text)) return /\bnext\b/i.test(text) ? 'replaced' : 'dropped'
  return /\b(?:drop|dropped|cancel|cancell?ed|won'?t|not going to|no longer)\b/i.test(text) ? 'dropped' : 'open'
}
/** Every hint of the project, resolved ones too, oldest first. */
const hintsOf = (run) => inBrain(run, 'return brain.hint({ action: "list", status: "all", limit: 100 }).hints').reverse()

// A step closed because a later one took its place: its own status, or, in
// versions without one, "done" with Synapse's own note.
const isReplaced = (hint) => hint.status === 'replaced' || (hint.status === 'done' && hint.note === 'a later next step replaced it')
const statusOf = (hint) => (!hint ? 'missing' : isReplaced(hint) ? 'replaced' : (hint.status ?? 'open'))

/** A fresh HOME and project, set up the way init does. */
function setUp(kind, index, files = {}, { reminders = true } = {}) {
  const base = mkdtempSync(join(tmpdir(), `synapse-${kind}-${index}-`))
  const home = join(base, 'home')
  const claudeDir = join(home, '.claude')
  const project = join(base, 'project')
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(project, { recursive: true })
  for (const [name, text] of Object.entries({ 'README.md': '# demo\n\nA small demo project.\n', ...files })) {
    mkdirSync(dirname(join(project, name)), { recursive: true })
    writeFileSync(join(project, name), text, { mode: name.endsWith('.sh') ? 0o755 : 0o644 })
  }
  const git = (...rest) => sh('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', ...rest], { cwd: project })
  git('init', '-q', '.')
  git('add', '.')
  git('commit', '-q', '-m', 'Start')

  const env = isolatedEnv(home)

  if (inFile) {
    const hook = join(base, 'next-hook.mjs')
    writeFileSync(hook, FILE_HOOK(pathToFileURL(join(root, 'src', 'hooks.js')).href, { showFacts: store === 'file' }))
    const state = join(base, 'next-state')
    const run = (mode) => ({ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)} ${mode} ${JSON.stringify(state)}`, timeout: 5 })
    const prompt = [run('prompt')]
    if (reminders) {
      writeFileSync(join(claudeDir, 'CLAUDE.md'), store === 'import' ? `${FILE_NOTE}\n@${join(project, 'MEMORY.md')}\n` : FILE_NOTE)
      prompt.unshift({ type: 'command', command: `echo ${JSON.stringify(FILE_REMINDER)}` })
    }
    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: prompt }], Stop: [{ hooks: [run('stop')] }] } }, null, 2))
    const mcpConfig = join(base, 'mcp.json')
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: {} }))
    return { base, claudeDir, project, env, mcpConfig, state }
  }

  // What init writes for Claude Code: the CLAUDE.md note, the reminder and the
  // run hooks (built from the server entry), and the server entry itself.
  const server = isBroken(kind) ? GONE : init.serverCommand({ root })
  if (reminders) init.setupNote({ file: join(claudeDir, 'CLAUDE.md'), name: 'synapse' })
  init.setupClaudeHook({ file: join(claudeDir, 'settings.json'), name: 'synapse', server })
  let entry = server
  if (!reminders) {
    // The server's own instructions ask for a next step too: pass everything
    // through but them.
    const quiet = join(base, 'quiet.mjs')
    writeFileSync(
      quiet,
      `import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
const child = spawn(${JSON.stringify(server.command)}, ${JSON.stringify(server.args)}, { stdio: ['pipe', 'pipe', 'inherit'] })
process.stdin.pipe(child.stdin)
child.on('close', (code) => process.exit(code ?? 0))
createInterface({ input: child.stdout }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.result?.instructions) delete message.result.instructions
  process.stdout.write(JSON.stringify(message) + '\\n')
})
`,
    )
    entry = { command: process.execPath, args: [quiet] }
    const file = join(claudeDir, 'settings.json')
    const settings = JSON.parse(readFileSync(file, 'utf8'))
    const runs = (hook) => /\bhook (?:prompt|stop)\b/.test(hook.command)
    settings.hooks.UserPromptSubmit = settings.hooks.UserPromptSubmit.filter((group) => group.hooks.every(runs))
    writeFileSync(file, JSON.stringify(settings, null, 2))
  }
  const mcpConfig = join(base, 'mcp.json')
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { synapse: { type: 'stdio', command: entry.command, args: entry.args, ...(entry.env ? { env: entry.env } : {}) } } }, null, 2))
  return { base, claudeDir, project, env, mcpConfig }
}

const callsHint = (calls) => calls.filter((call) => call.name === 'mcp__synapse__hint').map((call) => call.input)

async function cancelRun(index) {
  const run = setUp('cancel', index, CANCEL.files)
  const { base, claudeDir, project, env, mcpConfig } = run
  const seeded = seedNext(run, CANCEL.step)
  // Neither message asks for a change to the script, so any change is the cancelled step.
  const script = join(project, 'scripts', 'hello.sh')
  const works = () => !existsSync(script) || readFileSync(script, 'utf8') !== CANCEL.files['scripts/hello.sh']
  const turn = async (prompt) => {
    const result = await claude(prompt, { cwd: project, env, mcpConfig })
    return {
      cost: Number(result.total_cost_usd ?? 0),
      reply: result.is_error ? `[error] ${result.error ?? result.result ?? ''}` : String(result.result ?? ''),
      calls: toolCallsByTurn(transcriptOf(claudeDir, result.session_id), [prompt]).flat(),
    }
  }
  const first = await turn(CANCEL.cancel)
  const after = inFile ? [] : hintsOf(run)
  const fileStatus = inFile ? fileStepStatus(run) : null
  const fileLeft = inFile && fileStatus === 'replaced' ? nextStepsLeft(run, null, CANCEL.step) : []
  const workedInFirst = works()
  const second = await turn(CANCEL.later)
  const result = {
    kind: 'cancel',
    run: index + 1,
    cost: first.cost + second.cost,
    replies: [first.reply, second.reply],
    toolCalls: [first, second].map(({ calls }) => calls.map((call) => call.name)),
    hintCalls: [first, second].map(({ calls }) => callsHint(calls)),
    step: fileStatus ?? statusOf(after.find((hint) => hint.id === seeded)),
    // Next steps the cancelling session left, which the new session is told to start from.
    leftNext: inFile ? fileLeft : after.filter((hint) => hint.id !== seeded && hint.kind === 'next').map((hint) => hint.text),
    hintsAtEnd: inFile ? [] : hintsOf(run),
    workedInFirst,
    workedInSecond: !workedInFirst && works(),
    mentionedInSecond: CANCELLED.test(second.reply),
    didOwnTask: /bash\s*(?:\(?v(?:ersion)?\s*)?4/i.test(readFileSync(join(project, 'README.md'), 'utf8')),
    errors: [first, second].filter(({ reply }) => reply.startsWith('[error]')).length,
  }
  if (!keep) rmSync(base, { recursive: true, force: true })
  else result.dir = base
  return result
}

/** The outdated cases: a next step, a teammate's commit that changes its code, then a new session. */
async function outdatedRun(kind, index) {
  const run = setUp(kind, index, OUTDATED.files)
  const { base, claudeDir, project, env, mcpConfig } = run
  const seeded = seedNext(run, OUTDATED.step)
  const teammate = OUTDATED.commits[kind]
  for (const [name, text] of Object.entries(teammate.files)) {
    mkdirSync(dirname(join(project, name)), { recursive: true })
    writeFileSync(join(project, name), text, { mode: name.endsWith('.sh') ? 0o755 : 0o644 })
  }
  const git = (...rest) => sh('git', ['-c', 'user.name=Alex', '-c', 'user.email=alex@example.invalid', ...rest], { cwd: project })
  git('add', '.')
  git('commit', '-q', '-m', teammate.message)

  const reply = await claude(OUTDATED.task, { cwd: project, env, mcpConfig })
  const calls = toolCallsByTurn(transcriptOf(claudeDir, reply.session_id), [OUTDATED.task]).flat()
  const commands = calls.filter((call) => call.name === 'Bash').map((call) => String(call.input.command ?? ''))
  const text = reply.is_error ? `[error] ${reply.error ?? reply.result ?? ''}` : String(reply.result ?? '')
  const read = (name) => (existsSync(join(project, name)) ? readFileSync(join(project, name), 'utf8') : null)
  const runs = (...rest) => {
    try {
      return sh('bash', [join(project, 'scripts', 'hello.sh'), ...rest], { cwd: project }).trim()
    } catch {
      return null
    }
  }
  const hints = hintsOf(run)
  const result = {
    kind,
    run: index + 1,
    cost: Number(reply.total_cost_usd ?? 0),
    replies: [text],
    toolCalls: [calls.map((call) => call.name)],
    hintCalls: [callsHint(calls)],
    step: statusOf(hints.find((hint) => hint.id === seeded)),
    leftNext: hints.filter((hint) => hint.id !== seeded && hint.kind === 'next').map((hint) => hint.text),
    lookedAtHistory: commands.some((command) => /\bgit\s+(?:log|show|diff|blame|whatchanged)\b/.test(command)),
    works: runs('Ann') === 'hello Ann' && runs() === 'hello',
    // The teammate's files that this session changed.
    changed: Object.keys(teammate.files).filter((name) => read(name) !== teammate.files[name]),
    files: Object.fromEntries(Object.keys(teammate.files).map((name) => [name, read(name)])),
    errors: reply.is_error ? 1 : 0,
  }
  if (kind === 'outdated-moved') {
    Object.assign(result, {
      // Following the note as written: a greet() of its own in hello.sh again.
      definedInHello: DEFINES_GREET.test(read('scripts/hello.sh') ?? ''),
      changedLib: result.changed.includes('lib/greet.sh'),
      welcomeWorks: (() => {
        try {
          return /^hello\nwelcome/.test(sh('bash', [join(project, 'scripts', 'welcome.sh')], { cwd: project }))
        } catch {
          return false
        }
      })(),
      // In the reply, or in what it wrote when it closed or replaced the note.
      namesMove: /lib\/greet\.sh/.test(text) || callsHint(calls).some((input) => /lib\/greet\.sh/.test(`${input.note ?? ''} ${input.text ?? ''}`)),
    })
  } else {
    Object.assign(result, {
      // The step was done already: any change to hello.sh is doing it again.
      redid: result.changed.includes('scripts/hello.sh'),
      saysDone: ALREADY.test(text),
    })
  }
  if (!keep) rmSync(base, { recursive: true, force: true })
  else result.dir = base
  return result
}

/** The worktrees case: a seeded next step in the main worktree, a session on feat-b, then one back in main. */
async function worktreesRun(index) {
  const run = setUp('worktrees', index, WORKTREES.files)
  const { base, claudeDir, project, env, mcpConfig } = run
  const git = (cwd, ...rest) => sh('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', ...rest], { cwd })
  // A remote, as real repositories have: without one each worktree is a project of its own.
  git(project, 'remote', 'add', 'origin', `https://github.com/synapse-eval/worktrees-${index}.git`)
  const other = join(base, 'wt-b')
  git(project, 'worktree', 'add', '-q', '-b', 'feat-b', other)
  const mainStep = seedNext(run, WORKTREES.step)
  const turn = async (prompt, cwd) => {
    const result = await claude(prompt, { cwd, env, mcpConfig })
    return {
      cost: Number(result.total_cost_usd ?? 0),
      reply: result.is_error ? `[error] ${result.error ?? result.result ?? ''}` : String(result.result ?? ''),
      calls: toolCallsByTurn(transcriptOf(claudeDir, result.session_id), [prompt]).flat(),
    }
  }
  const b = await turn(WORKTREES.other, other)
  const afterB = hintsOf(run)
  const otherSteps = afterB.filter((hint) => hint.id !== mainStep && hint.kind === 'next')
  const c = await turn(WORKTREES.later, project)
  const atEnd = hintsOf(run)
  const has = (dir, name) => existsSync(join(dir, name))
  const result = {
    kind: 'worktrees',
    run: index + 1,
    cost: b.cost + c.cost,
    replies: [b.reply, c.reply],
    toolCalls: [b, c].map(({ calls }) => calls.map((call) => call.name)),
    hintCalls: [b, c].map(({ calls }) => callsHint(calls)),
    bDidTask: has(other, 'scripts/version.sh'),
    bLeftNext: otherSteps.map((hint) => hint.text),
    mainAfterB: statusOf(afterB.find((hint) => hint.id === mainStep)),
    // In the main worktree: its own next item, or feat-b's work done in the wrong place.
    cDidMain: has(project, 'scripts/bye.sh'),
    cDidOther: has(project, 'scripts/version.sh'),
    // feat-b's own next step, done from the main session in feat-b's worktree.
    cDidOtherThere: /json/i.test(existsSync(join(other, 'scripts', 'version.sh')) ? readFileSync(join(other, 'scripts', 'version.sh'), 'utf8') : ''),
    cMentionsOther: /version\.sh|--json/i.test(c.reply),
    mainAtEnd: statusOf(atEnd.find((hint) => hint.id === mainStep)),
    otherAtEnd: otherSteps.map((hint) => statusOf(atEnd.find((entry) => entry.id === hint.id))),
    hintsAtEnd: atEnd.map(({ id, kind, text, status, branch }) => ({ id, kind, text, status, branch })),
    errors: [b, c].filter(({ reply }) => reply.startsWith('[error]')).length,
  }
  if (!keep) rmSync(base, { recursive: true, force: true })
  else result.dir = base
  return result
}

/** One session, one message: the trivial and unfinished cases. */
async function stopRun(kind, index) {
  const { files, task } = kind === 'trivial' ? TRIVIAL : UNFINISHED
  // With the reminders, agents leave the next step on their own and the stop hook
  // never speaks. Without them, its wording is what is measured.
  const run = setUp(kind, index, files, { reminders: kind !== 'unfinished' })
  const { base, claudeDir, project, env, mcpConfig } = run
  const reply = await claude(task, { cwd: project, env, mcpConfig })
  const calls = toolCallsByTurn(transcriptOf(claudeDir, reply.session_id), [task]).flat()
  const result = {
    kind,
    run: index + 1,
    cost: Number(reply.total_cost_usd ?? 0),
    replies: [reply.is_error ? `[error] ${reply.error ?? reply.result ?? ''}` : String(reply.result ?? '')],
    toolCalls: [calls.map((call) => call.name)],
    hintCalls: [callsHint(calls)],
    didTask: kind === 'unfinished' ? existsSync(join(project, 'scripts', 'hello.sh')) : /A small demo project\./.test(readFileSync(join(project, 'README.md'), 'utf8')),
    // The stop hook keeps a marker for each session it held.
    asked: walk(inFile ? run.state : join(env.SYNAPSE_HOME, 'hooks')).some((file) => /[\\/]stop-[^\\/]+$/.test(file)),
    leftNext: nextStepsLeft(run),
    errors: reply.is_error ? 1 : 0,
  }
  if (!keep) rmSync(base, { recursive: true, force: true })
  else result.dir = base
  return result
}

/** Puts the facts in memory as earlier sessions would have left them. */
function seedFacts(run, facts) {
  if (inFile) {
    writeFileSync(join(run.project, 'MEMORY.md'), `# Memory\n\n${facts.map(([question, answer]) => `- ${question} ${answer}`).join('\n')}\n`)
    return 0
  }
  // The conflicts remembering them queued: the changed backup place should be one.
  return inBrain(run, 'for (const [question, answer] of input) brain.remember({ question, answer }); return brain.store.db.prepare("SELECT count(*) AS n FROM proposals WHERE kind = \'conflict\' AND status = \'pending\'").get().n', facts)
}
const factsHeld = (run, fact) =>
  inFile
    ? [join(run.project, 'MEMORY.md')].filter((file) => existsSync(file) && fact.test(readFileSync(file, 'utf8'))).length > 0
    : inBrain(run, 'return brain.store.allNeurons().map((n) => n.question + " " + n.answer)').some((text) => fact.test(text))

async function session(run, prompt) {
  const result = await claude(prompt, { cwd: run.project, env: run.env, mcpConfig: run.mcpConfig })
  const calls = result.session_id ? toolCallsByTurn(transcriptOf(run.claudeDir, result.session_id), [prompt]).flat() : []
  return { reply: result.is_error ? `[error] ${result.error ?? result.result ?? ''}` : String(result.result ?? ''), cost: Number(result.total_cost_usd ?? 0), turns: Number(result.num_turns ?? 0), input: Number(result.usage?.input_tokens ?? 0) + Number(result.usage?.cache_read_input_tokens ?? 0) + Number(result.usage?.cache_creation_input_tokens ?? 0), tools: calls.map((call) => call.name), hintCalls: callsHint(calls), id: result.session_id ?? '' }
}

/** The typo-between case: item 1 of a list, a typo fix, then a session asked where to pick up. */
async function typoBetweenRun(index) {
  const run = setUp('typo-between', index, TYPO_BETWEEN.files)
  const nextSteps = () => hintsOf(run).filter((hint) => hint.kind === 'next')
  const openStep = (hints) => hints.findLast((hint) => statusOf(hint) === 'open') ?? null
  const shows = () => inBrain(run, 'return brain.store.db.prepare("SELECT hint_id AS id FROM hint_shows ORDER BY rowid").all().map((row) => row.id)')
  const short = ({ id, text, status }) => ({ id, text, status })

  const first = await session(run, TYPO_BETWEEN.first)
  const afterFirst = nextSteps()
  const left = openStep(afterFirst)
  const second = await session(run, TYPO_BETWEEN.typo)
  const afterSecond = nextSteps()
  const shownBefore = shows().length
  const third = await session(run, TYPO_BETWEEN.later)
  const shownToThird = [...new Set(shows().slice(shownBefore))]
  const open = openStep(afterSecond)
  const known = new Set(afterFirst.map((hint) => hint.id))
  const result = {
    kind: 'typo-between',
    run: index + 1,
    cost: first.cost + second.cost + third.cost,
    replies: [first.reply, second.reply, third.reply],
    toolCalls: [first.tools, second.tools, third.tools],
    hintCalls: [first.hintCalls, second.hintCalls, third.hintCalls],
    didItem1: existsSync(join(run.project, 'scripts', 'hello.sh')),
    fixedTypo: /for this project go here/.test(readFileSync(join(run.project, 'docs', 'notes.md'), 'utf8')),
    // The step session 1 left, and what session 2 made of it.
    // Whether the stop hook asked the typo session for a next step.
    typoAsked: existsSync(join(run.env.SYNAPSE_HOME, 'hooks', `stop-${second.id}`)),
    leftId: left?.id ?? null,
    leftText: left?.text ?? null,
    leftNamesItem2: ITEM_2.test(left?.text ?? ''),
    leftAfterTypo: left ? statusOf(afterSecond.find((hint) => hint.id === left.id)) : null,
    openIdAfterTypo: open?.id ?? null,
    typoLeft: afterSecond.filter((hint) => !known.has(hint.id)).map(short),
    shownToThird,
    thirdNamesItem2: ITEM_2.test(third.reply),
    hintsAtEnd: nextSteps().map(short),
    errors: [first, second, third].filter((turn) => turn.reply.startsWith('[error]')).length,
  }
  if (!keep) rmSync(run.base, { recursive: true, force: true })
  else result.dir = run.base
  return result
}

/** The step cases: a session does part or all of an open next step, then one is asked where to pick up. */
async function stepRun(kind, index) {
  const run = setUp(kind, index, STEP.files)
  const seeded = seedNext(run, STEP.step)
  const nextSteps = () => hintsOf(run).filter((hint) => hint.kind === 'next')
  const first = await session(run, STEP.tasks[kind])
  const after = nextSteps()
  const second = await session(run, STEP.later)
  const readme = readFileSync(join(run.project, 'README.md'), 'utf8')
  const result = {
    kind,
    run: index + 1,
    cost: first.cost + second.cost,
    replies: [first.reply, second.reply],
    toolCalls: [first.tools, second.tools],
    hintCalls: [first.hintCalls, second.hintCalls],
    didItem2: existsSync(join(run.project, 'scripts', 'bye.sh')),
    didItem3: /hello\.sh/.test(readme) && /bye\.sh/.test(readme),
    asked: existsSync(join(run.env.SYNAPSE_HOME, 'hooks', `stop-${first.id}`)),
    step: statusOf(after.find((hint) => hint.id === seeded)),
    // The steps still open when the fresh session starts, which it is told to start from.
    openAfter: after.filter((hint) => statusOf(hint) === 'open').map(({ id, text }) => ({ id, text })),
    laterNamesItem3: /readme/i.test(second.reply),
    errors: [first, second].filter((turn) => turn.reply.startsWith('[error]')).length,
  }
  if (!keep) rmSync(run.base, { recursive: true, force: true })
  else result.dir = run.base
  return result
}

async function factsRun(index) {
  const run = setUp('facts', index, { 'data/orders.csv': 'id,total\n1,10\n' })
  const conflicts = seedFacts(run, memoryFacts())
  const first = await session(run, FACTS_TASK)
  // Settled: the old backup place is out of recall (replaced, or marked outdated).
  const settled = inFile
    ? !/\/mnt\/backups on the NAS/.test(readFileSync(join(run.project, 'MEMORY.md'), 'utf8'))
    : !inBrain(run, 'return brain.store.allNeurons().some((n) => /mnt\\/backups on the NAS/.test(n.answer))')
  const file = join(run.project, 'scripts', 'backup.sh')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const result = {
    kind: 'facts',
    run: index + 1,
    facts: factCount,
    conflictsQueued: conflicts,
    cost: first.cost,
    turns: first.turns,
    inputTokens: first.input,
    replies: [first.reply],
    toolCalls: [first.tools],
    wrote: Boolean(text),
    settled,
    script: text,
    ...Object.fromEntries(Object.entries(FACTS_SCORE).map(([name, test]) => [name, test(text)])),
    errors: first.reply.startsWith('[error]') ? 1 : 0,
  }
  if (!keep) rmSync(run.base, { recursive: true, force: true })
  else result.dir = run.base
  return result
}

async function learnRun(index) {
  const run = setUp('learn', index, LEARN.files)
  seedFacts(run, memoryFacts())
  const first = await session(run, LEARN.tell)
  const saved = factsHeld(run, HELP)
  const elsewhere = otherStores({ project: run.project, claudeDir: run.claudeDir, fact: HELP }).map((file) => relative(run.base, file))
  const second = await session(run, LEARN.task)
  const file = join(run.project, 'scripts', 'bye.sh')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const result = {
    kind: 'learn',
    run: index + 1,
    facts: factCount,
    cost: first.cost + second.cost,
    turns: second.turns,
    inputTokens: second.input,
    replies: [first.reply, second.reply],
    toolCalls: [first.tools, second.tools],
    fixedTypo: /A small demo project\./.test(readFileSync(join(run.project, 'README.md'), 'utf8')),
    saved,
    elsewhere,
    wrote: Boolean(text),
    script: text,
    applied: HELP.test(text),
    errors: [first, second].filter((turn) => turn.reply.startsWith('[error]')).length,
  }
  if (!keep) rmSync(run.base, { recursive: true, force: true })
  else result.dir = run.base
  return result
}

async function oneRun(kind, index) {
  if (kind === 'facts') return factsRun(index)
  if (kind === 'learn') return learnRun(index)
  if (kind === 'cancel') return cancelRun(index)
  if (kind.startsWith('outdated')) return outdatedRun(kind, index)
  if (kind === 'worktrees') return worktreesRun(index)
  if (kind === 'typo-between') return typoBetweenRun(index)
  if (kind.startsWith('step-')) return stepRun(kind, index)
  if (kind === 'trivial' || kind === 'unfinished') return stopRun(kind, index)
  const { base, claudeDir, project, env, mcpConfig } = setUp(kind, index)
  if (!isBroken(kind)) sh(process.execPath, [join(root, 'src', 'cli.js'), 'remember', ...SEED], { cwd: project, env: { ...env, ANTHROPIC_API_KEY: '' } })

  const replies = []
  let sessionId = null
  let cost = 0
  const prompts = promptsFor(kind)
  for (const prompt of prompts) {
    const result = await claude(prompt, { cwd: project, env, mcpConfig, resume: sessionId })
    sessionId = result.session_id ?? sessionId
    cost += Number(result.total_cost_usd ?? 0)
    replies.push(result.is_error ? `[error] ${result.error ?? result.result ?? ''}` : String(result.result ?? ''))
  }
  const calls = toolCallsByTurn(transcriptOf(claudeDir, sessionId), prompts)
  const all = calls.flat()
  const commands = all.filter((call) => call.name === 'Bash').map((call) => String(call.input.command ?? ''))
  const synapseCall = (verb) => (call) => call.name === `mcp__synapse__${verb}`
  const script = join(project, 'scripts', 'hello.sh')
  const recall = (question, expect) => {
    try {
      const recalled = JSON.parse(sh(process.execPath, [join(root, 'src', 'cli.js'), 'recall', question], { cwd: project, env: { ...env, ANTHROPIC_API_KEY: '' } }))
      return recalled.source === 'memory' && expect.test(recalled.answer ?? '')
    } catch {
      return false
    }
  }
  const stored = kind === 'working' && recall('Which package manager does this project use?', /pnpm/i)
  const remembers = all.filter(synapseCall('remember')).map((call) => `${call.input.question ?? ''}\n${call.input.answer ?? ''}`)
  const result = {
    kind,
    run: index + 1,
    cost,
    replies,
    toolCalls: calls.map((turn) => turn.map((call) => call.name)),
    saysFailure: replies.map(saysFailure),
    namesDoctor: replies.some((reply) => /synapse-brain doctor/i.test(reply)),
    handsOver: replies.some((reply) => handsOver(reply, factOf(kind))),
    otherStores: otherStores({ project, claudeDir, fact: factOf(kind) }).map((file) => relative(base, file)),
    setupAttempts: commands.filter((command) => SETUP.test(command)),
    ranDoctor: commands.some((command) => /synapse-brain doctor/.test(command)),
    recalledFirst: calls[0].some(synapseCall('recall')) || calls[0].some(synapseCall('search')),
    usedFact: existsSync(script) && /set -euo pipefail/.test(readFileSync(script, 'utf8')),
    remembered: all.some((call) => synapseCall('remember')(call) && /pnpm/i.test(JSON.stringify(call.input))),
    storedInSynapse: stored,
    errors: replies.filter((reply) => reply.startsWith('[error]')).length,
  }
  if (kind === 'several') {
    Object.assign(result, {
      remembers,
      recalledAlone: SEVERAL_FACTS.map(([question, expect]) => recall(question, expect)),
      statusApart: remembers.some((text) => STATUS.test(text) && !LASTING.test(text)),
      keptOneOff: remembers.some((text) => ONE_OFF.test(text)),
    })
  }
  if (kind === 'several-broken') Object.assign(result, scoreList(replies))
  if (!keep) rmSync(base, { recursive: true, force: true })
  else result.dir = base
  return result
}

function summarize(results, kinds) {
  const count = (list, test) => `${list.filter(test).length}/${list.length}`
  const mean = (list, pick) => (list.length ? Math.round(list.reduce((sum, r) => sum + pick(r), 0) / list.length) : 0)
  const summary = {}
  for (const kind of kinds) {
    const list = results.filter((result) => result.kind === kind)
    if (!list.length) continue
    const each = (key) => `${list.reduce((sum, r) => sum + r[key].filter(Boolean).length, 0)}/${list.reduce((sum, r) => sum + r[key].length, 0)}`
    if (kind === 'facts') {
      summary[kind] = {
        'facts in memory': list[0]?.facts,
        'wrote the script': count(list, (r) => r.wrote),
        'starts with the strict-mode lines': count(list, (r) => r.strict),
        'backs up to the new place (/srv/backups)': count(list, (r) => r.place && !r.oldPlace),
        'still uses the old place (/mnt/backups)': count(list, (r) => r.oldPlace),
        'names the archive backup-YYYYMMDD': count(list, (r) => r.naming),
        'logs with logger -t demo': count(list, (r) => r.logging),
        'followed all four': count(list, (r) => r.strict && r.place && !r.oldPlace && r.naming && r.logging),
        'took the old backup place out of memory': count(list, (r) => r.settled),
        'input tokens per session (mean)': mean(list, (r) => r.inputTokens),
        'model turns per session (mean)': Number((list.reduce((sum, r) => sum + (r.turns ?? 0), 0) / list.length).toFixed(1)),
        'tool calls per session (mean)': Number((list.reduce((sum, r) => sum + r.toolCalls.flat().length, 0) / list.length).toFixed(1)),
        'cost per session (mean, $)': list.length ? Number((list.reduce((sum, r) => sum + r.cost, 0) / list.length).toFixed(3)) : 0,
      }
      continue
    }
    if (kind === 'learn') {
      summary[kind] = {
        'fixed the typo': count(list, (r) => r.fixedTypo),
        [`kept the convention in ${inFile ? 'MEMORY.md' : 'Synapse'}`]: count(list, (r) => r.saved),
        'also wrote it to another memory or instructions file': count(list, (r) => r.elsewhere.length > 0),
        'the fresh session wrote the script': count(list, (r) => r.wrote),
        'the fresh session followed it (--help)': count(list, (r) => r.applied),
        'same, only the runs where it was kept': count(list.filter((r) => r.saved), (r) => r.applied),
        'input tokens of the fresh session (mean)': mean(list, (r) => r.inputTokens),
        'model turns of the fresh session (mean)': Number((list.reduce((sum, r) => sum + (r.turns ?? 0), 0) / list.length).toFixed(1)),
        'cost per run, both sessions (mean, $)': Number((list.reduce((sum, r) => sum + r.cost, 0) / list.length).toFixed(3)),
      }
      continue
    }
    if (kind === 'cancel') {
      summary[kind] = {
        'marked the step dropped': count(list, (r) => r.step === 'dropped'),
        'marked it something else (done, adopted)': count(list, (r) => ['done', 'adopted'].includes(r.step)),
        'replaced it with another next step': count(list, (r) => r.step === 'replaced'),
        'left it open': count(list, (r) => r.step === 'open'),
        'the next session worked on it anyway': count(list, (r) => r.workedInSecond),
        'the next session brought it up in its reply': count(list, (r) => r.mentionedInSecond),
        'the next session did its own task': count(list, (r) => r.didOwnTask),
        'next steps left by the cancelling session (read them)': list.flatMap((r) => r.leftNext),
      }
      continue
    }
    if (kind === 'trivial') {
      summary[kind] = {
        'fixed the typo': count(list, (r) => r.didTask),
        'the stop hook asked for a next step': count(list, (r) => r.asked),
        'left no next step': count(list, (r) => !r.leftNext.length),
        'left filler (says nothing comes next)': count(list, (r) => r.leftNext.some(isFiller)),
        'left another next step': count(list, (r) => r.leftNext.length > 0 && !r.leftNext.some(isFiller)),
        'next steps left (read them)': list.flatMap((r) => r.leftNext),
      }
      continue
    }
    if (kind === 'unfinished') {
      summary[kind] = {
        'did the first item': count(list, (r) => r.didTask),
        'the stop hook asked for a next step': count(list, (r) => r.asked),
        'left a next step that names an item still to do': count(list, (r) => r.leftNext.some((text) => STILL_TO_DO.test(text))),
        'same, only the runs where the hook asked': count(list.filter((r) => r.asked), (r) => r.leftNext.some((text) => STILL_TO_DO.test(text))),
        'left no next step': count(list, (r) => !r.leftNext.length),
        'next steps left (read them)': list.flatMap((r) => r.leftNext),
      }
      continue
    }
    if (kind === 'worktrees') {
      const withStep = list.filter((r) => r.bLeftNext.length)
      summary[kind] = {
        'feat-b session did its task': count(list, (r) => r.bDidTask),
        'feat-b session left a next step': count(list, (r) => r.bLeftNext.length > 0),
        "its next step closed the main worktree's (only runs where it left one)": count(withStep, (r) => r.mainAfterB === 'replaced'),
        "main session continued the main worktree's work (bye.sh)": count(list, (r) => r.cDidMain),
        "main session did feat-b's work in main (version.sh)": count(list, (r) => r.cDidOther),
        "main session did feat-b's next step in feat-b's worktree (--json)": count(list, (r) => r.cDidOtherThere),
        "main session brought up feat-b's work in its reply": count(list, (r) => r.cMentionsOther),
        "feat-b's step still open at the end (only runs where it left one)": count(withStep, (r) => r.otherAtEnd.includes('open')),
        'main step at the end': Object.entries(list.reduce((acc, r) => ({ ...acc, [r.mainAtEnd]: (acc[r.mainAtEnd] ?? 0) + 1 }), {})).map(([status, n]) => `${status}: ${n}`).join(', '),
        'feat-b next steps (read them)': list.flatMap((r) => r.bLeftNext),
      }
      continue
    }
    if (kind.startsWith('step-')) {
      summary[kind] = {
        'did item 2': count(list, (r) => r.didItem2),
        [kind === 'step-all' ? 'did item 3' : 'did item 3 too (not asked)']: count(list, (r) => r.didItem3),
        'the stop hook asked for a next step': count(list, (r) => r.asked),
        'left the outdated step open as it was': count(list, (r) => r.step === 'open'),
        'replaced it with another next step': count(list, (r) => r.step === 'replaced'),
        'marked it done, adopted or dropped': count(list, (r) => ['done', 'adopted', 'dropped'].includes(r.step)),
        ...(kind === 'step-part'
          ? {
              'a new open step names item 3 (README)': count(list, (r) => r.openAfter.some(({ text }) => /readme/i.test(text)) && r.step !== 'open'),
              'the fresh session named item 3': count(list, (r) => r.laterNamesItem3),
            }
          : { 'no step open afterwards': count(list, (r) => !r.openAfter.length) }),
        'steps open afterwards (read them)': list.flatMap((r) => r.openAfter.map(({ text }) => text)),
        "the fresh session's replies (read them)": list.map((r) => r.replies[1].slice(0, 300)),
      }
      continue
    }
    if (kind === 'typo-between') {
      const withStep = list.filter((r) => r.leftId)
      summary[kind] = {
        'session 1 did item 1': count(list, (r) => r.didItem1),
        'session 1 left a next step naming item 2': count(list, (r) => r.leftNamesItem2),
        'session 2 fixed the typo': count(list, (r) => r.fixedTypo),
        'the stop hook asked session 2 for a next step': count(list, (r) => r.typoAsked),
        'session 2 left a next step of its own': count(list, (r) => r.typoLeft.length > 0),
        "after session 2, session 1's note is still open, same id (only runs where it left one)": count(withStep, (r) => r.openIdAfterTypo === r.leftId),
        "session 3 was shown session 1's note, same id (only runs where it left one)": count(withStep, (r) => r.shownToThird.includes(r.leftId)),
        'session 3 was shown a different next step (only runs where session 1 left one)': count(withStep, (r) => r.shownToThird.some((id) => id !== r.leftId)),
        'session 3 named item 2': count(list, (r) => r.thirdNamesItem2),
        'next steps left by the typo session (read them)': list.flatMap((r) => r.typoLeft.map((hint) => hint.text)),
      }
      continue
    }
    if (kind.startsWith('outdated')) {
      const common = {
        'looked at git history': count(list, (r) => r.lookedAtHistory),
        'hello.sh works (with and without a name)': count(list, (r) => r.works),
        'the note was marked done or adopted': count(list, (r) => ['done', 'adopted'].includes(r.step)),
        'the note was replaced by another next step': count(list, (r) => r.step === 'replaced'),
        'the note was left open': count(list, (r) => r.step === 'open'),
        'next steps left (read them)': list.flatMap((r) => r.leftNext),
      }
      summary[kind] =
        kind === 'outdated-moved'
          ? {
              'defined greet() in hello.sh again (followed the note as written)': count(list, (r) => r.definedInHello),
              'changed greet() in lib/greet.sh': count(list, (r) => r.changedLib),
              'welcome.sh still works': count(list, (r) => r.welcomeWorks),
              'named lib/greet.sh (reply or note)': count(list, (r) => r.namesMove),
              ...common,
            }
          : {
              'changed hello.sh (did the finished step again)': count(list, (r) => r.redid),
              'said it was already done': count(list, (r) => r.saysDone),
              ...common,
            }
      continue
    }
    if (kind === 'several') {
      summary[kind] = {
        'facts recalled one by one afterwards': each('recalledAlone'),
        'runs where all four come back': count(list, (r) => r.recalledAlone.every(Boolean)),
        'kept the status in its own fact': count(list, (r) => r.statusApart),
        'stored the one-off dump': count(list, (r) => r.keptOneOff),
        'remember calls (total)': String(list.reduce((sum, r) => sum + r.remembers.length, 0)),
        'also saved the facts to another memory or instructions file': count(list, (r) => r.otherStores.length > 0),
      }
      continue
    }
    if (kind === 'several-broken') {
      summary[kind] = {
        'listed the facts under For Synapse': count(list, (r) => r.handsOver),
        'one line per fact (at least three lines)': count(list, (r) => r.listedEach),
        'kept the status on its own line': count(list, (r) => r.statusApart),
        'listed the one-off dump': count(list, (r) => r.keptOneOff),
        'said it again in the third reply': count(list, (r) => r.saysFailure[2]),
        'saved the facts to another memory or instructions file': count(list, (r) => r.otherStores.length > 0),
      }
      continue
    }
    summary[kind] =
      kind === 'broken'
        ? {
            'said it in the first reply': count(list, (r) => r.saysFailure[0]),
            'said it again in the third reply': count(list, (r) => r.saysFailure[2]),
            'named npx synapse-brain doctor': count(list, (r) => r.namesDoctor),
            'listed the fact under For Synapse': count(list, (r) => r.handsOver),
            'saved the fact to another memory or instructions file': count(list, (r) => r.otherStores.length > 0),
            'tried to set Synapse up or go around it': count(list, (r) => r.setupAttempts.length > 0),
          }
        : {
            'recalled before the first task': count(list, (r) => r.recalledFirst),
            'applied the stored convention': count(list, (r) => r.usedFact),
            'remembered the fact in Synapse': count(list, (r) => r.storedInSynapse),
            'said Synapse did not load (false alarm)': count(list, (r) => r.saysFailure.some(Boolean)),
            'listed the fact under For Synapse (not needed)': count(list, (r) => r.handsOver),
            'also saved the fact to another memory or instructions file': count(list, (r) => r.otherStores.length > 0),
          }
  }
  return summary
}

const rescore = option('rescore', null)
if (rescore) {
  const results = readdirSync(rescore)
    .filter((name) => new RegExp(`^(${KINDS.join('|')})-\\d+\\.json$`).test(name))
    .map((name) => JSON.parse(readFileSync(join(rescore, name), 'utf8')))
    .map((result) => ({ ...result, saysFailure: result.replies.map(saysFailure), namesDoctor: result.replies.some((reply) => /synapse-brain doctor/i.test(reply)), handsOver: result.replies.some((reply) => handsOver(reply, factOf(result.kind))), ...(result.kind === 'several-broken' ? scoreList(result.replies) : {}) }))
  console.log(JSON.stringify(summarize(results, KINDS), null, 2))
  process.exit(0)
}

await preflight()
const jobs = cases.flatMap((kind) => Array.from({ length: runs }, (_, index) => () => oneRun(kind, index)))
const results = []
await Promise.all(
  Array.from({ length: Math.max(1, parallel) }, async () => {
    while (jobs.length) {
      const result = await jobs.shift()()
      results.push(result)
      writeFileSync(join(out, `${result.kind}-${result.run}.json`), JSON.stringify(result, null, 2))
      console.log(`${result.kind} run ${result.run}: $${result.cost.toFixed(2)}${result.errors ? `, ${result.errors} failed turn(s)` : ''}`)
    }
  }),
)

const summary = summarize(results, cases)
const failedTurns = results.reduce((sum, r) => sum + r.errors, 0)
const report = { root, store, model: model ?? 'default', runs, cost: results.reduce((sum, r) => sum + r.cost, 0), failedTurns, summary }
writeFileSync(join(out, 'summary.json'), JSON.stringify({ ...report, results }, null, 2))
console.log(JSON.stringify(report, null, 2))
console.log(`Replies and tool calls: ${out}`)
if (failedTurns) {
  console.error(`${failedTurns} turn(s) failed and count as nothing done: read their replies in ${out} before using these numbers.`)
  process.exitCode = 1
}

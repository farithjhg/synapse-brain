<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/farithjhg/synapse-brain/main/web/assets/logo-wordmark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/farithjhg/synapse-brain/main/web/assets/logo-wordmark-light.svg" />
    <img src="https://raw.githubusercontent.com/farithjhg/synapse-brain/main/web/assets/logo-wordmark.svg" alt="synapse-brain — a memory your AI shares across apps" width="500" />
  </picture>
</p>

# Synapse

[![CI](https://github.com/farithjhg/synapse-brain/actions/workflows/ci.yml/badge.svg)](https://github.com/farithjhg/synapse-brain/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/synapse-brain)](https://www.npmjs.com/package/synapse-brain)
[![Node](https://img.shields.io/node/v/synapse-brain)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**A memory your AI shares across apps, that you can see, and that says "not sure" instead of making things up.**

Your AI forgets you every chat. Built-in memories are locked to one app and hard to inspect. Synapse is one memory for Claude, Cursor, Claude Code and any app that speaks MCP. You teach it once, it's there everywhere, and a live map shows exactly what it knows.

![The memory map: a question lights up the facts behind its answer; an unknown question gets "doesn't know" instead of a guess](docs/demo.gif)

<sub>`npx synapse-brain demo` opens this map on a demo memory.</sub>

## Two ways to use it

### Online (nothing to install)

Open a Synapse server, name your memory, and paste the link it gives you into your AI app:

- **Claude** (web, desktop, mobile): Settings → Connectors → Add custom connector, then paste the link.
- **Claude Code:** `claude mcp add --transport http synapse <your link>`
- **Cursor:** add `{"mcpServers": {"synapse": {"url": "<your link>"}}}` to `~/.cursor/mcp.json`

To run your own server for friends or a team, see [docs/DEPLOY.md](docs/DEPLOY.md). It's one Docker container with a disk.

### On your computer (everything stays local)

```bash
npx synapse-brain init
```

It finds Claude Code, Claude Desktop, Cursor, Windsurf, GitHub Copilot (VS Code and the Copilot CLI, through `~/.copilot/mcp-config.json`), Codex (CLI and IDE extension, through `~/.codex/config.toml`) and Kiro, and adds Synapse to each. It keeps your other servers and saves a `.bak` of every file it touches. Restart the app and tell your assistant something worth remembering.

For Claude Code it also adds a short note to `~/.claude/CLAUDE.md` telling Claude to check memory before starting a task. In our tests, fresh Claude Code sessions with Synapse connected but no note checked memory in 2 of 10 tasks; with the note, in 9 of 10. Copilot gets the same note in `~/.copilot/copilot-instructions.md`, Codex in `~/.codex/AGENTS.md`, and Kiro in an always-included steering file, `~/.kiro/steering/synapse.md`. Each note sits between `synapse:start` and `synapse:end` markers, so you can edit around it; skip them with `--no-claude-md`.

On macOS and Linux, `init` saves the full path to `npx` and a `PATH` with Node's folder in each app's entry. Apps opened from the Dock or a menu don't get your terminal's PATH, and without this they can't start Synapse when Node comes from nvm, Homebrew or Volta. If you switch Node versions with nvm, run `init` again. Running `init` again also updates entries an earlier version wrote; `--force` is only needed to replace someone else's `synapse` entry.

Synapse runs while an agent app has it open, and the memory map at http://127.0.0.1:4319 runs with it. Open it the first time with `npx synapse-brain open`, which passes its key; after that the address alone works in that browser. To keep the map available from login, run `init --dashboard-at-login`. It adds a launchd agent on macOS, a systemd user service on Linux, or a Startup item on Windows, each running `synapse serve`. `init` prints the command that removes it, and later runs of `init` keep it up to date.

**If Synapse stops starting.** A Node or system update can move `node` or `npx`, and an app then quietly works without memory. `synapse doctor` starts Synapse the way each app does and says which can't, and why. With `--dashboard-at-login` it also runs every six hours (macOS, Linux): a problem shows on the memory map, and as a system notification when Node itself is gone. When the Synapse tools don't load, the note and the reminder have the agent say so once and point to `npx synapse-brain doctor`. What it would have remembered goes in its reply under "For Synapse", not into another memory, so it can be taught once Synapse works.

Claude Code also gets three hooks in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`), so memory doesn't depend on the agent remembering to use it:

- **Recall with each message** (`synapse hook prompt`). It searches memory with your message and puts what it finds in front of Claude: the fact that answers it, the next step the last session left (on a session's first message) and the hints that fit. It prints nothing when memory has nothing, and skips short follow-ups ("ok", "thanks"). It runs keyword recall only, in about 150 ms: installed through npx, the hooks start node directly on npx's cached copy of Synapse, since starting npx takes most of a second. If that copy is deleted (say, with the npm cache), rerun `init`; `synapse doctor` tells you.
- **A next step before stopping** (`synapse hook stop`). When a session changed files and left no next step since (a tip or an idea doesn't count), it holds the stop once and asks Claude to leave one: what was done and what comes next. In a git repository it sees the changes on disk, made by any tool or script, and names them; elsewhere it reads them from the session's commands. Never twice in a row, and at most once every 30 minutes per session.
- **The reminder** (a plain `echo`), kept apart in case Node can't start.

Your other settings and hooks are kept, and `--no-hook` skips all three. `synapse doctor` checks that they are there and current, and that the recall hook starts. Codex gets the reminder in `~/.codex/hooks.json`; Codex asks you to trust a new hook once with `/hooks`.

To look around first, run `npx synapse-brain demo`. It opens a ready-made demo memory, kept apart from yours.

**From source** (before the package is on npm, or to hack on it): needs Node 22.13 or newer, nothing to install.

```bash
git clone https://github.com/farithjhg/synapse-brain.git synapse && cd synapse
node src/cli.js demo     # demo memory map
node src/cli.js init     # connect your apps to this checkout
```

`npm link` once in the folder gives you the `synapse` command everywhere.

## What makes it different

- **It knows when it doesn't know.** Recall answers only when the best fact clearly beats every fact that gives a different answer. Otherwise it reports "uncertain" or "unknown". Memory never hands your AI a fact nobody taught it (unless you turn on the optional LLM fallback, whose answers are marked unverified). It tells your AI to ask you rather than guess; whether it does is up to the AI.
- **You can see it.** The memory map shows every fact, the links between them, and lights up what each answer used. You can fix or delete anything.
- **You stay in charge.** Feedback (helpful, wrong, outdated) changes what it trusts. Helpful counts from a later use, so an agent can't vouch for a fact it just taught (`brain.helpfulAfterMinutes`, 60); irrelevant records a recall the task didn't need without counting against the fact. A fact marked wrong or outdated stops answering at once (you can restore it from review), and contradictions wait in a review queue for you.
- **Old answers don't keep winning.** A correction or a fact that `replaces` another moves the old one out of recall, kept as history you can still read. Every answer says how long ago it was taught, because no rule catches a change nobody wrote down.
- **It leaves hints for the next agent, apart from the facts.** Ideas (possible use cases), tips and the next step (where work stopped) never answer a question; recall carries the open ones that fit it, and a session's first recall carries where the last one stopped. No LLM needed: the agent writes them, Synapse keeps them apart, shows them at the right time and tracks what became of each. A next step belongs to the git branch it was left on, so sessions in parallel worktrees don't close each other's, and a hint already shown twice in a session is left out there. In our tests, with the hint lines that `init` adds, fresh Claude Code sessions left a hint when the user closed a piece of work in 5 of 6 tasks (1 of 6 without them), and the next session picked up from it.
- **Each project keeps its own memory.** A fact about a project (its deploy steps, conventions, fixes) belongs to that git repository and answers only there; facts about you (preferences, people) answer everywhere. Two projects can give different answers to the same question, and a project's fact overrides a global one. See [Memory per project](#memory-per-project).
- **It refuses secrets.** Passwords and passphrases, PINs, API keys, tokens, private keys and card numbers are rejected. It suggests storing where the secret lives instead.
- **No lock-in.** Open source, one SQLite file per memory, MIT licensed.

## Does it work?

Measured on [ABCD](https://github.com/asappresearch/abcd), a public customer-support dataset: 1,004 held-out customer conversations to route to one of 55 procedures, through the real MCP server.

| Recall mode | Answers | Right when it answers | Right procedure first |
| --- | --- | --- | --- |
| Keywords only | 6% | 77% | 52% |
| With local embeddings (Ollama + EmbeddingGemma) | 57% | **86%** | 67% |

**Use embeddings.** Keyword-only recall is a fallback, not the product. Synapse uses Ollama automatically when it's running with the model (`ollama pull embeddinggemma`). Otherwise it falls back to keywords quietly and checks again every minute. Thresholds were tuned on ABCD's separate dev split. Reproduce with `scripts/abcd-mcp-eval.mjs` (set `EMBED=ollama` for the second row). Keyword recall also reads Spanish (filler words, word forms, accents): `scripts/spanish-recall-eval.mjs` measures it next to the same questions in English. Across languages, a Spanish question about a fact stored in English, it needs embeddings.

**Speed** (`scripts/scale-bench.mjs`, synthetic facts, one laptop core):

| Facts | Recall (keywords) | Recall (embeddings) | Remember | Consolidate |
| --- | --- | --- | --- | --- |
| 10,000 | 2 ms | 9 ms | 2 ms | 0.5 s |
| 100,000 | 24 ms | 101 ms | under 1 ms | 13.5 s |

Embedding times exclude the model call itself (about 8 ms with EmbeddingGemma on Apple silicon).

**Honest limits:**

- ABCD is a routing task, not personal memory, and a personal-memory benchmark is still to do.
- A plain file does as well as Synapse on accuracy, at 40 facts and at 1,000. The eval ran the same hooks and instructions, with next steps in a NEXT.md and facts in a MEMORY.md. Fresh sessions did as well as with Synapse:
  - Next steps (10 runs each): left one when work was unfinished, none after a one-line fix, and dropped a cancelled one.
  - Facts: a backup script followed all four facts that applied, including one that had changed since. With 40 facts, 10/10. With 1,000 facts, 5/5 in each setup. The file was either shown by the hook, which Claude Code cuts to a 2 KB preview past about 10 KB so the agent searched it, or imported whole into CLAUDE.md.
  - Learning: a convention heard in passing was kept, and the next session followed it, every run.
  - Keeping memory clean: after using the changed fact, Synapse sessions took the old one out of memory 10/10. File sessions used the new one but left the old line in MEMORY.md 9/10.
  - Cost per facts session: with 40 facts, the file costs less, $0.06 against Synapse's $0.11. With 1,000 facts, Synapse stays at $0.11 and the file grows to $0.16 searched, $0.17 imported. Synapse's cost doesn't grow with memory size; a file's does.
  - Not measured against a file yet: recall by meaning with embeddings, one memory across projects, and review of changes on the map.
- Online memories are reached through a secret link rather than a sign-in, which is fine for friends but not yet for a public launch.
- See [docs/PRODUCT.md](docs/PRODUCT.md) for the full review.

## Memory per project

A project is a git repository, named by its remote (`github.com/you/app`), so every clone of it shares one memory. A repository without a remote is named by its folder.

- **Which project:** the repository Synapse was started in. Claude Code starts it in the folder you run `claude` in, so this works with no setup. For an app that starts it elsewhere, set `SYNAPSE_PROJECT` in that app's MCP entry, or let the agent pass `project` (the folder's path) to `recall`, `remember` and `search`. Outside a git repository everything is global, as before 0.3.
- **Which facts are global:** `remember` stores facts about the user ("Which package manager does the user prefer?", "How does Ana want the assistant to work?", or anything tagged `preferences`) as global and everything else taught in a project under that project. The agent can choose with `scope: "global"` or `"project"`. To move a project fact to global, remember it with `scope: "global"` and `replaces` set to its id.
- **Recall** answers from the current project's facts and the global ones. A close fact from another project never answers; recall lists it under `otherProjects` so the agent can check whether it holds here too. `search` looks at the current project and global facts; pass `allProjects` for all. The memory map shows every project.
- **Upgrading:** facts stored before 0.3 are global, so nothing changes until new facts are taught inside a project.

## Facts that keep helping become rules

A fact that helped 5 times, was never marked wrong or outdated, and was taught at least 2 weeks ago is offered in Review as a standing rule. Applying it writes one line into a marked section of an instructions file, so it applies every time instead of depending on recall:

- a project fact goes into the project's `CLAUDE.md`, or its `AGENTS.md` if that is the one it has, in the folder Synapse has run in most. Never into a temporary clone (an orchestrator's per-task workspace under the system temp folder): if that is the only place Synapse has seen the project, the review shows the line to add by hand;
- a global fact goes into `~/.claude/CLAUDE.md`, and also into Codex's `~/.codex/AGENTS.md` and a Kiro steering file (`~/.kiro/steering/synapse-rules.md`, always included) when those apps are installed.

Recall still answers it, for apps that don't read that file. Delete its line and it becomes a plain memory again. Forgetting the fact, or marking it wrong or outdated, removes the line. It is always a proposal: each line there costs context in every session, so you decide. If code can check the rule (a format, an import), ask your agent for a lint rule or a test instead. The thresholds are `brain.promoteAfterHelpful` and `brain.promoteAfterDays` in `config.json`.

## What your AI gets

| Tool | What it does |
| --- | --- |
| `recall` | Answer from memory with its age and earlier answers, or say it's uncertain or unknown; only the current project's facts and global ones answer |
| `remember` | Store a durable fact, for the current project or global (`scope`); the same question again updates it, and `replaces` supersedes another fact. A newer fact worded differently ("Where did Luis move to?" after "Where does Luis live?") is flagged as possibly replacing the old one |
| `search` / `traverse` | Find facts and entities (people, products, acronyms) and follow links; `history` also searches retired facts |
| `hint` | Leave an idea (a possible use case), a tip (advice for the next agent) or a next step (where work stopped); list them; resolve them as adopted, dropped or done. `synapse hints` in a terminal shows what became of those agents were shown |
| `feedback` | Mark an answer helpful, wrong or outdated (both take it out of recall) or irrelevant (not needed here; the fact is unchanged) |
| `review` | Approve or discard changes waiting for a decision |
| `relate`, `forget`, `dream`, `stats` | Link facts, delete one, consolidate, check health |

The server also tells agents what's worth storing: preferences, decisions, conventions, people and fixes. It tells them not to store chit-chat or guesses.

**Read-only.** For an agent that reads outside content (emails, web pages, webhooks), which could otherwise teach it something false, set `SYNAPSE_READ_ONLY=1` in its MCP entry (or `"mcp": { "readOnly": true }` in `config.json`). It can recall and browse; `remember`, `feedback`, `forget`, `relate`, `dream` and review's apply and discard are hidden and refused (`hint` can only list), and the LLM fallback stores nothing. You still edit everything from the dashboard.

## Command line

```bash
synapse init [--client cursor] [--dry-run] [--force] [--no-claude-md] [--no-hook] [--dashboard-at-login]   # set up local agent apps
synapse demo                                           # demo memory map
synapse serve                                          # local memory map only
synapse open                                           # open the memory map with its key
synapse doctor                                         # check that every app can still start Synapse
synapse cloud                                          # online multi-user server
synapse remember "Where are the runbooks?" "infra repo, runbooks/"
synapse recall "where are the runbooks"
```

## Configuration

Local mode keeps everything in `~/.synapse` (change it with `SYNAPSE_HOME`): `config.json`, `data/synapse.db`, and optional `data/credentials.json`. See `config.example.json`. You can edit recall thresholds and curation policies live on the Config page.

An LLM fallback (your Anthropic key answers unknown questions) exists but is **off by default**. When it is on, its answers are held in Review until you approve them, so they never become memory on their own. The agent calling Synapse is already an LLM, and memory should only hold what someone actually taught it.

## Security

- **Local mode:** listens on `127.0.0.1` only and refuses requests from other websites. The memory map asks for a key that only your account can read (`~/.synapse/dashboard.key`), so other accounts on a shared computer can't open it; `synapse open` passes it once and the browser keeps it. Programs running as you can still read your memory, as they can read any of your files. The memory files (`synapse.db`, `config.json`, the saved key) are readable by your account only. To turn the key off, set `"http": { "token": false }` in `config.json`.
- **Agents that read outside content:** run them with `SYNAPSE_READ_ONLY=1` so nothing they read can be stored as memory.
- **Online mode:**
  - Memory links are random 256-bit tokens, stored only as hashes.
  - Every memory is a separate database.
  - Pages send no referrer, so links don't leak.
  - Request rates, sign-ups and memory size are limited.
  - Server settings can't be changed from a memory.

## Listed on

- [Official MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.farithjhg/synapse-brain`

[![Synapse MCP server](https://mcprush.com/badge/farithjhg-synapse-mcp/card.svg)](https://mcprush.com/to/farithjhg-synapse-mcp?ref=badge)

## Questions and ideas

Ask questions, share how you use Synapse and suggest ideas in [Discussions](https://github.com/farithjhg/synapse-brain/discussions). Bugs go in [issues](https://github.com/farithjhg/synapse-brain/issues).

## Development

```bash
npm test                              # 135 tests, no dependencies to install
node scripts/scale-bench.mjs 10000    # speed at size
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout, style and how to benchmark recall changes, [CHANGELOG.md](CHANGELOG.md) for releases, and [SECURITY.md](SECURITY.md) to report a vulnerability.

MIT licensed. Issues, discussions and pull requests welcome.

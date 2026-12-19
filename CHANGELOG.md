# Changelog

## Unreleased

- **Agents recall one question at a time.** Asked two things at once ("what format are the videos exported in, and how long can they be?"), agents recalled the whole sentence, which scores about 0.4 against either fact (0.9 for each question alone), so memory missed and they fell back to `search`. Seen testing 0.4.1 from npm, the same in English and Spanish. The MCP instructions, the `recall` tool and its `query` field, the CLAUDE.md note and the prompt hook's reminder now ask for one question per call. Measured with fresh Claude Code sessions on four tasks that each ask several things (2 runs each): combined recalls went from 8 of 12 to 2 of 16, and the facts the replies took from memory from 8 of 18 to 12 of 18 (18 of 18 reached the reply, against 16). Two questions in one sentence about one subject are still sometimes recalled together. Rerun `npx synapse-brain@latest init` for the new note and reminder; the tool wording reaches every client with the update.
- **A fact asked to stay in its project needs a project.** `remember` (and `hint add`) with `scope: "project"`, where Synapse knows no project (started outside a git repository, and no `project` given), stored the fact as global with a note, so it answered in every project: the opposite of what was asked. It is now refused, nothing is stored, and the error says to pass `project` or choose `global`. Without `scope`, a fact there is still global, as before. Found by adversarial tests run against this branch.

## 0.4.1

**Fixes found by testing 0.4.0 from npm in Spanish sessions.** Keyword recall now reads Spanish, and the stop hook asks only for what the next session needs, only where the agent can give it. The first start recomputes the stored question keys once; nothing is lost. Rerun `npx synapse-brain@latest init`: the hooks run the copy of Synapse npx keeps, and that updates it.

- **The stop hook leaves alone a session that can't leave a hint.** In a Claude Code session where Synapse's MCP server failed to start (or isn't set up), the hook still held the stop: Claude Code showed "Stop hook reported a problem", and the agent spent a turn telling the user it couldn't leave the note. The hook now reads the session's tools from the transcript (Claude Code records them, and the MCP servers that failed) and holds the stop only when the `hint` tool is there. If a transcript records no tool list, it asks as before, and the agent is told to stop without a word to the user if the tool is missing. Checked with real sessions: a failed server and no server stop at once; a connected one is still held and leaves a next step.
- **Keyword recall reads Spanish.** Without Ollama, "¿Qué versión de Python usamos?" didn't find "¿Qué versión de Python usa el proyecto?", and "¿Qué versión de Node usa el proyecto?" was answered with Python's: Spanish filler (de, el, qué, en, y…) counted as content, "usamos" never met "usa", and accents split "versión" from "version". Seen testing 0.4.0 from npm, where every recall in a Spanish session missed. A text that reads as Spanish (an ¿ or ¡, or more Spanish function words than English ones, names left out) now drops Spanish filler and goes through a light Spanish stemmer (usamos, usa and usar meet; so do despliegue and desplegar). Accents are folded everywhere. English text is read as before. On `scripts/spanish-recall-eval.mjs` (20 facts, 33 paraphrases, 16 look-alikes), Spanish went from 3 answered and 3 look-alikes answered to 20 and 2; the same set in English stays at 15 and 2. A Spanish question about a fact stored in English still needs embeddings. Stored phrase keys are recomputed once, on the first start, so a corrected Spanish fact still replaces the old one.
- **The stop hook waits for a next step, not just any hint.** A tip or an idea left after the work let a session stop, so the next one had nowhere to start. Seen testing 0.4.0 from npm: a session closed the old next step, saved the user's idea and stopped, leaving no next step. Only a hint of kind `next` counts now.

## 0.4.0

**Hints for the next agent, and hooks that don't depend on the agent remembering.** Agents now leave ideas, tips and the next step next to the facts, and Claude Code's hooks bring the matching facts and the last next step with each message and ask for a next step before a session that changed files stops. The database gains a `hints` table and a `client` column in `episodes`; both are added on the first start, and nothing is lost. Rerun `npx synapse-brain@latest init` to get the hooks and the new note; without it, everything works as before, with one more tool.

- **Claude Code hooks that don't depend on the agent remembering.** `init` adds two hooks next to the reminder. `synapse hook prompt` (UserPromptSubmit) recalls with each message and prints the answering fact, the next step the last session left (on a session's first message) and the hints that fit; nothing when memory has nothing, nothing for short follow-ups, about 150 ms (keyword recall, no Ollama). `synapse hook stop` (Stop) holds the stop once when the session changed files and left no hint since, and asks for a next step. Changes are seen on disk: the prompt hook keeps a snapshot of the git working tree at the start of each turn (HEAD, and each changed or untracked file's size and time; ignored files don't count), and the stop hook names what changed since, so a file written by any script counts. Outside git, the transcript tells: Edit, Write, or a shell command that writes (`sed -i`, a redirect, `rm`, `git commit`, `python -c` or `node -e` that writes, and the like). Never twice in a row, at most once per 30 minutes per session. Both fail silently. Hook recalls are logged as the client `claude-code hook`. Installed through npx, the hooks run the cached package's cli.js with node directly, about 120 ms; through npx they took 0.7 to 1.1 seconds per message, most of it npm starting. If the npm cache is cleared, they fall back to npx (in sh; on Windows they stop), and `doctor` says so. From a checkout, they run its cli.js. `synapse doctor` now reports missing or outdated hooks and a recall hook that doesn't start. Measured with fresh Claude Code sessions on a seeded project, with the hooks: 16 of 16 tasks did what was asked of memory (picked up the next step, left a next step or an idea on closing, left one after writing a script), and 8 of 8 without the CLAUDE.md note. With only the stop hook, a session that wrote a file was held and left a next step in 2 of 2. Hints are now asked for in the user's language, and an idea the user brings up is kept even if a similar one is noted. The memory map shows open hints, with Adopt, Drop and Done.
- **Hints: ideas, tips and next steps for the agents that come later.** A new `hint` tool leaves an `idea` (a possible use case or improvement, for the user to decide), a `tip` (practical advice) or a `next` (where work stopped; a new one closes the open one). Hints live in their own table, apart from facts, so they never answer recall. Recall carries at most 3 open hints that share topic words with the question or its answer, or that were left `about` the answering fact; the first recall of each MCP connection also carries the latest next step. `hint resolve` marks one adopted, dropped or done (only a hint of the current project or a global one), and a project with five facts but no open idea gets a nudge to leave some. Hints keep to their project, refuse secrets, and read-only memory can only list them. Measured with fresh Claude Code sessions on a seeded project: they used the hints recall brought in 3 of 3 tasks (picked up the next step, followed the tip, built on the ideas), but left a hint when the user closed a piece of work in only 1 of 6. With the new lines in the CLAUDE.md note and the prompt hook, they left one in 5 of 6, and the next session picked up from it in 2 of 2. Rerun `init` to get the new wording.
- **Each recall records the MCP client that made it.** The `initialize` message names the client (`clientInfo`, for example `claude-code 2.1.3`), and every recall is now stored with it, in a new `client` column of `episodes`. `stats` shows `activity.byClient`: for each client, its recalls and how they ended (`memory`, `llm`, `miss`). This shows which apps actually use memory and how often it answers them. Recalls made before this version count as `unknown`. Over stdio each process serves one client. The online server now returns an `Mcp-Session-Id` from `initialize` so that it can tell apart several apps sharing one memory link; a client that doesn't send the id back counts as `unknown`. Nothing else depends on the session.

## 0.3.4

The first two were found by testing Synapse inside Xirp (Spotify's app for running Claude Code, Codex and other agents side by side), where it worked with no setup: Xirp starts each agent with its own MCP config.

- **Passphrases, secrets and PINs are refused like passwords.** "The passphrase is blue-falcon-42" was stored, and Codex itself pointed out that the secret check let it through: it only knew password, passwd, passcode, pwd, contraseña and clave. It now also knows passphrase and secret (when the value looks like one: "the secret is in 1Password" is fine), any quoted value after those words ("correct horse battery staple"), and a PIN of 4 to 8 digits ("Node pin is 22.13" is fine).
- **An agent can't vouch for a fact it just taught.** Codex remembered a fact, recalled it and marked it helpful a minute later, which raised its strength. Helpful is the agent's own word, so it now counts only from a later use: not within an hour of the fact being taught, and once per fact per hour. Such a verdict is kept as "unconfirmed" and doesn't count toward a standing rule; the result says why (`counted: false`). Wrong and outdated count at once, and so does Helpful clicked by a person on the memory map. `brain.helpfulAfterMinutes` sets the hour; 0 counts every one.
- **A login item from an older version gets the fix too** ([#26](https://github.com/farithjhg/synapse-brain/issues/26)). `init` only rewrote the memory map's login item (launchd plist, systemd unit, Windows Startup item) when given `--dashboard-at-login` again. A plist from before 0.3.0 kept a bare `npx`, launchd couldn't find it, and the map never started; only `dashboard.log` said so. Now `init` brings an existing login item, and the health-check timer if it's installed, up to date like the app entries. Only the flag adds one where there is none.

## 0.3.3

- **Node 22.13 or newer.** `node:sqlite` needs the `--experimental-sqlite` flag before 22.13, so on 22.5–22.12 Synapse failed to start with `ERR_UNKNOWN_BUILTIN_MODULE` and apps quietly ran without memory. `engines` and the docs now say 22.13, and CI tests 22.13 as well as the newest 22 and 24.
- **Secrets stay out of everything that is kept, not only facts.** A feedback `note` or `query`, a recall question (in the activity log and on the live map) and the history note of a retired fact are stored with a key replaced by `[removed: looked like …]`. A recall question that carries a key is never sent to the LLM fallback. Tags are checked with the rest of the fact.
- **`minScore` can only make recall stricter.** An agent (MCP) or the API could pass `minScore: 0` and get a confident answer from an unrelated fact ("Where are the backups?" answered with the runbooks). A value below the configured bar is now ignored, and with embeddings the margin check still applies.
- **Online: at most 5 live maps per memory** (`cloud.maxEventStreamsPerMemory`). A memory with a live map open is never closed, so endless streams on one link could hold it, and the open-memory cap, forever. The server also warns at startup when it listens on a public address without `SYNAPSE_PUBLIC_URL`, and DEPLOY.md says to keep memory links out of reverse-proxy logs.
- **The local memory map no longer sends a server error's message to the browser**; it goes to the log, as online.
- **Many apps opening a new memory at once.** Each switches the new file to WAL, and two doing it at the same moment is a lock upgrade SQLite refuses at once, without waiting for `busy_timeout`, so one of them crashed with "database is locked" (44 of 360 opens in a test, and a Windows CI flake in `many agents on one memory`). The switch now waits and retries for up to 15 seconds.
- **Windows: paths with spaces.** `synapse doctor` and `init` run commands through cmd.exe, which split an unquoted `C:\Program Files\nodejs\node.exe` and answered "'C:\Program' is not recognized". Doctor then reported a working app as broken, and `init` could hand Claude Code a broken entry. The command line is now quoted for cmd.exe (`src/winshell.js`), which also ends Node's DEP0190 warning. A value with a double quote or a line break is refused instead of being passed on (cmd.exe has no escape for a quote that holds when a `.cmd` launcher reads the line again), and `%` is kept out of cmd.exe's reach, so `%PATH%` in an argument stays as written.

## 0.3.2

- **Many agents on one memory.** Every app and every parallel agent (Symphony runs one Codex per issue) starts its own Synapse on the same file. A test with 10 and 20 processes remembering and recalling at once found two errors reaching the agent, both fixed:
  - "database is locked" when a process started while another was writing: it switched the file to WAL before setting how long to wait for a lock.
  - "UNIQUE constraint failed" when two processes linked the same two facts at the same moment; the second now strengthens the first one's link.
  - Then Windows CI still hit "database is locked" with 8 processes: each recall wrote every fact it strengthened separately, taking the file lock many times, and Windows locks files slowly. A recall's writes, and a fact's, now go in one transaction, and a process waits up to 15 seconds for another's write instead of 5.
  - With them fixed: no lost writes in repeated runs (300 facts from 10 processes, 1,000 from 20). Recall took 15 ms (median) with 10 writing at once, 100 ms with 20. `scripts/many-agents.mjs` runs it.
- **A public online server can't fill its disk** ([#21](https://github.com/farithjhg/synapse-brain/issues/21)). Sign-up was limited per address but not in total. It now stops, with a 503 and a plain message, past `cloud.maxAccounts` memories (1,000) or below `cloud.minFreeMb` of free disk (1,024), and the server logs why. Existing memories keep working; nothing is deleted automatically. `synapse cloud accounts [--inactive-days N]` lists memories least recently used first with their size, and `synapse cloud remove <id>` deletes one.
- **The memory map is private to your account** ([#20](https://github.com/farithjhg/synapse-brain/issues/20)). On a computer shared with other accounts, they could open http://127.0.0.1:4319 and read your memory. The map now asks for a key kept in `~/.synapse/dashboard.key`, readable by you only. `synapse open` opens it with the key (starting the map if it isn't running); the browser keeps it, so the address alone works after that. Without it, the page says how to open it and the API answers 401. The health check and the page's own code don't need it. Programs running as you are not kept out; they can read your files anyway. `"http": { "token": false }` in `config.json` turns it off. The demo needs no key.
- **A server that never starts is loud** ([#24](https://github.com/farithjhg/synapse-brain/issues/24), reported by u/QuanTradin). A Node or system update can move `node` or `npx` behind an entry `init` wrote, and the app then quietly works without memory; Claude Code shows it only in `/mcp`, launchd only in `dashboard.log`.
  - `synapse doctor` reads the entry each app has, checks its command is on the PATH that app gets (apps opened from the Dock or a menu don't get the terminal's), starts it and waits for an MCP answer. One line per app, and the command that fixes it. It also checks the memory map started at login, with the last line of its log.
  - `init --dashboard-at-login` also runs it every six hours (launchd on macOS, a systemd user timer on Linux). A problem shows as a banner on the memory map, and as a system notification. The timer checks for Node with a shell line first, so a Node that is gone is still reported.
  - The Claude Code and Codex reminder tells the agent to say plainly when the Synapse tools are missing, instead of working without memory.
- **Tool results also come as `structuredContent`.** Every tool result still carries its JSON in a text block, and now the same object is also in `structuredContent`. Clients differ in which of the two they hand the model, so the result is the same in all of them. Errors are unchanged: text only.

## 0.3.1

- **Logo and icons.** The memory map, settings and online pages have a logo, favicon, Apple touch icon and app icons, and a web manifest so the online mode can be added to a home screen. Both servers serve them; the favicon used to be an empty response. The README shows the logo, also on npm.
- **`init --dry-run` says "would replace"** when it would update an entry an earlier init wrote (a bare `npx` becoming the full path, say), instead of "would add". Found testing Codex on a Mac.
- **Rules never land in a temporary clone.** A project fact offered as a rule was written into the folder Synapse last ran in. When that was an orchestrator's per-task clone (Symphony and others work in fresh clones under the system temp folder and delete them), the rule was lost or slipped into that task's pull request. Synapse now never records a folder under the system temp folder (on macOS also `/var/folders`), counts the runs seen in each other folder and writes to the one seen most that still exists. With none, the review shows the line to add by hand. An offer made by 0.3.0 that names a clone is written to the project's own folder when applied.
- **A newer fact in other words no longer leaves the old answer in charge.** "Where does Luis live?" (New York), then "Where did Luis move to?" (San Francisco): the questions differ, so both were kept and recall kept answering "New York". Now `remember` notices a newer fact that says something changed (moved, switched, no longer, now, new; or its answer names the old one) about the same subject, asked the same way, and says it may replace the older one (`mayReplace`). Until someone settles it, recall answers neither with confidence: it shows both, newest first. Review gets a proposal: apply moves the older fact to history, discard keeps both. A fact that replaces another, here or with `replaces`, also answers the old question. How-to facts that only name a change ("How do I change the address?") are left alone. The test from Google's article on agent memory (New York, then San Francisco).
- **Read-only mode.** `SYNAPSE_READ_ONLY=1` (or `mcp.readOnly` in `config.json`) lets an agent recall, search, traverse, check stats and list the review queue, and nothing else: the tools that store or change memory are hidden and refused, and the LLM fallback stores nothing. For agents that read outside content (email, web pages, webhooks), as Anthropic's guide on always-on agents recommends. The dashboard still edits everything.
- **Global rules reach Codex and Kiro.** A global fact promoted to a standing rule was written only to `~/.claude/CLAUDE.md`. It now also goes to Codex's global `~/.codex/AGENTS.md` (its `AGENTS.override.md` when Codex reads that) and to `~/.kiro/steering/synapse-rules.md`, always included, when those apps are installed. Deleting the line from CLAUDE.md, forgetting the fact or marking it wrong takes the copies out too.
- **`init` adds the reminder hook to Codex.** Codex reads user hooks from `~/.codex/hooks.json` (the same shape as Claude Code's) and adds a hook's output to the model's context, so `init` now adds the same short reminder there, naming the tools plainly. Codex asks you to trust a new hook once with `/hooks`; `init` says so. `--no-hook` skips it.
- **Dream never deletes without history.** A weak fact nobody ever recalled used to be deleted by `dream`, with no undo. It now goes to history with reason `pruned`, where it can be found (`search` with `history`) and restored.
- **Keyword mode shows on the main page.** When recall falls back to keywords (Ollama not running, or embeddings off), a banner on the memory map says so and how to fix it. Before, only the Config page did.
- **What "doesn't guess" covers.** The README now says what memory guarantees: it never gives a fact nobody taught it, and says when it doesn't know. Whether the agent then asks you or guesses is up to the agent.
- **Questions and ideas have a home:** [GitHub Discussions](https://github.com/farithjhg/synapse-brain/discussions), linked from the README and the new-issue page.
- **Hardening from an outside code review.**
  - The memory database (and its `-wal` and `-shm` files), `config.json` and the online mode's accounts database are created readable by their owner only. On macOS and Linux they used to be readable by every account on the computer. Existing files are tightened when opened.
  - A malformed `%` escape in a path answers 400 (local API) or "unknown memory" (online), not a server error.
  - A number from a query string or a tool argument that isn't a number (`limit=abc`, `topK=NaN`) falls back to the default instead of reaching SQL. Limits were already capped.
  - The secret guard no longer refuses Spanish sentences like "La clave: probar en staging": after "password", "contraseña" or "clave", the value must look like a password (a digit, a symbol, or mixed case). It now also catches Azure storage keys and SAS signatures, and long values after a named key (`AZURE_OPENAI_API_KEY=…`, `subscription key: …`).
  - A useless constant-time comparison of a hash with itself is gone from the online mode.

## 0.3.0

**Memory per project.** Upgrading changes nothing at first: every fact stored before 0.3 is global, and outside a git repository everything stays global.

- **Facts belong to a project or are global.**
  - A project is the git repository Synapse runs in, named by its remote (`github.com/owner/repo`), so every clone shares one memory. A repository without a remote is named by its folder.
  - Claude Code starts Synapse in the folder `claude` runs in, so it needs no setup. Other apps can set `SYNAPSE_PROJECT`, or the agent can pass `project` (a folder path or remote URL) to `recall`, `remember` and `search`.
- **`remember` takes `scope`** (`project` or `global`).
  - Without it, a fact about the user is global: one that says "the user", a preference, or how they want the assistant to work ("How does Ana want the assistant to handle requests?"), or one tagged `preferences`. Any other fact taught in a project belongs to that project. "How do I run the tests?" counts as a project question.
  - The result says where a fact went, and how to move it to global: remember it with `scope: "global"` and `replaces`.
  - Corrections, merges and look-alikes stay within one scope. A project fact that repeats a global fact word for word confirms the global one instead of copying it.
- **Recall answers only from the current project and global facts.**
  - Two projects can answer the same question differently, and neither is flagged as a contradiction.
  - A project fact overrides a global fact with the same question. `basis.overrides` names the global fact it overrides.
  - A close fact from another project never answers. It is listed under `otherProjects`, so the agent can check whether it holds here too.
- **`search` looks at the current project and global facts.** `allProjects` searches them all. The memory map and its search show every project, and a fact's card says which project it belongs to. `stats` counts facts per project.
- ABCD results are unchanged, with or without a project.
- **Fixed: Synapse could stop starting after a restart.**
  - Apps opened from the Dock, Spotlight or a desktop menu don't get the terminal's PATH. With Node from nvm, Homebrew or Volta, they couldn't find `npx`, so Synapse never started.
  - On macOS and Linux, `init` now saves the full path to `npx` and a `PATH` with Node's folder in every app's entry: Claude Code, Claude Desktop, Cursor, Windsurf, Copilot, Codex and Kiro. The folder comes from your PATH, not from the resolved binary, so `brew upgrade` doesn't break it.
  - Run `npx synapse-brain@latest init` again to update.
- **`init` updates entries an earlier version wrote, without `--force`.** It also leaves Claude Code alone when its entry is already right; before, a second run reported "skipped". `--force` is now only needed to replace someone else's `synapse` entry.
- **A fact marked `wrong` stops answering at once.** Before, it only lost weight and waited in Review, so a similar question could bring it back until someone looked. Now it leaves recall at once and is kept as history, like `outdated`. In Review, apply confirms it and discard restores it as it was. `curation.wrongFeedback: "discard"` keeps the old way (lower its weight only); `"apply"` retires it with nothing to review. Dream no longer flags a fact for repeated wrong marks: a live fact with wrong marks is one a person restored.
- **A fact that keeps helping is offered as a standing rule.** Helpful 5 times, never marked wrong or outdated, taught 2 weeks ago or more: dream queues a `promote` proposal. Applying it writes one line into a marked section of the project's `CLAUDE.md` (or its `AGENTS.md`), or `~/.claude/CLAUDE.md` for a global fact, so it applies every time without recall. Recall still answers it for other apps, and the fact's card shows the file. Deleting the line makes it a memory again; forgetting the fact, or marking it wrong or outdated, removes the line. Offered once per fact; never in cloud mode. Thresholds: `brain.promoteAfterHelpful`, `brain.promoteAfterDays`.
- Both come from a comment on Ownpast: delete what misled, and turn what keeps helping into something that applies every time.
- **`init --dashboard-at-login` keeps the memory map running from login.** It installs a launchd agent on macOS, a systemd user service on Linux, or a hidden Startup item on Windows, each running `synapse serve`, and starts it now. It's opt-in; `init` prints how to remove it.

## 0.2.5

Nothing to migrate. Rerun `npx synapse-brain@latest init` to get the new hook wording.

- **`feedback` takes `irrelevant`.** It means the fact may be right, but the task didn't need it. Before, an agent had to call such a fact `wrong`, which weakened a correct fact and could queue it for review, or say nothing. `irrelevant` is recorded with its query and changes nothing about the fact: not its strength, its rank or how fast it fades. The dashboard has a "Not relevant" button, and `scripts/metrics.sql` counts it. In Ownpast's published data, recalls a task didn't need were about five times as common as misleading ones.
- **The Claude Code hook asks for recall when a task starts, not before every message.** The 0.2.4 wording ("before you start on this message, call recall") encouraged recalls for replies that need no memory. Those are the main source of irrelevant recalls in Ownpast's data. `init` replaces the old hook in place.
- `docs/PLAN-0.3.md`: the plan for memory per project, a hook that adds matching facts, and trust that grows when a fact proves right.

## 0.2.4

- **`init` adds a Claude Code hook that reminds Claude to use memory with every prompt.** The CLAUDE.md note is read once, at the start of a session, and fresh sessions still skipped memory in about 1 task in 10; in a long session it fades further. `init` now adds a `UserPromptSubmit` hook to `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`) whose output, a one-line reminder to recall the user's preferences and the project's conventions before starting and to remember durable facts, Claude sees with each message. It is a single-quoted `echo`, so no process starts on every prompt. Your other settings and hooks are kept, the old file is copied to `settings.json.bak`, an invalid file is left alone, and rerunning `init` refreshes the hook instead of adding a second one. `--no-hook` skips it.
- **Dream never deletes without history.** A weak fact nobody ever recalled used to be deleted by `dream`, with no undo. It now goes to history with reason `pruned`, where it can be found (`search` with `history`) and restored.
- **Keyword mode shows on the main page.** When recall falls back to keywords (Ollama not running, or embeddings off), a banner on the memory map says so and how to fix it. Before, only the Config page did.
- **What "doesn't guess" covers.** The README now says what memory guarantees: it never gives a fact nobody taught it, and says when it doesn't know. Whether the agent then asks you or guesses is up to the agent.
- `init` honours `CLAUDE_CONFIG_DIR` for the CLAUDE.md note too.

## 0.2.3

- **`init` sets up GitHub Copilot, Codex and Kiro.** Copilot (in VS Code and the CLI) gets Synapse in `~/.copilot/mcp-config.json` (or `$COPILOT_HOME`) and the memory note in `~/.copilot/copilot-instructions.md`; it is found through `~/.copilot` or a VS Code install. Kiro gets Synapse in `~/.kiro/settings/mcp.json` and the note in an always-included steering file, `~/.kiro/steering/synapse.md`. Codex (CLI and IDE extension) gets a `[mcp_servers.synapse]` table in `~/.codex/config.toml` (or `$CODEX_HOME`), with the rest of the file left as it was, and the note in `~/.codex/AGENTS.md`. `--client copilot|codex|kiro` picks them; `--no-claude-md` now skips every note.

## 0.2.2

Two dashboard fixes. Nothing to migrate.

- **Fixed: the dashboard refused to open from a link.** Clicking http://127.0.0.1:4319 in a chat, a doc or another site answered `{"error":"cross-site requests are not allowed"}`. A top-level visit to a page now loads; the API still refuses other sites, and no other site can show the dashboard in a frame.
- **Fixed: `stats` said there was no dashboard while one was open.** When several Synapse processes share a memory (`synapse serve`, then an agent app starting its own), only the first gets the port. The others now report that process's dashboard URL, read from the runtime file it writes, while it is still running.

## 0.2.1

**Upgrade if you recall without embeddings** (no Ollama): a fact used often could answer, at 0.98, for a look-alike question. Nothing to migrate.

- **Fixed: a well-used fact could answer for its look-alikes.** In keyword recall, spreading activation capped every score at 0.98, the exact match included, and lifted linked facts up to that cap. Once recalls had strengthened the links between same-shaped questions ("¿Qué es el Guatita?", "¿Qué es el Encebollado?"), the most-used fact tied with the exact match and was returned for it, at 0.98. Spreading now never lowers a score and never lifts a fact to the score of the fact it spreads from. On ABCD (keywords only), recall answers less often (6% of questions, was 24%) and is right far more often when it does (77%, was 53%); the right procedure is ranked first for 52% (was 41%). Recall with embeddings does not spread and is unchanged.
- `scripts/metrics.sql` / `scripts/metrics.sh`: hit rate per day and week, latency, questions still unknown, most and least used facts, read from a memory with DuckDB (read-only, safe while Synapse runs; DuckDB is not a dependency).

## 0.2.0

**Upgrading from 0.1.x:** your memory is migrated automatically the first time 0.2.0 opens it. One behaviour changes: an agent marking a fact "outdated" now takes it out of recall at once (restore it from the review queue). To keep the old weight-only behaviour, set the staleness policy to "Only lower their weight" in Config & security.

- **Replacing a fact is explicit.** `remember` takes `replaces` (a fact id or exact question): the old fact leaves recall and stays readable as history.
- **"Outdated" takes a fact out of recall at once.** It used to only lower its weight, so a stale fact kept winning until someone reviewed it. With the default policy the review queue can restore it; the staleness policy `discard` keeps the old behaviour.
- **Corrections keep the earlier answer.** Teaching the same question with a new answer, applying a correction or a look-alike merge, resolving a contradiction, and removing a stale or wrong fact now move the old answer to history instead of deleting it. `forget` still deletes, history included.
- **Answers say how old they are.** `recall` returns `taught` (for example "3 months ago") and up to three earlier answers; the map shows both. Teaching the same answer again counts as confirming it. Memories from earlier versions take the fact's creation time, so old facts may look older than they are.
- `search` with `history: true` also searches retired facts and earlier answers.
- **`init` makes Claude Code use its memory.** It adds a short note to `~/.claude/CLAUDE.md` (between `synapse:start` / `synapse:end` markers, with a `.bak`; skip with `--no-claude-md`). Fresh Claude Code sessions checked memory before a task in 2 of 10 tasks without the note and 9 of 10 with it.
- Fixed: consolidation reset every fact's "last changed" time, so facts never recalled were never flagged as stale.

## 0.1.1

- Listed in the official MCP Registry as `io.github.farithjhg/synapse-brain` (`server.json`, and `mcpName` in `package.json`).
- Online landing page fits phone screens: the sign-up form no longer runs past the right edge below about 430px wide.

## 0.1.0

First public release.

- MCP server over stdio and Streamable HTTP: `recall`, `remember`, `search`, `traverse`, `relate`, `feedback`, `review`, `forget`, `dream`, `stats`.
- **Recall:**
  - Answers only when one fact clearly wins; otherwise "uncertain" or "unknown".
  - Guards against look-alike questions ("boiling point of tungsten" vs "of water").
  - Local embeddings through Ollama when available, keywords otherwise.
- **Memory map:** a live view of every fact and link, with review queue, feedback and editing.
- **Online mode (`synapse cloud`):** sign-up, a private link per memory, remote MCP and a hosted map.
- **Local setup:** `synapse init` for Claude Code, Claude Desktop, Cursor and Windsurf, and `synapse demo`.
- **Safety:**
  - Secrets are refused at write time.
  - The LLM fallback is off by default, and its answers are held for review.
- **Online hardening:**
  - Reaching the open-memory cap closes only the least recently used memory, never one that is answering a request.
  - Each message in an MCP batch counts toward the per-minute limit; batches are capped at 50.
  - `X-Forwarded-For` and `X-Forwarded-Proto` are ignored unless `SYNAPSE_TRUST_PROXY=1`, so the sign-up limit cannot be dodged.
  - `synapse cloud` warns when `SYNAPSE_PUBLIC_URL` is not set.
- The CLI no longer prints Node's SQLite experimental warning.
- **Scale:** recall in about 2 ms at 10,000 facts and 24 ms at 100,000 (keywords).

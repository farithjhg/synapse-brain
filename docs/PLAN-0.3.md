# Plan for 0.3: memory per project, recall in the hook, trust that grows

Written 10 December 2026, after reading Ownpast 0.8.0's code next to ours. Ownpast is a local memory for Claude Code. Its design separates memory by repository, controls recall with hooks, and scores how far each memory can be trusted. These three items take what works there and fit it to how Synapse recalls: a search with a confidence check, in every agent app.

0.2.5 already ships the first step: an `irrelevant` verdict in `feedback`. It records a recall the task didn't need, without counting it against the fact.

## 2. Memory per project (the largest gap)

**Status: done in 0.3.0.** Claude Code was checked and starts the MCP server in the folder it runs in. Workspace roots were not used: the folder, `SYNAPSE_PROJECT` and a `project` argument cover the apps. Two changes from the design below:
- The rule for facts about the user only matches "the user" and preferences. "I" and "my" also matched questions like "How do I deploy?", and on ABCD inside a repository that lowered precision from 77.2% to 75.4%.
- The review queue does not list facts the rule placed. Each `remember` result says where the fact went and how to move it.

**Problem.** Every fact lives in one pool. When a project A convention is the best match for a question asked in project B, it is returned as the answer. Ownpast avoids this with layers (global, a group of repos, one repo, personal), and shows each repo only its own layers.

**What changes for the user.**

- Facts taught inside a project belong to that project.
- Preferences and general rules ("uses pnpm", "answers in Spanish") stay global.
- Recall in project B uses B's facts and the global ones. A fact from project A is never the answer there. It can show up only as a possible match, labelled with its project.

**Design.**

- **A `scope` on every fact.** The value is `global` or `project:<key>`. It is stored as a column, not a tag, so recall can filter on it cheaply. Existing facts become `global`, so nothing changes until a fact is taught with a project.
- **The project key.** It is the normalised git remote URL (`github.com/owner/repo`), so two clones of one repo share memory. A folder without a remote uses its absolute path.
- **How the server learns the project, in this order:**
  1. A `project` argument on `recall`, `remember` and `search`.
  2. The MCP client's workspace roots, if the client sends them.
  3. The folder the server was started in.

  This must be checked app by app before building. Claude Code starts the server in the project folder; Claude Desktop has no project, so everything stays global there.
- **`remember` decides between project and global.**
  - The agent can pass `scope`.
  - Otherwise, facts about the user (preferences, people) go global and facts about code (conventions, setup, fixes) go to the current project.
  - Use the agent's explicit choice when given. The heuristic only sets a default, and the review queue shows facts it placed.
- **Recall.**
  - Candidates are the current project's facts plus the global ones.
  - A fact from another project can only be "uncertain", never the answer.
  - If a project fact and a global fact give different answers, the project fact wins, and the result says it overrides the global answer.
- **Look-alikes and contradictions** are checked only within the same scope. The same question in two projects is not a contradiction.
- **Dashboard.** Add a project filter and colour facts by scope. Moving a fact to another scope is a review action.
- **Cloud.** Unchanged: each user's database file gets the same column.

**Tests.**

- The same question with different answers in two projects: each project gets its own answer, and neither is flagged as a contradiction.
- A fact from another project is never the answer.
- A global fact answers everywhere.
- A project fact overrides the global one.
- Existing databases migrate to `global` with no change in recall: ABCD numbers must stay the same.

**Open questions.**

- Does each app send workspace roots? Check Claude Code, Cursor, Copilot, Codex and Kiro.
- Should "a group of repos" (Ownpast's middle layer) exist? Leave it out until someone asks.

**Size.** The largest of the three items: a database migration, changes to `remember`, recall and the review checks, the dashboard, and docs.

## 3. A hook that adds the matching facts, not just a reminder (done in 0.4.0)

**Problem.** The 0.2.4 hook reminds Claude to recall, but Claude still decides whether to. Ownpast goes further: its hooks put opened memories into the context and block reading memory any other way. Their data also shows the cost of recalling too much: 123 of their 151 "irrelevant" judgements were memories opened for a step the task never reached.

**Design.**

- **Opt-in at first: `synapse init --hook=recall`.** The default stays the reminder (reworded in 0.2.5 to "when this message starts a task").
- **On each message, the hook runs `synapse hook prompt`.** It reads the prompt from the hook's input, and the project from its `cwd`, which makes item 2 work here.
- **It searches with the prompt and adds only facts recall would answer with.** That means facts that pass the confidence check, at most 3. Each comes with its id and age, with a line saying to call `feedback` on each one used.
  - If nothing passes, it prints nothing. No "uncertain" lists, so no noise.
  - Short follow-up messages ("ok", "thanks", under about 4 words) are skipped.
- **Speed.**
  - The hook must answer in well under a second.
  - Keyword recall from SQLite is fast. Embeddings need Ollama, so the hook uses them only if Ollama answers within about 150 ms, and otherwise falls back to keywords.
  - The cost of starting Node on every message must be measured. If it is too slow, the hook asks the running MCP server's local HTTP API instead of starting its own process.
- **Logging.** Each injection is logged as a recall with `source: 'hook'`, so metrics can compare hook recalls with agent recalls. Together with `irrelevant` feedback, this shows whether injecting helps or adds noise.
- **Other apps.** Copilot, Codex and Kiro have no prompt hooks like this, so they keep the instruction note. Say so in the README.

**Tests.**

- The hook prints only facts that pass the confidence check.
- It prints nothing when nothing matches, and for short follow-ups.
- It works without Ollama.
- It finishes under a set time on a memory of about 1,000 facts.

**Decision before building.** Measure, on a real memory, how often confident matches turn out irrelevant. Make `recall` the default hook only if that rate is low (under about 1 in 5).

**Done in 0.4.0, differently in three ways.** The recall hook is on by default, next to the reminder, because fresh sessions with it did what was asked of memory in 16 of 16 tasks; the irrelevant rate on a real memory was not measured first. Hook recalls are logged with the client `claude-code hook` (`stats` → `activity.byClient`) rather than `source: 'hook'`, so that rate can now be read from `irrelevant` feedback on them. A `Stop` hook was added too, which asks for a next step when a session changed files. Starting Node was cheap (about 100 ms) but starting npx was not (0.7 to 1.1 s), so an npx install runs the cached package's cli.js with node directly, not the HTTP API. Timed at about 120 to 150 ms on a small memory; the 1,000-fact timing is still to do.

## 4. Trust that grows when a fact proves right

**Problem.** Today a fact's trust only falls: with age (shown as `taught`, and queued for review when stale) and with `wrong` or `outdated` feedback. A fact confirmed by use a hundred times looks the same as one taught yesterday and never used. Ownpast gives each memory a score:

- It starts from where the memory came from: 1.0 for something measured or decided by the user, 0.75 for something inferred.
- It loses 0.2 every 30 days.
- Each time the memory proves right, the 30-day clock restarts.
- The score maps to a label: certain, likely, uncertain or stale.

**Design.**

- **Where a fact came from.** `remember` takes `source` values `user` (the user said or decided it), `observed` (read in code or output) or `inferred` (the agent concluded it).
  - Starting trust: user 1.0, observed 0.9, inferred 0.75.
  - Old `source` labels are mapped onto these.
- **A trust score of 0 to 1.** Computed from the starting trust and the time since the fact was taught or last confirmed. A `helpful` verdict counts as a confirmation and restarts the clock. `irrelevant` counts for nothing.
- **Facts about code lose trust faster.** Code changes, so these facts carry a shorter clock than facts about the user. This uses item 2's scope: project facts lose trust faster than global ones.
- **What it changes.**
  - Recall returns `trust: {score, level}` next to `taught`.
  - A fact at level `stale` can't be the answer: it shows as uncertain, with a suggestion to check it. This replaces today's fixed staleness rule with one that adjusts per fact.
  - The dashboard shows the label on each fact.
- **It does not change ranking.** Only whether a fact may answer. This keeps ABCD numbers comparable and stays true to the main promise: say "not sure" instead of guessing.

**Tests.**

- A fact confirmed often stays `certain` over time.
- A fact that is never used drops to `stale` and stops answering, but is still found by search.
- `inferred` starts lower than `user`.
- `irrelevant` feedback changes nothing.

## 5. A wrong fact stops answering at once (done in 0.3.0)

Added 11 December 2026, after a comment on Ownpast: "The ones that misled should get deleted, not just ranked lower, or they'll come back on the next similar prompt."

**Problem.** `outdated` already takes a fact out of recall at once. `wrong` does not: with the default policy (`wrongFeedback: 'review'`) it only cuts strength (×0.6) and confidence (×0.7) and queues a proposal. Until someone reviews it, the fact still answers recall, and a similar question can bring it back.

**Design.**

- `wrong` works like `outdated`. The fact leaves recall at once and is kept as history.
- The review proposal now undoes, not confirms. Apply keeps it retired. Discard restores it, for the case where an agent marked a right fact as wrong.
- Don't delete it outright. History with undo covers an agent's mistake, and the fact still stops answering.
- `wrongFeedback: 'apply'` retires it with no proposal. `'discard'` keeps the old way: lower the fact's weight only.

**Tests.**

- After `wrong`, recall no longer returns the fact, but search with history does.
- Discarding the proposal restores the fact with its scope and strength.
- `wrongFeedback: 'discard'` only lowers the fact.

## 6. A fact that keeps helping becomes a rule (done in 0.3.0)

Added 11 December 2026, from the same comment: "If a memory keeps getting recalled and keeps helping, I'd stop treating it as a memory and turn it into a hook, lint rule, or test. Then it applies every time instead of depending on retrieval."

**Problem.** A `helpful` verdict only raises a fact's strength. A fact that helped twenty times still depends on the agent calling recall and on the search finding it.

**Design.**

- **When a fact qualifies.** At least 5 `helpful` verdicts, no `wrong` or `outdated`, and taught at least 2 weeks ago. The exact numbers are settled on real feedback. The dream step queues a proposal of a new kind, `promote`.
- **Two kinds of rule.**
  - A convention or preference ("use pnpm", "commit messages in English"). Applying the proposal writes it as one line in a marked Synapse section of the project's `CLAUDE.md` or `AGENTS.md`, or the global one for a global fact. `init` already writes these files.
  - Something code can check (a format, a forbidden import). The proposal suggests a lint rule or a test, and the agent writes it. Synapse writes no code itself.
- **After promotion.** The fact is marked as promoted, with its file. Recall still answers it: Cursor, Kiro or Codex may not read that file, so taking it out of recall would lose it there. If the line is deleted from the file, it becomes a plain memory again. Forgetting it, or marking it wrong or outdated, removes the line.
- **Always a proposal, never automatic.** Each line in `CLAUDE.md` costs context in every session. Only facts that apply to almost every task in that project belong there. The person decides.

**Tests.**

- A fact with enough `helpful` and no `wrong` gets a `promote` proposal. One with a `wrong` does not.
- Applying it writes the line once, inside the Synapse section, and keeps the rest of the file.
- A promoted fact still answers recall, marked with its file.
- Deleting its line demotes it; forgetting or retiring it removes the line.

## 7. From an outside review (11 December 2026)

Another LLM reviewed the product and listed eight points. Each was checked against the code. Two were wrong or out of date:

- **"`remember` with the same question is a silent last-write-wins."** Not true: a corrected answer keeps the earlier one in history, with its date and the reason `corrected`, and the `history` tool shows it.
- **"Keyword mode drops precision from 86% to 53%."** The numbers are wrong. On ABCD, keyword mode is right 77% of the time when it answers, but it answers only 6% of the time (57% with embeddings). It fails safe: it says "don't know" far more often, not the wrong thing.

Hosting an instance for non-developers, OAuth and the limits of the online mode are product decisions for a public launch, not defects. They stay out of this plan.

The rest holds. In order:

### 7a. A personal-memory benchmark, in English and Spanish

**Problem.** Abstention is the main promise, and its thresholds (`marginThreshold` 0.022, `semanticFloor` 0.5) were tuned on ABCD: routing to 55 procedures. In personal memory most facts are unique. With no rival that gives a different answer, the margin decides nothing and only the absolute floor is left, the weaker check. Nobody has measured how often Synapse says "I know" when it doesn't there. Nothing has been measured in Spanish either.

**Design.**

- A small set of personal facts (preferences, conventions, people, decisions), each with questions that it answers, paraphrased, and questions that it doesn't answer but look close.
- The same set in English and in Spanish.
- Measured per language and per mode (keywords, embeddings):
  - abstention: a question with an answer gets "don't know";
  - confusion: a question with no answer gets one, or a question gets the wrong fact.
- A script next to `scripts/abcd-mcp-eval.mjs`, run through the real MCP server.

**Decision.** Change the thresholds only if this set shows a problem, and keep ABCD's numbers next to it so neither gets worse unnoticed.

### 7b. Dream never deletes without history (done in 0.3.1)

**Problem.** Dream prunes a fact with `deleteNeuron`: no history, no undo. It is the only path besides `forget` that leaves nothing behind. The risk is small (dream runs only when asked, and prunes only facts never recalled whose strength fell under 0.06, about 220 consolidations from the start), but it breaks the promise that every change can be undone.

**Design.** Prune by retiring the fact to history with reason `pruned`, so it can be found and restored. The dream report keeps its `prunedNeurons` count.

**Tests.** A pruned fact is in history and `restore` brings it back.

### 7c. Keyword mode is visible where people look (done in 0.3.1)

**Problem.** When Ollama is not running, recall falls back to keywords. The Config page says so, and each answer carries `basis.scoring`, but the memory map's main page doesn't. A person can think they have recall by meaning and get keywords, which answer about a tenth as often.

**Design.** A banner on the main page while recall uses keywords, with the same hint the Config page gives (install Ollama and pull the model, or start it).

### 7d. Say what "doesn't make things up" covers (done in 0.3.1)

**Problem.** The README says "your AI asks you instead of guessing". Synapse can't promise that: when memory says "don't know", the agent may still answer from what it knows and guess.

**Design.** Say what memory guarantees: it never gives a fact nobody taught it, and when it doesn't know, it says so. Whether the agent then asks or guesses is up to the agent. Check the README, the MCP instructions and the launch kit for the same claim.

### 7e. Spanish in keyword mode

**Problem.** Keyword mode has English stopwords and an English stemmer only. In Spanish, "que", "de", "la" or "para" count as content words, and "despliegue" and "desplegar" don't meet. Keyword recall in Spanish is weaker than any published number.

**Design.** Add Spanish stopwords and light Spanish stemming. Measure the gain with 7a's Spanish set before and after. ABCD must stay the same.

## 8. Memory for agents that work alone: loops and parallel agents

Added 11 December 2026. Two prompts:

- A friend's answer to "every tool needs memory so you don't repeat everything": "No, what's in now is loops." A loop runs an agent again and again until a task is done, each pass usually starting with a clean context.
- Eric Risco's video "Los 5 finales que nos esperan a los programadores", on Google DeepMind's "Organizing Intelligence". It measures AI on two dials, how good each agent is and how well agents coordinate, and argues the second is what's missing: two subagents run in parallel do their own work well, then clash at merge because they never shared what they knew.

**Claim to test.** Agents that work alone need memory more, not less:

- **Loops.** Each pass starts clean on purpose. Whatever a pass learned is lost unless it is written down. Loops that work already keep notes by hand (`progress.md`, `AGENTS.md`). Synapse would keep what was learned across passes, and across loops on later days.
- **Parallel agents.** A memory every agent reads and writes is a way to pass context without talking directly. Synapse already lets several agents and apps share one memory.
- **Nobody watching.** In a loop no person checks each step, so a memory that guesses spreads its error pass after pass. Saying "don't know", history with undo and changes a person decides (item 6) matter more here than in a chat.
- **Item 6 fits.** A fact that keeps helping is written into the `CLAUDE.md` or `AGENTS.md` that a loop reads on every pass.

**Measure before claiming it.** Two experiments on real tasks, each run with and without Synapse:

- **8a. A loop.** The same multi-step task in a repository, run as a loop of fresh-context passes. Count the mistakes a pass repeats that an earlier pass already solved (a missing variable, a wrong command, a convention), and the passes and time to finish. Then a second, similar task the next day: count what the second loop rediscovers.
- **8b. Two parallel agents.** Two subagents on parts of one change in the same repository (for example backend and frontend of one feature). Count merge conflicts, inconsistencies found at merge (names, contracts, conventions) and the fixes needed after. With Synapse, both remember what they decide and recall what the other decided.

**What would change.** If both show a clear gain, "memory for agents that work alone" becomes the launch angle, with these numbers in the README next to ABCD. If not, it doesn't get claimed. Either way, what the experiments show is missing (for example, memory that announces a new fact to the other agents, or a fact that belongs to one run of a loop) becomes its own item.

## 9. From the Anthropic and OpenAI resources (12-13 December 2026)

Read after 0.3.0 shipped: Anthropic's "Building always-on agents" (13 Nov 2026), OpenAI's Cookbook guides on agent memory, and the openai/skills, openai/codex, openai/openai-agents-python, openai/symphony and openai/mcp-extensions repositories; on 13 December also openai/codex-plugin-cc, openai/codex-security, openai/openai-agents-js, openai/evals and openai/openai-realtime-agents.

**What they confirm.** Both companies draw the line Synapse draws. Anthropic: memory "should only hold what the agent can't look up again", including user preferences "or any corrections they've given"; status lives elsewhere, as a pointer. OpenAI's Cookbook: "Use memory for stable process lessons and user preferences. Keep case-specific facts in reviewed artifacts", and "inspect generated memory before relying on it". Codex's own docs recommend asking the agent to update AGENTS.md after a correction "so future sessions inherit the fix", which is what item 6 automates.

**Where Synapse stands apart.** Claude Code and Codex now ship their own memory, each inside its own app. Claude Managed Agents hosts a memory store. Synapse is the one memory shared across apps and agents (the Kiro correction answering in Claude Code). That is the message.

### 9a. Read-only mode (done in 0.3.1)

**Problem.** Anthropic's guide stresses a read-only store when the agent handles external content (emails, webhooks, web pages). A malicious text could otherwise make an agent remember something false. Synapse has no such mode, and agents that work alone (item 8, Symphony) make it matter.

**Design.** `SYNAPSE_READ_ONLY=1` (and a config setting) hides `remember`, `forget`, `relate`, `feedback` and `review`'s apply and discard, and refuses them if called. `recall`, `search`, `traverse` and `stats` still work. The MCP instructions say memory is read-only here.

**Tests.** In read-only mode the write tools are not listed and refuse when called; recall still answers.

### 9b. Rules never land in a temporary clone (done in 0.3.1)

**Problem.** Item 6 writes a promoted project fact into the project's CLAUDE.md or AGENTS.md, at the folder Synapse last ran in. Symphony (and other orchestrators) run each issue in a fresh clone under a temp folder that is deleted when the issue closes. A rule would be lost there, or slip into that issue's pull request unasked.

**Design.** Don't record a project folder under the system temp folder, or one that a later run shows is gone. Prefer the folder seen most often. With none left, the `promote` proposal says it can't be written here and shows the line to add by hand.

**Tests.** A project seen only in a temp folder gets no rule written; a proposal shows the line instead.

### 9c. Codex and Kiro get the same setup as Claude Code (hook and global rules done in 0.3.1; the end-to-end Codex test is pending)

- **Hook.** Codex has `UserPromptSubmit` hooks (`~/.codex/hooks.json` or `[hooks]` in `config.toml`), and their output reaches the model as context, as in Claude Code. `init` adds the same reminder there. Codex asks the user to trust new hooks with `/hooks`; `init` says so.
- **Global rules.** Item 6 writes global rules only to `~/.claude/CLAUDE.md`. Write them also to `~/.codex/AGENTS.md` and to a Synapse file in `~/.kiro/steering/` when those apps are set up, so the rule reaches every app.
- **A real test on Codex first.** Connect 0.3.0 to Codex and check: the entry `init` writes, whether Codex starts the server in the repository folder (memory per project depends on it; Codex has a `cwd` option, which suggests it may not), and recall and remember from a Codex session. Fix what fails before the rest.
- **First results (13 December 2026, on a Mac, Codex CLI 0.175.0).** `codex mcp list` sees the server and shows no `cwd`, so memory per project depends on Codex starting it in the repository folder (still to check with `codex exec`). `init --dry-run` says "would add" when it would replace an older entry (bare `npx` instead of the full path): the dry run should say "would replace", as the real run does.

### 9d. Many agents on one memory (done for 0.3.2)

**Problem.** Symphony runs one Codex per issue, in parallel; each starts its own Synapse on the same SQLite file. WAL and a 5-second busy timeout should cope, but it has never been tested under that load.

**Design.** A test with 10 processes remembering and recalling at once: no lost writes, no "database is locked" errors reaching the agent, recall times stay reasonable. Fix what it shows.

**Results (15 December 2026, `scripts/many-agents.mjs`).** It found two errors that reached the agent: "database is locked" at start-up (WAL was set before the busy timeout) and "UNIQUE constraint failed" when two processes linked the same facts at once. Both fixed. Then: no lost writes in ten runs of 10 processes × 30 facts and three of 20 × 50; recall median 15 ms with 10 writers, about 100 ms with 20 (each process reloads after the others' writes). Found on the way: in keyword mode "service 0-1 of agent 0" and "service 1-0 of agent 1" have the same words and merge as one question. Word order (and numbers) should count; see 7e.

### 9e. Symphony as the test bench for item 8b

Every Symphony workspace is a clone of the same repository, so memory keyed by git remote already shares one memory across them. Run item 8b there: several similar issues on a test repository, with and without Synapse, counting what one agent rediscovers that another already learned. Depends on 9c (Codex) and 9d (many processes).

### 9f. Skills

- **A Synapse skill** (the open Agent Skills format, used by Codex and Claude Code): when to recall, what to remember, how to give feedback, when to pass `scope: "global"`. It loads when a task starts instead of sitting in context. It can ship in the Codex plugin (9g).
- **Promote to a skill, not only to a line.** Several facts that keep helping on one topic (how to deploy this repository) could be offered as one skill, loaded only for that kind of task, instead of several lines in CLAUDE.md read in every session. After item 6 has real use.

### 9g. A Codex plugin

A Codex plugin can bundle an MCP server, hooks and skills in one install, and appears in its catalog. A "synapse" plugin: the server, the reminder hook and the skill. Check the current plugin format first (openai/skills is deprecated in favour of the Plugins repository).

### 9h. Agents SDK example and a Cookbook guide

The OpenAI Agents SDK accepts MCP servers, so its agents can use Synapse today. Its `Sessions` keep short-term history; long-term memory is left to each app. An example in this repository (`examples/openai-agents-sdk/`): an agent that keeps a correction between two runs, with `SYNAPSE_PROJECT` set, since the SDK starts the server from the app, not the repository. Then a guide for the OpenAI Cookbook, which takes community contributions (the SDK itself doesn't take outside pull requests).

### 9i. The message

README and launch kit lead with "one memory shared by your AI apps and agents", citing the two guides above for where the line between memory and status goes.

### 9j. ChatGPT, later

OpenAI's MCP Extensions let a remote MCP server feel native in ChatGPT: a sidebar entry (the memory map), composer mentions (add a fact to a message), forms (approve the review queue). It is the road to people who don't code. It needs the online mode with OAuth and account recovery first, and works only in ChatGPT, so it waits.

### 9k. Claude Code and Codex on one memory (codex-plugin-cc)

**Why.** OpenAI's `codex-plugin-cc` (about 36k stars) lets Claude Code hand work to Codex in the same repository: `/codex:review`, `/codex:rescue`, `/codex:transfer`, and an optional `Stop` hook where Codex reviews each Claude answer. `/codex:transfer` moves the conversation history, not what was learned. With Synapse set up in both, they share the project's memory: a correction given to Claude answers in Codex, and the other way round. It is the clearest demo of "one memory shared by your AI apps" (9i).

**Test.** With 9c done: Claude Code remembers a project fact and a correction, `/codex:rescue` gets a task that needs them, and the Codex run recalls them (same project key, since both start in the repository). Then the reverse. A findings note from the review gate can be remembered as a correction.

**Then.** A README paragraph, "Claude Code and Codex, one memory", and a post with the test as evidence.

### 9l. A security scan of Synapse

OpenAI's `codex-security` (`cs scan .`) finds, validates and fixes vulnerabilities. Run it on Synapse, which writes CLAUDE.md and AGENTS.md files (item 6), serves a local dashboard and, in the online mode, holds other people's memory. Fix what it confirms; note in the changelog that the scan was run.

### 9m. The Agents SDK example in JavaScript

The Agents SDK also ships for JavaScript (`@openai/agents`, with MCP and Sessions). Synapse is Node, so the example in 9h is written in JavaScript first; Python after, if asked.

Read and left out: `openai/evals` (our ABCD eval already measures what matters, and the registry now takes only model-graded YAML evals) and `openai/openai-realtime-agents` (a voice demo).

## 10. A newer fact in other words replaces the old one (14 December 2026; done in 0.3.1)

**Source.** Google's "Why your AI agent keeps forgetting" (dev.to, Frank Guan, Nov 2026), the companion to Gemini's Memory Bank: "RAG is still the right tool for searching a knowledge base. Memory is a different job: keeping facts about a user current as they change." Its test: "I'm in New York", later "I moved to San Francisco", then "Where do I live now?". Commenters asked for a correction path and a `superseded_by` field, which Synapse has (feedback `wrong`, `replaces`, history).

**Problem.** Run on 0.3.0:

| Case | What the agent stores | "Where does X live now?" |
|---|---|---|
| A | The same question with the new answer | San Francisco (New York kept as history) |
| B | Another question ("Where did Luis move to?"), no `replaces` | **New York**, as a confident answer |
| C | Another question, with `replaces` | San Francisco |

B is the likely one: the agent words the move differently and forgets `replaces`. Synapse stores it without a word and keeps answering the old fact.

**Design.**
- **On remember.** When a new fact is about the same subject as a stored one (its question matches the stored fact's well) and the answers differ, the result says so: `mayReplace: { id, question }` and a line "This may replace "Where does Luis live?". If it does, remember again with replaces." Nothing is retired on a guess.
- **On recall.** When two matching facts about the same subject disagree, recall returns no confident answer: both are shown, newest first, and the note asks the agent to pick and pass `replaces`, or ask the user.
- **In review.** The conflict is a proposal at once, kind `conflict`: apply retires the older fact (replaced by the newer, which then also answers the old question), discard keeps both. (Done in 0.3.1.)

**Tests.** Case B: remember warns; recall gives no confident "New York"; applying the proposal makes "San Francisco" the answer and keeps "New York" as history. Two facts on different subjects that share words (where Luis lives, where Luis works) raise no conflict. The case joins the personal-memory benchmark (7a).

## 11. From an outside code review (14 December 2026, issues #19–#22)

A review of `http.js`, `cloud.js`, `secrets.js` and `credentials.js`. Fixed in 0.3.1: memory files readable by their owner only, a 400 instead of a 500 for a malformed path, numbers that aren't numbers, the secret guard's Spanish false positives and Azure keys, a useless comparison. Left for later:

### 11a. A local token for the memory map (done for 0.3.2)

**Problem.** The local API has no login. Programs of the same account can read `synapse.db` directly, so a token doesn't help there; it helps on a computer shared with other accounts, which can reach `127.0.0.1:4319`.

**Design.** A random token in `runtime.json` (owner only). `synapse open` and the link `init` prints pass it once in the URL fragment; the page keeps it and sends it in a header. Requests without it get 401. The MCP server (stdio) needs none.

**Tests.** Without the token, the API answers 401; with it, as today. The page opened by `synapse open` works.

### 11b. A cap on accounts in the online mode (done for 0.3.2)

**Problem.** Sign-up allows 10 memories per hour per address and has no total cap, so a public server's disk can fill.

**Design.** `maxAccounts` (default 1,000) and a free-disk floor: past either, sign-up answers 503 with a plain message, and the server logs it. No automatic deletion of inactive accounts: it is someone's memory. An `admin` command lists inactive ones for the operator to remove.

**Tests.** Sign-up past the cap answers 503; existing memories keep working.

### 11c. Split brain.js

**Problem.** One file of about 2,400 lines holds the `Brain` class: recall, remember, curation, rules, embeddings, dream. It is hard to review.

**Design.** Move recall, remember, rules and dream into their own modules that take the brain, as `context.js` already does, with no change in behaviour. The tests are the safety net; ABCD must give the same numbers.

## 12. A server that never starts is loud (15 December 2026, issue #24; done for 0.3.2)

**Problem.** Reported on Reddit by u/QuanTradin: when the server never starts, nothing tells the user. The agent app shows it as failed (Claude Code in `/mcp`), or the agent quietly works without memory. launchd failures only go to `dashboard.log`. The usual cause is a Node or OS update that moves `node` or `npx` behind an entry `init` wrote earlier; the launchd PATH fix in 0.3.0 only helps entries written since.

**Design, in this order** (doctor first, as suggested: the hook only speaks inside an app that already loaded the server):

1. `synapse doctor`: for each entry `init` wrote (Claude Code, Codex, Cursor, Claude Desktop, Kiro, the login plist), check that the command exists and that the server answers an MCP `initialize` within a few seconds. One line per app, and the command that fixes it (usually `init` again).
2. A check on a timer, set up by `init --dashboard-at-login` (launchd on macOS, the Startup folder or a scheduled task on Windows, systemd user timer on Linux). Its result shows on the memory map as a banner, like the keyword banner. When `node` or `npx` itself is gone, a Node check can't run, so the timer starts with a shell check that shows a system notification.
3. The hook reminder also tells the agent to say plainly when the Synapse tools are missing.

**Tests.** Doctor on a fake home with a good entry, a missing command and a server that exits at once. The hook text stays safe to quote.

## 13. Synapse inside Xirp (17 December 2026)

Xirp (Spotify, public beta since August 2026, macOS) runs Claude Code, Codex, Gemini CLI, Cursor and Pi in parallel sessions, one git worktree each, and can switch the agent mid-task. Its shared context across a team needs Spotify Portal. It starts each agent with its own config, MCP included, so Synapse works there with no setup: tested with Codex (remember, then recall from memory).

**Found by the test (fixed in 0.3.4):** a passphrase got past the secret check, and Codex marked a fact helpful a minute after teaching it, raising its strength. Codex's own review of this plan in the same session made the same point: trust from helpful feedback is the agent's word, not an independent confirmation, and needs the most scrutiny before it affects answers.

**Still to do:**
- Cross-agent in Xirp: teach in a Claude Code session, ask in a new Codex session (no shared history). A screenshot for the README.
- A README line: "Works inside Xirp sessions; `init` is enough".
- Idea: at the end of a session, offer facts for review (Xirp turns sessions into documentation; Synapse would keep only checked facts).
- From Codex's review: measure recall on personal facts, not only ABCD, before changing thresholds; define what counts as confirmation before trust affects answers.

## Order

1. **0.2.5:** the `irrelevant` verdict and the reworded hook (done). Collect a few weeks of feedback.
2. **0.3.0:** memory per project (item 2), a wrong fact stops answering at once (item 5), a fact that keeps helping becomes a rule (item 6). Done. The promotion thresholds (5 helpful, 14 days) get tuned on real feedback.
3. **0.3.1, small fixes and safety, in this order:**
   1. The real test on Codex (9c), first: it may turn up fixes that belong in 0.3.1. Then Claude Code and Codex on one memory through codex-plugin-cc (9k), with its README paragraph and post. The dry run says "would replace" when it would replace an entry.
   2. Rules never land in a temporary clone (9b): it is a bug in a released feature.
   3. A newer fact in other words replaces the old one (item 10): it is the test people use to judge a memory.
   4. Read-only mode (9a).
   5. Global rules in Codex's and Kiro's files too, and the Codex hook in `init` (9c).
   6. Dream never deletes without history (7b), keyword mode visible on the main page (7c), and the wording of what "doesn't make things up" covers (7d).
   7. A security scan with codex-security (9l), before the release. The small fixes from the outside code review (item 11) are in.
4. **0.3.2:** `synapse doctor` and the check on a timer, then the hook line (item 12); a local token for the memory map (11a) and a cap on online accounts (11b); many agents on one memory (9d), the Synapse skill and the Codex plugin (9f, 9g), the Agents SDK example in JavaScript (9h, 9m), and the message (9i).
5. **0.3.x, measure:** the personal-memory benchmark in English and Spanish (7a), then Spanish in keyword mode (7e). Before any threshold change.
6. **0.3.x, measure:** the loop and parallel-agent experiments (item 8), with Symphony as the bench for 8b (9e). They decide whether the next launch talks about agents that work alone. The Cookbook guide (9h) follows them.
7. **0.3.x:** trust that grows (item 4), then the recall hook (item 3), opt-in, made the default only if the measurement supports it. Codex can call an MCP tool from a hook, which may make item 3 simpler there.
8. **When it is quiet:** split brain.js (11c), with ABCD before and after.
9. **Later:** promote to a skill (9f), after item 6 has real use; ChatGPT through MCP Extensions (9j), after the online mode has OAuth.

## What we don't copy

- **Recall by an index the agent reads.** It costs context in every session and grows with the memory. Our search with a confidence check stays.
- **Blocking other memory.** Ownpast blocks Claude Code's own auto-memory. That's acceptable for a Claude Code-only tool, but it's too invasive for a memory shared across apps.
- **Memory as files in Git.** It's easier to inspect by hand, but it would give up SQLite's search, history and the cloud mode. An export to markdown would give most of the benefit, and can be added later if people ask.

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

## 3. A hook that adds the matching facts, not just a reminder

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

## Order

1. **0.2.5:** the `irrelevant` verdict and the reworded hook (done). Collect a few weeks of feedback.
2. **0.3.0:** memory per project (item 2). The other two depend on it: the hook uses the project, and facts about code lose trust faster.
3. **0.3.0:** a wrong fact stops answering at once (item 5) and a fact that keeps helping becomes a rule (item 6), both added before the release. The promotion thresholds (5 helpful, 14 days) get tuned on real feedback.
4. **0.3.x:** trust that grows (item 4). It is small once item 2 exists.
5. **0.3.x:** the recall hook (item 3), opt-in, made the default only if the measurement supports it.

## What we don't copy

- **Recall by an index the agent reads.** It costs context in every session and grows with the memory. Our search with a confidence check stays.
- **Blocking other memory.** Ownpast blocks Claude Code's own auto-memory. That's acceptable for a Claude Code-only tool, but it's too invasive for a memory shared across apps.
- **Memory as files in Git.** It's easier to inspect by hand, but it would give up SQLite's search, history and the cloud mode. An export to markdown would give most of the benefit, and can be added later if people ask.

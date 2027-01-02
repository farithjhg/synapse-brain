# Contributing to Synapse

Thanks for helping. Synapse is small on purpose: plain Node.js, no runtime dependencies, one SQLite file per memory. Changes that keep it that way are the easiest to accept.

## Set up

You need Node 22.13 or newer (the first release where `node:sqlite` needs no flag). There is nothing to install.

```bash
git clone https://github.com/farithjhg/synapse-brain.git synapse && cd synapse
npm test                 # the whole suite, about a second
node src/cli.js demo     # the memory map on a demo memory
```

For recall by meaning, install [Ollama](https://ollama.com) and run `ollama pull embeddinggemma`.

## Keep your own memory out of it

Commands use `~/.synapse`, or `data/` inside a checkout. When you try things by hand, point them at a scratch folder:

```bash
SYNAPSE_HOME=/tmp/synapse-scratch node src/cli.js remember "Test?" "Yes."
```

Tests already do this. Never commit `config.json`, `data/` or anything with a real API key.

## Where things live

| Path | What it is |
| --- | --- |
| `src/brain.js` | Remember, recall, search, consolidation (dream) |
| `src/embed.js` | Tokenizing, stemming, keyword vectors |
| `src/embedder.js` | Ollama embeddings and the vector index |
| `src/mcp.js` | MCP tools and the instructions agents see |
| `src/http.js`, `web/` | Memory map and its API |
| `src/cloud.js`, `web/cloud/` | Online multi-user server |
| `src/init.js` | `synapse init` for agent apps |
| `src/secrets.js` | Secret detection on remember |
| `test/` | `node:test` suites |
| `scripts/` | ABCD, Spanish recall and scale benchmarks; the agent eval (fresh Claude Code sessions) |

## Changes to recall

Recall is the product, so a change that moves scores needs numbers:

1. Run the ABCD benchmark before and after, with and without embeddings (see the README). The dataset is public: clone [asappresearch/abcd](https://github.com/asappresearch/abcd) and pass its `data` folder.
2. Put both results in the pull request: answered, right when it answers, right procedure first.
3. If you touch speed-sensitive code, also run `node scripts/scale-bench.mjs 10000`.

A change that answers more often but is wrong more often is usually a regression. Saying "not sure" is the feature.

## Changes to what agents are told

The note `init` writes, the hook reminder and the MCP instructions decide what agents do, and a sentence can help one behaviour and hurt another. Measure with fresh sessions, before and after:

```bash
node scripts/agent-fallback-eval.mjs --root <checkout of main>   # before
node scripts/agent-fallback-eval.mjs                             # this branch
```

If the change touches hints or the stop hook, also run `--case cancel`, `--case trivial` and `--case unfinished`, with `--runs 10` or more. Read the last two together: wording that stops needless next steps can also stop the real ones. For a change to how next steps are shown (their age, the commit they were left at), run `--case outdated` too: a teammate's commit changes the code a next step talks about, and the eval counts whether the next session followed the note or the code. For a change to how next steps are replaced or picked, run `--case worktrees`: two worktrees of one repository each leave a next step, and the eval counts whether the session back in the first one continues its own work. For a change to when the stop hook asks, or to what closes a next step, run `--case typo-between`: one session does part of a list, a second fixes an unrelated typo, and a third is asked where to pick up. It counts whether the third was shown the first session's note, by id, not only whether the answer was right. Run `--case step` with it, the opposite mistake: a session does part or all of the open next step, and the eval counts whether the outdated step was left open as it was. To see what the memory server adds beyond its hooks, run `--case memory` (facts and learn) and the cancel, trivial and unfinished cases again with `--store file`: the same hooks, note and reminder, with the next step kept in NEXT.md, facts in MEMORY.md, and no MCP server. `--facts N` sets how many facts memory holds in the facts and learn cases (default 40, at most 1,055). `--store import` is the file store with MEMORY.md imported into the CLAUDE.md note, so it is all in context; with `--store file` past about 10 KB, Claude Code shows the hook's output as a 2 KB preview and the agent searches the file. Keep eval folders out of a session scratchpad: Claude Code doesn't load a CLAUDE.md from one.

`--case all` adds the several-facts cases (the user gives several facts in one message) to the default broken and working ones. Run it for a change to how agents store facts.

Each run is a `claude -p` session in its own home, set up as `init` sets it up: once with Synapse broken (the server can't start) and once with it working. It counts what the agent did and keeps every reply, so read them before trusting a count. It uses real model usage, about $0.20 to $0.30 a run. Put both summaries in the pull request.

## Style

- ES modules, two-space indent, no semicolons, single quotes.
- No new runtime dependencies. Dev tooling is fine if CI doesn't need it.
- Comments explain why, not what.
- Every bug fix comes with a test that fails without it.

## Pull requests

- One topic per pull request.
- `npm test` passes.
- User-visible changes get a line in `CHANGELOG.md`.

## Releasing

Maintainers only. Releases publish from GitHub Actions with npm trusted publishing, so no npm token is involved.

1. Bump `version` in `package.json` and in `server.json` (both `version` and `packages[0].version`; a test checks they match), and add a section to `CHANGELOG.md`, in a pull request.
2. After it merges, create a release on GitHub (Releases → Draft a new release) with a new tag `v<version>` on `main`. Pushing the tag from a terminal works too.
3. The Release workflow checks that the tag matches `package.json` and `server.json`, runs the tests and publishes to npm with provenance. If npm holds the version for review, approve it under Staged Packages in your npm account settings.
4. The workflow then waits up to 30 minutes for the version to be public on npm and lists it in the official MCP Registry as `io.github.farithjhg/synapse-brain`. If it gave up waiting, run Actions → MCP Registry → Run workflow on `main` after approving.
5. Last, it announces the version in Discussions → Announcements, from the release's notes, so there is no need to tick "Create a discussion for this release". A tag pushed from a terminal gets a release with generated notes first. The workflow that runs is the one in the tagged commit.

npm's Trusted Publisher entry for `release.yml` must have **npm publish** ticked under Allowed actions; otherwise npm answers `403 OIDC permission denied`.

## Reporting bugs

Open an issue with the steps to reproduce, what you expected and what happened. For recall problems, include the stored facts, the question, and the `basis` part of the recall result. Security problems go through [SECURITY.md](SECURITY.md), not public issues. Questions and ideas go in [Discussions](https://github.com/farithjhg/synapse-brain/discussions).

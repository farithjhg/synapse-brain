# Synapse: product review and design decisions

Written 4 December 2026, after reviewing everything built so far.

## The problem

People who use AI assistants (Claude, Cursor, Claude Code) repeat themselves every session: who they are, how their project works, what was decided last week, what they prefer. The assistants' built-in memories are locked to one app, hard to inspect, and sometimes state wrong or stale things with full confidence.

**The job:** one memory that follows you across every AI app, that you can see and correct, and that says "I don't know" instead of making things up.

## Honest verdict on what was built

**Would people share it, as it was? No.** It was a local developer tool: it needed Node, a terminal command, and Ollama for good recall. Non-developers couldn't use it at all, and developers had to work before seeing any value.

What was right:

- **MCP as the interface.** One memory works in every app that speaks MCP.
- **Abstaining.** It answers only with a clear lead over every rival answer. When it does answer, it's right 86% of the time on ABCD (with embeddings); otherwise it says it isn't sure.
- **Human control.** The review queue, feedback, and a visible memory map.

What was wrong or overbuilt:

- **Local only.** You can't use it from claude.ai, your phone, or a second computer, and you can't send someone a link. That closes off the main way a tool like this spreads.
- **The LLM fallback was on by default.** It answered unknown questions with the user's key and stored those answers as memory. This contradicts the promise ("doesn't make things up"), costs money, and is redundant, because the agent calling the tool is already an LLM.
- **Keyword recall without Ollama was weak on word forms.** "deploy" and "deployment" didn't match.
- **Nothing stopped an agent from storing a password or API key.**
- **The "brain" machinery** (spreading activation, dream, synapses) is more than users need. It stays because the memory map is the visual hook, but it isn't the product.

## Decisions (all implemented and tested)

| # | Decision | Why |
| --- | --- | --- |
| 1 | **Online mode**: the same code runs as a hosted, multi-user service. Each person gets a private memory and one secret URL to paste into their AI app. | Nothing to install, works on any device and in claude.ai. A link is what friends can share. |
| 2 | **One database file per person** on the server, opened on demand. | The strongest isolation available without a database server. Deleting an account is deleting a file. |
| 3 | **Access by secret URL** (`/mcp/<token>`) or `Authorization: Bearer <token>`. Tokens are stored only as hashes. | Every MCP client accepts a URL; claude.ai custom connectors accept a URL with no OAuth. OAuth is the follow-up for a public launch. |
| 4 | **The memory map works online** under each person's secret link. Server settings (config file, LLM key) can't be changed from it. | Seeing your memory is the "wow"; one user must never change the server for everyone. |
| 5 | **LLM fallback off by default.** | Keeps the promise, costs nothing, and the agent already is an LLM. |
| 6 | **Secrets are refused.** `remember` rejects API keys, private keys, passwords and card numbers. | The memory is meant to be shared across apps and is now stored online. |
| 7 | **Clear agent guidance**: store durable facts (preferences, decisions, conventions, people), not chit-chat or secrets. | Most bad memory comes from storing the wrong things. |
| 8 | **Light stemming** in keyword recall. | Measured in keyword mode on ABCD: precision 39% → 43%, first-choice routing 48% → 45%. Kept for the precision gain. |
| 9 | **Scale**: in-place index updates, sparse vectors, candidate-only scoring, contiguous embedding rows. | At 10k facts: recall 98 ms → 2 ms, consolidate 43 s → 0.5 s. At 100k: recall 24 ms (keywords) / 101 ms (embeddings), consolidate 13.5 s. |

## Not in this version (named, not hidden)

- **OAuth sign-in.** Needed for a polished public service; secret URLs are fine for a friends beta.
- **Hosted embeddings for online mode.** Online mode uses keyword recall unless the server has Ollama.
- **Billing, email, password reset.** Lose the secret link and you lose access, and the page says so. A friends beta can live with that.
- **Running it publicly.** Deploying is the owner's decision. The repo has a Dockerfile and steps.

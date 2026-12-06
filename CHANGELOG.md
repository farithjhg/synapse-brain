# Changelog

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

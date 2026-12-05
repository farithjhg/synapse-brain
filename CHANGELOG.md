# Changelog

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
- **Scale:** recall in about 2 ms at 10,000 facts and 24 ms at 100,000 (keywords).

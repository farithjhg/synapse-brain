# Synapse in this repository

`.mcp.json` starts Synapse from this checkout (`node src/cli.js mcp`), so every Claude Code session here has its own memory, including cloud sessions, where `synapse init` never ran. Claude Code asks once to approve a project MCP server; until then the tools are missing.

- When a message starts a task, call `recall` first: the user's preferences and this project's conventions.
- After using a recalled fact, call `feedback` on it (`helpful`, `wrong`, `outdated` or `irrelevant`).
- Call `remember` for durable facts you learn: decisions, conventions, fixes that took work.
- If the Synapse tools (`recall`, `remember`, `feedback`) are missing, say so in one line at the start of your first reply instead of carrying on silently.

In a cloud session the memory lives in the container and is gone when the session ends. Recalls are still recorded with the MCP client that made them (`stats` → `activity.byClient`).

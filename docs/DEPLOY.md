# Running Synapse online

`synapse cloud` runs the hosted version: a landing page where anyone can create a private memory, a remote MCP endpoint per memory, and each person's memory map. One process, Node 22.13+ and a disk; no database server.

## Try it on your computer

```bash
SYNAPSE_HOME=/tmp/synapse-cloud node src/cli.js cloud
# open http://localhost:8787 and create a memory
```

## Deploy with Docker

```bash
docker build -t synapse .
docker run -d -p 8787:8787 -v synapse-data:/data \
  -e SYNAPSE_PUBLIC_URL=https://memory.example.com synapse
```

Put it behind HTTPS (Caddy, nginx, or your host's load balancer). **HTTPS is required**: the memory link is the password. Behind that proxy, add `-e SYNAPSE_TRUST_PROXY=1` so the sign-up limit sees real client addresses.

With recall by meaning (recommended, about 2 GB RAM extra):

```bash
SYNAPSE_PUBLIC_URL=https://memory.example.com docker compose up -d
docker compose exec ollama ollama pull embeddinggemma
```

Synapse notices the model within a minute; until then it uses keyword recall.

Any host that runs a container with a persistent volume works: a small VPS, Fly.io (with a volume mounted at `/data`), Railway, or Render (with a disk). Serverless platforms without a disk do not.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `SYNAPSE_PUBLIC_URL` | from the request | Address used in the links people copy. **Set it in production**: without it, links are built from each request's `Host` header, which the client chooses. The server warns at startup when it listens on a public address without it. |
| `SYNAPSE_TRUST_PROXY` | off | Set to `1` only behind a reverse proxy you run. Then the client address it appends to `X-Forwarded-For` (used for the sign-up limit) and its `X-Forwarded-Proto` are believed. Off, both headers are ignored, so nobody can dodge the limit by sending them. |
| `PORT`, `HOST` | `8787`, `0.0.0.0` | Where the server listens |
| `BRAIN_DATA_DIR` | `~/.synapse/cloud` | Accounts database and one folder per memory |
| `SYNAPSE_EMBEDDING` | `auto` | `auto`, `ollama` or `none` |
| `SYNAPSE_OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama address |
| `SYNAPSE_EMBEDDING_MODEL` | `embeddinggemma` | Embedding model name in Ollama |

Limits are set in `config.json` under `"cloud"`: `maxFactsPerMemory` (20,000), `requestsPerMinutePerMemory` (240), `signupsPerHourPerIp` (10), `maxOpenMemories` (200), `idleCloseMs` (10 minutes), `maxBatch` (50 MCP messages per request; each one counts toward the per-minute limit), `maxAccounts` (1,000), `minFreeMb` (1,024) and `maxEventStreamsPerMemory` (5 live memory maps open at once per memory; a memory with a map open is never closed as idle).

Past `maxAccounts` memories, or with less than `minFreeMb` of free disk, sign-up answers 503 ("not taking new memories right now") and the server logs why, at most once an hour. Existing memories keep working, and nothing is deleted on its own: a memory is someone's. To make room, list the memories least recently used first, with their size, and remove the ones you decide to (stop the server first):

```bash
synapse cloud accounts --inactive-days 180
synapse cloud remove u_AbC123...
```

Both use the same data folder as `synapse cloud` (`BRAIN_DATA_DIR`, or `~/.synapse/cloud`).

## Data and backups

- `accounts.db` holds names and **hashes** of memory links, never the links themselves.
- `users/<id>/synapse.db` is one person's memory. Deleting a memory from its Connect page deletes that folder.
- Back up by copying the data folder (SQLite WAL files included) or by using `sqlite3 .backup` per file.

## Before you invite people you don't know

- Memory links carry the token in the URL path. Synapse keeps it out of its own logs, but a reverse proxy or load balancer logs request paths by default: strip or redact `/mcp/syn_…` and `/m/syn_…` in its access log, or turn that log off.
- Memory links work like passwords and can't be reset. That's fine for a friends beta. A public launch needs OAuth sign-in, which is on the roadmap.
- The server operator can read every memory on disk. Say so in your privacy note.
- Secrets are refused at write time, but people can still store personal information. Keep the disk encrypted and backups private.

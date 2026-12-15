# Security

## Reporting a vulnerability

Please report security problems privately through GitHub: **Security → Report a vulnerability** on this repository. Don't open a public issue.

Include what you found, how to reproduce it, and what an attacker could do. You'll get a reply within a week. Fixes are released as soon as they're ready, and reporters are credited unless they prefer not to be.

## What counts

- Reading or changing another person's memory on an online server
- Getting a memory link or token without being given it
- Running code or reading files through MCP tools, the map or its API
- Getting the local server to accept requests from other websites
- Secrets getting stored despite the secret guard (a bypass, not a missed pattern)

## Design notes

- **Local mode** listens on `127.0.0.1` only and rejects cross-site requests. Since 0.3.2 the memory map asks for a key kept in a file only its owner can read (`synapse open` passes it; the browser keeps it in an HttpOnly, SameSite=Strict cookie), so other accounts on a shared computer can't use it. Programs running as the same account are not kept out: they can read the memory files directly. The memory files are readable by their owner only (since 0.3.1).
- **Online mode:**
  - Memory links are 256-bit random tokens, stored only as SHA-256 hashes.
  - Every memory is a separate SQLite file.
  - Server settings can't be changed from a memory.
- **Secret guard:** `remember` refuses API keys (including Azure keys and named keys like `..._API_KEY=`), tokens, private keys, passwords and card numbers. It's a safety net, not a guarantee: a password of plain lowercase words after `password:` is not caught, so a Spanish sentence like "La clave: probar en staging" isn't refused.

Supported versions: the latest release.

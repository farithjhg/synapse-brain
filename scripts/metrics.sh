#!/usr/bin/env bash
# Synapse memory metrics with DuckDB: hit rate per day and week, latency, what is still unknown, which facts are used.
# Usage: scripts/metrics.sh [path/to/synapse.db]   (default: $SYNAPSE_HOME/data/synapse.db, else ~/.synapse/data/synapse.db)
# Needs the DuckDB CLI (https://duckdb.org/docs/installation: `brew install duckdb`, or the single binary). Synapse itself
# does not depend on it. Read-only: safe while Synapse runs. TZ_NAME sets the day boundaries (default Europe/Madrid).
set -euo pipefail
db="${1:-${SYNAPSE_HOME:-$HOME/.synapse}/data/synapse.db}"
[ -f "$db" ] || { echo "No Synapse memory at $db" >&2; exit 1; }
command -v duckdb >/dev/null || { echo "DuckDB CLI not found: https://duckdb.org/docs/installation" >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
esc="${db//\'/\'\'}"
duckdb -cmd "INSTALL sqlite; LOAD sqlite; SET TimeZone = '${TZ_NAME:-Europe/Madrid}'; ATTACH '$esc' AS syn (TYPE sqlite, READ_ONLY)" \
  -c ".read $here/metrics.sql"

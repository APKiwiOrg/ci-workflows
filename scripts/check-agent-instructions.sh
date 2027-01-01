#!/bin/sh
# Template-managed: canonical copy is game-template/scripts/check-agent-instructions.sh.
# POSIX compatibility shim for the dependency-free Node.js 22+ check.
if ! command -v node >/dev/null 2>&1; then
  echo "check-agent-instructions: Node.js 22+ is required (node not found on PATH)." >&2
  exit 2
fi
exec node "$(dirname -- "$0")/check-agent-instructions.mjs" "$@"

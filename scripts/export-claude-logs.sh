#!/usr/bin/env bash
# Export Claude Code sessions for THIS project to chat-logs/*.md (readable markdown).
# Claude Code keeps transcripts at ~/.claude/projects/<project-path-with-dashes>/<session-id>.jsonl
# Usage: scripts/export-claude-logs.sh [--raw]   (--raw also copies the .jsonl files)
# Then run: make sanitize
set -euo pipefail

root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
encoded="$(printf '%s' "$root" | sed 's/[^A-Za-z0-9]/-/g')"
src="$HOME/.claude/projects/$encoded"
if [ ! -d "$src" ]; then
  # Fallback: any project dir whose name ends with this folder's name.
  src="$(ls -d "$HOME"/.claude/projects/*-"$(basename "$root")" 2>/dev/null | head -1 || true)"
fi
[ -n "$src" ] && [ -d "$src" ] || { echo "No Claude Code transcripts found for $root"; exit 1; }

out="$root/chat-logs"
mkdir -p "$out"
n=0
for f in "$src"/*.jsonl; do
  [ -e "$f" ] || continue
  node "$root/scripts/claude-log-to-md.mjs" "$f" "$out"
  [ "${1:-}" = "--raw" ] && cp "$f" "$out/"
  n=$((n+1))
done
echo "✅ exported $n session(s) from $src to chat-logs/ — now run: make sanitize"

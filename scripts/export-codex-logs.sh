#!/usr/bin/env bash
# Copy Codex CLI sessions for THIS project into chat-logs/codex/ (raw .jsonl).
# Codex keeps sessions at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl; the project path is
# recorded inside each file, so we keep only files that mention this repo's path.
# (Location/format is unverified on your Codex version: check ~/.codex/sessions exists.)
# Then run: make sanitize
set -euo pipefail
root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
src="$HOME/.codex/sessions"
[ -d "$src" ] || { echo "No $src directory — no Codex sessions to export"; exit 0; }
mkdir -p "$root/chat-logs/codex"
n=0
while IFS= read -r f; do
  cp "$f" "$root/chat-logs/codex/"; n=$((n+1))
done < <(grep -rlF "\"$root\"" "$src" --include='*.jsonl' 2>/dev/null || true)
echo "✅ copied $n Codex session(s) to chat-logs/codex/ — now run: make sanitize"

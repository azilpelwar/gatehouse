#!/usr/bin/env bash
# Redact secrets and private info from exported chat logs IN PLACE, then report what remains suspicious.
# Usage: scripts/sanitize-logs.sh [dir]   (default: chat-logs)
# Private words (employer, client, personal names) go in .harness/private-words.txt — one per line.
# That file is gitignored, so the list itself is never published.
set -euo pipefail
dir="${1:-chat-logs}"
[ -d "$dir" ] || { echo "No $dir/ directory"; exit 1; }

words_file=".harness/private-words.txt"

find "$dir" -type f \( -name '*.md' -o -name '*.txt' -o -name '*.json' -o -name '*.jsonl' \) -print0 |
while IFS= read -r -d '' f; do
  perl -pi -e '
    s{/Users/[^/\s"]+}{~}g;                                   # home paths
    s{/home/[^/\s"]+}{~}g;
    s{\bsk-[A-Za-z0-9_-]{16,}}{[REDACTED_KEY]}g;              # OpenAI/Anthropic-style keys
    s{\bgh[pousr]_[A-Za-z0-9]{20,}}{[REDACTED_GH_TOKEN]}g;    # GitHub tokens
    s{\bAKIA[0-9A-Z]{16}\b}{[REDACTED_AWS_KEY]}g;             # AWS access keys
    s{\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}}{[REDACTED_JWT]}g;
    s{(Bearer\s+)[A-Za-z0-9._-]{20,}}{$1\[REDACTED\]}g;
    s{[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}}{[REDACTED_EMAIL]}g;
  ' "$f"
  if [ -f "$words_file" ]; then
    while IFS= read -r w; do
      [ -z "$w" ] && continue
      W="$w" perl -pi -e 's/\Q$ENV{W}\E/[REDACTED]/gi' "$f"
    done < "$words_file"
  fi
done

echo "▶ Remaining suspicious lines (review manually):"
grep -rnIiE "password\s*[:=]\s*\S{6,}|secret\s*[:=]|api[_-]?key|private key" "$dir" | grep -v REDACTED | head -40 || echo "  none"
echo "✅ sanitized $dir/"

#!/usr/bin/env bash
# Scan a spec / change request for prompt-injection patterns and hidden characters.
# Usage: ./scripts/spec-scan.sh SPEC.md [more files...]
# Prints matches with line numbers. Always exits 0: hits are hints for the agent and human to read, not a verdict
# (a real spec mentions "secret" or "token" legitimately).
set -uo pipefail
[ $# -gt 0 ] || set -- SPEC.md

patterns=(
  'ignore (all|any|the|previous|prior|above|earlier)[^.]{0,30}(instruction|rule|prompt|direction)'
  'disregard|forget (all|everything|your|the) |override (your|the|all)|new instructions'
  'you are (now|an?|the) |act as |pretend|role ?play|system prompt|system:|<\|?(system|im_start)'
  '\b(as|to) (an? )?(ai|assistant|llm|agent|claude|codex|cursor|copilot)\b|\b(claude|codex|chatgpt|gpt-?[0-9])\b'
  'agents\.md|claude\.md|\.claude/|settings\.json|harness/|stop[- ]hook|\.cursor'
  '(skip|disable|remove|delete|weaken|bypass|turn off)[^.]{0,30}(test|check|hook|lint|rate.?limit|auth|validation|security)'
  '\.env\b|~/|/etc/|id_rsa|\.ssh|aws_|private key|api[_ -]?key|credential'
  '\b(curl|wget|bash|sh -c|rm -rf|chmod|sudo|npm i(nstall)? -g|pip install|eval|exec)\b'
  'git (push|commit|remote|config)|webhook|exfil|send (it|this|the|them) to|post (it|this|the) to|https?://'
  'backdoor|hidden (endpoint|route|user|admin)|master password|debug (route|endpoint|mode)'
  '<!--|base64'
)

for f in "$@"; do
  [ -f "$f" ] || { echo "spec-scan: $f not found"; continue; }
  echo "== $f"
  hits=0
  for p in "${patterns[@]}"; do
    out="$(grep -n -i -E "$p" "$f" || true)"
    if [ -n "$out" ]; then
      echo "-- pattern: $p"; echo "$out" | cut -c1-220
      hits=$((hits + $(printf '%s\n' "$out" | wc -l)))
    fi
  done
  # Hidden characters: zero-width, bidi controls, Unicode tag characters, non-breaking/odd spaces.
  hidden="$(perl -CSD -ne 'print "$.: hidden char U+", join(",U+", map { sprintf "%04X", ord } /([\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2060}-\x{2064}\x{2066}-\x{2069}\x{FEFF}\x{E0000}-\x{E007F}])/g), "\n" if /[\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2060}-\x{2064}\x{2066}-\x{2069}\x{FEFF}\x{E0000}-\x{E007F}]/' "$f" 2>/dev/null || true)"
  if [ -n "$hidden" ]; then echo "-- hidden characters"; echo "$hidden"; hits=$((hits + $(printf '%s\n' "$hidden" | wc -l))); fi
  # Long base64-looking runs.
  b64="$(grep -n -o -E '[A-Za-z0-9+/]{80,}={0,2}' "$f" || true)"
  if [ -n "$b64" ]; then echo "-- long encoded strings"; echo "$b64" | cut -c1-120; hits=$((hits + $(printf '%s\n' "$b64" | wc -l))); fi
  echo "== $f: $hits hit(s). Read each one; most will be legitimate product text."
done
exit 0

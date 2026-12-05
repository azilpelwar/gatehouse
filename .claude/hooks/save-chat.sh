#!/usr/bin/env bash
# SessionEnd hook: copy the raw Claude Code transcript to chat-logs/raw/ before /clear (or exit) wipes the context.
# chat-logs/raw/ is gitignored until /ship step 5 publishes it. Never blocks or fails the session.
input="$(cat)"
root="${CLAUDE_PROJECT_DIR:-$(pwd)}"
out="$root/chat-logs/raw"
mkdir -p "$out"
HOOK_INPUT="$input" OUT="$out" node -e '
  const fs = require("fs"), path = require("path");
  let j = {}; try { j = JSON.parse(process.env.HOOK_INPUT || "{}"); } catch {}
  const src = j.transcript_path;
  if (!src || !fs.existsSync(src)) process.exit(0);
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const name = `${ts}_${j.reason || "end"}_${(j.session_id || "session").slice(0, 8)}.jsonl`;
  fs.copyFileSync(src, path.join(process.env.OUT, name));
' 2>/dev/null || true
exit 0

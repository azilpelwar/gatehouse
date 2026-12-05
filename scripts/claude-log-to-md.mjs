// Convert one Claude Code session transcript (.jsonl) into readable markdown.
// Usage: node scripts/claude-log-to-md.mjs <session.jsonl> <out-dir>
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [file, outDir] = process.argv.slice(2);
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
const short = (s, n = 1500) => (s.length > n ? s.slice(0, n) + `\n… [${s.length - n} chars truncated]` : s);
const asText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b.text ?? '').join('\n') : '');

let first = null;
const md = [];
for (const line of lines) {
  let e;
  try { e = JSON.parse(line); } catch { continue; }
  if (e.type !== 'user' && e.type !== 'assistant') continue;
  if (e.isMeta) continue;
  first ??= e.timestamp;
  const content = e.message?.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? [];
  for (const b of blocks) {
    if (b.type === 'text' && b.text?.trim()) {
      md.push(`### ${e.type === 'user' ? '👤 User' : '🤖 Claude'}\n\n${b.text.trim()}\n`);
    } else if (b.type === 'tool_use') {
      const input = b.input?.command ?? b.input?.file_path ?? b.input?.description ?? JSON.stringify(b.input);
      md.push(`> 🔧 **${b.name}**: \`${short(String(input), 300).replace(/`/g, "'")}\`\n`);
    } else if (b.type === 'tool_result') {
      const text = asText(b.content).trim();
      if (text) md.push(`<details><summary>result${b.is_error ? ' (error)' : ''}</summary>\n\n\`\`\`\n${short(text)}\n\`\`\`\n</details>\n`);
    }
  }
}

const stamp = (first ?? new Date().toISOString()).replace(/[:T]/g, '-').slice(0, 16);
const id = basename(file, '.jsonl').slice(0, 8);
const out = join(outDir, `${stamp}-${id}.md`);
writeFileSync(out, `# Claude Code session ${id}\n\nStarted: ${first ?? 'unknown'}\n\n` + md.join('\n'));
console.log(`  → ${out}`);

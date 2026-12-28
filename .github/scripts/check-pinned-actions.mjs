// Fail if any `uses:` in .github/workflows is not pinned to a 40-char commit SHA
// (or a sha256 digest for docker://). Local ./paths are allowed.
// Usage: node .github/scripts/check-pinned-actions.mjs [workflow-dir]
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// `uses` as a YAML key at the start of a line (after optional "- "), or inside a flow mapping.
const KEY = /(?:^\s*(?:-\s+)*|[{,]\s*)(["']?)uses\1\s*:\s*(.*)$/;

export function findUnpinned(source) {
  const bad = [];
  source.split(/\r?\n/).forEach((line, i) => {
    const m = KEY.exec(line);
    if (!m) return;
    let value = m[2].trim();
    const quoted = /^(["'])(.*?)\1/.exec(value);
    value = quoted ? quoted[2] : value.replace(/\s+#.*$/, "").replace(/[},].*$/, "").trim();
    if (value.startsWith("./")) return;
    const pinned = /^docker:\/\/.+@sha256:[0-9a-f]{64}$/.test(value) || /^[^@\s]+@[0-9a-f]{40}$/.test(value);
    if (!pinned) bad.push({ line: i + 1, text: line.trim() });
  });
  return bad;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? ".github/workflows";
  let failed = false;
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    for (const b of findUnpinned(readFileSync(join(dir, f), "utf8"))) {
      console.error(`${join(dir, f)}:${b.line}: not pinned to a full SHA: ${b.text}`);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

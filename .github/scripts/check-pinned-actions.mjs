// Fail if any `uses:` in .github/workflows or .github/actions is not pinned to a 40-char commit SHA
// (or a sha256 digest for docker://). Local ./paths are allowed.
// A line this script cannot classify with certainty FAILS: alias keys (`*u : value`), explicit keys (`? uses`),
// quoted keys with escapes, a `uses` key written in any other way, and unusual line breaks.
// Usage: node .github/scripts/check-pinned-actions.mjs [workflow-dir]
// Scans the directory and every nested directory, plus the sibling `actions` directory (composite actions)
// when the argument is a `workflows` directory.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// `uses` as a YAML key at the start of a line (after optional "- "), or inside a flow mapping.
const KEY = /(?:^\s*(?:-\s+)*|[{,]\s*)(["']?)uses\1\s*:\s*(.*)$/;
// Any `uses` key, however it is written (plain, quoted, any case, in a flow mapping).
const USES_ANY = /(^|[\s{[,"'?])uses["']?\s*:/i;
const EXPLICIT_KEY = /^\s*(?:-\s*)?\?(\s|$)/;
const ALIAS_KEY = /(^|[\s{,\-])\*[^\s,\]}]+\s*:/;
const ESCAPED_KEY = /["'][^"'\n]*\\[^"'\n]*["']\s*:/;
const BLOCK_START = /:\s*[|>][+-]?\d*\s*(?:#.*)?$/;
// A line that starts with an ordinary key, so a later "uses:" is text inside that key's value.
const PLAIN_KEY_LINE = /^\s*(?:-\s+)*(?!uses\s*:)[A-Za-z0-9_.-]+:(\s|$)/i;
const MAX_DEPTH = 8;
const MAX_FILES = 500;
const MAX_BYTES = 1024 * 1024;

export function findUnpinned(source) {
  const bad = [];
  let blockIndent = -1; // indentation of the key that opened a block scalar; its content is skipped
  String(source).replace(/\r\n|[\r\u0085\u2028\u2029]/g, "\n").split("\n").forEach((line, i) => {
    const indent = line.length - line.trimStart().length;
    if (blockIndent >= 0) {
      if (line.trim() === "" || indent > blockIndent) return;
      blockIndent = -1;
    }
    if (BLOCK_START.test(line)) blockIndent = /^(\s*(?:-\s+)*)/.exec(line)[1].length;
    if (line.trim().startsWith("#")) return;
    const unclassifiable = (why) => bad.push({ line: i + 1, text: line.trim(), why });
    if (ESCAPED_KEY.test(line) || EXPLICIT_KEY.test(line) || ALIAS_KEY.test(line)) return unclassifiable("cannot be classified");
    const m = KEY.exec(line);
    if (!m) {
      if (USES_ANY.test(line) && !(PLAIN_KEY_LINE.test(line) && !line.includes("{"))) unclassifiable("cannot be classified");
      return;
    }
    let value = m[2].trim();
    const quoted = /^(["'])(.*?)\1/.exec(value);
    value = quoted ? quoted[2] : value.replace(/\s+#.*$/, "").replace(/[},].*$/, "").trim();
    if (value.startsWith("./")) return;
    const pinned = /^docker:\/\/.+@sha256:[0-9a-f]{64}$/.test(value) || /^[^@\s]+@[0-9a-f]{40}$/.test(value);
    if (!pinned) bad.push({ line: i + 1, text: line.trim(), why: "not pinned to a full SHA" });
  });
  return bad;
}

// Every yml/yaml file below dir (nested directories included), as { file, problems } entries.
export function scanTree(dir, report = []) {
  let files = 0;
  const walk = (d, depth) => {
    if (depth > MAX_DEPTH) return report.push({ file: d, problems: [{ line: 0, text: "", why: "nested too deeply to scan" }] });
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      const yaml = /\.ya?ml$/i.test(name);
      if (st.isSymbolicLink()) report.push({ file: p, problems: [{ line: 0, text: "", why: "symbolic link not scanned" }] });
      else if (st.isDirectory()) walk(p, depth + 1);
      else if (yaml) {
        if (++files > MAX_FILES) return report.push({ file: p, problems: [{ line: 0, text: "", why: "too many files to scan" }] });
        if (st.size > MAX_BYTES) report.push({ file: p, problems: [{ line: 0, text: "", why: "file too large to scan" }] });
        else {
          const problems = findUnpinned(readFileSync(p, "utf8"));
          if (problems.length) report.push({ file: p, problems });
        }
      }
    }
  };
  walk(dir, 0);
  return report;
}

// The directories to scan for an argument: itself and, for a `workflows` directory, the sibling `actions` directory.
export function targets(dir) {
  const out = [dir];
  if (basename(resolve(dir)) === "workflows") {
    const actions = join(dirname(resolve(dir)), "actions");
    try {
      if (lstatSync(actions).isDirectory()) out.push(actions);
    } catch {
      /* no composite actions */
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? ".github/workflows";
  let failed = false;
  for (const t of targets(dir)) {
    for (const f of scanTree(t)) {
      for (const b of f.problems) {
        console.error(`${f.file}:${b.line}: ${b.why}${b.text ? `: ${b.text}` : ""}`);
        failed = true;
      }
    }
  }
  process.exitCode = failed ? 1 : 0;
}

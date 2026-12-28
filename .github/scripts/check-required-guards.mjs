// Fail if a required job with `needs:` in a reusable workflow lacks the guard:
//   * `if:` containing `!cancelled()` (so a failed dependency makes the check
//     fail instead of being skipped, which can count as passing), and
//   * a first step that evaluates `toJSON(needs)` and fails unless all succeeded.
// Optional jobs are listed in OPTIONAL. Line-based on purpose (no YAML dependency).
// Usage: node .github/scripts/check-required-guards.mjs [file...]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const OPTIONAL = new Set(["coverage-report", "coverage-comment"]);

export function findUnguarded(source) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start < 0) return [];
  const jobs = [];
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^  ([A-Za-z0-9_-]+):\s*$/.exec(lines[i]);
    if (m) jobs.push({ id: m[1], from: i, body: [] });
    else if (jobs.length && (/^\s/.test(lines[i]) || lines[i] === "")) jobs.at(-1).body.push(lines[i]);
    else if (/^\S/.test(lines[i]) && !lines[i].startsWith("#")) break;
  }
  const bad = [];
  for (const j of jobs) {
    if (OPTIONAL.has(j.id)) continue;
    if (!j.body.some((l) => /^    needs:/.test(l))) continue;
    const cond = j.body.find((l) => /^    if:/.test(l)) ?? "";
    const si = j.body.findIndex((l) => /^    steps:\s*$/.test(l));
    let first = "";
    if (si >= 0) {
      const rest = j.body.slice(si + 1);
      const next = rest.findIndex((l, k) => k > 0 && /^      - /.test(l));
      first = rest.slice(0, next < 0 ? rest.length : next).join("\n");
    }
    if (!cond.includes("!cancelled()")) bad.push({ job: j.id, line: j.from + 1, why: "missing `if: ${{ !cancelled() ... }}`" });
    else if (!first.includes("toJSON(needs)")) bad.push({ job: j.id, line: j.from + 1, why: "first step does not check toJSON(needs)" });
  }
  return bad;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (!files.length) files.push(".github/workflows/reusable-quality.yml", ".github/workflows/reusable-security.yml");
  let failed = false;
  for (const f of files) {
    for (const b of findUnguarded(readFileSync(f, "utf8"))) {
      console.error(`${f}:${b.line}: job ${b.job}: ${b.why}`);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

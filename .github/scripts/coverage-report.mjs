// Parse an lcov report and render a Markdown coverage summary.
//
// Usage:
//   node coverage-report.mjs --lcov FILE [--thresholds FILE] [--enforce]
//        [--diff FILE] [--base FILE] [--changed FILE] [--marker TEXT]
// Markdown goes to stdout. With --enforce the exit code is 1 when any rule
// fails. --diff is a `git diff -U0` of the PR; without it the changed-lines
// rule is skipped (pushes to main). Thresholds come from a versioned JSON file
// and may be raised but never lowered below DEFAULTS. File names come from the (untrusted) PR, so
// they are sanitised before they reach Markdown.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function parseLcov(text) {
  const files = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      cur = { file: line.slice(3), lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0, da: new Map() };
    } else if (line === "end_of_record") {
      if (cur) files.push(cur);
      cur = null;
    } else if (cur) {
      const d = /^DA:(\d+),(\d+)/.exec(line);
      if (d) { cur.da.set(Number(d[1]), Number(d[2])); continue; }
      const m = /^(LF|LH|BRF|BRH|FNF|FNH):(\d+)$/.exec(line);
      if (m) cur[m[1].toLowerCase()] = Number(m[2]);
    }
  }
  const total = { lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0 };
  for (const f of files) for (const k of Object.keys(total)) total[k] += f[k];
  return { files, total };
}

// A metric with nothing to measure counts as fully covered.
export const pct = (hit, found) => (found === 0 ? 100 : (hit / found) * 100);
const fmt = (n) => n.toFixed(2) + "%";
const linePct = (x) => pct(x.lh, x.lf);

export function safeName(name) {
  return String(name).replace(/[\u0000-\u001f\u007f`|<>\\]/g, "_").slice(0, 200);
}

const sign = (d) => (Math.abs(d) < 0.005 ? "±0.00" : (d > 0 ? "+" : "") + d.toFixed(2)) + " pp";

export const DEFAULTS = { lines: 90, branches: 80, functions: 85, perFileLines: 75, changedLines: 90 };

export function loadThresholds(obj) {
  const t = { ...DEFAULTS };
  for (const k of Object.keys(obj ?? {})) {
    if (!(k in DEFAULTS)) throw new Error(`unknown threshold: ${k}`);
    const v = obj[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v > 100) throw new Error(`invalid threshold ${k}: ${v}`);
    if (v < DEFAULTS[k]) throw new Error(`threshold ${k}=${v} is lower than the allowed minimum ${DEFAULTS[k]}`);
    t[k] = v;
  }
  return t;
}

// Decode a git C-style quoted path (`"..."` with \" \\ \t \n and octal byte
// escapes). Returns the decoded string, or throws if malformed.
const SIMPLE = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
export function decodeQuoted(q) {
  if (q.length < 2 || q[0] !== '"' || q[q.length - 1] !== '"') throw new Error(`malformed quoted path: ${q}`);
  const bytes = [];
  const body = q.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') throw new Error(`malformed quoted path: ${q}`);
    if (c !== "\\") { bytes.push(...Buffer.from(c, "utf8")); continue; }
    const m = /^[0-7]{1,3}/.exec(body.slice(i + 1));
    if (m) { bytes.push(parseInt(m[0], 8) & 0xff); i += m[0].length; continue; }
    const e = SIMPLE[body[i + 1]];
    if (e === undefined) throw new Error(`malformed quoted path: ${q}`);
    bytes.push(e); i++;
  }
  return Buffer.from(bytes).toString("utf8");
}

// Parse `git diff -U0 --src-prefix=a/ --dst-prefix=b/` output into
// Map(file -> Set(added line numbers)). Anything unparseable is recorded in
// `.errors` so the caller can fail closed.
export function parseDiff(text) {
  const out = new Map();
  out.errors = [];
  let file = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      file = null;
      try {
        const raw = line.slice(4);
        const p = raw.startsWith('"') ? decodeQuoted(raw) : raw.split("\t")[0];
        if (p === "/dev/null") continue;
        if (!p.startsWith("b/")) throw new Error(`unexpected path in diff header: ${raw}`);
        file = p.slice(2);
        if (!out.has(file)) out.set(file, new Set());
      } catch (e) {
        out.errors.push(e.message);
      }
    } else if (line.startsWith("@@")) {
      const m = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) { out.errors.push(`unparseable hunk header: ${line}`); continue; }
      if (!file) continue; // hunk of a deleted file, or of a header already reported
      const start = Number(m[1]);
      const n = m[2] === undefined ? 1 : Number(m[2]);
      for (let k = 0; k < n; k++) out.get(file).add(start + k);
    }
  }
  return out;
}

// Evaluate every rule. `diff` is a parseDiff() map or null (rule skipped).
export function evaluate(head, thresholds, diff) {
  const t = head.total;
  const rules = [];
  const add = (name, value, required, extra = "") => rules.push({ name, value, required, pass: value >= required, extra });
  add("Total line coverage", pct(t.lh, t.lf), thresholds.lines);
  add("Total branch coverage", pct(t.brh, t.brf), thresholds.branches);
  add("Total function coverage", pct(t.fnh, t.fnf), thresholds.functions);
  const worst = [...head.files].sort((a, b) => linePct(a) - linePct(b))[0];
  const low = head.files.filter((f) => linePct(f) < thresholds.perFileLines);
  rules.push({
    name: "Per-file line coverage floor",
    value: worst ? linePct(worst) : 100,
    required: thresholds.perFileLines,
    pass: low.length === 0,
    extra: low.length ? `below floor: ${low.map((f) => "`" + safeName(f.file) + "`").join(", ")}` : worst ? `lowest: \`${safeName(worst.file)}\`` : "",
  });
  if (diff && diff.errors && diff.errors.length) {
    rules.push({ name: "Changed lines coverage", value: 0, required: thresholds.changedLines, pass: false, extra: `cannot parse the PR diff (failing closed): ${safeName(diff.errors[0])}` });
  } else if (diff) {
    let exec = 0, hit = 0;
    for (const f of head.files) {
      const lines = diff.get(f.file);
      if (!lines) continue;
      for (const n of lines) if (f.da.has(n)) { exec++; if (f.da.get(n) > 0) hit++; }
    }
    rules.push({ name: "Changed lines coverage", value: pct(hit, exec), required: thresholds.changedLines, pass: pct(hit, exec) >= thresholds.changedLines, extra: exec ? `${hit}/${exec} executable changed lines` : "no executable changed lines" });
  } else {
    rules.push({ name: "Changed lines coverage", value: null, required: thresholds.changedLines, pass: true, skipped: true, extra: "skipped (not a pull request)" });
  }
  return rules;
}

export function render({ head, rules, base, changed, marker }) {
  const t = head.total;
  const ok = rules.every((r) => r.pass);
  const out = [];
  if (marker) out.push(marker);
  out.push("## Test coverage", "");
  out.push(`**${ok ? "PASS" : "FAIL"}**: line coverage ${fmt(linePct(t))}, ${rules.filter((r) => !r.pass).length} of ${rules.length} rules failing`, "");
  out.push("| Rule | Result | Value | Required | Detail |", "| --- | --- | --- | --- | --- |");
  for (const r of rules) {
    out.push(`| ${r.name} | ${r.skipped ? "SKIP" : r.pass ? "PASS" : "FAIL"} | ${r.value === null ? "n/a" : fmt(r.value)} | ${r.required}% | ${r.extra} |`);
  }
  out.push("");
  const baseTotal = base ? base.total : null;
  const delta = (h, b) => (baseTotal ? ` | ${sign(h - b)}` : "");
  out.push(`| Metric | Coverage${baseTotal ? " | vs base" : ""} |`, `| --- | ---${baseTotal ? " | ---" : ""} |`);
  out.push(`| Lines | ${fmt(linePct(t))} (${t.lh}/${t.lf})${baseTotal ? delta(linePct(t), linePct(baseTotal)) : ""} |`);
  out.push(`| Branches | ${fmt(pct(t.brh, t.brf))} (${t.brh}/${t.brf})${baseTotal ? delta(pct(t.brh, t.brf), pct(baseTotal.brh, baseTotal.brf)) : ""} |`);
  out.push(`| Functions | ${fmt(pct(t.fnh, t.fnf))} (${t.fnh}/${t.fnf})${baseTotal ? delta(pct(t.fnh, t.fnf), pct(baseTotal.fnh, baseTotal.fnf)) : ""} |`, "");
  const baseByFile = new Map((base ? base.files : []).map((f) => [f.file, f]));
  const changedSet = changed ? new Set(changed) : null;
  const rows = [...head.files].sort((a, b) => linePct(a) - linePct(b) || a.file.localeCompare(b.file));
  out.push("### Files, lowest line coverage first", "");
  const showDelta = Boolean(base);
  out.push(`| File | Lines | Branches | Functions${showDelta ? " | Lines vs base" : ""}${changedSet ? " | In PR" : ""} |`);
  out.push(`| --- | --- | --- | ---${showDelta ? " | ---" : ""}${changedSet ? " | ---" : ""} |`);
  for (const f of rows) {
    let row = `| \`${safeName(f.file)}\` | ${fmt(linePct(f))} | ${fmt(pct(f.brh, f.brf))} | ${fmt(pct(f.fnh, f.fnf))}`;
    if (showDelta) {
      const b = baseByFile.get(f.file);
      row += ` | ${b ? sign(linePct(f) - linePct(b)) : "new"}`;
    }
    if (changedSet) row += ` | ${changedSet.has(f.file) ? "yes" : ""}`;
    out.push(row + " |");
  }
  return { markdown: out.join("\n") + "\n", ok };
}

function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--enforce") opt.enforce = true;
    else if (["--lcov", "--base", "--changed", "--marker", "--thresholds", "--diff"].includes(a)) opt[a.slice(2)] = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opt.lcov) throw new Error("--lcov is required");
  const head = parseLcov(readFileSync(opt.lcov, "utf8"));
  if (head.files.length === 0) throw new Error("no files in coverage report");
  const base = opt.base ? parseLcov(readFileSync(opt.base, "utf8")) : null;
  const changed = opt.changed ? readFileSync(opt.changed, "utf8").split(/\r?\n/).filter(Boolean) : null;
  const thresholds = loadThresholds(opt.thresholds ? JSON.parse(readFileSync(opt.thresholds, "utf8")) : {});
  const diff = opt.diff ? parseDiff(readFileSync(opt.diff, "utf8")) : null;
  const rules = evaluate(head, thresholds, diff);
  const { markdown, ok } = render({ head, rules, base: base && base.files.length ? base : null, changed, marker: opt.marker });
  process.stdout.write(markdown);
  if (opt.enforce && !ok) {
    for (const r of rules.filter((x) => !x.pass)) console.error(`::error::${r.name} ${fmt(r.value)} is below ${r.required}% ${r.extra}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`::error::${e.message}`); process.exitCode = 2; }
}

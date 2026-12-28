// Parse an lcov report and render a Markdown coverage summary.
//
// Usage:
//   node coverage-report.mjs --lcov FILE [--threshold N] [--enforce]
//        [--base FILE] [--changed FILE] [--marker TEXT]
// Markdown goes to stdout. With --enforce the exit code is 1 when total line
// coverage is below the threshold. File names come from the (untrusted) PR, so
// they are sanitised before they reach Markdown.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function parseLcov(text) {
  const files = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      cur = { file: line.slice(3), lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0 };
    } else if (line === "end_of_record") {
      if (cur) files.push(cur);
      cur = null;
    } else if (cur) {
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

export function render({ head, threshold, base, changed, marker }) {
  const t = head.total;
  const ok = linePct(t) >= threshold;
  const out = [];
  if (marker) out.push(marker);
  out.push("## Test coverage", "");
  out.push(`**${ok ? "PASS" : "FAIL"}**: line coverage ${fmt(linePct(t))} (threshold ${threshold}%)`, "");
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
  const opt = { threshold: 90 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--enforce") opt.enforce = true;
    else if (["--lcov", "--base", "--changed", "--marker", "--threshold"].includes(a)) opt[a.slice(2)] = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opt.lcov) throw new Error("--lcov is required");
  const head = parseLcov(readFileSync(opt.lcov, "utf8"));
  if (head.files.length === 0) throw new Error("no files in coverage report");
  const base = opt.base ? parseLcov(readFileSync(opt.base, "utf8")) : null;
  const changed = opt.changed ? readFileSync(opt.changed, "utf8").split(/\r?\n/).filter(Boolean) : null;
  const { markdown, ok } = render({ head, threshold: Number(opt.threshold), base: base && base.files.length ? base : null, changed, marker: opt.marker });
  process.stdout.write(markdown);
  if (opt.enforce && !ok) {
    console.error(`::error::Line coverage ${fmt(linePct(head.total))} is below the ${opt.threshold}% threshold`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`::error::${e.message}`); process.exitCode = 2; }
}

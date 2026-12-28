// Self-test for coverage-report.mjs. Run: node .github/scripts/coverage-report.selftest.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULTS, decodeQuoted, evaluate, loadThresholds, parseDiff, parseLcov, pct, render, safeName } from "./coverage-report.mjs";

const read = (n) => parseLcov(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const rec = (file, o) => `SF:${file}\n${Object.entries(o).map(([k, v]) => `${k}:${v}`).join("\n")}\nend_of_record\n`;
const lcov = (...r) => parseLcov(r.join(""));
const T = loadThresholds({});
const rule = (rules, name) => rules.find((r) => r.name === name);

// --- parsing and rendering against the fixture
const head = read("lcov.info");
assert.equal(head.files.length, 3);
assert.deepEqual(head.total, { lf: 40, lh: 15, brf: 14, brh: 5, fnf: 7, fnh: 3 });
assert.equal(pct(0, 0), 100);
const rules = evaluate(head, T, null);
const r = render({ head, rules, marker: "<!-- m -->" });
assert.ok(r.markdown.startsWith("<!-- m -->"));
assert.equal(r.ok, false);
assert.match(r.markdown, /\*\*FAIL\*\*: line coverage 37\.50%/);
const order = [...r.markdown.matchAll(/^\| `([^`]*)` \| \d/gm)].map((m) => m[1]);
assert.deepEqual(order, ["lib/untested.js", "dashboard/bad__file_.js", "lib/good.js"]);
assert.equal(safeName("a|b`c\n<img>"), "a_b_c__img_");
const d = render({ head, rules, base: read("lcov-base.info"), changed: ["lib/good.js"] });
assert.match(d.markdown, /\| Lines \| 37\.50% \(15\/40\) \|/);
assert.match(d.markdown, /`lib\/good\.js` \| 100\.00% \| 75\.00% \| 100\.00% \| \+20\.00 pp \| yes/);
assert.match(d.markdown, /`lib\/untested\.js`.*\| new \|/);

// --- thresholds file: raising is fine, lowering or unknown keys are refused
assert.equal(loadThresholds({ lines: 95 }).lines, 95);
for (const bad of [{ lines: 89 }, { branches: 79.9 }, { functions: 0 }, { perFileLines: 74 }, { changedLines: 50 }, { nope: 99 }, { lines: "99" }, { lines: 101 }]) {
  assert.throws(() => loadThresholds(bad), undefined, JSON.stringify(bad));
}
assert.deepEqual(JSON.parse(readFileSync(new URL("../coverage-thresholds.json", import.meta.url), "utf8")), DEFAULTS);

// --- one pass and one fail case per rule
const good = (extra = {}) => rec("lib/a.js", { FNF: 10, FNH: 9, BRF: 10, BRH: 9, LF: 10, LH: 10, ...extra });
const names = { lines: "Total line coverage", branches: "Total branch coverage", functions: "Total function coverage", floor: "Per-file line coverage floor", changed: "Changed lines coverage" };
const ok = (l, diff = null) => evaluate(lcov(...[].concat(l)), T, diff);
assert.ok(ok(good()).every((x) => x.pass));
const get = (l, n, diff) => rule(ok(l, diff), n);
// lines: 9/10 = 90% passes at the boundary, 8/10 fails
assert.ok(get(good({ LH: 9 }), names.lines).pass);
assert.ok(!get(good({ LH: 8 }), names.lines).pass);
// branches: 8/10 = 80% passes, 7/10 fails
assert.ok(get(good({ BRH: 8 }), names.branches).pass);
assert.ok(!get(good({ BRH: 7 }), names.branches).pass);
// functions: 17/20 = 85% passes, 16/20 fails
assert.ok(get(good({ FNF: 20, FNH: 17 }), names.functions).pass);
assert.ok(!get(good({ FNF: 20, FNH: 16 }), names.functions).pass);
// per-file floor: one weak file fails even when the total is fine
const big = rec("lib/big.js", { LF: 1000, LH: 1000, BRF: 0, BRH: 0, FNF: 0, FNH: 0 });
const weak = (lh) => rec("lib/weak.js", { LF: 100, LH: lh, BRF: 0, BRH: 0, FNF: 0, FNH: 0 });
assert.ok(get([big, weak(75)], names.floor).pass);
const f = get([big, weak(74)], names.floor);
assert.ok(!f.pass && ok([big, weak(74)]).find((x) => x.name === names.lines).pass);
assert.match(f.extra, /lib\/weak\.js/);
// changed lines: executable lines 1..10 in a.js, 1..9 covered
const da = (miss) => `SF:lib/a.js\n${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `DA:${n},${miss.includes(n) ? 0 : 1}`).join("\n")}\nLF:10\nLH:${10 - miss.length}\nend_of_record\n`;
const diffOf = (s) => parseDiff(s);
const hunk = (file, start, n) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,0 +${start},${n} @@\n`;
assert.deepEqual([...parseDiff(hunk("lib/a.js", 3, 2)).get("lib/a.js")], [3, 4]);
assert.deepEqual([...parseDiff(hunk("lib/a.js", 7, 1).replace(",1 @@", " @@")).get("lib/a.js")], [7]);
// all 10 changed lines, 1 uncovered -> 90% passes; 2 uncovered -> fails
assert.ok(get(da([10]), names.changed, diffOf(hunk("lib/a.js", 1, 10))).pass);
assert.ok(!get(da([9, 10]), names.changed, diffOf(hunk("lib/a.js", 1, 10))).pass);
// non-executable changed lines (11..20) and unreported files are ignored; no executable lines passes
const none = get(da([]), names.changed, diffOf(hunk("lib/a.js", 11, 10) + hunk("README.md", 1, 5)));
assert.ok(none.pass && /no executable/.test(none.extra));
// not a PR (no diff): rule skipped
const skipped = get(da([1, 2, 3]), names.changed, null);
assert.ok(skipped.skipped && skipped.pass);
// deleted file diff (+++ /dev/null) does not throw
assert.equal(parseDiff("--- a/x\n+++ /dev/null\n@@ -1,3 +0,0 @@\n").size, 0);
// quoted / odd file names: non-ASCII (octal escapes), space, double quote, backslash, tab
const cases = [
  ['"b/lib/caf\\303\\251.js"', "lib/caf\u00e9.js"],
  ["b/lib/with space.js\t", "lib/with space.js"],
  ['"b/lib/say \\"hi\\".js"', 'lib/say "hi".js'],
  ['"b/lib/back\\\\slash.js"', "lib/back\\slash.js"],
  ['"b/lib/tab\\tname.js"', "lib/tab\tname.js"],
  ["b/lib/plain.js", "lib/plain.js"],
];
for (const [hdr, name] of cases) {
  const dd = parseDiff(`diff --git a/x b/x\n--- a/x\n+++ ${hdr}\n@@ -0,0 +1,2 @@\n`);
  assert.deepEqual(dd.errors, [], hdr);
  assert.deepEqual([...dd.get(name)], [1, 2], hdr);
}
assert.equal(decodeQuoted('"\\346\\227\\245"'), "\u65e5");
// a changed non-ASCII file is matched against LCOV and counted
const uni = parseLcov("SF:lib/caf\u00e9.js\nDA:1,0\nDA:2,0\nLF:2\nLH:0\nend_of_record\n");
const uniRule = rule(evaluate(uni, T, parseDiff('+++ "b/lib/caf\\303\\251.js"\n@@ -0,0 +1,2 @@\n')), names.changed);
assert.ok(!uniRule.pass && /0\/2/.test(uniRule.extra));
// fail closed on anything unparseable
for (const bad of ['+++ "b/unterminated\n@@ -0,0 +1 @@\n', '+++ c/other.js\n@@ -0,0 +1 @@\n', '+++ b/a.js\n@@ garbage @@\n', '+++ "b/bad\\q.js"\n@@ -0,0 +1 @@\n']) {
  const r2 = get(da([]), names.changed, parseDiff(bad));
  assert.ok(!r2.pass && /failing closed/.test(r2.extra), bad);
}
console.log("coverage-report self-test passed");

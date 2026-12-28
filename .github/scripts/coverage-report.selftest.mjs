// Self-test for coverage-report.mjs. Run: node .github/scripts/coverage-report.selftest.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLcov, render, safeName, pct } from "./coverage-report.mjs";

const read = (n) => parseLcov(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const head = read("lcov.info");
assert.equal(head.files.length, 3);
assert.deepEqual(head.total, { lf: 40, lh: 15, brf: 14, brh: 5, fnf: 7, fnh: 3 });
assert.equal(pct(0, 0), 100);

const r = render({ head, threshold: 90, marker: "<!-- m -->" });
assert.equal(r.ok, false);
assert.ok(r.markdown.startsWith("<!-- m -->"));
assert.match(r.markdown, /\*\*FAIL\*\*: line coverage 37\.50% \(threshold 90%\)/);
assert.ok(render({ head, threshold: 37.5 }).ok);
// lowest line coverage first
const order = [...r.markdown.matchAll(/^\| `([^`]*)` \|/gm)].map((m) => m[1]);
assert.deepEqual(order, ["lib/untested.js", "dashboard/bad__file_.js", "lib/good.js"]);
// hostile names cannot break out of the table or code span
assert.equal(safeName("a|b`c\n<img>"), "a_b_c__img_");

const base = read("lcov-base.info");
const d = render({ head, base, threshold: 90, changed: ["lib/good.js"] });
assert.match(d.markdown, /\| Lines \| 37\.50% \(15\/40\) \| -?\+?[-\d.]+ pp \|/);
assert.match(d.markdown, /`lib\/good\.js` \| 100\.00% \| 75\.00% \| 100\.00% \| \+20\.00 pp \| yes/);
assert.match(d.markdown, /`lib\/untested\.js`.*\| new \|/);
console.log("coverage-report self-test passed");

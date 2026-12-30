// Studio Console and gate approvals: the product card's per-gate line (dashboard/lifecycle-page.js) and what an
// approval question covers (dashboard/pages.js). Rendering only: no server, no state folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lifecyclePage, readApprovals, readProducts } from "../dashboard/lifecycle-page.js";
import { confirmAnswerPage, coverageBlock, questionsPage } from "../dashboard/pages.js";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const HOSTILE = '<script>alert("x")</script>&\'';
const stages = ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"].map((stage, i) => ({ stage, state: i === 0 ? "done" : i === 1 ? "approved" : "not started" }));
const PRODUCT = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Architecture", stages, leftover: false };
const ok = (products) => ({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products }), timedOut: false });
const AT = "2026-12-30T10:00:00.000Z";

test("product card: Approved <date>, Changed since approval, Not approved yet, per gate", () => {
  const approvals = { spec: { state: "approved", ref: "Q-4", approvedAt: AT }, architecture: { state: "changed", ref: "Q-7", approvedAt: AT, changed: 2 }, launch: { state: "not-approved" } };
  const p = readProducts(ok([{ ...PRODUCT, approvals }]));
  assert.deepEqual(p.products[0].approvals, { spec: { state: "approved", ref: "Q-4", date: "2026-12-30" }, architecture: { state: "changed", ref: "Q-7", date: "2026-12-30" }, launch: { state: "not-approved" } });
  const html = lifecyclePage(MODEL, p, { cli: "studio" });
  assert.match(html, /<ul class="lc-approvals small" aria-label="Approvals of pantry">/);
  assert.match(html, /<span class="lc-approvals__gate">Spec and prototype:<\/span> <span class="ob-badge[^"]*"><svg[^]*?<\/svg>Approved 2026-12-30<\/span> <span class="muted small">\(Q-4\)<\/span>/);
  assert.match(html, /Architecture:<\/span> <span class="ob-badge[^"]*"><svg[^]*?<\/svg>Changed since approval — needs a new approval<\/span>/);
  assert.match(html, /Launch:<\/span> <span class="muted">Not approved yet<\/span><\/li>/);
});

test("product card: anything not in the exact shape is left out; no approvals, no list", () => {
  assert.equal(readApprovals(null), null);
  assert.equal(readApprovals([]), null);
  assert.equal(readApprovals({ spec: { state: "approved", ref: HOSTILE, approvedAt: AT } }), null, "a bad ref");
  assert.equal(readApprovals({ spec: { state: "approved", ref: "Q-1", approvedAt: HOSTILE } }), null, "a bad date");
  assert.equal(readApprovals({ spec: { state: HOSTILE } }), null);
  assert.equal(readApprovals({ [HOSTILE]: { state: "not-approved" } }), null, "an unknown gate");
  assert.deepEqual(readApprovals({ spec: { state: "not-approved", ref: HOSTILE } }), { spec: { state: "not-approved" } }, "extra fields are dropped");
  const html = lifecyclePage(MODEL, readProducts(ok([{ ...PRODUCT, approvals: { spec: { state: HOSTILE } } }])), { cli: "studio" });
  assert.ok(!html.includes("lc-approvals small"), "nothing to show");
  assert.ok(!html.includes("<script>alert"), "never raw");
  assert.ok(!lifecyclePage(MODEL, readProducts(ok([PRODUCT])), { cli: "studio" }).includes("lc-approvals small"), "an older studio product list without approvals");
});

const binding = (over = {}) => ({ v: 1, gate: "spec", commit: "abcdef0123456789abcdef0123456789abcdef01", fingerprint: "f".repeat(64), count: 23, covers: ["docs/products/pantry/spec.md", "products/pantry/prototype/"], files: ["docs/products/pantry/spec.md", "products/pantry/prototype/index.html"], ...over });
const question = (over = {}) => ({ ref: "Q-9", project: "pantry", kind: "question", action: "question", tier: "chat", summary: "Spec and prototype for pantry ready", options: ["approve", "changes"], status: "open", ageSeconds: 30, approval: binding(), ...over });

test("question page: an approval question says what it covers, in plain words, escaped", () => {
  const html = questionsPage([question()], { csrf: "t" });
  assert.match(html, /<div class="studio-coverage"><p><strong>What you approve \(Spec and prototype\):<\/strong> 23 files as committed at <code>abcdef0<\/code>, in <code>docs\/products\/pantry\/spec.md<\/code>, <code>products\/pantry\/prototype\/<\/code>. If any of them changes afterwards, this approval lapses and the planner asks you again.<\/p>/);
  assert.match(html, /<summary>The files<\/summary><ul class="small"><li><code>docs\/products\/pantry\/spec.md<\/code><\/li><li><code>products\/pantry\/prototype\/index.html<\/code><\/li><\/ul><p class="small ob-text-secondary">and 21 more<\/p>/);
  const launch = coverageBlock(question({ action: "deploy", tier: "dashboard", approval: binding({ gate: "launch", count: 1, covers: ["docs/products/pantry/launch.md"], files: ["docs/products/pantry/launch.md"] }) }));
  assert.match(launch, /What you approve \(Launch\):<\/strong> the launch of commit <code>abcdef0<\/code> as a whole/);
  assert.ok(!launch.includes("more</p>"));
  const confirm = confirmAnswerPage(question({ action: "deploy", tier: "dashboard", approval: binding({ gate: "launch", count: 1, covers: ["docs/products/pantry/launch.md"], files: [] }) }), "approve", { csrf: "t" });
  assert.match(confirm, /What you approve \(Launch\)/);
  assert.ok(!confirm.includes("The files"), "no list when no file can be shown");
  // A file name with markup is shown as text; a malformed binding shows nothing at all.
  assert.match(coverageBlock(question({ approval: binding({ files: ['products/pantry/prototype/<img src=x onerror="y">.html'] }) })), /<code>products\/pantry\/prototype\/&lt;img src=x onerror=&quot;y&quot;&gt;.html<\/code>/);
  assert.equal(coverageBlock(question({ approval: binding({ files: [HOSTILE, "/x"] }) })), "");
  assert.equal(coverageBlock(question({ approval: { ...binding(), extra: 1 } })), "");
  assert.equal(coverageBlock(question({ approval: undefined })), "");
  assert.ok(!questionsPage([question({ approval: undefined })], { csrf: "t" }).includes("studio-coverage"));
});

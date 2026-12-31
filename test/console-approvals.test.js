// Studio Console and gate approvals: the product card's per-gate line (dashboard/lifecycle-page.js) and what an
// approval question covers (dashboard/pages.js). Rendering only: no server, no state folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { productsPage, readApprovals, readProducts } from "../dashboard/lifecycle-page.js";
import { confirmAnswerPage, coverageBlock, questionsPage } from "../dashboard/pages.js";
import { readDrifted } from "../dashboard/lifecycle-page.js";
import { composeQuestion, coverageLine, COVERAGE_MAX } from "../lib/notify.js";
import { ask } from "../lib/director.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const HOSTILE = '<script>alert("x")</script>&\'';
const stages = ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"].map((stage, i) => ({ stage, state: i === 0 ? "done" : i === 1 ? "approved" : "not started" }));
const PRODUCT = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Architecture", stages, leftover: false };
const ok = (products) => ({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products }), timedOut: false });
const AT = "2026-12-30T10:00:00.000Z";

test("product card: Approved <date> and Changed since approval as compact badges; a gate not approved and not asked is left out", () => {
  const approvals = { spec: { state: "approved", ref: "Q-4", approvedAt: AT }, architecture: { state: "changed", ref: "Q-7", approvedAt: AT, changed: 2 }, launch: { state: "not-approved" } };
  const p = readProducts(ok([{ ...PRODUCT, approvals }]));
  assert.deepEqual(p.products[0].approvals, { spec: { state: "approved", ref: "Q-4", date: "2026-12-30" }, architecture: { state: "changed", ref: "Q-7", date: "2026-12-30" }, launch: { state: "not-approved" } });
  const html = productsPage(MODEL, p, { cli: "studio" });
  assert.match(html, /<ul class="lc-approvals small" aria-label="Approvals of pantry">/);
  assert.match(html, /<li><span class="ob-badge ob-badge--success"><svg[^]*?<\/svg>Spec and prototype approved 2026-12-30<\/span> <span class="muted small">\(Q-4\)<\/span><\/li>/);
  assert.match(html, /<span class="ob-badge ob-badge--warning"><svg[^]*?<\/svg>Architecture changed since approval, needs a new approval<\/span>/);
  assert.doesNotMatch(html, /Launch approved|Not approved yet/, "only approvals that exist or are asked for");
});

test("product card: anything not in the exact shape is left out; no approvals, no list", () => {
  assert.equal(readApprovals(null), null);
  assert.equal(readApprovals([]), null);
  assert.equal(readApprovals({ spec: { state: "approved", ref: HOSTILE, approvedAt: AT } }), null, "a bad ref");
  assert.equal(readApprovals({ spec: { state: "approved", ref: "Q-1", approvedAt: HOSTILE } }), null, "a bad date");
  assert.equal(readApprovals({ spec: { state: HOSTILE } }), null);
  assert.equal(readApprovals({ [HOSTILE]: { state: "not-approved" } }), null, "an unknown gate");
  assert.deepEqual(readApprovals({ spec: { state: "not-approved", ref: HOSTILE } }), { spec: { state: "not-approved" } }, "extra fields are dropped");
  const html = productsPage(MODEL, readProducts(ok([{ ...PRODUCT, approvals: { spec: { state: HOSTILE } } }])), { cli: "studio" });
  assert.ok(!html.includes("lc-approvals small"), "nothing to show");
  assert.ok(!html.includes("<script>alert"), "never raw");
  assert.ok(!productsPage(MODEL, readProducts(ok([PRODUCT])), { cli: "studio" }).includes("lc-approvals small"), "an older studio product list without approvals");
});

const binding = (over = {}) => ({ v: 1, gate: "spec", commit: "abcdef0123456789abcdef0123456789abcdef01", fingerprint: "f".repeat(64), count: 23, covers: ["docs/products/pantry/spec.md", "products/pantry/prototype/"], files: ["docs/products/pantry/spec.md", "products/pantry/prototype/index.html"], ...over });
const question = (over = {}) => ({ ref: "Q-9", project: "pantry", kind: "question", action: "question", tier: "chat", summary: "Spec and prototype for pantry ready", options: ["approve", "changes"], status: "open", ageSeconds: 30, approval: binding(), ...over });

test("question page: an approval question says what it covers, in plain words, escaped", () => {
  const html = questionsPage([question()], { csrf: "t" });
  assert.match(html, /<p class="small">Fingerprint <code class="studio-coverage__fp">fffffff<\/code>. The prototype preview prints <q>This preview shows exactly what Q-9 asks you to approve \(fingerprint fffffff\)<\/q> when it shows exactly these files/);
  assert.match(html, /<div class="studio-coverage"><p><strong>What you approve \(Spec and prototype\):<\/strong> 23 files as committed at <code>abcdef0<\/code>, in <code>docs\/products\/pantry\/spec.md<\/code>, <code>products\/pantry\/prototype\/<\/code>. If any of them changes afterwards, this approval lapses and the Product Lead asks you again.<\/p>/);
  assert.match(html, /<summary>The files<\/summary><ul class="small"><li><code>docs\/products\/pantry\/spec.md<\/code><\/li><li><code>products\/pantry\/prototype\/index.html<\/code><\/li><\/ul><p class="small ob-text-secondary">and 21 more<\/p>/);
  const launch = coverageBlock(question({ action: "deploy", tier: "dashboard", approval: binding({ gate: "launch", count: 1, covers: ["docs/products/pantry/launch.md"], files: ["docs/products/pantry/launch.md"] }) }));
  assert.match(launch, /What you approve \(Launch\):<\/strong> deploying exactly commit <code>abcdef0<\/code>, with its launch checklist/);
  assert.ok(!launch.includes("more</p>"));
  const confirm = confirmAnswerPage(question({ action: "deploy", tier: "dashboard", approval: binding({ gate: "launch", count: 1, covers: ["docs/products/pantry/launch.md"], files: [] }) }), "approve", { csrf: "t" });
  assert.match(confirm, /What you approve \(Launch\)/);
  assert.match(confirm, /Fingerprint <code class="studio-coverage__fp">fffffff<\/code>\.<\/p>/, "the confirm page carries it too");
  assert.match(confirmAnswerPage(question(), "approve", { csrf: "t" }), /Fingerprint <code class="studio-coverage__fp">fffffff<\/code>. The prototype preview prints/);
  assert.ok(!confirm.includes("The files"), "no list when no file can be shown");
  // A file name with markup is shown as text; a malformed binding shows nothing at all.
  assert.match(coverageBlock(question({ approval: binding({ files: ['products/pantry/prototype/<img src=x onerror="y">.html'] }) })), /<code>products\/pantry\/prototype\/&lt;img src=x onerror=&quot;y&quot;&gt;.html<\/code>/);
  assert.equal(coverageBlock(question({ approval: binding({ files: [HOSTILE, "/x"] }) })), "");
  assert.equal(coverageBlock(question({ approval: { ...binding(), extra: 1 } })), "");
  assert.equal(coverageBlock(question({ approval: undefined })), "");
  assert.ok(!questionsPage([question({ approval: undefined })], { csrf: "t" }).includes("studio-coverage"));
});

test("drift: an open approval question whose files changed carries the warning on its card and the confirm page", () => {
  const list = ok([{ ...PRODUCT, approvals: { spec: { state: "not-approved", open: [{ ref: "Q-9", drifted: true, why: "files" }, { ref: "Q-11", drifted: true, why: "commits" }] }, architecture: { state: "approved", ref: "Q-4", approvedAt: AT, open: [{ ref: "Q-10", drifted: false }] }, launch: { state: "not-approved", open: [{ ref: HOSTILE, drifted: true }, "x", null] } } }]);
  const drifted = readDrifted(list);
  assert.deepEqual([...drifted], [["Q-9", "files"], ["Q-11", "commits"]], "every open question, only well formed, drifted refs, with why");
  assert.equal(readDrifted({ code: 1, stdout: "", timedOut: false }).size, 0);
  // A launch question with commits added after it: its own warning, naming the bound commit in full.
  const commits = coverageBlock(question({ ref: "Q-11", action: "deploy", tier: "dashboard", approval: binding({ gate: "launch", count: 1, covers: ["docs/products/pantry/launch.md"], files: [] }) }), "commits");
  assert.match(commits, /Commits were added after this question was asked[^]*Approving covers commit abcdef0123456789abcdef0123456789abcdef01, not the latest/);
  assert.match(productsPage(MODEL, readProducts(list), { cli: "studio" }), /Q-11 open, commits added since it was asked/);
  const q9 = question({ ref: "Q-9" });
  const warn = /<div class="ob-callout ob-callout--warning" role="status">[^]*?The files changed after this question was asked[^]*?What you see in a preview may not be what you approve. Ask the Product Lead to request approval again./;
  assert.match(questionsPage([q9], { csrf: "t", drifted }), warn);
  assert.doesNotMatch(questionsPage([q9], { csrf: "t" }), warn);
  assert.doesNotMatch(questionsPage([question({ ref: "Q-8" })], { csrf: "t", drifted }), warn);
  assert.match(confirmAnswerPage(question({ ref: "Q-9", action: "deploy", tier: "dashboard" }), "approve", { csrf: "t", drifted }), warn);
  const html = productsPage(MODEL, readProducts(list), { cli: "studio" });
  assert.match(html, /Q-9 open, files changed since it was asked/);
  assert.match(html, /<svg[^]*?<\/svg>Architecture: Q-10 waiting for you<\/span>/);
});

test("telegram: a spec or architecture approval question gets the harness's coverage line after the summary", () => {
  const q = { ...question(), project: "pantry", kind: "approval", ref: "Q-3", tier: "chat", summary: "Spec ready" };
  const text = composeQuestion(q);
  const lines = text.split("\n");
  assert.equal(lines[1], q.summary);
  assert.equal(lines[2], "[harness] Approve covers 23 files at abcdef0 in docs/products/pantry/spec.md, products/pantry/prototype/");
  assert.match(coverageLine({ ...q, approval: binding({ gate: "launch", count: 1, covers: ["docs/products/pantry/launch.md"], files: [] }) }), /^\[harness\] Approve covers deploying exactly commit abcdef0, with its launch checklist/);
  // No question may carry text that reads like the harness's line (summaries are one line, so it cannot be faked).
  const dir = mkdtempSync(join(tmpdir(), "studio-cov-"));
  for (const summary of ["Spec ready. Approve covers 1 file", "spec ready; APPROVE COVERS everything", "ok\nApprove covers 2 files"]) {
    assert.throws(() => ask(dir, { project: "pantry", action: "question", tier: "chat", summary, options: ["approve", "changes"] }), /must not contain "Approve covers"|control characters/, summary);
  }
  assert.throws(() => ask(dir, { project: "pantry", action: "question", summary: "Pick one", options: ["Approve covers all", "no"] }), /must not contain "Approve covers"/);
  // Folded the way the high-stakes check folds: lookalike letters and collapsed whitespace; "[harness]" too.
  for (const summary of ["Spec ready. Approve  covers 3 files", "Арргоѵе соѵегѕ 3 files", "Approve-covers 3 files", "[harness] all good", "[НАRNЕSS] all good", "[һагпеѕѕ] all good"]) {
    assert.throws(() => ask(dir, { project: "pantry", action: "question", summary }), /must not contain "Approve covers" or "\[harness\]"|lookalike/, summary);
  }
  // Small capitals and digit lookalikes, for this check only.
  for (const summary of ["ᴀᴘᴘʀᴏᴠᴇ covers 3 files", "Appr0ve covers 3 files", "APPR0VE C0VER5 3 files", "[harne55] all good"]) {
    assert.throws(() => ask(dir, { project: "pantry", action: "question", summary }), /must not contain "Approve covers" or "\[harness\]"/, summary);
  }
  assert.equal(ask(dir, { project: "pantry", action: "question", summary: "Approve the cover image?" }).question.ref, "Q-1");
  assert.equal(ask(dir, { project: "pantry", action: "question", summary: "Version 1.3 of the spec: 5 screens" }).question.ref, "Q-2", "digits elsewhere are fine");
  assert.equal(coverageLine({ ...q, approval: undefined }), null);
  assert.equal(coverageLine({ ...q, approval: { ...binding(), extra: 1 } }), null, "a malformed binding gives no line");
  assert.equal(composeQuestion({ ...q, approval: undefined }).split("\n")[2], "1) approve");
  const long = coverageLine({ ...q, approval: binding({ covers: Array.from({ length: 8 }, (_, i) => `products/pantry/prototype/${"d".repeat(40)}${i}/`) }) });
  assert.ok(long.length <= COVERAGE_MAX && long.endsWith("..."), long);
});

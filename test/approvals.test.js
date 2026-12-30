// Gate approvals tied to the exact files (lib/approvals.js, lib/approval-record.js, lib/director.js record()).
// Temporary monorepo fixtures and a temporary state folder only: never the real state folder or the Console.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { loadProduct, shown } from "../lib/product-check.js";
import { dirname, join } from "node:path";
import { approvalProblems, main } from "../lib/product.js";
import { coverageBlock, questionsPage } from "../dashboard/pages.js";
import { main as directorMain } from "../lib/director-cli.js";
import { ask, findQuestion, record, withdraw } from "../lib/director.js";
import { approvalSummary, bindingOf, commitWarnings, coverage, diskEntries, fingerprintOf, gatePaths, gateStatus, loadApprovals, previewMatch, readRecords, shortFingerprint, withGitCache } from "../lib/approvals.js";
import { approvalRecordFor, bindingProblem, recordPayload, recordProblem, sha256, viaOf } from "../lib/approval-record.js";
import { STATUS, approveValidation, g, monorepo, productFiles, write } from "./product-fixtures.js";

const NAME = "pantry";
const SPEC_FILE = `docs/products/${NAME}/spec.md`;
const PROTO = `products/${NAME}/prototype`;

// validated: Q-1 is the product's real Validation go (the default STATUS.md names it), for the commands that check
// the whole tracker (preview, check); otherwise the store starts empty.
function setup({ extra = {}, validated = false } = {}) {
  const m = monorepo({ extra: { ...productFiles(NAME), ...extra } });
  const state = join(m.root, "state");
  mkdirSync(state, { mode: 0o700 });
  if (validated) approveValidation(state, m.dir, NAME);
  const env = { ...m.env, STUDIO_STATE_DIR: state };
  const run = async (args, more = {}, ctxMore = {}) => {
    const out = [];
    const err = [];
    const code = await main(args, { env: { ...env, ...more }, cwd: m.dir, out: (s) => out.push(s), err: (s) => err.push(s), ...ctxMore });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const commit = (files, message = "change") => {
    write(m.dir, files);
    g(m.dir, "add", "-A");
    g(m.dir, "commit", "--quiet", "-m", message);
    return g(m.dir, "rev-parse", "HEAD");
  };
  const request = async (gate, summary = `${gate} for pantry ready`) => {
    const r = await run(["approval", "request", NAME, gate, summary]);
    assert.equal(r.code, 0, r.err);
    return r.out.trim();
  };
  const approve = (ref, answer = "approve", source = "cli") => {
    const q = findQuestion(state, ref);
    const confirm = q.tier === "dashboard" ? { method: source === "console" ? "console" : "cli", at: new Date().toISOString(), pid: 1, uid: 1 } : undefined;
    return record(state, { ref, answer, source, by: "test", confirm });
  };
  const status = async (gate) => {
    const r = await run(["approval", "status", NAME, ...(gate ? [gate] : []), "--json"]);
    return { code: r.code, ...JSON.parse(r.out) };
  };
  const approvalsFile = join(state, "director", "approvals.jsonl");
  return { m, state, env, run, commit, request, approve, status, approvalsFile };
}

// ---------- fingerprint ----------

test("fingerprint: entry order does not matter; path, mode and content do", () => {
  const a = { key: "a.html", mode: "100644", oid: "1".repeat(40) };
  const b = { key: "b.html", mode: "100644", oid: "2".repeat(40) };
  const fp = fingerprintOf(NAME, "spec", "c".repeat(40), [a, b]);
  assert.equal(fingerprintOf(NAME, "spec", "c".repeat(40), [b, a]), fp, "sorted before hashing");
  assert.equal(fingerprintOf(NAME, "spec", "d".repeat(40), [a, b]), fp, "spec ignores which commit, only content");
  assert.notEqual(fingerprintOf(NAME, "spec", "c".repeat(40), [a, { ...b, key: "c.html" }]), fp, "a rename changes it");
  assert.notEqual(fingerprintOf(NAME, "spec", "c".repeat(40), [a, { ...b, mode: "100755" }]), fp, "a mode change changes it");
  assert.notEqual(fingerprintOf(NAME, "spec", "c".repeat(40), [a]), fp, "a removed file changes it");
  assert.notEqual(fingerprintOf("other", "spec", "c".repeat(40), [a, b]), fp, "bound to the product");
  assert.notEqual(fingerprintOf(NAME, "architecture", "c".repeat(40), [a, b]), fp, "bound to the gate");
  const l = fingerprintOf(NAME, "launch", "c".repeat(40), [a]);
  assert.notEqual(fingerprintOf(NAME, "launch", "d".repeat(40), [a]), l, "launch is bound to the commit");
});

test("gate map: the paths the Product Lead skill prescribes, and an unknown gate is refused", () => {
  assert.deepEqual(gatePaths(NAME, "spec").map((s) => s.path), [SPEC_FILE, `${PROTO}/`]);
  assert.deepEqual(gatePaths(NAME, "architecture").map((s) => [s.path, s.required]), [[`docs/products/${NAME}/architecture.md`, true], [`docs/products/${NAME}/adr/`, false]]);
  assert.deepEqual(gatePaths(NAME, "launch").map((s) => s.path), [`docs/products/${NAME}/launch.md`]);
  assert.throws(() => gatePaths(NAME, "design"), /unknown gate/);
});

test("coverage: committed files only; unrelated commits keep the spec fingerprint; edits to covered files change it", () => {
  const { m, commit } = setup();
  const c0 = coverage(m.dir, NAME, "spec");
  assert.equal(c0.entries.length, 7, "spec.md and six prototype files");
  assert.deepEqual(c0.missing, []);
  assert.deepEqual(c0.dirty, []);
  assert.ok(c0.entries.every((e) => e.key === SPEC_FILE || e.key.startsWith(`${PROTO}/`)), "nothing else, not STATUS.md");
  commit({ [`docs/products/${NAME}/STATUS.md`]: "# changed\n", "README.md": "x\n" }, "unrelated");
  assert.equal(coverage(m.dir, NAME, "spec").fingerprint, c0.fingerprint, "unrelated files do not count");
  const spec = readFileSync(join(m.dir, SPEC_FILE), "utf8");
  commit({ [SPEC_FILE]: spec.replace(/\n/g, "\r\n") }, "crlf");
  const crlf = coverage(m.dir, NAME, "spec").fingerprint;
  assert.notEqual(crlf, c0.fingerprint, "line endings are content: exact committed bytes");
  commit({ [SPEC_FILE]: spec }, "back to lf");
  assert.equal(coverage(m.dir, NAME, "spec").fingerprint, c0.fingerprint, "the same content gives the same fingerprint again");
  commit({ [`${PROTO}/extra.html`]: "<p>x</p>\n" }, "added");
  const added = coverage(m.dir, NAME, "spec").fingerprint;
  assert.notEqual(added, c0.fingerprint, "a file added to the covered folder");
  g(m.dir, "mv", `${PROTO}/extra.html`, `${PROTO}/renamed.html`);
  g(m.dir, "commit", "--quiet", "-m", "rename");
  assert.notEqual(coverage(m.dir, NAME, "spec").fingerprint, added, "a rename");
  g(m.dir, "rm", "--quiet", `${PROTO}/renamed.html`);
  g(m.dir, "commit", "--quiet", "-m", "delete");
  assert.equal(coverage(m.dir, NAME, "spec").fingerprint, c0.fingerprint, "deleting it again restores the fingerprint");
  chmodSync(join(m.dir, PROTO, "index.html"), 0o755);
  g(m.dir, "add", "-A");
  g(m.dir, "commit", "--quiet", "-m", "mode");
  assert.notEqual(coverage(m.dir, NAME, "spec").fingerprint, c0.fingerprint, "a mode change");
});

// ---------- request ----------

test("request: refuses uncommitted changes, untracked files and missing files; asks nothing then", async () => {
  const { m, run, state } = setup();
  writeFileSync(join(m.dir, SPEC_FILE), "# edited, not committed\n");
  let r = await run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /refused: commit first: a covered file has uncommitted changes \(docs\/products\/pantry\/spec.md\)/);
  assert.match(r.err, /studio product commit pantry -m/);
  g(m.dir, "checkout", "--quiet", "--", SPEC_FILE);
  writeFileSync(join(m.dir, PROTO, "new.html"), "<p>new</p>\n");
  r = await run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.match(r.err, /commit first: .*prototype\/new.html/, "an untracked file in a covered folder");
  unlinkSync(join(m.dir, PROTO, "new.html"));
  r = await run(["approval", "request", NAME, "architecture", "Architecture ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /nothing to approve yet: docs\/products\/pantry\/architecture.md is not committed/);
  r = await run(["approval", "request", NAME, "launch", "Launch ready"]);
  assert.match(r.err, /nothing to approve yet: docs\/products\/pantry\/launch.md/);
  assert.throws(() => readFileSync(join(state, "director", "questions.jsonl")), /ENOENT/, "no question was asked");
});

test("request: usage, unknown gate and product, and no state folder", async () => {
  const { run } = setup();
  assert.equal((await run(["approval", "request", NAME, "design", "x"])).code, 2, "unknown gate");
  assert.equal((await run(["approval", "request", NAME, "spec"])).code, 2, "summary missing");
  assert.equal((await run(["approval", "request", "Bad_Name", "spec", "x"])).code, 2);
  assert.equal((await run(["approval", "frob"])).code, 2);
  const other = await run(["approval", "request", "other", "spec", "x"]);
  assert.equal(other.code, 1);
  assert.match(other.err, /no product other/);
  const r = await run(["approval", "request", NAME, "spec", "x"], { STUDIO_STATE_DIR: "" });
  assert.equal(r.code, 1);
  assert.match(r.err, /STUDIO_STATE_DIR/);
});

test("request: the harness's binding goes on the question; spec at chat tier, launch as deploy at dashboard tier", async () => {
  const { m, state, request, commit, run } = setup();
  const ref = await request("spec");
  assert.match(ref, /^Q-1$/);
  const q = findQuestion(state, ref);
  assert.equal(q.project, NAME);
  assert.equal(q.action, "question");
  assert.equal(q.tier, "chat");
  assert.deepEqual(q.options, ["approve", "changes"]);
  assert.equal(bindingProblem(q.approval), null);
  assert.equal(q.approval.gate, "spec");
  assert.equal(q.approval.commit, g(m.dir, "rev-parse", "HEAD"));
  assert.equal(q.approval.fingerprint, coverage(m.dir, NAME, "spec").fingerprint);
  assert.equal(q.approval.count, 7);
  assert.deepEqual(q.approval.covers, [SPEC_FILE, `${PROTO}/`]);
  commit({ [`docs/products/${NAME}/launch.md`]: "# Launch checklist\n" });
  const r = await run(["approval", "request", NAME, "launch", "Launch of pantry"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /dashboard tier/);
  const l = findQuestion(state, r.out.trim());
  assert.equal(l.action, "deploy");
  assert.equal(l.tier, "dashboard");
  assert.match(r.err, /for deploying exactly commit [0-9a-f]{7}/);
  assert.match(r.err, /do not change the files it covers while Q-2 is open/);
  assert.deepEqual(l.approval.covers, [`docs/products/${NAME}/launch.md`], "launch covers only its checklist");
});

test("ask: a binding must be well formed, offer exactly approve and changes and use the gate's action", () => {
  const { m, state } = setup();
  const cov = coverage(m.dir, NAME, "spec");
  const binding = { v: 1, gate: "spec", commit: cov.commit, fingerprint: cov.fingerprint, count: 7, covers: [SPEC_FILE, `${PROTO}/`], files: [SPEC_FILE] };
  const base = { project: NAME, action: "question", tier: "chat", summary: "Spec", options: ["approve", "changes"] };
  assert.throws(() => ask(state, { ...base, options: ["yes", "no"], approval: binding }), /offers exactly approve and changes/);
  assert.throws(() => ask(state, { ...base, action: "deploy", tier: undefined, approval: binding }), /asked with --action question/);
  assert.throws(() => ask(state, { ...base, approval: { ...binding, extra: 1 } }), /not a valid approval binding/);
  assert.throws(() => ask(state, { ...base, approval: { ...binding, files: ["/etc/passwd"] } }), /not a valid approval binding/);
  assert.throws(() => ask(state, { ...base, approval: { ...binding, files: ["a\u202eb"] } }), /not a valid approval binding/);
  assert.throws(() => ask(state, { ...base, approval: { ...binding, commit: "HEAD" } }), /not a valid approval binding/);
  assert.equal(ask(state, { ...base, approval: binding }).question.approval.gate, "spec");
});

// ---------- approve, lapse, re-approve ----------

test("approve -> unchanged -> edit -> lapsed (changed paths listed) -> re-approve", async () => {
  const { m, state, request, approve, status, commit, approvalsFile } = setup();
  let s = await status("spec");
  assert.equal(s.code, 1);
  assert.equal(s.gates[0].state, "not-approved");
  const ref = await request("spec");
  s = await status("spec");
  assert.equal(s.gates[0].state, "not-approved", "an open question is no approval");
  const r = approve(ref);
  assert.equal(r.reason, null);
  assert.equal(r.approval.gate, "spec");
  const lines = readFileSync(approvalsFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(rec), ["v", "product", "gate", "ref", "commit", "fingerprint", "approvedAt", "via", "digest"]);
  assert.equal(rec.via, "cli");
  s = await status("spec");
  assert.equal(s.code, 0);
  assert.equal(s.ok, true);
  assert.equal(s.gates[0].state, "approved");
  assert.equal(s.gates[0].ref, ref);
  commit({ "README.md": "unrelated\n" });
  assert.equal((await status("spec")).gates[0].state, "approved", "an unrelated commit keeps it");
  commit({ [`${PROTO}/s-01.html`]: "<p>changed</p>\n", [`${PROTO}/added.html`]: "<p>new</p>\n" }, "edit prototype");
  s = await status("spec");
  assert.equal(s.code, 1);
  assert.equal(s.gates[0].state, "changed");
  assert.deepEqual(s.gates[0].changed, [`${PROTO}/added.html`, `${PROTO}/s-01.html`]);
  assert.equal(s.gates[0].more, 0);
  writeFileSync(join(m.dir, SPEC_FILE), "# uncommitted\n");
  s = await status("spec");
  assert.deepEqual(s.gates[0].uncommitted, [SPEC_FILE]);
  g(m.dir, "checkout", "--quiet", "--", SPEC_FILE);
  const text = await (async () => {
    const out = [];
    await main(["approval", "status", NAME], { env: { ...m.env, STUDIO_STATE_DIR: state }, cwd: m.dir, out: (x) => out.push(x), err: () => {} });
    return out.join("\n");
  })();
  assert.match(text, /spec {9}CHANGED since the approval: it has lapsed/);
  assert.match(text, /changed {6}products\/pantry\/prototype\/added.html/);
  assert.match(text, /ask again: {3}studio product approval request pantry spec/);
  assert.match(text, /architecture not approved yet/);
  const ref2 = await request("spec", "Spec changed, please approve again");
  approve(ref2);
  s = await status("spec");
  assert.equal(s.gates[0].state, "approved");
  assert.equal(s.gates[0].ref, ref2);
});

test("one decision per gate: the newest open or answered approval question decides (status and the STATUS.md ref check agree)", async () => {
  const { m, state, request, approve, status } = setup();
  const refCheck = (ref) => approvalProblems([{ stage: "Spec and prototype", approval: ref }], NAME, state, m.dir);
  const q1 = await request("spec");
  approve(q1);
  assert.equal((await status("spec")).gates[0].state, "approved");
  assert.deepEqual(refCheck(q1), []);
  // A newer request still open: the approval in Q-1 is under review and does not count until it is answered.
  const q2 = await request("spec");
  let s = await status("spec");
  assert.equal(s.code, 1);
  assert.equal(s.gates[0].state, "not-approved");
  assert.equal(s.gates[0].decidedBy, q2);
  assert.match(s.gates[0].note, new RegExp(`${q2} asks for this approval again and is still open, so the earlier approval in ${q1} is under review`));
  assert.match(refCheck(q1)[0].message, new RegExp(`no longer counts: ${q2} asks for this approval again`));
  // Answered changes (approve, then changes): Q-1 stays withdrawn, in status and in the ref check alike.
  approve(q2, "changes");
  s = await status("spec");
  assert.equal(s.gates[0].state, "not-approved");
  assert.match(s.gates[0].note, new RegExp(`${q2} was answered "changes", after the approval in ${q1}, so that approval no longer counts`));
  assert.match(refCheck(q1)[0].message, /no longer counts: .*answered "changes"/);
  assert.equal(refCheck(q1)[0].code, "approval-ref");
  // The other order (changes, then approve): the newer approval stands, and only it.
  const q3 = await request("spec");
  approve(q3);
  s = await status("spec");
  assert.equal(s.gates[0].state, "approved");
  assert.equal(s.gates[0].ref, q3);
  assert.deepEqual(refCheck(q3), []);
  assert.match(refCheck(q1)[0].message, new RegExp(`no longer counts: the newer approval question ${q3} decides the gate`));
  // A withdrawn newer question is no decision: Q-3 still stands.
  const q4 = await request("spec");
  assert.equal((await status("spec")).gates[0].state, "not-approved");
  withdraw(state, { ref: q4, confirm: { method: "cli", at: new Date().toISOString(), pid: 1, uid: 1 } });
  assert.equal((await status("spec")).gates[0].state, "approved");
  assert.deepEqual(refCheck(q3), []);
});

test("approval is per product and per gate; a chat-tier Telegram approve counts and is recorded as telegram", async () => {
  const { request, approve, status, approvalsFile } = setup();
  const ref = await request("spec");
  approve(ref, "approve", "telegram");
  assert.equal(JSON.parse(readFileSync(approvalsFile, "utf8")).via, "telegram");
  const s = await status();
  assert.deepEqual(s.gates.map((x) => [x.gate, x.state]), [["validation", "not-approved"], ["spec", "approved"], ["architecture", "not-approved"], ["launch", "not-approved"]]);
  assert.equal(s.code, 0, "without a gate the command informs and exits 0");
});

test("an answer that does not count (free text, a rejected answer, a second answer) writes no approval record", async () => {
  const { state, request, approve, approvalsFile, m } = setup();
  const ref = await request("spec");
  assert.match(approve(ref, "approve", "telegram").reason ?? "", /^$/);
  approve(ref, "approve", "cli");
  assert.equal(readFileSync(approvalsFile, "utf8").trim().split("\n").length, 1, "the second answer does not count");
  // An ordinary question answered approve: no binding, no record.
  const plain = ask(state, { project: NAME, action: "question", tier: "chat", summary: "Plain", options: ["approve", "changes"] }).question;
  record(state, { ref: plain.ref, answer: "approve", source: "cli", by: "t" });
  assert.equal(readFileSync(approvalsFile, "utf8").trim().split("\n").length, 1);
  // A launch question answered from Telegram: rejected by the tier rule, so no record.
  write(m.dir, { [`docs/products/${NAME}/launch.md`]: "# Launch\n" });
  g(m.dir, "add", "-A");
  g(m.dir, "commit", "--quiet", "-m", "launch");
  const launch = await (async () => {
    const out = [];
    await main(["approval", "request", NAME, "launch", "Launch"], { env: { ...m.env, STUDIO_STATE_DIR: state }, cwd: m.dir, out: (x) => out.push(x), err: () => {} });
    return out[0];
  })();
  const r = record(state, { ref: launch, answer: "approve", source: "telegram", by: "t" });
  assert.match(r.reason, /Telegram/);
  assert.equal(r.approval, undefined);
  assert.equal(readFileSync(approvalsFile, "utf8").trim().split("\n").length, 1);
});

// ---------- launch ----------

test("launch: bound to the commit it was asked at; --commit checks the commit being deployed, later commits and a dirty tree do not matter", async () => {
  const { m, commit, request, approve, status, run } = setup();
  const c1 = commit({ [`docs/products/${NAME}/launch.md`]: "# Launch checklist\n- [x] backups\n" });
  const ref = await request("launch");
  approve(ref, "approve", "console");
  const deploy = async (sha) => {
    const r = await run(["approval", "status", NAME, "launch", "--commit", sha, "--json"]);
    return { code: r.code, ...JSON.parse(r.out) };
  };
  let s = await status("launch");
  assert.equal(s.gates[0].state, "approved");
  assert.equal(s.gates[0].via, "console");
  assert.equal(s.gates[0].approvedCommit, c1);
  // Recording the ref in STATUS.md, an unrelated commit and uncommitted edits: the launch approval stands.
  const c2 = commit({ [`docs/products/${NAME}/STATUS.md`]: readFileSync(join(m.dir, `docs/products/${NAME}/STATUS.md`), "utf8") + "\n", "packages/x.js": "export const x = 1;\n" }, "record the launch ref");
  write(m.dir, { [`docs/products/${NAME}/launch.md`]: "# edited, not committed\n", "packages/y.js": "1\n" });
  s = await status("launch");
  assert.equal(s.code, 0, JSON.stringify(s));
  assert.equal(s.gates[0].state, "approved");
  // Deploying the approved commit by its full id: approved, and the output names the full id.
  assert.equal((await deploy(c1)).code, 0);
  const plain = await run(["approval", "status", NAME, "launch", "--commit", c1]);
  assert.match(plain.out, new RegExp(`for deploying exactly commit ${c1}$`, "m"));
  // Any other commit: changed, with the reason and both full ids.
  s = await deploy(c2);
  assert.equal(s.code, 1);
  assert.equal(s.gates[0].state, "changed");
  assert.match(s.gates[0].note, new RegExp(`the commit to deploy \\(${c2}\\) is not the approved one: the approval covers deploying exactly ${c1}`));
  assert.deepEqual(s.gates[0].changed, [], "the checklist itself is unchanged between them");
  s = await deploy("0".repeat(40));
  assert.equal(s.gates[0].state, "changed");
  assert.match(s.gates[0].note, /is not in this working copy/);
  const text = await run(["approval", "status", NAME, "launch", "--commit", c2]);
  assert.equal(text.code, 1);
  assert.match(text.out, /CHANGED since the approval/);
  // A tag named like the approved commit's short id, pointing at another commit: git would resolve the tag first,
  // so a short id (or any ref name) is refused and only the full id is taken.
  g(m.dir, "tag", c1.slice(0, 7), c2);
  g(m.dir, "tag", c1.slice(0, 12), c2);
  for (const bad of [["spec", "--commit", c1], ["launch", "--commit", "HEAD"], ["--commit", c1], ["launch", "--commit", c1.slice(0, 7)], ["launch", "--commit", c1.slice(0, 12)], ["launch", "--commit", c1.toUpperCase()], ["launch", "--commit", `${c1}^{commit}`]]) {
    const r = await run(["approval", "status", NAME, ...bad]);
    assert.equal(r.code, 2, bad.join(" "));
    assert.match(r.err, /--commit takes the full 40 or 64 character id of the commit being deployed \(never a short id, branch or tag\)/);
  }
  assert.equal((await deploy(c1)).gates[0].state, "approved", "the full id is the commit, whatever tags exist");
});

test("drift: an open approval question whose covered files changed is flagged in status, list and the commit warning", async () => {
  const { m, state, commit, request, status, run } = setup();
  const ref = await request("spec");
  let s = await status("spec");
  assert.deepEqual(s.gates[0].pending, [{ ref, drifted: false }]);
  let t = await run(["approval", "status", NAME, "spec"]);
  assert.match(t.out, new RegExp(`open {9}${ref} is waiting for the Director; do not change the files it covers until it is answered`));
  write(m.dir, { [`${PROTO}/index.html`]: "<!doctype html><title>x</title>\n" });
  s = await status("spec");
  assert.equal(s.gates[0].pending[0].drifted, true, "an uncommitted edit drifts");
  t = await run(["approval", "status", NAME, "spec"]);
  assert.match(t.out, new RegExp(`WARNING {6}${ref} is open, and the files changed after this question was asked; what you see in a preview may not be what you approve. Ask the Product Lead to request approval again`));
  commit({});
  const w = commitWarnings({ root: m.dir, name: NAME, stateDir: state });
  assert.equal(w.length, 1);
  assert.match(w[0], new RegExp(`this commit changed files of Spec and prototype while its approval question ${ref} is open`));
  const list = JSON.parse((await run(["list", "--json"])).out);
  assert.deepEqual(list.products.find((x) => x.name === NAME).approvals.spec, { state: "not-approved", open: [{ ref, drifted: true, why: "files" }] });
  // Every open question is checked, not only the newest: an older one keeps its own drift.
  const newer = await request("spec");
  s = await status("spec");
  assert.deepEqual(s.gates[0].pending.map((p) => [p.ref, p.drifted]), [[newer, false], [ref, true]]);
  t = await run(["approval", "status", NAME, "spec"]);
  assert.match(t.out, new RegExp(`WARNING {6}${ref} is open`));
  assert.match(t.out, new RegExp(`open {9}${newer} is waiting`));
});

// ---------- agents and tampering ----------

test("agents: studio answer set on a gate approval question is refused in an agent session, so no record", async () => {
  const { state, request, approvalsFile } = setup();
  const ref = await request("spec");
  const err = [];
  const env = { STUDIO_STATE_DIR: state, CLAUDECODE: "1" };
  const code = await directorMain(["answer", "set", ref, "approve", "--source", "cli"], { env, stdout: () => {}, stderr: (s) => err.push(s) });
  assert.equal(code, 2);
  assert.match(err.join(""), /a gate approval\) refused: this looks like an agent or CI session/);
  assert.equal(findQuestion(state, ref).status, "open");
  assert.throws(() => readFileSync(approvalsFile), /ENOENT/);
  // The Director at a terminal (no agent markers) records it.
  const ok = await directorMain(["answer", "set", ref, "approve", "--source", "cli"], { env: { STUDIO_STATE_DIR: state }, stdout: () => {}, stderr: () => {} });
  assert.equal(ok, 0);
  assert.equal(readRecords(state).records.length, 1);
  // An ordinary chat-tier question is not affected.
  const plain = ask(state, { project: NAME, action: "question", tier: "chat", summary: "Which colour?" }).question;
  assert.equal(await directorMain(["answer", "set", plain.ref, "blue", "--source", "cli"], { env, stdout: () => {}, stderr: () => {} }), 0);
});

test("tampering: an edited, forged, mismatched or deleted record is ignored and reported", async () => {
  const { state, request, approve, status, approvalsFile } = setup();
  const ref = await request("spec");
  approve(ref);
  const good = readFileSync(approvalsFile, "utf8");
  const rec = JSON.parse(good);

  writeFileSync(approvalsFile, `${JSON.stringify({ ...rec, fingerprint: "0".repeat(64) })}\n`);
  let s = await status("spec");
  assert.equal(s.gates[0].state, "not-approved");
  assert.match(s.problems[0], /line 1 is ignored: digest does not match/);
  assert.match(s.gates[0].problems[0], /answered approve, but its approval record is missing or damaged/);

  // Re-signed by hand with another fingerprint: the digest is intact, the question store disagrees.
  const forged = { ...rec, fingerprint: "1".repeat(64) };
  forged.digest = sha256(recordPayload(forged));
  writeFileSync(approvalsFile, `${JSON.stringify(forged)}\n`);
  s = await status("spec");
  assert.equal(s.gates[0].state, "not-approved");
  assert.match(s.gates[0].problems.join("\n"), /does not match what its question covers/);

  const otherTime = { ...rec, approvedAt: "2020-01-01T00:00:00.000Z" };
  otherTime.digest = sha256(recordPayload(otherTime));
  writeFileSync(approvalsFile, `${JSON.stringify(otherTime)}\n`);
  assert.match((await status("spec")).gates[0].problems.join("\n"), /does not match the time of the accepted answer/);

  // The answer came from the terminal: a record that claims Telegram (or the Console) does not stand.
  for (const via of ["telegram", "console", "console-remote"]) {
    const otherVia = { ...rec, via };
    otherVia.digest = sha256(recordPayload(otherVia));
    writeFileSync(approvalsFile, `${JSON.stringify(otherVia)}\n`);
    assert.match((await status("spec")).gates[0].problems.join("\n"), /does not match where the accepted answer came from/, via);
  }

  const ghost = { ...rec, ref: "Q-99" };
  ghost.digest = sha256(recordPayload(ghost));
  writeFileSync(approvalsFile, `${JSON.stringify(ghost)}\nnot json\n`);
  s = await status("spec");
  assert.match(s.gates[0].problems.join("\n"), /Q-99 names a question that is not in the question store/);
  assert.match(s.problems.join("\n"), /line 2 is ignored: not a JSON object/);

  // A record of another product's question, re-labelled for this one.
  const other = ask(state, { project: "other", action: "question", tier: "chat", summary: "x", options: ["approve", "changes"] }).question;
  const relabel = { ...rec, ref: other.ref };
  relabel.digest = sha256(recordPayload(relabel));
  writeFileSync(approvalsFile, `${JSON.stringify(relabel)}\n`);
  assert.match((await status("spec")).gates[0].problems.join("\n"), /another project/);

  unlinkSync(approvalsFile);
  symlinkSync("/dev/null", approvalsFile);
  s = await status("spec");
  assert.match(s.problems[0], /not a regular file/);
  unlinkSync(approvalsFile);
  writeFileSync(approvalsFile, good);
  assert.equal((await status("spec")).gates[0].state, "approved", "the intact record counts again");
});

test("record and binding validators: strict shape", () => {
  const r = { v: 1, product: NAME, gate: "spec", ref: "Q-1", commit: "a".repeat(40), fingerprint: "b".repeat(64), approvedAt: "2026-12-30T10:00:00.000Z", via: "cli" };
  const rec = { ...r, digest: sha256(recordPayload(r)) };
  assert.equal(recordProblem(rec), null);
  assert.match(recordProblem({ ...rec, extra: 1 }), /unexpected fields/);
  assert.match(recordProblem({ ...rec, v: 2 }), /unknown version/);
  assert.match(recordProblem({ ...rec, via: "agent" }), /bad source/);
  assert.match(recordProblem({ ...rec, approvedAt: "yesterday" }), /bad date/);
  assert.match(recordProblem([]), /not a JSON object/);
  for (const [k, v] of [["product", "X"], ["gate", "build"], ["ref", "Q-0"], ["commit", "abc"], ["fingerprint", "x"]]) assert.ok(recordProblem({ ...rec, [k]: v }), k);
  assert.equal(viaOf({ source: "console", confirm: { method: "console-remote" } }), "console-remote");
  assert.equal(viaOf({ source: "dashboard" }), null);
  const q = { ref: "Q-1", project: NAME, action: "question", approval: { v: 1, gate: "spec", commit: "a".repeat(40), fingerprint: "b".repeat(64), count: 1, covers: ["x/"], files: ["x/a"] } };
  assert.equal(approvalRecordFor(q, { ref: "Q-1", answer: "changes", source: "cli", ts: r.approvedAt }), null);
  assert.equal(approvalRecordFor({ ...q, action: "deploy" }, { ref: "Q-1", answer: "approve", source: "cli", ts: r.approvedAt }), null);
  assert.equal(approvalRecordFor(q, { ref: "Q-2", answer: "approve", source: "cli", ts: r.approvedAt }), null);
  assert.equal(approvalRecordFor(q, { ref: "Q-1", answer: "approve", source: "dashboard", ts: r.approvedAt }), null);
  assert.equal(approvalRecordFor(q, { ref: "Q-1", answer: "approve", source: "cli", ts: r.approvedAt }).via, "cli");
  assert.match(bindingProblem({ ...q.approval, files: ["x/a", "x/b"] }), /bad files/, "more shown files than the count");
  assert.match(bindingProblem({ ...q.approval, covers: [] }), /bad covers/);
  assert.match(bindingProblem({ ...q.approval, count: -1 }), /bad count/);
  assert.match(bindingProblem(null), /not an object/);
});

// ---------- the rest of the command and its callers ----------

test("status: JSON refusals, unknown gate, and no state folder", async () => {
  const { run } = setup();
  assert.equal((await run(["approval", "status", NAME, "design"])).code, 2);
  assert.equal((await run(["approval", "status"])).code, 2);
  const r = await run(["approval", "status", NAME, "--json"], { STUDIO_STATE_DIR: "" });
  assert.equal(r.code, 1);
  assert.deepEqual(Object.keys(JSON.parse(r.out)).sort(), ["code", "message", "ok"]);
  assert.equal(JSON.parse(r.out).code, "no-state");
  const plain = await run(["approval", "status", NAME], { STUDIO_STATE_DIR: "" });
  assert.equal(plain.code, 1);
  assert.match(plain.err, /refused: the question store/);
  const none = await run(["approval", "status", "other", "--json"]);
  assert.equal(JSON.parse(none.out).ok, false);
});

test("the approved commit missing from the working copy: changed, with a note instead of a list", async () => {
  const { m, state, request, approve, commit } = setup();
  const ref = await request("spec");
  approve(ref);
  const loaded = loadApprovals(state);
  const rec = loaded.records[0];
  // Pretend the approval was of a commit this working copy does not have.
  const q = loaded.questions.find((x) => x.ref === ref);
  const fake = "e".repeat(40);
  q.approval = { ...q.approval, commit: fake };
  const r2 = { ...rec, commit: fake };
  r2.digest = sha256(recordPayload(r2));
  commit({ [SPEC_FILE]: "# new spec\n" });
  const s = gateStatus({ root: m.dir, name: NAME, gate: "spec", loaded: { ...loaded, records: [r2] } });
  assert.equal(s.state, "changed");
  assert.deepEqual(s.changed, []);
  assert.match(s.note, /is not in this working copy/);
});

test("studio product commit path: commitWarnings names the lapsed approval; status and list show the gates", async () => {
  const { m, state, request, approve, commit, run } = setup();
  approve(await request("spec"));
  assert.deepEqual(commitWarnings({ root: m.dir, name: NAME, stateDir: state }), []);
  commit({ "README.md": "unrelated\n" });
  assert.deepEqual(commitWarnings({ root: m.dir, name: NAME, stateDir: state }), [], "an unrelated commit warns about nothing");
  commit({ [SPEC_FILE]: "# changed spec\n" });
  const w = commitWarnings({ root: m.dir, name: NAME, stateDir: state });
  assert.equal(w.length, 1);
  assert.match(w[0], /this commit changed what the Director approved for Spec and prototype in Q-1 \(docs\/products\/pantry\/spec.md\): that approval has lapsed/);
  assert.deepEqual(commitWarnings({ root: m.dir, name: NAME, stateDir: "" }), [], "never throws");
  const list = JSON.parse((await run(["list", "--json"])).out);
  const p = list.products.find((x) => x.name === NAME);
  assert.deepEqual(p.approvals.spec, { state: "changed", ref: "Q-1", approvedAt: p.approvals.spec.approvedAt, changed: 1 });
  assert.deepEqual(p.approvals.architecture, { state: "not-approved" });
  const noState = JSON.parse((await run(["list", "--json"], { STUDIO_STATE_DIR: "" })).out);
  assert.equal(noState.products.find((x) => x.name === NAME).approvals, undefined, "no approvals without the question store");
  assert.equal(approvalSummary(m.dir, NAME, ""), null);
});

test("an approval record that cannot be written: the answer is not recorded either (audit before effect)", async () => {
  const { state, request, approve, approvalsFile } = setup();
  const ref = await request("spec");
  mkdirSync(approvalsFile);
  assert.throws(() => approve(ref), /EISDIR|EEXIST|illegal operation/i, "the record is written first, so nothing is recorded when it cannot be");
  assert.equal(findQuestion(state, ref).status, "open", "no answer without its approval record");
  rmSync(approvalsFile, { recursive: true });
  approve(ref);
  assert.equal(findQuestion(state, ref).status, "answered");
  renameSync(approvalsFile, `${approvalsFile}.gone`);
  assert.deepEqual(readRecords(state), { records: [], problems: [] });
});

test("stored covers: a question is checked against the paths it covered, not today's gate map", async () => {
  const { m, state, approve, status, commit } = setup();
  // A question asked when the spec gate covered spec.md only (as an older gate map might have).
  const cov = coverage(m.dir, NAME, "spec", { specs: [{ path: SPEC_FILE, required: true }] });
  const { question } = ask(state, { project: NAME, action: "question", tier: "chat", summary: "Spec ready", options: ["approve", "changes"], approval: bindingOf("spec", cov) });
  approve(question.ref);
  assert.equal((await status("spec")).gates[0].state, "approved");
  commit({ [`${PROTO}/index.html`]: "<!doctype html><title>changed</title>\n" });
  assert.equal((await status("spec")).gates[0].state, "approved", "the prototype was not covered by this question");
  commit({ [SPEC_FILE]: "# changed\n" });
  const s = await status("spec");
  assert.equal(s.gates[0].state, "changed");
  assert.deepEqual(s.gates[0].changed, [SPEC_FILE]);
});

test("preview: a lapsed approval is a warning there, not a refusal (the changed files are shown to be approved again)", async () => {
  const { m, request, approve, run } = setup({ validated: true });
  const ref = await request("spec");
  approve(ref);
  const stages = [["Brief", "done", "2026-12-20", ""], ["Validation", "approved", "2026-12-20", "Q-1"], ["Spec and prototype", "approved", "2026-12-21", ref], ["Architecture", "in progress", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]];
  write(m.dir, { [`docs/products/${NAME}/STATUS.md`]: STATUS(NAME, { stages }), [SPEC_FILE]: readFileSync(join(m.dir, SPEC_FILE), "utf8") + "\nOne more line.\n" });
  const out = join(m.root, "shots");
  const chromeRunner = async ({ shots }) => {
    for (const s of shots) writeFileSync(s.file, "png");
    return { results: shots.map(() => ({ ok: true })), blocked: [] };
  };
  const r = await run(["preview", NAME, "--screenshots", out], { STUDIO_CHROME: process.execPath }, { chromeRunner });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, new RegExp(`^warning STATUS.md stage Spec and prototype: approval ref ${ref} changed since the approval \\(docs/products/pantry/spec.md\\)`, "m"));
  const st = await run(["status", NAME]);
  assert.equal(st.code, 1, "status still reports it");
});

test("cost: one load keeps each gate's result per (root, gate, commit); git's safe config is read once per working copy in one entry point", async () => {
  const { m, state, request, approve } = setup();
  approve(await request("spec"));
  const loaded = loadApprovals(state);
  const a = gateStatus({ root: m.dir, name: NAME, gate: "spec", loaded });
  assert.equal(gateStatus({ root: m.dir, name: NAME, gate: "spec", loaded }), a, "the same result object: not computed again");
  assert.equal(approvalSummary(m.dir, NAME, state, loaded).spec.state, "approved");
  assert.equal(loaded.statusCache.size, 4, "one entry per gate, shared by status and the summary");
  assert.ok(!Object.keys(loaded).includes("statusCache"), "the cache is not part of the data");
  // withGitCache: the config read is shared inside it and dropped after it.
  const calls = [];
  const seen = withGitCache(() => {
    calls.push(coverage(m.dir, NAME, "spec").fingerprint, coverage(m.dir, NAME, "spec").fingerprint);
    return withGitCache(() => coverage(m.dir, NAME, "spec").fingerprint);
  });
  assert.equal(seen, calls[0]);
  assert.equal(calls[0], calls[1]);
});

test("drift for launch: commits added after an open launch question are flagged; approving covers the bound commit, not the latest", async () => {
  const { m, state, commit, request, status, run } = setup();
  const c1 = commit({ [`docs/products/${NAME}/launch.md`]: "# Launch checklist\n" });
  const ref = await request("launch");
  let s = await status("launch");
  assert.deepEqual(s.gates[0].pending, [{ ref, drifted: false }]);
  commit({ "packages/x.js": "export const x = 2;\n" }, "a fix after the question");
  s = await status("launch");
  assert.equal(s.gates[0].pending[0].drifted, true);
  assert.equal(s.gates[0].pending[0].why, "commits");
  assert.equal(s.gates[0].pending[0].warning, `${ref} is open, and commits were added after this question was asked; approving covers commit ${c1}, not the latest`);
  const t = await run(["approval", "status", NAME, "launch"]);
  assert.match(t.out, new RegExp(`WARNING {6}${ref} is open, and commits were added after this question was asked; approving covers commit ${c1}, not the latest`));
  const list = JSON.parse((await run(["list", "--json"])).out);
  assert.deepEqual(list.products.find((x) => x.name === NAME).approvals.launch.open, [{ ref, drifted: true, why: "commits" }]);
  // An edit to the checklist itself is "files" drift, whatever the commits.
  write(m.dir, { [`docs/products/${NAME}/launch.md`]: "# edited\n" });
  assert.equal((await status("launch")).gates[0].pending[0].why, "files");
  void state;
});

test("a committed name that is not valid UTF-8 inside a covered folder is counted, fingerprinted, and changing it lapses the approval", async () => {
  const { m, request, approve, status, state, run } = setup();
  // APFS refuses such names on disk, so the file exists only in git: the index entry is written from a blob and
  // marked skip-worktree (so git itself reports nothing), then committed.
  const name = Buffer.concat([Buffer.from(`${PROTO}/bad-`), Buffer.from([0xff, 0xfe]), Buffer.from(".html")]);
  const put = (content) => {
    const blob = execFileSync("git", ["-C", m.dir, "hash-object", "-w", "--stdin"], { input: content, encoding: "utf8" }).trim();
    execFileSync("git", ["-C", m.dir, "update-index", "-z", "--index-info"], { input: Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from([0])]) });
    execFileSync("git", ["-C", m.dir, "update-index", "-z", "--skip-worktree", "--stdin"], { input: Buffer.concat([name, Buffer.from([0])]) });
    g(m.dir, "commit", "--quiet", "-m", "a file with a name that is not UTF-8");
  };
  approve(await request("spec"));
  const before = coverage(m.dir, NAME, "spec");
  put("<p>one</p>\n");
  const after = coverage(m.dir, NAME, "spec");
  assert.equal(after.entries.length, before.entries.length + 1, "it is counted");
  assert.notEqual(after.fingerprint, before.fingerprint, "it is fingerprinted");
  const hex = `hex:${name.toString("hex")}`;
  assert.deepEqual(after.dirty, [hex], "not on disk (git's skip-worktree does not hide it): the preview cannot show it");
  let s = await status("spec");
  assert.equal(s.gates[0].state, "changed", "adding it lapses the approval");
  assert.deepEqual([s.gates[0].changed, s.gates[0].uncommitted], [[], []], "never shown as text");
  assert.equal(s.gates[0].more + s.gates[0].uncommittedMore, 2, "but counted (committed, and not as committed on disk)");
  assert.equal(commitWarnings({ root: m.dir, name: NAME, stateDir: state }).length, 1, "the commit warning matches it on the bytes");
  const r = await run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /commit first: a covered file has uncommitted changes \(1 more\)/);
  // Changing only its content is a change too.
  put("<p>two</p>\n");
  assert.notEqual(coverage(m.dir, NAME, "spec").fingerprint, after.fingerprint);
  s = await status("spec");
  assert.equal(s.gates[0].state, "changed");
});

// ---------- what is served is what is fingerprinted ----------

const blobOf = (buf, len) => createHash(len === 64 ? "sha256" : "sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");

test("served is fingerprinted: every file the preview serves is a covered entry with the same bytes, and the disk set equals the committed set", () => {
  const { m } = setup();
  const cov = coverage(m.dir, NAME, "spec");
  assert.deepEqual([cov.dirty, cov.special], [[], []]);
  const served = loadProduct(m.dir, NAME).snapshot;
  assert.ok(served.size > 0);
  const byKey = new Map(cov.entries.map((e) => [e.key, e]));
  for (const [rel, buf] of served) {
    const e = byKey.get(`${PROTO}/${rel}`);
    assert.ok(e, `${rel} is served, so it must be covered`);
    assert.equal(e.oid, blobOf(buf, cov.commit.length), `${rel}: the served bytes are the fingerprinted bytes`);
  }
});

test("hidden from git, not from the preview: ignored files (.gitignore in the prototype, info/exclude), skip-worktree and assume-unchanged edits refuse a request, drift an open question and lapse an approval", async () => {
  const cases = [
    ["a .gitignore inside the prototype folder", ({ m, commit }) => {
      commit({ [`${PROTO}/.gitignore`]: "extra.html\n" });
      return () => write(m.dir, { [`${PROTO}/extra.html`]: "<p>not committed, served</p>\n" });
    }, `${PROTO}/extra.html`],
    ["a rule in .git/info/exclude", ({ m }) => {
      writeFileSync(join(m.dir, ".git", "info", "exclude"), "hidden.css\n");
      return () => write(m.dir, { [`${PROTO}/hidden.css`]: "body{color:red}\n" });
    }, `${PROTO}/hidden.css`],
    ["skip-worktree", ({ m }) => {
      g(m.dir, "update-index", "--skip-worktree", SPEC_FILE);
      return () => write(m.dir, { [SPEC_FILE]: "# edited behind git's back\n" });
    }, SPEC_FILE],
    ["assume-unchanged", ({ m }) => {
      g(m.dir, "update-index", "--assume-unchanged", `${PROTO}/index.html`);
      return () => write(m.dir, { [`${PROTO}/index.html`]: "<!doctype html><title>edited</title>\n" });
    }, `${PROTO}/index.html`],
  ];
  for (const [what, arrange, path] of cases) {
    const ctx = setup();
    const { m, run, request, approve, status } = ctx;
    const act = arrange(ctx);
    // Approved while clean; then the hidden change: git status sees nothing, the approval lapses.
    const ref = await request("spec");
    approve(ref);
    act();
    assert.equal(g(m.dir, "status", "--porcelain", "--", PROTO, SPEC_FILE), "", `${what}: git status shows nothing`);
    let s = await status("spec");
    assert.equal(s.gates[0].state, "changed", what);
    assert.deepEqual(s.gates[0].uncommitted, [path], what);
    // A request is refused, naming it.
    const r = await run(["approval", "request", NAME, "spec", "Spec ready"]);
    assert.equal(r.code, 1, what);
    assert.match(r.err, new RegExp(`commit first: a covered file has uncommitted changes \\(${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`), what);
    // An open question drifts (a fresh working copy: asked while clean, then the hidden change).
    const fresh = setup();
    const act2 = arrange(fresh);
    const open = await fresh.request("spec");
    act2();
    s = await fresh.status("spec");
    assert.deepEqual(s.gates[0].pending.map((p) => [p.ref, p.drifted]), [[open, true]], what);
  }
});

test("special entries and renames: links, submodules, case-only renames and sparse checkout are refused or read as changed", async (t) => {
  // A symbolic link in the prototype folder (the preview never follows it): refused, named.
  let c = setup();
  symlinkSync("/etc/hosts", join(c.m.dir, PROTO, "link.html"));
  let r = await c.run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`${PROTO}/link.html is a symbolic link, submodule or other special entry on a covered path`));
  // A committed symbolic link too.
  c.commit({});
  r = await c.run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.match(r.err, /link\.html is a symbolic link, submodule or other special entry/);
  // A named pipe (neither a file, a link nor a folder): refused, named.
  c = setup();
  execFileSync("mkfifo", [join(c.m.dir, PROTO, "pipe.html")]);
  r = await c.run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.match(r.err, new RegExp(`${PROTO}/pipe.html is a symbolic link, submodule or other special entry`));
  // A submodule (gitlink) under a covered folder.
  c = setup();
  const head = g(c.m.dir, "rev-parse", "HEAD");
  g(c.m.dir, "update-index", "--add", "--cacheinfo", `160000,${head},${PROTO}/sub`);
  g(c.m.dir, "commit", "--quiet", "-m", "a gitlink");
  r = await c.run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`${PROTO}/sub is a symbolic link, submodule or other special entry`));
  // A case-only rename on disk (git with core.ignorecase may not report it): refused, and an approval lapses.
  c = setup();
  c.approve(await c.request("spec"));
  renameSync(join(c.m.dir, PROTO, "index.html"), join(c.m.dir, PROTO, "INDEX.html"));
  const s = await c.status("spec");
  assert.equal(s.gates[0].state, "changed");
  assert.ok(s.gates[0].uncommitted.includes(`${PROTO}/INDEX.html`) && s.gates[0].uncommitted.includes(`${PROTO}/index.html`), JSON.stringify(s.gates[0].uncommitted));
  r = await c.run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /commit first: 2 covered files have uncommitted changes/);
  // Sparse checkout that leaves the prototype off the disk: what the preview would show is not what was
  // committed, so it is refused.
  c = setup();
  try {
    g(c.m.dir, "sparse-checkout", "set", "--no-cone", "/*", "!/products/");
  } catch (e) {
    t.diagnostic(`sparse checkout not available in this git: ${String(e.message).slice(0, 120)}`);
    return;
  }
  r = await c.run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /commit first: \d+ covered files have uncommitted changes/);
});

// ---------- the preview and the question it is for ----------

const shoot = async ({ shots }) => {
  for (const s of shots) writeFileSync(s.file, "png");
  return { results: shots.map(() => ({ ok: true })), blocked: [] };
};

test("preview: opens while a newer spec request is open over an earlier approval STATUS.md names, says the earlier one no longer counts, and says it shows exactly what the open question covers (the fingerprint the Console shows, also in the screenshots index)", async () => {
  const { m, state, request, approve, run, commit } = setup({ validated: true });
  const first = await request("spec");
  approve(first);
  const stages = [["Brief", "done", "2026-12-20", ""], ["Validation", "approved", "2026-12-20", "Q-1"], ["Spec and prototype", "approved", "2026-12-21", first], ["Architecture", "in progress", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]];
  commit({ [`docs/products/${NAME}/STATUS.md`]: STATUS(NAME, { stages }), [SPEC_FILE]: readFileSync(join(m.dir, SPEC_FILE), "utf8") + "\nRevised.\n" }, "revise the spec");
  const again = await request("spec");
  const out = join(m.root, "shots");
  const r = await run(["preview", NAME, "--screenshots", out], { STUDIO_CHROME: process.execPath }, { chromeRunner: shoot });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, new RegExp(`^warning STATUS.md stage Spec and prototype: approval ref ${first} no longer counts: ${again} asks for this approval again and is still open.* \\(the earlier approval no longer counts\\)$`, "m"));
  const fp = shortFingerprint(findQuestion(state, again).approval.fingerprint);
  const line = `This preview shows exactly what ${again} asks you to approve (fingerprint ${fp})`;
  assert.ok(r.out.split("\n").includes(line), r.out);
  assert.ok(readFileSync(join(out, "index.md"), "utf8").includes(line), "the screenshots index carries it");
  assert.equal((await run(["status", NAME])).code, 1, "status and check still report it");
});

test("preview: a loud warning when what it serves is not what the open question covers, or (none open) not the last commit; it matches the commit otherwise", async () => {
  const { m, request, run } = setup({ validated: true });
  const index = join(m.dir, PROTO, "index.html");
  const original = readFileSync(index, "utf8");
  const preview = () => run(["preview", NAME, "--screenshots", join(m.root, "shots")], { STUDIO_CHROME: process.execPath }, { chromeRunner: shoot });
  // None open, clean: it matches HEAD, with the fingerprint a request would bind.
  let r = await preview();
  assert.equal(r.code, 0, r.out + r.err);
  const head = g(m.dir, "rev-parse", "HEAD");
  assert.ok(r.out.includes(`No spec approval question is open. This preview shows exactly the spec and prototype committed at ${head.slice(0, 7)} (fingerprint ${shortFingerprint(coverage(m.dir, NAME, "spec").fingerprint)})`), r.out);
  // None open, an uncommitted edit: warned against HEAD.
  writeFileSync(index, original.replace("</body>", "<p>edited</p></body>"));
  r = await preview();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, new RegExp(`^WARNING: This preview does NOT match the last commit ${head.slice(0, 7)}: 1 file differ`, "m"));
  // A question asked while clean, then the same edit: warned against the question.
  writeFileSync(index, original);
  const ref = await request("spec");
  writeFileSync(index, original.replace("</body>", "<p>edited</p></body>"));
  writeFileSync(join(m.dir, SPEC_FILE), readFileSync(join(m.dir, SPEC_FILE), "utf8") + "\nOne more line.\n");
  r = await preview();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, new RegExp(`^WARNING: This preview does NOT match what ${ref} covers \\(fingerprint [0-9a-f]{7}\\): 2 files differ. Do not approve from this preview`, "m"));
  assert.match(readFileSync(join(m.root, "shots", "index.md"), "utf8"), /does NOT match/);
  // The snapshot the preview serves is its own copy: changing the bytes previewMatch was given would be the only
  // way to change what it serves, and the comparison is over exactly those bytes.
  writeFileSync(index, original);
  g(m.dir, "checkout", "--quiet", "--", SPEC_FILE);
  const snap = loadProduct(m.dir, NAME).snapshot;
  const env = { root: m.dir, name: NAME, snapshot: snap, stateDir: join(m.root, "state") };
  assert.equal(previewMatch(env).match, true);
  snap.set("index.html", Buffer.from("<p>other</p>"));
  assert.deepEqual([previewMatch(env).match, previewMatch(env).differ], [false, 1]);
});

// ---------- disk reads ----------

test("disk reads: a file swapped for a named pipe after the listing is special (never read, never blocks); an oversized file refuses with too-large and lapses an approval; deep or wide trees of empty folders are refused", async () => {
  const { m, request, approve, status, run } = setup();
  const fifo = join(m.dir, PROTO, "late.html");
  execFileSync("mkfifo", [fifo]);
  // Injected lstat: the listing sees a regular file; the open (O_NONBLOCK, fstat) sees the pipe.
  const lie = (p, o) => {
    const st = lstatSync(p, o);
    return String(p).endsWith("late.html") ? { ...st, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: 1 } : st;
  };
  const d = diskEntries(m.dir, gatePaths(NAME, "spec"), "sha1", { lstat: lie });
  assert.deepEqual(d.special, [`${PROTO}/late.html`]);
  unlinkSync(fifo);
  // Oversized (sparse, so the test stays small on disk): refused before anything is asked; after an approval, changed.
  approve(await request("spec"));
  const big = join(m.dir, PROTO, "big.png");
  writeFileSync(big, "");
  truncateSync(big, 17 * 1024 * 1024);
  const r = await run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`${PROTO}/big.png is larger than the preview serves \\(16 MB for one file, 64 MB in total\\)`));
  const s = await status("spec");
  assert.equal(s.gates[0].state, "changed");
  assert.deepEqual(s.gates[0].uncommitted, [`${PROTO}/big.png`]);
  unlinkSync(big);
  // Folders count toward the limit, and nesting is capped.
  let deep = join(m.dir, PROTO);
  for (let i = 0; i < 40; i++) deep = join(deep, "d");
  mkdirSync(deep, { recursive: true });
  assert.throws(() => diskEntries(m.dir, gatePaths(NAME, "spec"), "sha1"), (e) => e.code === "too-deep");
  assert.throws(() => diskEntries(m.dir, gatePaths(NAME, "spec"), "sha1", { max: 30 }), (e) => e.code === "too-many" && /more than 30 files and folders/.test(e.message));
  rmSync(join(m.dir, PROTO, "d"), { recursive: true });
  mkdirSync(join(m.dir, PROTO, "wide"));
  for (let i = 0; i < 40; i++) mkdirSync(join(m.dir, PROTO, "wide", `e${i}`));
  assert.throws(() => diskEntries(m.dir, gatePaths(NAME, "spec"), "sha1", { max: 30 }), (e) => e.code === "too-many");
});

test("disk reads: a covered path whose parent folder is a symbolic link is special and refused", async () => {
  const { m, run } = setup();
  const real = join(m.root, "elsewhere");
  renameSync(join(m.dir, "products", NAME), real);
  symlinkSync(real, join(m.dir, "products", NAME));
  const d = diskEntries(m.dir, gatePaths(NAME, "spec"), "sha1");
  assert.deepEqual(d.special, [`${PROTO}`]);
  assert.ok(![...d.entries.keys()].some((k) => k.startsWith(`${PROTO}/`)), "nothing read through the link");
  const r = await run(["approval", "request", NAME, "spec", "Spec ready"]);
  assert.equal(r.code, 1);
});

test("preview: when the open question's bound commit is gone from the working copy, it warns that the files cannot be compared", async () => {
  const { m, request, run, commit } = setup({ validated: true });
  commit({ [SPEC_FILE]: readFileSync(join(m.dir, SPEC_FILE), "utf8") + "\nA line that will be dropped.\n" }, "to be dropped");
  const ref = await request("spec");
  g(m.dir, "reset", "--quiet", "--hard", "HEAD~1");
  g(m.dir, "reflog", "expire", "--expire=now", "--all");
  g(m.dir, "gc", "--quiet", "--prune=now");
  const r = await run(["preview", NAME, "--screenshots", join(m.root, "shots")], { STUDIO_CHROME: process.execPath }, { chromeRunner: shoot });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, new RegExp(`^WARNING: This preview does NOT match what ${ref} covers \\(fingerprint [0-9a-f]{7}\\): its files cannot be compared`, "m"));
});

// ---------- malformed stored shapes never throw ----------

test("malformed bindings and approval records: every shape is invalid, none throws, and the Questions page, status and the list still work", async () => {
  const good = () => ({ v: 1, gate: "spec", commit: "a".repeat(40), fingerprint: "b".repeat(64), count: 2, covers: [SPEC_FILE, `${PROTO}/`], files: [SPEC_FILE] });
  assert.equal(bindingProblem(good()), null, "the base shape is valid");
  const bindings = [
    null, 1, "x", [], [good()], {},
    { ...good(), extra: 1 }, (({ files, ...b }) => b)(good()),
    { ...good(), v: "1" }, { ...good(), gate: ["spec"] }, { ...good(), gate: { toString: 1 } }, { ...good(), gate: "__proto__" },
    { ...good(), commit: 1 }, { ...good(), commit: null }, { ...good(), fingerprint: ["b".repeat(64)] },
    { ...good(), count: "2" }, { ...good(), count: -1 }, { ...good(), count: 1e300 },
    { ...good(), covers: [null] }, { ...good(), covers: [1] }, { ...good(), covers: [{}] }, { ...good(), covers: [[SPEC_FILE]] }, { ...good(), covers: [{ endsWith: 1 }] },
    { ...good(), covers: "docs/" }, { ...good(), covers: [] }, { ...good(), covers: Array.from({ length: 100000 }, () => SPEC_FILE) },
    { ...good(), files: [null] }, { ...good(), files: [7] }, { ...good(), files: [{}] }, { ...good(), files: [[]] }, { ...good(), files: {} },
    { ...good(), files: Array.from({ length: 100000 }, () => SPEC_FILE) }, { ...good(), files: ["/etc/passwd"] }, { ...good(), files: ["a/../b"] },
  ];
  for (const b of bindings) {
    let why;
    assert.doesNotThrow(() => (why = bindingProblem(b)), JSON.stringify(b)?.slice(0, 80));
    assert.equal(typeof why, "string", `invalid: ${JSON.stringify(b)?.slice(0, 80)}`);
    const q = { ref: "Q-9", project: NAME, kind: "question", action: "question", tier: "chat", summary: "s", options: ["approve", "changes"], status: "open", ageSeconds: 1, approval: b };
    assert.doesNotThrow(() => questionsPage([q], { csrf: "t", drifted: new Map() }));
    assert.equal(coverageBlock(q), "");
  }
  const rec = { v: 1, product: NAME, gate: "spec", ref: "Q-1", commit: "a".repeat(40), fingerprint: "b".repeat(64), approvedAt: "2026-12-30T10:00:00.000Z", via: "cli" };
  const goodRec = { ...rec, digest: sha256(recordPayload(rec)) };
  assert.equal(recordProblem(goodRec), null);
  const records = [
    null, 0, "x", [], [goodRec], {}, { ...goodRec, extra: 1 }, (({ digest, ...r }) => r)(goodRec),
    ...["product", "gate", "ref", "commit", "fingerprint", "approvedAt", "via", "digest"].flatMap((k) => [null, 1, [], {}, { toString: 1 }, "x"].map((v) => ({ ...goodRec, [k]: v }))),
    { ...goodRec, v: [1] },
  ];
  for (const r of records) {
    let why;
    assert.doesNotThrow(() => (why = recordProblem(r)), JSON.stringify(r)?.slice(0, 80));
    assert.equal(typeof why, "string", `invalid: ${JSON.stringify(r)?.slice(0, 80)}`);
  }
  // Stored in a real question store: question lines with these bindings and record lines with these shapes.
  const { m, state, request, approve, status, run } = setup();
  approve(await request("spec"));
  const qfile = join(state, "director", "questions.jsonl");
  const base = JSON.parse(readFileSync(qfile, "utf8").split("\n")[0]);
  writeFileSync(qfile, readFileSync(qfile, "utf8") + bindings.map((b, i) => JSON.stringify({ ...base, ref: `Q-${100 + i}`, approval: b })).join("\n") + "\n" + ["null", "[]", "1", "{\"ref\": 5}"].join("\n") + "\n");
  const afile = join(state, "director", "approvals.jsonl");
  writeFileSync(afile, readFileSync(afile, "utf8") + records.map((r) => JSON.stringify(r)).join("\n") + "\nnot json\n");
  const s = await status("spec");
  assert.equal(s.gates[0].state, "approved", "the intact approval still stands");
  assert.equal((await run(["list", "--json"])).code, 0);
  const loaded = loadApprovals(state);
  assert.equal(loaded.problems.length, records.length + 1, "each damaged record line is reported");
  assert.doesNotThrow(() => questionsPage(loaded.questions, { csrf: "t", drifted: new Map() }));
  assert.equal(typeof approvalSummary(m.dir, NAME, state, loaded).spec, "object");
  assert.deepEqual(commitWarnings({ root: m.dir, name: NAME, stateDir: state }), []);
  // A stored value that even String() cannot convert is shown as "?" (an answer text, a note).
  assert.deepEqual([shown({ toString: 1 }), shown(5), shown(null)], ["?", "5", "null"]);
});

// ---------- the Validation gate: the brief plus the research record outside git ----------

// research(state, text, over): the research document in the state folder and its run's status (done by default).
async function research(state, text = "# pantry: validation research\n\nFindings.\n", over = {}) {
  const { ensureProductDir, productDir, writePrivate, writeStatus } = await import("../lib/research-state.js");
  ensureProductDir(state, NAME);
  if (text !== null) writePrivate(join(productDir(state, NAME), "validation.md"), text);
  const finishedAt = new Date(Date.now() - 60_000).toISOString();
  // The run analysed the brief committed at HEAD of the setup's checkout (unless over says otherwise).
  const briefSha = sha256(execFileSync("git", ["-C", join(dirname(state), "checkouts", "platform"), "cat-file", "blob", `HEAD:docs/products/${NAME}/brief.md`], { encoding: "utf8" }));
  writeStatus(state, NAME, { state: "done", runId: "aaaaaaaaaaaaaaaa", by: "director", startedAt: finishedAt, finishedAt, recommendation: "go", docSha: text === null ? "0".repeat(64) : sha256(text), briefSha, searches: 1, fetches: 1, ...over });
  return join(productDir(state, NAME), "validation.md");
}

test("validation request: needs a done research run that finished before it, whose digest is the file's; the binding has both", async () => {
  const { state, run } = setup();
  const req = () => run(["approval", "request", NAME, "validation", "Validation for pantry: go?"]);
  let r = await req();
  assert.equal(r.code, 1);
  assert.match(r.err, /research\/products\/pantry\/validation.md is not in the studio state folder.*run the research first: studio product research pantry/);
  const file = await research(state, "# doc\n", { state: "running", pid: process.pid });
  assert.match((await req()).err, /still running; wait until it is done/);
  await research(state, "# doc\n", { state: "failed", reason: "timeout" });
  assert.match((await req()).err, /not done \(timeout\); run it again/);
  await research(state, "# doc\n", { finishedAt: new Date(Date.now() + 3_600_000).toISOString() });
  assert.match((await req()).err, /no finish time before now/);
  await research(state, "# doc\n", { docSha: "1".repeat(64) });
  assert.match((await req()).err, /is not the one the latest run wrote/);
  await research(state, "# doc\n", { runId: undefined });
  assert.match((await req()).err, /has no run id/);
  assert.equal(loadApprovals(state).questions.length, 0, "nothing was asked");
  await research(state, "# doc\n");
  r = await req();
  assert.equal(r.code, 0, r.err);
  const q = findQuestion(state, r.out.trim());
  assert.deepEqual([q.action, q.tier, q.options], ["question", "chat", ["go", "no-go", "change direction"]]);
  const b = q.approval;
  assert.equal(b.v, 2);
  assert.deepEqual(b.covers, [`docs/products/${NAME}/brief.md`]);
  assert.deepEqual(b.state, [{ path: `research/products/${NAME}/validation.md`, sha256: sha256("# doc\n") }]);
  assert.equal(b.run.id, "aaaaaaaaaaaaaaaa");
  assert.ok(Date.parse(b.run.finishedAt) < Date.parse(q.ts));
  assert.equal(bindingProblem(b), null);
  assert.match(r.err, /and research\/products\/pantry\/validation.md in the state folder \(digest [0-9a-f]{7}\), from the run of /);
  assert.ok(readFileSync(file, "utf8"));
});

test("validation: go approves; a new research run, a removed document or an edited brief lapses it", async () => {
  const { m, state, request, approve, status, commit } = setup();
  const file = await research(state);
  const go = await request("validation");
  approve(go, "go");
  let s = (await status("validation")).gates[0];
  assert.deepEqual([s.state, s.ref], ["approved", go]);
  assert.equal(JSON.parse(readFileSync(join(state, "director", "approvals.jsonl"), "utf8").trim()).gate, "validation", "go writes the approval record");
  // A new run writes another document: the approval lapses, with the state file named.
  await research(state, "# pantry: validation research\n\nOther findings.\n");
  s = (await status("validation")).gates[0];
  assert.equal(s.state, "changed");
  assert.ok(s.changed.includes(`research/products/${NAME}/validation.md`));
  assert.match(s.note, /in the studio state folder is missing or not the approved one/);
  await research(state);
  assert.equal((await status("validation")).gates[0].state, "approved", "the approved bytes again");
  rmSync(file);
  assert.equal((await status("validation")).gates[0].state, "changed", "a missing document");
  await research(state);
  commit({ [`docs/products/${NAME}/brief.md`]: "# pantry: brief\n\nA new direction.\n" }, "new direction");
  s = (await status("validation")).gates[0];
  assert.equal(s.state, "changed");
  assert.deepEqual(s.changed, [`docs/products/${NAME}/brief.md`]);
  assert.ok(m);
});

test("validation request: the research must have analysed the brief the request covers (research on one brief, commit another)", async () => {
  const { state, run, commit } = setup();
  const req = () => run(["approval", "request", NAME, "validation", "Validation for pantry: go?"]);
  await research(state);
  commit({ [`docs/products/${NAME}/brief.md`]: "# pantry: brief\n\nA different product.\n" }, "brief B");
  let r = await req();
  assert.equal(r.code, 1);
  assert.match(r.err, /the brief committed now is not the one the latest research run analysed; run it again: studio product research pantry, then ask/);
  assert.equal(loadApprovals(state).questions.length, 0, "nothing was asked");
  await research(state, undefined, { briefSha: undefined });
  assert.match((await req()).err, /not the one the latest research run analysed/, "a run without a brief digest binds nothing");
  await research(state); // a run on brief B
  r = await req();
  assert.equal(r.code, 0, r.err);
});

test("validation: a newer research run lapses a go as soon as it starts, and stays lapsed when it fails or finishes", async () => {
  const { state, request, approve, status } = setup();
  const text = "# pantry: validation research\n\nFindings.\n";
  await research(state, text);
  const go = await request("validation");
  approve(go, "go");
  assert.equal((await status("validation")).gates[0].state, "approved");
  // The newer run has started: the document is still the approved one, but the go no longer holds.
  await research(state, text, { state: "running", runId: "bbbbbbbbbbbbbbbb", pid: process.pid, finishedAt: undefined });
  let s = (await status("validation")).gates[0];
  assert.equal(s.state, "changed");
  assert.match(s.note, /a newer research run started and is running after this approval/);
  await research(state, text, { state: "failed", reason: "timeout", runId: "bbbbbbbbbbbbbbbb" });
  s = (await status("validation")).gates[0];
  assert.equal(s.state, "changed");
  assert.match(s.note, /a newer research run ran and failed after this approval/);
  await research(state, text, { runId: "bbbbbbbbbbbbbbbb" });
  assert.match((await status("validation")).gates[0].note, /a newer research run ran after this approval/);
  // A run record that is gone lapses it too.
  const { productDir } = await import("../lib/research-state.js");
  rmSync(join(productDir(state, NAME), "status.json"));
  assert.match((await status("validation")).gates[0].note, /no longer recorded/);
});

test("validation: an open question drifts when a newer research run starts", async () => {
  const { m, state, request } = setup();
  const text = "# pantry: validation research\n\nFindings.\n";
  await research(state, text);
  const q = await request("validation");
  const { openDrift } = await import("../lib/approvals.js");
  const dir = m.dir;
  const open = findQuestion(state, q);
  assert.equal(openDrift({ root: dir, name: NAME, gate: "validation", q: open, stateDir: state }), null);
  await research(state, text, { state: "running", runId: "cccccccccccccccc", pid: process.pid });
  assert.equal(openDrift({ root: dir, name: NAME, gate: "validation", q: open, stateDir: state }), "files");
});

test("provenance: approvals.js without a registered provider (loaded without product.js) refuses validation, never approves it, and reports drift", async () => {
  const { m, state, request, approve, status } = setup();
  await research(state);
  const go = await request("validation");
  approve(go, "go");
  assert.equal((await status("validation")).gates[0].state, "approved", "with the provider: approved");
  const open = await request("validation");
  // A fresh process that loads approvals.js alone: no provenance provider is registered there.
  const code = `
    import { requestApproval, verdict, openDrift, readRecords, loadApprovals } from ${JSON.stringify(new URL("../lib/approvals.js", import.meta.url).href)};
    import { findQuestion } from ${JSON.stringify(new URL("../lib/director.js", import.meta.url).href)};
    const [state, root, name, goRef, openRef] = process.argv.slice(1);
    const out = {};
    try { requestApproval({ stateDir: state, root, name, gate: "validation", summary: "again" }); out.request = "asked"; } catch (e) { out.request = e.code; out.message = e.message; }
    const record = readRecords(state).records.find((r) => r.ref === goRef);
    const q = findQuestion(state, goRef);
    const v = verdict({ root, name, gate: "validation", record, binding: q.approval, stateDir: state });
    out.verdict = v.state; out.note = v.note;
    out.drift = openDrift({ root, name, gate: "validation", q: findQuestion(state, openRef), stateDir: state });
    out.questions = loadApprovals(state).questions.length;
    process.stdout.write(JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, state, m.dir, NAME, go, open], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: m.root, XDG_CONFIG_HOME: join(m.root, ".config") } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.request, "no-provenance");
  assert.match(out.message, /nothing checks its research-run provenance/);
  assert.equal(out.verdict, "changed", "the fingerprint matches, but nothing vouches for the run");
  assert.match(out.note, /nothing here checks the research-run provenance this approval needs/);
  assert.equal(out.drift, "files");
  assert.equal(out.questions, loadApprovals(state).questions.length, "nothing was asked");
});

test("provenance providers: a provider needs bind and lapse", async () => {
  const { registerProvenance } = await import("../lib/approvals.js");
  assert.throws(() => registerProvenance("x", { bind() {} }), /bind and lapse/);
  assert.throws(() => registerProvenance(1, { bind() {}, lapse() {} }), /bind and lapse/);
});

test("validation: no-go stops the product; asking again does not lift it; a newer go does; go then no-go stops", async () => {
  const { state, request, approve, status } = setup();
  await research(state);
  const nogo = await request("validation");
  approve(nogo, "no-go");
  let s = (await status("validation")).gates[0];
  assert.deepEqual([s.state, s.ref, s.decidedBy], ["stopped", nogo, nogo]);
  assert.ok(s.stoppedAt);
  assert.equal(readRecords(state).records.length, 0, "a stop writes no approval record");
  // Asked again, still open: still stopped.
  const again = await request("validation");
  s = (await status("validation")).gates[0];
  assert.equal(s.state, "stopped");
  assert.match(s.note, new RegExp(`${again} asks again and is still open, and the product stays stopped until the Director answers it "go" or "change direction"`));
  // The Director changes their mind: a newer go.
  approve(again, "go");
  s = (await status("validation")).gates[0];
  assert.deepEqual([s.state, s.ref], ["approved", again]);
  // And the other order: a newer no-go after the go stops it again.
  const last = await request("validation");
  approve(last, "no-go");
  assert.deepEqual([(await status("validation")).gates[0].state, (await status("validation")).gates[0].ref], ["stopped", last]);
  // change direction on a newer question after a stop: no longer stopped, and not approved.
  const change = await request("validation");
  approve(change, "change direction");
  assert.equal((await status("validation")).gates[0].state, "not-approved");
  const text = await (async () => {
    const r = await setup().run(["approval", "status", NAME, "validation"]);
    return r.out;
  })();
  assert.match(text, /validation {3}not approved yet/);
});

test("validation in STATUS.md: approved needs the standing go, stopped the standing no-go; the status line says stopped", async () => {
  const { m, state, request, approve, run } = setup();
  await research(state);
  const go = await request("validation");
  approve(go, "go");
  const v = (ref, st) => [{ stage: "Validation", state: st, approval: ref }];
  assert.deepEqual(approvalProblems(v(go, "approved"), NAME, state, m.dir), []);
  assert.match(approvalProblems(v(go, "stopped"), NAME, state, m.dir)[0].message, /was answered "go", not no-go \(a stopped stage names the Director's stop\)/);
  const nogo = await request("validation");
  approve(nogo, "no-go");
  assert.deepEqual(approvalProblems(v(nogo, "stopped"), NAME, state, m.dir), []);
  assert.match(approvalProblems(v(nogo, "approved"), NAME, state, m.dir)[0].message, /answered "no-go", not go/);
  assert.match(approvalProblems(v(go, "approved"), NAME, state, m.dir)[0].message, new RegExp(`no longer counts: ${nogo} was answered "no-go"`));
  const back = await request("validation");
  approve(back, "go");
  assert.match(approvalProblems(v(nogo, "stopped"), NAME, state, m.dir)[0].message, new RegExp(`no longer stops the product: the newer question ${back} decides the gate \\(approved\\)`));
  const plain = ask(state, { project: NAME, action: "question", summary: "Validation?", options: ["go", "no-go", "change direction"] }).question.ref;
  record(state, { ref: plain, answer: "no-go", source: "cli", by: "test" });
  assert.match(approvalProblems(v(plain, "stopped"), NAME, state, m.dir)[0].message, /asked without a fingerprint/);
  const last = await request("validation");
  approve(last, "no-go");
  assert.match((await run(["approval", "status", NAME, "validation"])).out, new RegExp(`validation {3}STOPPED by the Director in ${last} on \\d{4}-\\d{2}-\\d{2}: nothing after Validation starts until the Director answers a newer validation request "go" or "change direction" \\(an open question does not lift it\\)`));
  assert.equal((await run(["approval", "status", NAME, "validation"])).code, 1);
  assert.deepEqual(approvalSummary(m.dir, NAME, state).validation.state, "stopped");
});

test("validation: no-go, then the Director answers a newer request change direction: the stop is lifted on purpose, and nothing is approved", async () => {
  const { m, state, request, approve, status } = setup();
  await research(state);
  const nogo = await request("validation");
  approve(nogo, "no-go");
  const change = await request("validation");
  assert.equal((await status("validation")).gates[0].state, "stopped", "an open question does not lift the stop");
  approve(change, "change direction");
  const s = (await status("validation")).gates[0];
  assert.equal(s.state, "not-approved", "the Director's own newer answer lifts the stop, and change direction never approves");
  assert.equal(s.decidedBy, change);
  const v = (ref, st) => [{ stage: "Validation", state: st, approval: ref }];
  assert.match(approvalProblems(v(nogo, "stopped"), NAME, state, m.dir)[0].message, new RegExp(`no longer stops the product: the newer question ${change} decides the gate`));
  assert.match(approvalProblems(v(change, "approved"), NAME, state, m.dir)[0].message, /answered "change direction", not go/);
  assert.equal(readRecords(state).records.length, 0, "no approval record");
});

test("bindings: version 1 still reads for the gates without a state record; version 2 is strict about state and run", async () => {
  const { stateDigest, STATE_MAX } = await import("../lib/approvals.js");
  const v1 = { v: 1, gate: "spec", commit: "a".repeat(40), fingerprint: "b".repeat(64), count: 1, covers: [SPEC_FILE], files: [SPEC_FILE] };
  assert.equal(bindingProblem(v1), null, "an old spec binding reads");
  assert.equal(bindingProblem({ ...v1, gate: "validation" }), "unknown version", "validation was never version 1");
  assert.equal(bindingProblem({ ...v1, state: [] }), "unexpected fields");
  const v2 = { ...v1, v: 2, state: [], run: null };
  assert.equal(bindingProblem(v2), null);
  assert.equal(bindingProblem({ ...v2, state: [{ path: "x", sha256: "c".repeat(64) }] }), "bad state", "spec covers no state file");
  const val = { ...v2, gate: "validation", covers: [`docs/products/${NAME}/brief.md`], files: [], count: 0, state: [{ path: `research/products/${NAME}/validation.md`, sha256: "c".repeat(64) }], run: { id: "a".repeat(16), finishedAt: "2026-12-30T10:00:00.000Z" } };
  assert.equal(bindingProblem(val), null);
  for (const [bad, why] of [[{ ...val, state: [] }, "bad state"], [{ ...val, state: [{ path: "/abs", sha256: "c".repeat(64) }] }, "bad state"], [{ ...val, state: [{ path: "p", sha256: "short" }] }, "bad state"], [{ ...val, state: [{ path: "p", sha256: "c".repeat(64), x: 1 }] }, "bad state"], [{ ...val, run: null }, "bad run"], [{ ...val, run: { id: "x", finishedAt: "2026-12-30T10:00:00.000Z" } }, "bad run"], [{ ...val, run: { id: "a".repeat(16), finishedAt: "yesterday" } }, "bad run"], [{ ...v2, run: { id: "a".repeat(16), finishedAt: "2026-12-30T10:00:00.000Z" } }, "bad run"]]) {
    assert.equal(bindingProblem(bad), why, JSON.stringify(bad).slice(0, 120));
  }
  // The version 1 payload is unchanged for a gate without state files.
  const e = [{ key: SPEC_FILE, mode: "100644", oid: "1".repeat(40) }];
  assert.equal(fingerprintOf(NAME, "spec", "c".repeat(40), e, []), fingerprintOf(NAME, "spec", "c".repeat(40), e));
  const st = [{ path: "research/products/pantry/validation.md", sha256: "d".repeat(64) }];
  assert.notEqual(fingerprintOf(NAME, "validation", "c".repeat(40), e, st), fingerprintOf(NAME, "validation", "c".repeat(40), e, [{ ...st[0], sha256: "e".repeat(64) }]), "the state digest is in the fingerprint");
  // stateDigest: plain files only, never through a link, bounded.
  const { state } = setup();
  const file = await research(state, "# doc\n");
  assert.equal(stateDigest(state, `research/products/${NAME}/validation.md`), sha256("# doc\n"));
  rmSync(file);
  symlinkSync(join(state, "director"), file);
  assert.equal(stateDigest(state, `research/products/${NAME}/validation.md`), null, "a link is not read");
  rmSync(file);
  writeFileSync(file, "x".repeat(STATE_MAX + 1));
  assert.equal(stateDigest(state, `research/products/${NAME}/validation.md`), null, "too large");
  const products = join(state, "research", "products");
  renameSync(products, `${products}-real`);
  symlinkSync(`${products}-real`, products);
  assert.equal(stateDigest(state, `research/products/${NAME}/validation.md`), null, "a linked folder on the way");
  for (const bad of [null, "relative", ""]) assert.equal(stateDigest(bad, "x"), null);
  assert.equal(stateDigest(state, "../etc/passwd"), null);
});

test("validation question: the Console and Telegram say what a go covers: the brief at its commit and the research document's run and digest", async () => {
  const { coverageLine } = await import("../lib/notify.js");
  const { state, request } = setup();
  await research(state, "# doc\n");
  const q = findQuestion(state, await request("validation"));
  const d = sha256("# doc\n").slice(0, 7);
  const html = coverageBlock(q);
  assert.match(html, /What you approve \(Validation\):<\/strong> the brief \(<code>docs\/products\/pantry\/brief\.md<\/code>\) as committed at <code>[0-9a-f]{7}<\/code>/);
  assert.match(html, new RegExp(`and the research document of the run that finished \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC, digest <code class="studio-coverage__fp">${d}</code> \\(<a class="ob-link" href="/products/research\\?name=pantry">read it</a>`));
  assert.match(html, /No-go stops the product/);
  assert.match(coverageLine(q), new RegExp(`the brief at [0-9a-f]{7} and the research document of \\d{4}-\\d{2}-\\d{2} \\(digest ${d}\\)$`));
  // An old (version 1) spec binding still shows as before.
  const old = { ...q, approval: { v: 1, gate: "spec", commit: "a".repeat(40), fingerprint: "b".repeat(64), count: 1, covers: [SPEC_FILE], files: [SPEC_FILE] } };
  assert.match(coverageBlock(old), /1 file as committed at <code>aaaaaaa<\/code>/);
  assert.match(coverageLine(old), /1 file at aaaaaaa in docs\/products\/pantry\/spec.md$/);
});

// ---------- the Director's note with an answer ----------
// The note is stored next to the answer, never in it: every rule that reads the answer (the approval record, gate
// status, the stop word, the option check) ignores it, so a note can never turn a non-approval into an approval or
// change which option was chosen.

test("note: changes with a note that says approve is still changes; approve with a note is still approve and keeps the note", async () => {
  const { state, request, status, approvalsFile } = setup();
  const q1 = await request("spec");
  const r1 = record(state, { ref: q1, answer: "changes", note: "approve", source: "cli", by: "test" });
  assert.equal(r1.reason, null);
  assert.equal(r1.approval, undefined, "no approval record for changes, whatever the note says");
  assert.deepEqual([findQuestion(state, q1).answer.answer, findQuestion(state, q1).answer.note], ["changes", "approve"]);
  let s = (await status("spec")).gates[0];
  assert.equal(s.state, "not-approved");
  assert.match(s.note, new RegExp(`${q1} was answered "changes"`));
  assert.throws(() => readFileSync(approvalsFile), /ENOENT/, "nothing in the approvals file");
  // A note that reads like an option, or like the approve word in another case, changes nothing either.
  const q2 = await request("spec");
  record(state, { ref: q2, answer: "Changes", note: "APPROVE\napprove", source: "cli", by: "test" });
  assert.equal(findQuestion(state, q2).answer.answer, "changes", "the option's exact spelling, chosen from the answer alone");
  assert.equal((await status("spec")).gates[0].state, "not-approved");
  // Approve with a note: approved, the record is the usual one (no note in it), and the note is kept.
  const q3 = await request("spec");
  const r3 = record(state, { ref: q3, answer: "approve", note: "Looks good; tighten the empty state copy later.", source: "cli", by: "test" });
  assert.ok(r3.approval);
  assert.ok(!("note" in r3.approval));
  assert.equal(recordProblem(r3.approval), null);
  s = (await status("spec")).gates[0];
  assert.deepEqual([s.state, s.ref], ["approved", q3]);
  assert.equal(findQuestion(state, q3).answer.note, "Looks good; tighten the empty state copy later.");
  // The answer line itself: the answer is exactly the option, the note a field of its own.
  const lines = readFileSync(join(state, "director", "answers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((a) => [a.answer, a.note]), [["changes", "approve"], ["changes", "APPROVE\napprove"], ["approve", "Looks good; tighten the empty state copy later."]]);
  // A note is never the answer: an answer that is not an option is refused, whatever the note.
  const q4 = await request("spec");
  assert.equal(record(state, { ref: q4, answer: "changes: approve", note: "approve", source: "cli", by: "test" }).reason, "answer is not one of the options");
  assert.equal(findQuestion(state, q4).status, "open");
});

test("note: Validation no-go or change direction with a note that says go never approves; go with a note does", async () => {
  const { state, request, status } = setup();
  await research(state);
  const nogo = await request("validation");
  record(state, { ref: nogo, answer: "no-go", note: "go", source: "cli", by: "test" });
  assert.equal((await status("validation")).gates[0].state, "stopped");
  assert.equal(readRecords(state).records.length, 0);
  const change = await request("validation");
  record(state, { ref: change, answer: "change direction", note: "go go go: focus on families instead", source: "cli", by: "test" });
  assert.equal((await status("validation")).gates[0].state, "not-approved");
  assert.equal(readRecords(state).records.length, 0);
  const go = await request("validation");
  record(state, { ref: go, answer: "go", note: "no-go risks noted; proceed", source: "cli", by: "test" });
  assert.deepEqual([(await status("validation")).gates[0].state, readRecords(state).records.length], ["approved", 1]);
});

test("note: a dashboard-tier launch approval still needs the Director's provenance; a note does not replace it", async () => {
  const { m, state, commit, request, status } = setup();
  write(m.dir, { [`docs/products/${NAME}/launch.md`]: "# Launch\n" });
  commit({ [`docs/products/${NAME}/launch.md`]: "# Launch\n" }, "launch");
  const ref = await request("launch");
  assert.equal(findQuestion(state, ref).tier, "dashboard");
  assert.match(record(state, { ref, answer: "approve", note: "approved by the Director", source: "telegram", by: "x" }).reason, /cannot be answered from Telegram/);
  assert.match(record(state, { ref, answer: "approve", note: "confirmed", source: "cli", by: "x" }).reason, /answered by the Director in the Console/);
  assert.equal((await status("launch")).gates[0].state, "not-approved");
  const ok = record(state, { ref, answer: "approve", note: "Ship it.", source: "console", by: "console", confirm: { method: "console", at: new Date().toISOString() } });
  assert.equal(ok.reason, null);
  assert.equal(ok.approval.via, "console");
  assert.equal(findQuestion(state, ref).answer.note, "Ship it.");
});

test("changes (reserved): every gate offers its own changes option, so the reserved one is never added; a reserved changes to Validation is refused; nothing ever approves", async () => {
  const { m, state, commit, request, status } = setup();
  const { directorOptions } = await import("../lib/director.js");
  await research(state);
  write(m.dir, { [`docs/products/${NAME}/launch.md`]: "# Launch\n" });
  commit({ [`docs/products/${NAME}/launch.md`]: "# Launch\n" }, "launch");
  for (const gate of ["validation", "spec", "launch"]) {
    const ref = await request(gate);
    const q = findQuestion(state, ref);
    assert.deepEqual(directorOptions(q), [], `${gate}: its own option is the changes answer`);
    const confirm = q.tier === "dashboard" ? { method: "console", at: new Date().toISOString() } : undefined;
    const r = record(state, { ref, answer: "changes", note: "approve go", source: confirm ? "console" : "cli", by: "test", confirm });
    if (gate === "validation") assert.equal(r.reason, "answer is not one of the options", "Validation's own word is change direction");
    else assert.equal(r.reason, null);
    assert.equal(r.approval, undefined, gate);
    assert.notEqual((await status(gate)).gates[0].state, "approved", gate);
  }
  assert.equal(readRecords(state).records.length, 0, "no approval record from any changes answer");
});

test("changes (reserved): no gate's approve or stop word is a changes word, and every gate's options already hold one", async () => {
  const { GATE_DEFS } = await import("../lib/approval-record.js");
  const { directorOptions, isDirectorChanges } = await import("../lib/director.js");
  for (const [gate, def] of Object.entries(GATE_DEFS)) {
    assert.deepEqual(directorOptions({ options: def.options }), [], gate);
    assert.notEqual(def.approveWord, "changes", gate);
    assert.notEqual(def.stopWord, "changes", gate);
    assert.equal(isDirectorChanges({ options: def.options }, def.approveWord), false, gate);
  }
});

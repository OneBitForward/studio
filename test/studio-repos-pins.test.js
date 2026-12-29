// Repositories health: the YAML-parsed pin scan of the default branch head (workflows-other-unpinned)
// and the workflow token settings (workflows-token-permissions), with stubbed GitHub answers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "../lib/repos.js";
import { HarnessDependencyError, loadWorkflowPins } from "../lib/workflow-pins-loader.js";
import { rules, catalogue, ok, err, fakeGh, healthyRoutes, treeRoutes, rootTreeSha, blobSha, crOf, PINNED_OTHER, LOOSE_OTHER, SHA_A, HEAD, HARNESS, PRODUCT, SUITE_Q, SUITE_S } from "./repo-fixtures.js";

const byId = (res, id) => res.checks.find((c) => c.id === id);
const CALLER = `jobs:\n  quality:\n    uses: ${HARNESS}/.github/workflows/reusable-quality.yml@${SHA_A}\n`;
const check = async (files, { over = {}, loadPins, calls, kind = "product", ruleset = rules } = {}) => {
  const repo = kind === "product" ? PRODUCT : HARNESS;
  const routes = healthyRoutes(repo, kind, { ...(files ? treeRoutes(repo, files) : {}), ...over });
  return R.checkRepo(repo, { gh: fakeGh(routes, calls), rules: ruleset, catalogue, harness: HARNESS, loadPins });
};
const other = async (...args) => byId(await check(...args), "workflows-other-unpinned");
const treeOf = (routes, name) => Object.keys(routes).find((k) => k.includes("/git/trees/") && routes[k].data.tree.some((e) => e.path === name));
const blobOf = (text) => `repos/${PRODUCT}/git/blobs/${blobSha(Buffer.from(text))}`;

test("pass: the scan reads only git objects of the head commit, and the gate agrees", async () => {
  const calls = [];
  const c = await other({ ".github/workflows/a.yml": CALLER, ".github/workflows/b.yml": PINNED_OTHER, "src/index.js": "x" }, { calls });
  assert.equal(c.status, "pass");
  assert.match(c.detail, /A YAML-parsed scan of ccccccc read 2 files and found all 2 references pinned/);
  const git = calls.filter((p) => p.includes("/git/"));
  assert.ok(git.includes(`repos/${PRODUCT}/git/commits/${HEAD}`));
  assert.ok(git.every((p) => /\/git\/(commits|trees|blobs)\/[0-9a-f]{40}$/.test(p)), git.join("\n"));
  assert.equal(git.filter((p) => p.includes("/git/commits/")).length, 1, "the commit is resolved once");
  assert.ok(!git.some((p) => p.includes("src")), "directories outside .github are not listed");
});

test("fail: each kind of finding is listed with file, line, code and message", async () => {
  const cases = {
    unpinned: [{ ".github/workflows/a.yml": LOOSE_OTHER }, /a\.yml:5 \[unpinned\] pinned to a tag or branch/],
    "local-target": [{ ".github/workflows/a.yml": "jobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ./tools/none\n" }, /a\.yml:5 \[local-target\] local reference "\.\/tools\/none": does not exist/],
    "local-symlink": [{ ".github/workflows/a.yml": "jobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ./tools/act\n", "tools/act": { symlink: "../elsewhere" } }, /\[local-target\] local reference "\.\/tools\/act": tools\/act is a symbolic link/],
    symlink: [{ ".github/workflows/a.yml": PINNED_OTHER, ".github/workflows/b.yml": { symlink: "a.yml" } }, /\.github\/workflows\/b\.yml \[symlink\]/],
    submodule: [{ ".github/workflows/a.yml": PINNED_OTHER, ".github/workflows/sub.yml": { submodule: true } }, /\.github\/workflows\/sub\.yml \[not-a-file\]/],
    "unexpected-uses": [{ ".github/workflows/a.yml": `steps:\n  - uses: actions/checkout@${SHA_A}\n` }, /a\.yml:2 \[unexpected-uses\]/],
    "parse-error": [{ ".github/workflows/a.yml": "jobs: [\n" }, /a\.yml:\d+ \[parse-error\]/],
    "multi-document": [{ ".github/workflows/a.yml": `${PINNED_OTHER}---\n${PINNED_OTHER}` }, /\[multi-document\]/],
    "dockerfile-action": [{ ".github/workflows/a.yml": PINNED_OTHER, ".github/actions/d/action.yml": "runs:\n  using: docker\n  image: Dockerfile\n" }, /action\.yml:3 \[dockerfile-action\]/],
    "not-a-directory": [{ ".github/workflows/a.yml": PINNED_OTHER, ".github/actions": { symlink: "/tmp" } }, /\.github\/actions \[not-a-directory\]/],
  };
  for (const [name, [files, want]] of Object.entries(cases)) {
    const c = await other(files);
    assert.equal(c.status, "fail", name);
    assert.match(c.detail, want, name);
  }
});

test("fail: a long list is capped, and anything unread is named next to the findings", async () => {
  const steps = Array.from({ length: 14 }, (_, i) => `      - uses: actions/a${i}@v1\n`).join("");
  const files = { ".github/workflows/a.yml": `jobs:\n  a:\n    runs-on: x\n    steps:\n${steps}`, ".github/workflows/b.yml": PINNED_OTHER };
  const routes = treeRoutes(PRODUCT, files);
  const c = await other(null, { over: { ...routes, [blobOf(PINNED_OTHER)]: err("error", 502) } });
  assert.equal(c.status, "fail");
  assert.match(c.detail, /found 14 unpinned or unclear references/);
  assert.match(c.detail, /; and 4 more\./);
  assert.match(c.detail, /Also not read: \.github\/workflows\/b\.yml file cannot be read \(HTTP 502\)/);
});

test("warn: a truncated, failed, mismatched or oversized read is never a pass", async () => {
  const files = { ".github/workflows/a.yml": PINNED_OTHER };
  const routes = treeRoutes(PRODUCT, files);
  const wfTree = treeOf(routes, "a.yml");
  const truncated = { ...routes, [wfTree]: ok({ ...routes[wfTree].data, truncated: true }) };
  const cases = {
    truncated: [truncated, /\.github\/workflows directory cannot be read \(tree truncated by GitHub\)/],
    "read error mid-scan": [{ ...routes, [blobOf(PINNED_OTHER)]: err("error", 502) }, /a\.yml file cannot be read \(HTTP 502\)/],
    "rate limit": [{ ...routes, [blobOf(PINNED_OTHER)]: err("ratelimit", 403) }, /\(rate limit\)/],
    timeout: [{ ...routes, [blobOf(PINNED_OTHER)]: err("timeout") }, /\(timeout\)/],
    "hash mismatch": [{ ...routes, [blobOf(PINNED_OTHER)]: ok({ ...routes[blobOf(PINNED_OTHER)].data, content: Buffer.from(LOOSE_OTHER).toString("base64") }) }, /content does not match its hash/],
    "not base64": [{ ...routes, [blobOf(PINNED_OTHER)]: ok({ ...routes[blobOf(PINNED_OTHER)].data, encoding: "utf-8" }) }, /content not readable/],
    "empty answer": [{ ...routes, [blobOf(PINNED_OTHER)]: ok(null) }, /empty answer/],
    "wrong tree": [{ ...routes, [wfTree]: ok({ sha: SHA_A, tree: [] }) }, /unexpected tree/],
    "odd entry": [{ ...routes, [wfTree]: ok({ ...routes[wfTree].data, tree: [{ path: "../x.yml", mode: "100644", type: "blob", sha: SHA_A, size: 1 }] }) }, /unusual tree entry/],
    "wrong commit": [{ ...routes, [`repos/${PRODUCT}/git/commits/${HEAD}`]: ok({ sha: SHA_A, tree: { sha: SHA_A } }) }, /\.github cannot be read \(unexpected commit\)/],
    oversized: [{ ...routes, [wfTree]: ok({ ...routes[wfTree].data, tree: routes[wfTree].data.tree.map((e) => ({ ...e, size: 2 * 1024 * 1024 })) }) }, /a\.yml file is larger than 1048576 bytes/],
    "no .github": [treeRoutes(PRODUCT, { "README.md": "x" }), /\.github does not exist/],
  };
  for (const [name, [over, want]] of Object.entries(cases)) {
    const c = await other(null, { over });
    assert.equal(c.status, "warn", name);
    assert.match(c.detail, /^Not verified/, name);
    assert.match(c.detail, want, name);
  }
  // a workflow directory with nothing to scan is not a pass either
  const empty = await other({ ".github/workflows/readme.md": "x" });
  assert.equal(empty.status, "warn");
  assert.match(empty.detail, /no workflow file was found/);
});

test("warn: the head commit could not be read", async () => {
  const c = await other(null, { over: { [`repos/${PRODUCT}/branches/main`]: err("error", 500) } });
  assert.equal(c.status, "warn");
  assert.match(c.detail, /default branch head commit could not be read/);
});

test("warn: missing, foreign or mismatched harness dependencies say to run studio update", async () => {
  for (const code of ["HARNESS_DEPS_MISSING", "HARNESS_DEPS_FOREIGN", "HARNESS_DEPS_MISMATCH"]) {
    const loadPins = async () => { throw new HarnessDependencyError(code, "not verified"); };
    const c = await other({ ".github/workflows/a.yml": PINNED_OTHER }, { loadPins });
    assert.equal(c.status, "warn", code);
    assert.match(c.detail, new RegExp(`harness dependencies are missing or not the locked copy \\(${code}\\).*Run studio update`), code);
    assert.equal(c.fix.command, "studio update");
  }
  // a failing gate still fails without the scanner
  const failing = { [`repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S }, conclusion: "failure" })) };
  const missing = async () => { throw new HarnessDependencyError("HARNESS_DEPS_MISSING", "x"); };
  assert.equal((await other(null, { over: failing, loadPins: missing })).status, "fail");
  // any other loader or scanner error is "could not verify"
  assert.match((await other(null, { loadPins: async () => { throw new Error("boom"); } })).detail, /scanner could not be loaded/);
  assert.match((await other(null, { loadPins: async () => ({ scanTree: async () => { throw new Error("boom"); } }) })).detail, /scan stopped with an error/);
});

test("the gate must agree: a clean scan with an unconfirmed gate warns", async () => {
  const noGate = { [`repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } })) };
  const c = await other(null, { over: noGate });
  assert.equal(c.status, "warn");
  assert.match(c.detail, /found all 3 references pinned\. The security \/ workflow-lint gate has not confirmed it on ccccccc/);
});

test("githubTree: request and byte budgets, paths and file types", async () => {
  const files = { ".github/workflows/a.yml": PINNED_OTHER, ".github/workflows/b.yml": LOOSE_OTHER };
  const routes = treeRoutes(PRODUCT, files);
  const pins = await loadWorkflowPins();
  const few = await pins.scanTree(R.githubTree(fakeGh(routes), PRODUCT, HEAD, { maxRequests: 3, maxBytes: 1e6, maxBlobBytes: 1e6 }));
  assert.ok(few.problems.some((p) => p.code === "unreadable" && /more than 3 GitHub requests/.test(p.message)), JSON.stringify(few.problems));
  const small = await pins.scanTree(R.githubTree(fakeGh(routes), PRODUCT, HEAD, { maxRequests: 50, maxBytes: PINNED_OTHER.length + 1, maxBlobBytes: 1e6 }));
  assert.ok(small.problems.some((p) => p.code === "unreadable" && /bytes to read/.test(p.message)));
  const blob = await pins.scanTree(R.githubTree(fakeGh(routes), PRODUCT, HEAD, { maxRequests: 50, maxBytes: 1e6, maxBlobBytes: 10 }));
  assert.ok(blob.problems.some((p) => p.code === "unreadable" && /file too large/.test(p.message)));
  const t = R.githubTree(fakeGh(routes), PRODUCT, HEAD);
  await assert.rejects(t.list("/etc"), /path outside the repository/);
  await assert.rejects(t.read(".github/workflows"), /not a file/);
  assert.equal(await t.list(".github/workflows/a.yml"), null);
  assert.equal(await t.list("nothing/here"), null);
  assert.deepEqual((await t.list(".github")).map((e) => [e.name, e.type]), [["workflows", "dir"]]);
  assert.equal(String(await t.read(".github/workflows/a.yml")), PINNED_OTHER);
  assert.ok(t.stats().requests >= 4 && t.stats().bytes === PINNED_OTHER.length);
  // a tree entry of an unknown kind is refused by the scanner
  const odd = { ...routes };
  const wf = treeOf(routes, "a.yml");
  odd[wf] = ok({ ...routes[wf].data, tree: [...routes[wf].data.tree, { path: "c.yml", mode: "100000", type: "blob", sha: SHA_A, size: 1 }] });
  const r = await pins.scanTree(R.githubTree(fakeGh(odd), PRODUCT, HEAD));
  assert.ok(r.problems.some((p) => p.file === ".github/workflows/c.yml" && p.code === "not-a-file"));
  assert.equal(rootTreeSha(routes, PRODUCT).length, 40);
});

test("workflows-token-permissions: read-only and no approvals pass; anything else fails or needs you", async () => {
  const perm = async (answer) => byId(await check(null, { over: { [`repos/${PRODUCT}/actions/permissions/workflow`]: answer } }), "workflows-token-permissions");
  assert.equal((await perm(ok({ default_workflow_permissions: "read", can_approve_pull_request_reviews: false }))).status, "pass");
  const write = await perm(ok({ default_workflow_permissions: "write", can_approve_pull_request_reviews: false }));
  assert.equal(write.status, "fail");
  assert.match(write.detail, /default workflow token can read and write/);
  assert.equal(write.fix.url, `https://github.com/${PRODUCT}/settings/actions`);
  const approve = await perm(ok({ default_workflow_permissions: "read", can_approve_pull_request_reviews: true }));
  assert.equal(approve.status, "fail");
  assert.match(approve.detail, /may create and approve pull requests/);
  assert.match((await perm(ok({ default_workflow_permissions: "write", can_approve_pull_request_reviews: true }))).detail, /read and write; GitHub Actions may create/);
  for (const [answer, status] of [[err("forbidden", 403), 403], [err("notfound", 404), 404], [err("forbidden", 0), 403], [err("notfound", 0), 404]]) {
    const c = await perm(answer);
    assert.equal(c.status, "manual");
    assert.match(c.detail, new RegExp(`HTTP ${status}`));
    assert.equal(c.fix.url, `https://github.com/${PRODUCT}/settings/actions`);
    assert.ok(c.fix.steps.length > 0);
  }
  assert.equal((await perm(err("error", 500))).status, "warn");
  assert.equal((await perm(err("ratelimit", 429))).status, "warn");
  assert.equal((await perm(ok({ default_workflow_permissions: "read" }))).status, "warn");
  assert.equal((await perm(ok(null))).status, "warn");
});

test("the harness repository gets the same parsed scan", async () => {
  const r = await check({ ".github/workflows/tests.yml": LOOSE_OTHER }, { kind: "harness" });
  assert.equal(byId(r, "workflows-other-unpinned").status, "fail");
  assert.equal(byId(r, "workflows-token-permissions").status, "pass");
});

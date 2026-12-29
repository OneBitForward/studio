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
    "name-collision": [{ ".github/workflows/a.yml": "jobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ./tools/Foo\n", "tools/Foo/action.yml": `runs:\n  using: composite\n  steps:\n    - uses: a/b@${SHA_A}\n`, "tools/foo/action.yml": "runs:\n  using: composite\n  steps:\n    - uses: a/b@v1\n" }, /tools \[name-collision\] directory "tools" holds "Foo" and "foo"/],
    "not-a-directory": [{ ".github/workflows/a.yml": PINNED_OTHER, ".github/actions": { symlink: "/tmp" } }, /\.github\/actions \[not-a-directory\]/],
  };
  for (const [name, [files, want]] of Object.entries(cases)) {
    const c = await other(files);
    assert.equal(c.status, "fail", name);
    assert.match(c.detail, want, name);
  }
});

test("fail: exact duplicate entries in a GitHub tree collide", async () => {
  const routes = treeRoutes(PRODUCT, { ".github/workflows/a.yml": PINNED_OTHER });
  const wf = treeOf(routes, "a.yml");
  const c = await other(null, { over: { ...routes, [wf]: ok({ ...routes[wf].data, tree: [...routes[wf].data.tree, ...routes[wf].data.tree] }) } });
  assert.equal(c.status, "fail");
  assert.match(c.detail, /\.github\/workflows \[name-collision\] directory "\.github\/workflows" holds "a\.yml" and "a\.yml"/);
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
  const few = await pins.scanTree(R.githubTree(fakeGh(routes), PRODUCT, HEAD, { maxRequests: 3 }));
  assert.ok(few.problems.some((p) => p.code === "unreadable" && /more than 3 GitHub requests/.test(p.message)), JSON.stringify(few.problems));
  const small = await pins.scanTree(R.githubTree(fakeGh(routes), PRODUCT, HEAD, { maxBytes: 600 }));
  assert.ok(small.problems.some((p) => p.code === "unreadable" && /bytes to read/.test(p.message)), JSON.stringify(small.problems));
  const blob = await pins.scanTree(R.githubTree(fakeGh(routes), PRODUCT, HEAD, { maxBlobBytes: 10 }));
  assert.ok(blob.problems.some((p) => p.code === "unreadable" && /file too large/.test(p.message)));
  const t = R.githubTree(fakeGh(routes), PRODUCT, HEAD);
  await assert.rejects(t.list("/etc"), /path outside the repository/);
  await assert.rejects(t.read(".github/workflows"), /not a file/);
  assert.equal(await t.list(".github/workflows/a.yml"), null);
  assert.equal(await t.list("nothing/here"), null);
  assert.deepEqual((await t.list(".github")).map((e) => [e.name, e.type]), [["workflows", "dir"]]);
  assert.equal(String(await t.read(".github/workflows/a.yml")), PINNED_OTHER);
  // every answer counts toward the byte budget, not only file contents
  assert.ok(t.stats().requests === 5 && t.stats().bytes > PINNED_OTHER.length * 1.3, JSON.stringify(t.stats()));
  // a tree entry of an unknown kind is refused by the scanner
  const odd = { ...routes };
  const wf = treeOf(routes, "a.yml");
  odd[wf] = ok({ ...routes[wf].data, tree: [...routes[wf].data.tree, { path: "c.yml", mode: "100000", type: "blob", sha: SHA_A, size: 1 }] });
  const r = await pins.scanTree(R.githubTree(fakeGh(odd), PRODUCT, HEAD));
  assert.ok(r.problems.some((p) => p.file === ".github/workflows/c.yml" && p.code === "not-a-file"));
  assert.equal(rootTreeSha(routes, PRODUCT).length, 40);
  // the answers' real size is used when the gh helper reports it, and git-data calls ask for a small buffer
  const seen = [];
  const sized = async (path, opts) => { seen.push(opts && opts.maxBuffer); const res = await fakeGh(routes)(path); return { ...res, bytes: 10 * 1024 * 1024 }; };
  const big = await pins.scanTree(R.githubTree(sized, PRODUCT, HEAD));
  assert.ok(big.problems.some((p) => /bytes to read/.test(p.message)));
  assert.deepEqual([...new Set(seen)], [R.TREE_LIMITS.maxBuffer]);
});

// A fake store whose shape is generated on demand: no fixture has to hold thousands of objects.
function fakeStore({ dirs = 1, entriesPerDir = 10, rootEntries = [] } = {}) {
  const calls = [];
  const sha = (s) => blobSha(Buffer.from(s));
  const ROOT = sha("root");
  const GH = sha("github");
  const ACTIONS = sha("actions");
  const dirSha = (i) => sha(`dir${i}`);
  const entry = (name, kind, s) => ({ path: name, mode: kind === "tree" ? "040000" : "100644", type: kind, sha: s, size: 0 });
  const gh = async (path) => {
    calls.push(path);
    if (path === `repos/${PRODUCT}/git/commits/${HEAD}`) return ok({ sha: HEAD, tree: { sha: ROOT } });
    const m = /git\/trees\/([0-9a-f]{40})$/.exec(path);
    if (!m) return err("notfound", 404);
    if (m[1] === ROOT) return ok({ sha: ROOT, truncated: false, tree: [entry(".github", "tree", GH), ...rootEntries] });
    if (m[1] === GH) return ok({ sha: GH, truncated: false, tree: [entry("actions", "tree", ACTIONS)] });
    if (m[1] === ACTIONS) return ok({ sha: ACTIONS, truncated: false, tree: Array.from({ length: dirs }, (_, i) => entry(`d${i}`, "tree", dirSha(i))) });
    for (let i = 0; i < dirs; i++) {
      if (m[1] === dirSha(i)) return ok({ sha: m[1], truncated: false, tree: Array.from({ length: entriesPerDir }, (_, k) => entry(`file-with-a-long-name-${k}.txt`, "blob", sha(`f${i}-${k}`))) });
    }
    return err("notfound", 404);
  };
  return { gh, calls };
}

test("githubTree resource bounds: huge directory, many big directories, timeout and deadline", async () => {
  const pins = await loadWorkflowPins();
  // one directory with more entries than LIMITS.maxEntries: "directory too large", could not verify
  const huge = fakeStore({ rootEntries: Array.from({ length: pins.LIMITS.maxEntries + 1 }, (_, i) => ({ path: `x${i}`, mode: "100644", type: "blob", sha: SHA_A, size: 0 })) });
  const h = await pins.scanTree(R.githubTree(huge.gh, PRODUCT, HEAD, { maxEntries: pins.LIMITS.maxEntries }));
  assert.ok(h.problems.some((p) => p.code === "unreadable" && /directory too large \(more than 5000 entries\)/.test(p.message)), JSON.stringify(h.problems));
  assert.equal(huge.calls.length, 2, "nothing is read below a directory that is too large");
  // many big directories: requests and bytes stay inside the budget, and the cache never outgrows what was paid for
  // (300 directories of 15 entries stays under the walk's own 5000-entry cap, so the adapter's request cap decides)
  const many = fakeStore({ dirs: 300, entriesPerDir: 15 });
  const adapter = R.githubTree(many.gh, PRODUCT, HEAD);
  const m = await pins.scanTree(adapter);
  const st = adapter.stats();
  assert.ok(m.problems.some((p) => p.code === "unreadable"), "never complete");
  assert.ok(many.calls.length <= R.TREE_LIMITS.maxRequests, `requests ${many.calls.length}`);
  assert.ok(st.bytes <= R.TREE_LIMITS.maxBytes + 2 * 1024 * 1024, `bytes ${st.bytes}`);
  assert.ok(st.trees <= many.calls.length, `cached trees ${st.trees}`);
  assert.match(st.stopped, /more than 200 GitHub requests/);
  // the first timeout stops every further request
  const slow = fakeStore({ dirs: 30 });
  let n = 0;
  const flaky = async (path) => (++n === 5 ? err("timeout") : slow.gh(path));
  const tAdapter = R.githubTree(flaky, PRODUCT, HEAD);
  const t = await pins.scanTree(tAdapter);
  assert.equal(n, 5, "no request after the timeout");
  assert.equal(tAdapter.stats().stopped, "timeout");
  assert.ok(t.problems.filter((p) => p.code === "unreadable").length > 1);
  // a rate-limit answer stops as well
  let k = 0;
  const limited = async (path) => (++k === 4 ? err("ratelimit", 403) : slow.gh(path));
  await pins.scanTree(R.githubTree(limited, PRODUCT, HEAD));
  assert.equal(k, 4);
  // the overall deadline: a clock that passes 60 s mid-scan stops the scan
  let clock = 0;
  const ticking = async (path) => { clock += 7_000; return slow.gh(path); };
  const dAdapter = R.githubTree(ticking, PRODUCT, HEAD, {}, () => clock);
  const d = await pins.scanTree(dAdapter);
  assert.equal(dAdapter.stats().stopped, "scan timed out");
  assert.ok(d.problems.some((p) => /scan timed out/.test(p.message)));
  assert.ok(dAdapter.stats().requests <= 10);
});

test("the check names an early stop: scan timed out or a timeout answer", async () => {
  const files = { ".github/workflows/a.yml": PINNED_OTHER, ".github/workflows/b.yml": CALLER };
  const routes = treeRoutes(PRODUCT, files);
  const c = await other(null, { over: { ...routes, [blobOf(PINNED_OTHER)]: err("timeout") } });
  assert.equal(c.status, "warn");
  assert.match(c.detail, /The scan stopped early: timeout\./);
  const f = await other(null, { over: { ...treeRoutes(PRODUCT, { ".github/workflows/a.yml": LOOSE_OTHER, ".github/workflows/b.yml": PINNED_OTHER }), [blobOf(PINNED_OTHER)]: err("ratelimit", 429) } });
  assert.equal(f.status, "fail");
  assert.match(f.detail, /Also not read \(the scan stopped early: rate limit\)/);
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

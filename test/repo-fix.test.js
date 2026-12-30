// lib/repo-fix.js: the pure fixers, the pin-first plan, opening and updating fix pull requests through the git
// data API (never a force push), the diff-equality guard, the Dependabot pin guard, the merge step (green
// checks, no open threads, the head commit named) and the one-notice-per-head rule. gh is stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as F from "../lib/repo-fix.js";
import { summarise } from "../lib/repos.js";

const R = "example-org/example-repo";
const H = "example-org/studio-example";
const OLD = "a".repeat(40);
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const MAIN = "d".repeat(40);
const TREE = "e".repeat(40);
const OTHER = "9".repeat(40);
const ME = "factory-bot";
const LABEL = "studio-example #85 (main)";
const QWF = ".github/workflows/studio-quality.yml";
const SWF = ".github/workflows/studio-security.yml";

const caller = (sha, wf = "reusable-quality.yml", comment = "# v1") => `name: Studio
on:
  pull_request:
jobs:
  quality:
    permissions:
      contents: read
    uses: ${H}/.github/workflows/${wf}@${sha} ${comment}
`;
const bumped = (wf = "reusable-quality.yml") => caller(MAIN, wf, `# ${LABEL}`);
const TEMPLATES = [
  { path: QWF, text: `# Calls the studio quality gate.\n# __STUDIO_SHA__ and __STUDIO_VERSION__ are replaced by \`studio repo init\`.\njobs:\n  quality:\n    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@__STUDIO_SHA__ # __STUDIO_VERSION__\n`.replaceAll("OneBitForward/studio", H) },
  { path: SWF, text: `jobs:\n  security:\n    uses: ${H}/.github/workflows/reusable-security.yml@__STUDIO_SHA__ # __STUDIO_VERSION__\n` },
];
const snap = (over = {}) => ({ workflows: [{ path: QWF, text: caller(OLD) }], npmrc: "ignore-scripts=true\nmin-release-age=14\nupdate-notifier=false\n", hasPackageJson: true, ...over });
const ctx = { harness: H, studioSha: MAIN, label: LABEL, templates: TEMPLATES };

// ---------- pure fixers ----------

test("deps-npmrc: creates the file, appends only missing lines, and never touches anything else", () => {
  assert.deepEqual(F.runFixer("deps-npmrc", snap({ npmrc: null }), ctx), { edits: [{ path: ".npmrc", content: "ignore-scripts=true\nmin-release-age=14\nupdate-notifier=false\n" }] });
  assert.deepEqual(F.runFixer("deps-npmrc", snap({ npmrc: "ignore-scripts=true\nmin-release-age=30" }), ctx).edits[0].content, "ignore-scripts=true\nmin-release-age=30\nupdate-notifier=false\n");
  assert.equal(F.runFixer("deps-npmrc", snap({ npmrc: "# c\r\nignore-scripts=true\r\n" }), ctx).edits[0].content, "# c\r\nignore-scripts=true\r\nmin-release-age=14\r\nupdate-notifier=false\r\n");
  assert.deepEqual(F.runFixer("deps-npmrc", snap(), ctx), { edits: [] });
  // anything outside the allowed list, a malformed line or a value that would have to change: left to a person
  for (const npmrc of ["ignore-scripts=true\nstrict-ssl=false\n", "ignore-scripts=false\n", "min-release-age=3\n", "_authToken=x\n", "registry = x\n", "ignore-scripts=true\nmin-release-age=14\nupdate-notifier=true\n"]) {
    assert.ok(F.runFixer("deps-npmrc", snap({ npmrc }), ctx).skip, npmrc);
  }
  assert.match(F.runFixer("deps-npmrc", snap({ hasPackageJson: false }), ctx).skip, /no package.json/);
});

test("workflows-current: every studio pin moves to studio main with the label; nothing else changes", () => {
  const two = `${caller(OLD)}  security:\n    uses: ${H}/.github/workflows/reusable-security.yml@${OTHER}\n    with:\n      x: "uses: ${H}/.github/workflows/reusable-quality.yml@${OLD}"\n  other:\n    uses: evil/studio/.github/workflows/reusable-quality.yml@${OLD}\n`;
  const r = F.runFixer("workflows-current", snap({ workflows: [{ path: QWF, text: two }, { path: SWF, text: caller(MAIN) }] }), ctx);
  assert.equal(r.edits.length, 1, "an up-to-date file is not touched");
  const lines = r.edits[0].content.split("\n");
  assert.equal(lines[7], `    uses: ${H}/.github/workflows/reusable-quality.yml@${MAIN} # ${LABEL}`);
  assert.equal(lines[9], `    uses: ${H}/.github/workflows/reusable-security.yml@${MAIN} # ${LABEL}`);
  assert.equal(lines[11], `      x: "uses: ${H}/.github/workflows/reusable-quality.yml@${OLD}"`, "not a pin line");
  assert.equal(lines[13], `    uses: evil/studio/.github/workflows/reusable-quality.yml@${OLD}`, "another owner");
  assert.equal(lines.length, two.split("\n").length);
  assert.equal(F.runFixer("workflows-current", snap({ workflows: [{ path: QWF, text: caller(OLD).replace(/\n/g, "\r\n") }] }), ctx).edits[0].content, bumped().replace(/\n/g, "\r\n"));
  assert.match(F.runFixer("workflows-current", snap(), { ...ctx, studioSha: "" }).skip, /unknown/);
});

test("workflows-pinned: a branch or tag becomes the studio main SHA; SHAs and expressions are left alone", () => {
  const text = `${caller("main")}    x:\n    uses: ${H}/.github/workflows/reusable-security.yml@v1.2\n    uses: ${H}/.github/workflows/reusable-x.yml@\${{ github.sha }}\n    uses: ${H}/.github/workflows/reusable-y.yml@${OLD}\n`;
  const out = F.runFixer("workflows-pinned", snap({ workflows: [{ path: QWF, text }] }), ctx).edits[0].content.split("\n");
  assert.match(out[7], new RegExp(`reusable-quality\\.yml@${MAIN} # `));
  assert.match(out[9], new RegExp(`reusable-security\\.yml@${MAIN} # `));
  assert.match(out[10], /\$\{\{ github\.sha \}\}/);
  assert.match(out[11], new RegExp(`@${OLD}$`));
  assert.deepEqual(F.runFixer("workflows-pinned", snap(), ctx), { edits: [] });
});

test("workflows-present: adds the missing callers from the templates, never overwrites a file", () => {
  const r = F.runFixer("workflows-present", snap({ workflows: [{ path: ".github/workflows/ci.yml", text: caller(OLD) }] }), ctx);
  assert.deepEqual(r.edits.map((e) => e.path), [SWF], "quality is already called by another file");
  assert.equal(r.edits[0].content, `jobs:\n  security:\n    uses: ${H}/.github/workflows/reusable-security.yml@${MAIN} # ${LABEL}\n`);
  const none = F.runFixer("workflows-present", snap({ workflows: [] }), ctx);
  assert.deepEqual(none.edits.map((e) => e.path), [QWF, SWF]);
  assert.doesNotMatch(none.edits[0].content, /__STUDIO|replaced by/);
  const clash = F.runFixer("workflows-present", snap({ workflows: [{ path: QWF, text: "jobs: {}\n" }, { path: SWF, text: caller(OLD, "reusable-security.yml") }] }), ctx);
  assert.match(clash.skip, /exists but does not call/);
  assert.match(F.runFixer("nope", snap(), ctx).skip, /does not fix itself/);
});

test("studioLabel and prText are fixed text", () => {
  assert.equal(F.studioLabel(H, "Thing (#85)\n\nbody"), LABEL);
  assert.equal(F.studioLabel(H, "Direct push"), "studio-example main");
  for (const id of F.FIXABLE) {
    const t = F.prText(id, ctx);
    assert.match(t.title, /^studio-fix: /);
    assert.match(t.body, /merges it when every required check passes/);
    assert.doesNotMatch(`${t.title}${t.body}${t.message}`, /\/Users|@[a-z0-9.-]+\.[a-z]{2,}/i);
  }
});

// ---------- ordering ----------

const chk = (id, status) => ({ id, status });
test("planFixes: the pin comes first; deps-npmrc waits while the pin is not current", () => {
  // the real failure: an .npmrc key the old pinned dependency policy does not know yet
  const p = F.planFixes([chk("workflows-current", "warn"), chk("deps-npmrc", "warn")]);
  assert.deepEqual(p.todo, ["workflows-current"]);
  assert.deepEqual(p.deferred.map((d) => d.id), ["deps-npmrc"]);
  assert.match(p.deferred[0].reason, /pin is current/);
  assert.deepEqual(F.planFixes([chk("workflows-current", "pass"), chk("deps-npmrc", "warn")]).todo, ["deps-npmrc"]);
  assert.deepEqual(F.planFixes([chk("deps-npmrc", "fail")], { pinPrOpen: true }).todo, [], "a Dependabot pin bump is still open");
  const both = F.planFixes([chk("workflows-pinned", "fail"), chk("workflows-current", "warn"), chk("workflows-present", "warn")]);
  assert.deepEqual(both.todo, ["workflows-pinned", "workflows-present"]);
  assert.deepEqual(both.deferred.map((d) => d.id), ["workflows-current"]);
  assert.deepEqual(F.planFixes([chk("main-runs", "fail"), chk("open-prs", "warn"), chk("coverage", "fail"), chk("workflows-other-unpinned", "fail")]).todo, [], "never auto-fixed");
  assert.deepEqual(F.planFixes([chk("workflows-current", "warn"), chk("deps-npmrc", "warn")], { only: "deps-npmrc" }).todo, [], "one check, same order");
  assert.deepEqual(F.planFixes([chk("workflows-current", "pass")], { only: "workflows-current" }).todo, []);
  assert.deepEqual(F.planFixes([], { only: "workflows-current" }).todo, ["workflows-current"], "not reported: the fixer decides");
});

// ---------- a fake GitHub ----------

const b64 = (t) => ({ type: "file", encoding: "base64", size: Buffer.byteLength(t), content: Buffer.from(t).toString("base64") });
const ok = (data) => ({ ok: true, status: 200, kind: "ok", data });
const nf = { ok: false, status: 404, kind: "notfound", data: null };
const greenRuns = [{ name: "quality / test", status: "completed", conclusion: "success", app: { id: 15368 } }, { name: "security / codeql", status: "completed", conclusion: "success", app: { id: 15368 } }];

function world(over = {}) {
  const w = {
    files: { [BASE]: { [QWF]: caller(OLD), ".npmrc": "ignore-scripts=true\nmin-release-age=14\n", "package.json": "{}" } },
    prs: [],
    history: [],
    branch: null, // { sha, author }
    runs: greenRuns,
    statuses: [],
    threads: [],
    required: [{ context: "quality / test", integration_id: 15368 }, { context: "security / codeql" }],
    onMain: {},
    merge: ok({ merged: true }),
    ...over,
  };
  const calls = [];
  const gh = async (path) => {
    calls.push(path);
    let m;
    if (path === "user") return ok({ login: ME });
    if (path === `repos/${R}`) return ok({ default_branch: "main" });
    if (path === `repos/${R}/branches/main`) return ok({ commit: { sha: BASE } });
    if (path === `repos/${H}`) return ok({ default_branch: "main" });
    if (path === `repos/${H}/commits/main` || path === `repos/${H}/commits/${MAIN}`) return ok({ sha: MAIN, commit: { message: "Thing (#85)" } });
    if ((m = /^repos\/example-org\/studio-example\/commits\/([0-9a-f]{40})$/.exec(path))) return ok({ sha: m[1], commit: { message: "Older (#85)" } });
    if ((m = /^repos\/example-org\/studio-example\/compare\/([0-9a-f]{40})\.\.\.(main|[0-9a-f]{40})\?per_page=1$/.exec(path))) {
      if (m[2] === "main") return ok({ status: w.onMain[m[1]] ?? (m[1] === MAIN ? "identical" : "ahead") });
      return ok({ status: "ahead" });
    }
    if ((m = new RegExp(`^repos/${R}/contents/\\.github/workflows\\?ref=([0-9a-f]{40})$`).exec(path))) {
      const names = Object.keys(w.files[m[1]] || {}).filter((p) => p.startsWith(".github/workflows/"));
      return names.length ? ok(names.map((p) => ({ type: "file", name: p.split("/").pop(), path: p }))) : nf;
    }
    if ((m = new RegExp(`^repos/${R}/contents/(.+)\\?ref=([0-9a-f]{40})$`).exec(path))) {
      const t = (w.files[m[2]] || {})[decodeURIComponent(m[1])];
      return t === undefined ? nf : ok(b64(t));
    }
    if (path === `repos/${R}/rules/branches/main`) return ok([{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: w.required } }]);
    if (path === `repos/${R}/pulls?state=open&per_page=100`) return ok(w.prs.filter((p) => p.state === "open"));
    if (path.startsWith(`repos/${R}/pulls?head=`)) return ok([...w.prs, ...w.history]);
    if ((m = new RegExp(`^repos/${R}/pulls/(\\d+)/files\\?per_page=100$`).exec(path))) {
      const pr = w.prs.find((p) => p.number === Number(m[1]));
      return ok(pr.files);
    }
    if (path === `repos/${R}/commits/${HEAD}/check-runs?per_page=100`) return ok({ total_count: w.runs.length, check_runs: w.runs });
    if (path === `repos/${R}/commits/${HEAD}/status`) return ok({ statuses: w.statuses });
    if (path.startsWith(`repos/${R}/git/ref/heads/`)) return w.branch ? ok({ object: { sha: w.branch.sha } }) : nf;
    if (w.branch && path === `repos/${R}/commits/${w.branch.sha}`) return ok({ author: { login: w.branch.author } });
    if (path === `repos/${R}/git/commits/${BASE}`) return ok({ tree: { sha: TREE } });
    if (path === `repos/${R}/compare/${BASE}...${HEAD}`) return ok({ status: "ahead", merge_base_commit: { sha: BASE } });
    return { ok: false, status: 500, kind: "error", data: null };
  };
  const sent = [];
  const send = async (method, path, body) => {
    sent.push({ method, path, body });
    if (path === "graphql") return ok({ data: { repository: { pullRequest: { reviewThreads: { totalCount: w.threads.length, nodes: w.threads } } } } });
    if (path.endsWith("/git/trees")) return ok({ sha: "1".repeat(40) });
    if (path.endsWith("/git/commits")) return ok({ sha: "2".repeat(40) });
    if (method === "POST" && path === `repos/${R}/pulls`) return ok({ number: 31, html_url: `https://github.com/${R}/pull/31` });
    if (method === "PUT") return w.merge;
    return ok({});
  };
  const told = [];
  const store = F.escalationStore("");
  const mem = new Map();
  const deps = {
    gh, send, me: ME, harness: H, templates: TEMPLATES, summarise,
    store: { seen: (k, h) => ((mem.get(k) || []).includes(h) ? "known" : (mem.get(k) || []).length ? "again" : "new"), remember: (k, h) => mem.set(k, [...(mem.get(k) || []), h]) },
    tell: async (...a) => {
      told.push(a);
      return w.tellOk !== false;
    },
  };
  void store;
  return { w, gh, send, calls, sent, told, deps, mem };
}

const pr = (over = {}) => ({
  number: 7, state: "open", draft: false, title: "studio-fix: x", html_url: `https://github.com/${R}/pull/7`,
  user: { login: ME }, changed_files: 1,
  base: { ref: "main", sha: BASE, repo: { full_name: R } },
  head: { ref: "studio-fix/workflows-current", sha: HEAD, repo: { full_name: R } },
  files: [{ filename: QWF, status: "modified" }],
  ...over,
});
const withHead = (files) => ({ [BASE]: { [QWF]: caller(OLD), ".npmrc": "ignore-scripts=true\nmin-release-age=14\n", "package.json": "{}" }, [HEAD]: files });

// ---------- opening and updating ----------

test("applyFix opens one pull request: a tree on the base, a commit with the base as parent, a new branch", async () => {
  const { sent, deps } = world();
  const r = await F.applyFix(R, "workflows-current", deps);
  assert.equal(r.action, "opened", r.reason);
  assert.deepEqual(r.pr, { number: 31, url: `https://github.com/${R}/pull/31` });
  assert.deepEqual(sent.map((s) => `${s.method} ${s.path}`), [`POST repos/${R}/git/trees`, `POST repos/${R}/git/commits`, `POST repos/${R}/git/refs`, `POST repos/${R}/pulls`]);
  assert.deepEqual(sent[0].body, { base_tree: TREE, tree: [{ path: QWF, mode: "100644", type: "blob", content: bumped() }] });
  assert.deepEqual(sent[1].body.parents, [BASE]);
  assert.deepEqual(sent[2].body, { ref: "refs/heads/studio-fix/workflows-current", sha: "2".repeat(40) });
  assert.equal(sent[3].body.head, "studio-fix/workflows-current");
  assert.equal(sent[3].body.base, "main");
  assert.equal(sent[3].body.title, `studio-fix: move the studio pin to ${LABEL}`);
});

test("applyFix reuses an open pull request that still matches, and updates a stale one without a force push", async () => {
  const same = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }) });
  const a = await F.applyFix(R, "workflows-current", same.deps);
  assert.equal(a.action, "open", a.reason);
  assert.deepEqual(same.sent, [], "nothing written");
  const stale = world({ prs: [pr()], files: withHead({ [QWF]: caller(OTHER) }), onMain: { [OTHER]: "diverged" }, branch: { sha: HEAD, author: ME } });
  const b = await F.applyFix(R, "workflows-current", stale.deps);
  assert.equal(b.action, "updated", b.reason);
  const commit = stale.sent.find((s) => s.path.endsWith("/git/commits"));
  assert.deepEqual(commit.body.parents, [HEAD, BASE], "moves forward from the old head and includes the base");
  const move = stale.sent.find((s) => s.method === "PATCH");
  assert.deepEqual(move.body, { sha: "2".repeat(40), force: false });
  assert.ok(!stale.sent.some((s) => s.method === "POST" && s.path === `repos/${R}/pulls`), "no second pull request");
});

test("applyFix stops when a person closed the last one, the branch is someone else's, or the PR is not ours", async () => {
  const closed = world({ history: [{ number: 5, state: "closed", merged_at: null, closed_at: "2026-12-01T00:00:00Z" }], branch: { sha: HEAD, author: ME } });
  assert.match((await F.applyFix(R, "workflows-current", closed.deps)).reason, /closed without merging; delete the branch/);
  assert.deepEqual(closed.sent, []);
  const foreign = world({ branch: { sha: HEAD, author: "someone" } });
  assert.match((await F.applyFix(R, "workflows-current", foreign.deps)).reason, /not from this account/);
  assert.deepEqual(foreign.sent, []);
  const theirs = world({ prs: [pr({ user: { login: "someone" } })] });
  assert.match((await F.applyFix(R, "workflows-current", theirs.deps)).reason, /not opened by this account/);
  const dry = world();
  assert.deepEqual(await F.applyFix(R, "workflows-current", { ...dry.deps, dryRun: true }), { repo: R, id: "workflows-current", action: "would-open", files: [QWF] });
  assert.deepEqual(dry.sent, []);
  assert.equal((await F.applyFix(R, "main-runs", dry.deps)).action, "skipped");
  const clean = world({ files: { [BASE]: { [QWF]: bumped() } } });
  assert.equal((await F.applyFix(R, "workflows-current", clean.deps)).action, "clean");
  const broken = world();
  broken.deps.send = async () => ({ ok: false, status: 422, kind: "error", data: null });
  assert.match((await F.applyFix(R, "deps-npmrc", broken.deps)).reason, /could not create the tree/);
});

// ---------- guards ----------

const guard = (w, p) => (w.w.prs = [p]) && F.checkFixPr({ gh: w.gh, repo: R, branch: "main", baseSha: BASE, pr: p, me: ME, harness: H, studio: { branch: "main" }, templates: TEMPLATES });

test("the diff-equality guard: our branch, our account, exactly the fixer's output for the current base", async () => {
  const good = world({ files: withHead({ [QWF]: bumped() }) });
  assert.equal((await guard(good, pr())).id, "workflows-current");
  // an older studio commit that is on main is still exactly the fixer's output for that commit
  const older = world({ files: withHead({ [QWF]: caller(OTHER, "reusable-quality.yml", `# ${LABEL}`) }) });
  const g = await guard(older, pr());
  assert.equal(g.id, "workflows-current");
  const cases = [
    [pr({ user: { login: "someone" } }), {}, /not opened by this machine/],
    [pr({ head: { ref: "feature/x", sha: HEAD, repo: { full_name: R } } }), {}, /not a studio-fix branch/],
    [pr({ head: { ref: "studio-fix/main-runs", sha: HEAD, repo: { full_name: R } } }), {}, /not a studio-fix branch/],
    [pr({ head: { ref: "studio-fix/workflows-current", sha: HEAD, repo: { full_name: "fork/x" } } }), {}, /fork/],
    [pr({ base: { ref: "dev", sha: BASE, repo: { full_name: R } } }), {}, /default branch/],
    [pr({ draft: true }), {}, /draft/],
    [pr({ changed_files: 2, files: [{ filename: QWF, status: "modified" }, { filename: "src/x.js", status: "added" }] }), { [QWF]: bumped(), "src/x.js": "x" }, /outside the fixer's paths/],
    [pr({ changed_files: 2, files: [{ filename: QWF, status: "modified" }, { filename: SWF, status: "added" }] }), { [QWF]: bumped(), [SWF]: bumped("reusable-security.yml") }, /changed files differ/],
    [pr(), { [QWF]: bumped().replace("contents: read", "contents: write") }, /differs from what the fixer produces/],
    [pr(), { [QWF]: caller(OTHER) }, /not on studio main/],
    [pr({ changed_files: 3 }), { [QWF]: bumped() }, /incomplete/],
    [pr({ files: [{ filename: QWF, status: "renamed", previous_filename: "x" }] }), { [QWF]: bumped() }, /renamed/],
  ];
  for (const [p, head, why] of cases) {
    const w = world({ files: withHead(head), onMain: { [OTHER]: "diverged" } });
    await assert.rejects(guard(w, p), why, String(why));
  }
});

test("the Dependabot guard: author id and type, pin lines only, one newer commit on studio main", async () => {
  const dpr = (over = {}) => pr({ user: { ...F.DEPENDABOT }, head: { ref: "dependabot/github_actions/x", sha: HEAD, repo: { full_name: R } }, ...over });
  const run = (w, p) => (w.w.prs = [p]) && F.checkDependabotPin({ gh: w.gh, repo: R, branch: "main", pr: p, harness: H, studio: { branch: "main" } });
  const good = world({ files: withHead({ [QWF]: caller(MAIN, "reusable-quality.yml", "# v2") }) });
  assert.deepEqual(await run(good, dpr()), [{ file: QWF, line: 8, workflow: "reusable-quality.yml", from: OLD, to: MAIN }]);
  for (const user of [{ ...F.DEPENDABOT, id: 1 }, { ...F.DEPENDABOT, type: "User" }, { login: ME }]) await assert.rejects(run(good, dpr({ user })), /not Dependabot/);
  const bad = [
    [{ [QWF]: caller(MAIN).replace("contents: read", "contents: write") }, /not a studio pin line/],
    [{ [QWF]: `${caller(MAIN)}  x: 1\n` }, /added or removed/],
    [{ [QWF]: caller(MAIN, "reusable-security.yml") }, /another studio workflow/],
    [{ [QWF]: caller(OLD, "reusable-quality.yml", "# other") }, /only the comment/],
    [{ [QWF]: caller(OTHER) }, /not on the studio default branch/],
  ];
  for (const [head, why] of bad) await assert.rejects(run(world({ files: withHead(head), onMain: { [OTHER]: "diverged" } }), dpr()), why);
  await assert.rejects(run(good, dpr({ files: [{ filename: "package.json", status: "modified" }] })), /not a workflow file/);
  assert.deepEqual(F.diffPins("x\r\n", "x\r\n", H), { ok: true, changes: [] });
  assert.match(F.diffPins(`    uses: ${H}/.github/workflows/reusable-q.yml@${OLD}\r`, `    uses: ${H}/.github/workflows/reusable-q.yml@${MAIN}`, H).reason, /line ending/);
  assert.match(F.diffPins(`    uses: ${H}/.github/workflows/reusable-q.yml@${OLD}`, `      uses: ${H}/.github/workflows/reusable-q.yml@${MAIN}`, H).reason, /indentation/);
});

// ---------- the merge step ----------

test("mergeReady merges a green, thread-free fix pull request at its head commit and deletes only its own branch", async () => {
  const { sent, deps } = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }) });
  const [r] = await F.mergeReady(R, deps);
  assert.equal(r.action, "merged", r.reason);
  const put = sent.find((s) => s.method === "PUT");
  assert.equal(put.path, `repos/${R}/pulls/7/merge`);
  assert.deepEqual(put.body, { sha: HEAD, merge_method: "squash", commit_title: "studio-fix: x (#7)" });
  assert.deepEqual(sent.filter((s) => s.method === "DELETE").map((s) => s.path), [`repos/${R}/git/refs/heads/studio-fix/workflows-current`]);
});

test("mergeReady merges a valid Dependabot pin bump without deleting anything, and ignores every other pull request", async () => {
  const dep = pr({ number: 9, user: { ...F.DEPENDABOT }, head: { ref: "dependabot/github_actions/x", sha: HEAD, repo: { full_name: R } } });
  const human = pr({ number: 3, user: { login: "someone" }, head: { ref: "feature", sha: HEAD, repo: { full_name: R } } });
  const { sent, deps } = world({ prs: [human, dep], files: withHead({ [QWF]: caller(MAIN, "reusable-quality.yml", "# v2") }) });
  const out = await F.mergeReady(R, deps);
  assert.deepEqual(out.map((a) => [a.number, a.action]), [[9, "merged"]]);
  assert.deepEqual(sent.filter((s) => s.method === "DELETE"), []);
  assert.equal(sent.filter((s) => s.method === "PUT").length, 1);
});

test("mergeReady does not merge: wrong author, extra file, open thread, red or pending checks, head moved", async () => {
  const fixHead = withHead({ [QWF]: bumped() });
  const noMerge = async (over, action, why) => {
    const w = world({ prs: [pr()], files: fixHead, ...over });
    const [r] = await F.mergeReady(R, w.deps);
    assert.equal(r.action, action, `${action}: ${r.reason}`);
    if (why) assert.match(r.reason, why);
    if (action !== "not-merged") assert.ok(!w.sent.some((s) => s.method === "PUT"), "no merge call");
    return { r, w };
  };
  await noMerge({ prs: [pr({ user: { login: "someone" } })] }, "skipped", /not opened by this machine/);
  await noMerge({ prs: [pr({ changed_files: 2, files: [{ filename: QWF, status: "modified" }, { filename: ".github/workflows/x.yml", status: "added" }] })], files: withHead({ [QWF]: bumped(), ".github/workflows/x.yml": "x" }) }, "skipped", /differ/);
  await noMerge({ threads: [{ isResolved: true }, { isResolved: false }] }, "blocked", /1 unresolved review thread/);
  await noMerge({ runs: [...greenRuns, { name: "lint", status: "completed", conclusion: "failure" }] }, "blocked", /failed: lint/);
  await noMerge({ statuses: [{ context: "ci/legacy", state: "error" }] }, "blocked", /ci\/legacy/);
  await noMerge({ runs: [{ ...greenRuns[0], status: "in_progress", conclusion: null }, greenRuns[1]] }, "waiting", /quality \/ test/);
  await noMerge({ runs: [greenRuns[0]] }, "waiting", /security \/ codeql/);
  await noMerge({ runs: [{ ...greenRuns[0], app: { id: 1 } }, greenRuns[1]] }, "waiting", /quality \/ test/, "another app cannot satisfy a required check");
  await noMerge({ required: [] }, "waiting", /requires no status checks/);
  const moved = await noMerge({ merge: { ok: false, status: 409, kind: "error", message: "Head branch was modified" } }, "not-merged", /HTTP 409.*Head branch was modified/);
  assert.equal(moved.w.sent.find((s) => s.method === "PUT").body.sha, HEAD);
  assert.ok(!moved.w.sent.some((s) => s.method === "DELETE"));
});

test("a stuck pull request: one notice per head with the link, a new head failing again asks, a failed send is retried", async () => {
  const red = [...greenRuns, { name: "lint", status: "completed", conclusion: "failure" }];
  const w = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }), runs: red });
  const first = await F.mergeReady(R, w.deps);
  assert.equal(first[0].told, "notified");
  assert.equal(w.told.length, 1);
  assert.equal(w.told[0][0], "notify");
  assert.equal(w.told[0][2].url, `https://github.com/${R}/pull/7`);
  assert.match(w.told[0][3], /failed: lint/);
  assert.equal((await F.mergeReady(R, w.deps))[0].told, "already");
  assert.equal(w.told.length, 1, "same head: no second notice");
  // a new head fails again: the Director is asked
  w.mem.set(`${R}#7`, [OTHER]);
  assert.equal((await F.mergeReady(R, w.deps))[0].told, "asked");
  assert.equal(w.told[1][0], "ask");
  // the send failed: nothing remembered, so the next run tries again
  const f = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }), runs: red, tellOk: false });
  assert.equal((await F.mergeReady(R, f.deps))[0].told, "send-failed");
  assert.equal((await F.mergeReady(R, f.deps))[0].told, "send-failed");
  assert.equal(f.told.length, 2);
  const dry = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }), runs: red });
  await F.mergeReady(R, { ...dry.deps, dryRun: true });
  assert.equal(dry.told.length, 0);
});

test("escalationStore persists heads in the state folder, private, bounded", () => {
  const dir = mkdtempSync(join(tmpdir(), "rf-"));
  try {
    const s = F.escalationStore(dir);
    assert.equal(s.seen("r#1", HEAD), "new");
    s.remember("r#1", HEAD);
    s.remember("r#1", HEAD);
    assert.equal(s.seen("r#1", HEAD), "known");
    assert.equal(F.escalationStore(dir).seen("r#1", OTHER), "again");
    const file = join(dir, "repo-fix", "escalations.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    for (let i = 0; i < 15; i++) s.remember("r#1", i.toString(16).padStart(40, "0"));
    assert.equal(JSON.parse(readFileSync(file, "utf8"))["r#1"].length, F.LIMITS.headsRemembered);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- autofix over a report ----------

test("autofix: merge step, then the plan; an open fix shows as fixing and counts as info", async () => {
  const { deps, sent } = world();
  const report = { repos: [
    { repo: R, kind: "product", checks: [{ id: "workflows-current", status: "warn" }, { id: "deps-npmrc", status: "warn" }, { id: "main-runs", status: "fail" }] },
    { repo: H, kind: "harness", checks: [{ id: "workflows-current", status: "warn" }] },
  ] };
  const { actions } = await F.autofix(report, deps);
  const [p] = report.repos;
  assert.deepEqual(p.checks[0].fixing, { number: 31, url: `https://github.com/${R}/pull/31` });
  assert.match(p.checks[1].fixNote, /pin is current/);
  assert.equal(p.checks[2].fixing, undefined);
  assert.equal(p.counts.fixing, 1);
  assert.equal(p.counts.warn, 1);
  assert.equal(p.status, "fail");
  assert.ok(actions.some((a) => a.action === "deferred" && a.id === "deps-npmrc"));
  assert.equal(report.repos[1].fixing, undefined, "the harness repository is never fixed this way");
  assert.equal(sent.filter((s) => s.method === "POST" && s.path.endsWith("/pulls")).length, 1);
});

test("autofix leaves workflows-current to an open Dependabot pin bump", async () => {
  const dep = pr({ number: 9, user: { ...F.DEPENDABOT }, head: { ref: "dependabot/github_actions/x", sha: HEAD, repo: { full_name: R } } });
  const { deps, sent } = world({ prs: [dep], files: withHead({ [QWF]: caller(MAIN, "reusable-quality.yml", "# v2") }), runs: [greenRuns[0]] });
  const report = { repos: [{ repo: R, kind: "product", checks: [{ id: "workflows-current", status: "warn" }] }] };
  await F.autofix(report, deps);
  assert.equal(report.repos[0].checks[0].fixing.number, 9);
  assert.ok(!sent.some((s) => s.path.endsWith("/git/refs")), "no studio-fix branch");
});

// ---------- plumbing and CLI ----------

function fakeSpawn(code, stdout, stderr = "") {
  const calls = [];
  const spawnImpl = (bin, args) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    let input = "";
    c.stdin = { end: (s) => (input = s || "") };
    calls.push({ bin, args, get input() {
      return input;
    } });
    setImmediate(() => {
      if (stdout) c.stdout.emit("data", stdout);
      if (stderr) c.stderr.emit("data", stderr);
      c.emit("close", code);
    });
    return c;
  };
  return { spawnImpl, calls };
}

test("makeSend: gh api with the method, the body on stdin, errors with the HTTP status", async () => {
  const a = fakeSpawn(0, '{"sha":"x"}');
  const r = await F.makeSend({ spawnImpl: a.spawnImpl })("POST", "repos/a/b/git/trees", { x: 1 });
  assert.deepEqual(r, { ok: true, status: 200, kind: "ok", data: { sha: "x" }, message: "" });
  assert.deepEqual(a.calls[0].args, ["api", "--method", "POST", "repos/a/b/git/trees", "--input", "-"]);
  assert.equal(a.calls[0].input, '{"x":1}');
  const d = fakeSpawn(0, "");
  await F.makeSend({ spawnImpl: d.spawnImpl })("DELETE", "repos/a/b/git/refs/heads/x", null);
  assert.deepEqual(d.calls[0].args, ["api", "--method", "DELETE", "repos/a/b/git/refs/heads/x"]);
  const e = fakeSpawn(1, '{"message":"Head branch was modified"}', "gh: Conflict (HTTP 409)");
  const bad = await F.makeSend({ spawnImpl: e.spawnImpl })("PUT", "x", {});
  assert.equal(bad.status, 409);
  assert.equal(bad.message, "Head branch was modified");
  const none = await F.makeSend({ spawnImpl: () => {
    throw new Error("ENOENT");
  } })("GET", "x", null);
  assert.equal(none.kind, "nogh");
});

test("makeTell: studio notify with the link, or studio ask --action question; reports whether it went out", async () => {
  const runs = [];
  const tell = F.makeTell({ studio: "studio", run: (bin, args, opts, cb) => {
    runs.push(args);
    cb(runs.length === 3 ? new Error("x") : null);
  } });
  const item = { kind: "fix", id: "deps-npmrc", number: 7, url: `https://github.com/${R}/pull/7` };
  assert.equal(await tell("notify", R, item, "failed: lint"), true);
  assert.deepEqual(runs[0].slice(0, 5), ["notify", "--project", "example-repo", "--kind", "ci"]);
  assert.match(runs[0][5], /example-org\/example-repo #7 \(self-fix for deps-npmrc\) cannot merge by itself: failed: lint/);
  assert.deepEqual(runs[0].slice(6), ["--link", item.url]);
  assert.equal(await tell("ask", R, { ...item, kind: "dependabot" }, "r"), true);
  assert.deepEqual(runs[1].slice(0, 7), ["ask", "--project", "example-repo", "--action", "question", "--kind", "question"]);
  assert.match(runs[1][7], /Dependabot studio pin update.*failed again on a new commit/);
  assert.equal(await tell("notify", R, item, "r"), false);
});

test("main: only managed repositories and listed checks; dry run writes nothing", async () => {
  const w = world();
  const out = [];
  const errs = [];
  const env = { STUDIO_REPOS: R, STUDIO_HARNESS_REPO: H, STUDIO_STATE_DIR: "" };
  const io = { gh: w.gh, send: w.send, tell: async () => true, templates: TEMPLATES, out: (s) => out.push(s), err: (s) => errs.push(s) };
  assert.equal(await F.main(["other/repo"], env, io), 2);
  assert.equal(await F.main([R, "main-runs"], env, io), 2);
  assert.equal(await F.main([R, "--force"], env, io), 2);
  assert.equal(await F.main([], env, io), 2);
  assert.equal(await F.main([H], { ...env, STUDIO_REPOS: H }, io), 2);
  assert.match(errs.join(""), /not a managed repository[\s\S]*does not fix itself[\s\S]*usage[\s\S]*usage[\s\S]*studio repository itself/);
  assert.equal(await F.main(["--merge-ready", R, "--dry-run", "--json"], env, io), 0);
  assert.deepEqual(JSON.parse(out.join("")), { repo: R, actions: [] });
  assert.deepEqual(w.sent, []);
  const signedOut = { ...io, gh: async () => ({ ok: false, status: 401, kind: "noauth", data: null }) };
  assert.equal(await F.main(["--merge-ready", R], env, signedOut), 1);
});

test("loadTemplates reads this checkout's product-repo callers; the rendered ones have no placeholders", () => {
  const t = F.loadTemplates();
  assert.ok(t.some((x) => x.path === ".github/workflows/studio-quality.yml"));
  for (const x of t) assert.doesNotMatch(F.renderTemplate(x.text, MAIN, LABEL), /__STUDIO_/);
});

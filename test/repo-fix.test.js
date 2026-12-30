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
import { loadWorkflowPins } from "../lib/workflow-pins-loader.js";

const PINS = await loadWorkflowPins();
const scanUses = (t) => PINS.scanText(t, { file: "workflow" });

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
const ctx = { harness: H, studioSha: MAIN, label: LABEL, templates: TEMPLATES, scanUses };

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
const STARTED = "2026-12-30T08:00:00Z";
const greenRuns = [{ id: 11, name: "quality / test", status: "completed", conclusion: "success", started_at: STARTED, app: { id: 15368 }, check_suite: { id: 501 } }, { id: 12, name: "security / codeql", status: "completed", conclusion: "success", started_at: STARTED, app: { id: 15368 }, check_suite: { id: 502 } }];

// listShape / fullShape: what GitHub's pull request list and single pull request answers contain.
const LIST_ONLY_DROP = ["changed_files", "additions", "deletions", "commits", "mergeable", "merged"];
const listShape = (p) => Object.fromEntries(Object.entries(p).filter(([k]) => !LIST_ONLY_DROP.includes(k) && k !== "files"));
const fullShape = (p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== "files"));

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
    reviews: [],
    modes: {},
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
      return ok({ status: (w.order || {})[`${m[1]}...${m[2]}`] ?? "ahead" });
    }
    if ((m = new RegExp(`^repos/${R}/contents/\\.github/workflows\\?ref=([0-9a-f]{40})$`).exec(path))) {
      const names = Object.keys(w.files[m[1]] || {}).filter((p) => p.startsWith(".github/workflows/"));
      return names.length ? ok(names.map((p) => ({ type: "file", name: p.split("/").pop(), path: p }))) : nf;
    }
    if ((m = new RegExp(`^repos/${R}/contents/(.+)\\?ref=([0-9a-f]{40})$`).exec(path))) {
      const t = (w.files[m[2]] || {})[decodeURIComponent(m[1])];
      return t === undefined ? nf : ok(b64(t));
    }
    if (path === `repos/${R}/rules/branches/main?per_page=100`) return w.rulesFull ? ok(Array.from({ length: 100 }, () => ({ type: "deletion" }))) : ok([{ type: "pull_request", parameters: { required_approving_review_count: w.approvals || 0, require_code_owner_review: w.codeOwners === true } }, { type: "required_status_checks", parameters: { required_status_checks: w.required } }]);
    // GitHub's list answers leave out changed_files (and other detail fields); the single pull request has them.
    if (path === `repos/${R}/pulls?state=open&per_page=100`) return ok(w.prs.filter((p) => p.state === "open").map(listShape));
    if (path.startsWith(`repos/${R}/pulls?head=`)) return ok([...w.prs, ...w.history].map(listShape));
    if ((m = new RegExp(`^repos/${R}/pulls/(\\d+)$`).exec(path))) {
      if (w.pr5xx) return { ok: false, status: 502, kind: "error", data: null };
      const one = w.prs.find((p) => p.number === Number(m[1]));
      return one ? ok(fullShape(one)) : nf;
    }
    if ((m = new RegExp(`^repos/${R}/pulls/(\\d+)/reviews\\?per_page=100$`).exec(path))) return ok(w.reviews);
    if (path === `repos/${R}/git/commits/${HEAD}`) return ok({ tree: { sha: "7".repeat(40) } });
    if (path === `repos/${R}/git/trees/${"7".repeat(40)}`) return ok({ tree: [{ path: ".github", type: "tree", sha: "6".repeat(40), mode: "040000" }, { path: ".npmrc", type: "blob", mode: w.modes[".npmrc"] || "100644" }] });
    if (path === `repos/${R}/git/trees/${"6".repeat(40)}`) return ok({ tree: [{ path: "workflows", type: "tree", sha: "5".repeat(40), mode: "040000" }] });
    if (path === `repos/${R}/git/trees/${"5".repeat(40)}`) return ok({ tree: Object.keys(w.files[HEAD] || {}).filter((p) => p.startsWith(".github/workflows/")).map((p) => ({ path: p.split("/").pop(), type: w.modes[p] === "120000" ? "blob" : "blob", mode: w.modes[p] || "100644" })) });
    if ((m = new RegExp(`^repos/${R}/pulls/(\\d+)/files\\?per_page=100$`).exec(path))) {
      const one = w.prs.find((p) => p.number === Number(m[1]));
      return ok(one.files);
    }
    if (path === `repos/${R}/commits/${HEAD}/check-runs?filter=all&per_page=100`) return ok({ total_count: w.runs.length, check_runs: w.runs });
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
    if (method === "DELETE" && w.deleteFails) return { ok: false, status: 422, kind: "error", message: "Reference does not exist" };
    return ok({});
  };
  const told = [];
  const store = F.escalationStore("");
  const mem = new Map();
  const deps = {
    gh, send, me: ME, harness: H, templates: TEMPLATES, summarise, scanUses,
    written: F.jsonMap("", "written"),
    refusals: F.jsonMap("", "refusals"),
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

const guard = (w, p, recorded = "") => (w.w.prs = [p]) && F.checkFixPr({ gh: w.gh, repo: R, branch: "main", baseSha: BASE, pr: p, me: ME, harness: H, studio: { branch: "main", sha: MAIN }, templates: TEMPLATES, scanUses, recorded });

test("the diff-equality guard: our branch, our account, exactly the fixer's output for the current base", async () => {
  const good = world({ files: withHead({ [QWF]: bumped() }) });
  assert.equal((await guard(good, pr())).id, "workflows-current");
  // an older studio commit that is on main is still exactly the fixer's output for that commit
  const older = world({ files: withHead({ [QWF]: caller(OTHER, "reusable-quality.yml", `# ${LABEL}`) }) });
  const g = await guard(older, pr(), OTHER);
  assert.equal(g.id, "workflows-current", "the commit the harness recorded when it wrote the branch");
  await assert.rejects(guard(older, pr()), /not the current studio main and the harness has no record/);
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
  await noMerge({ runs: [...greenRuns, { name: "lint", status: "completed", conclusion: "failure", started_at: STARTED }] }, "blocked", /failed: lint/);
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
  const red = [...greenRuns, { name: "lint", status: "completed", conclusion: "failure", started_at: STARTED }];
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

// ---------- review round: shapes, rollback, mixed pins, statuses, YAML calls, lows ----------

test("fixture shapes: the list has no changed_files, the single pull request does, and the guards need the single one", async () => {
  const w = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }) });
  const listed = (await w.gh(`repos/${R}/pulls?state=open&per_page=100`)).data[0];
  const single = (await w.gh(`repos/${R}/pulls/7`)).data;
  assert.equal(listed.changed_files, undefined);
  assert.equal(single.changed_files, 1);
  await assert.rejects(F.checkFixPr({ gh: w.gh, repo: R, branch: "main", baseSha: BASE, pr: listed, me: ME, harness: H, studio: { branch: "main" }, templates: TEMPLATES, scanUses }), /not the full pull request/);
  const [r] = await F.mergeReady(R, w.deps);
  assert.equal(r.action, "merged", r.reason);
  assert.ok(w.calls.includes(`repos/${R}/pulls/7`), "the merge step read the single pull request");
});

test("attack: an older studio main commit pushed to the fix branch is never merged, and the branch is put back", async () => {
  // the base already pins OLD; someone pushes a commit pinning ANCIENT (on main, but older than OLD)
  const ANCIENT = "8".repeat(40);
  const files = withHead({ [QWF]: caller(ANCIENT, "reusable-quality.yml", `# ${LABEL}`) });
  const order = { [`${OLD}...${ANCIENT}`]: "behind" };
  const m = world({ prs: [pr()], files, order });
  const [r] = await F.mergeReady(R, m.deps);
  assert.equal(r.action, "skipped");
  assert.match(r.reason, /older than aaaaaaa, which the default branch already pins/);
  assert.ok(!m.sent.some((x) => x.method === "PUT"));
  const f = world({ prs: [pr()], files, order, branch: { sha: HEAD, author: "attacker" } });
  const a = await F.applyFix(R, "workflows-current", f.deps);
  assert.equal(a.action, "updated", a.reason);
  const tree = f.sent.find((x) => x.path.endsWith("/git/trees"));
  assert.equal(tree.body.tree[0].content, bumped(), "the fixer's content for the current studio main");
  assert.deepEqual(f.sent.find((x) => x.path.endsWith("/git/commits")).body.parents, [HEAD, BASE], "on top of their commit: no force push");
});

test("applyFix writes only when the content differs: a failed read or another refusal leaves the pull request alone", async () => {
  const down = world({ prs: [pr()], files: withHead({ [QWF]: caller(OTHER) }), pr5xx: true });
  const a = await F.applyFix(R, "workflows-current", down.deps);
  assert.equal(a.action, "error");
  assert.match(a.reason, /HTTP 502/);
  assert.deepEqual(down.sent, []);
  const draft = world({ prs: [pr({ draft: true })], files: withHead({ [QWF]: caller(OTHER) }) });
  const b = await F.applyFix(R, "workflows-current", draft.deps);
  assert.equal(b.action, "skipped");
  assert.match(b.reason, /left as it is: the pull request is a draft/);
  assert.deepEqual(draft.sent, []);
});

test("a file with an untouched SHA pin and a fixed branch reference validates", async () => {
  const before = `${caller("main")}  security:\n    uses: ${H}/.github/workflows/reusable-security.yml@${OLD} # v1\n`;
  const after = F.runFixer("workflows-pinned", snap({ workflows: [{ path: QWF, text: before }] }), ctx).edits[0].content;
  assert.match(after, new RegExp(`reusable-security\\.yml@${OLD} # v1`), "the SHA pin is untouched");
  const files = { [BASE]: { [QWF]: before, "package.json": "{}" }, [HEAD]: { [QWF]: after } };
  const w = world({ files });
  const g = await guard(w, pr({ head: { ref: "studio-fix/workflows-pinned", sha: HEAD, repo: { full_name: R } } }));
  assert.equal(g.id, "workflows-pinned");
});

test("commit statuses: only the latest status of each context counts", async () => {
  const w = world({ statuses: [
    { id: 1, context: "ci/legacy", state: "failure", updated_at: "2026-12-30T10:00:00Z" },
    { id: 2, context: "ci/legacy", state: "success", updated_at: "2026-12-30T11:00:00Z" },
  ] });
  assert.equal((await F.checksState(w.gh, R, HEAD, [{ context: "ci/legacy", integration_id: null }])).state, "green");
  w.w.statuses = [{ id: 3, context: "ci/legacy", state: "success", updated_at: "2026-12-30T10:00:00Z" }, { id: 4, context: "ci/legacy", state: "error", updated_at: "2026-12-30T12:00:00Z" }];
  assert.equal((await F.checksState(w.gh, R, HEAD, [{ context: "ci/legacy", integration_id: null }])).state, "red");
});

test("workflows-present reads real jobs.<id>.uses entries, not text anywhere in the file", () => {
  const mention = `# uses: ${H}/.github/workflows/reusable-quality.yml@${OLD}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${H}/.github/workflows/reusable-quality.yml@${OLD}"\n`;
  const r = F.runFixer("workflows-present", snap({ workflows: [{ path: ".github/workflows/ci.yml", text: mention }] }), ctx);
  assert.deepEqual(r.edits.map((e) => e.path), [QWF, SWF], "a comment or a run line is not a call");
  assert.match(F.runFixer("workflows-present", snap({ workflows: [{ path: ".github/workflows/ci.yml", text: "jobs: [\n" }] }), ctx).skip, /could not be parsed/);
  assert.match(F.runFixer("workflows-present", snap(), { ...ctx, scanUses: undefined }).skip, /could not be parsed/);
});

test("lows: a full rules page, a reviewer asking for changes, a symbolic link or executable stop the merge", async () => {
  const head = withHead({ [QWF]: bumped() });
  const full = world({ prs: [pr()], files: head, rulesFull: true });
  assert.match((await F.mergeReady(R, full.deps))[0].reason, /rules could not be read completely/);
  const asked = world({ prs: [pr()], files: head, reviews: [{ user: { id: 1, login: "rev" }, state: "APPROVED" }, { user: { id: 1, login: "rev" }, state: "CHANGES_REQUESTED" }, { user: { id: 2, login: "ok" }, state: "COMMENTED" }] });
  const [b] = await F.mergeReady(R, asked.deps);
  assert.equal(b.action, "blocked");
  assert.match(b.reason, /changes requested by rev/);
  assert.ok(!asked.sent.some((x) => x.method === "PUT"));
  const later = world({ prs: [pr()], files: head, reviews: [{ user: { id: 1, login: "rev" }, state: "CHANGES_REQUESTED" }, { user: { id: 1, login: "rev" }, state: "APPROVED" }] });
  assert.equal((await F.mergeReady(R, later.deps))[0].action, "merged", "the reviewer's latest review counts");
  const many = world({ prs: [pr()], files: head, reviews: Array.from({ length: 100 }, () => ({ user: { id: 1, login: "x" }, state: "COMMENTED" })) });
  assert.match((await F.mergeReady(R, many.deps))[0].reason, /reviews could not be read completely/);
  for (const mode of ["120000", "100755"]) {
    const w = world({ prs: [pr()], files: head, modes: { [QWF]: mode } });
    const [r] = await F.mergeReady(R, w.deps);
    assert.equal(r.action, "skipped", mode);
    assert.match(r.reason, new RegExp(`not a plain file \\(mode ${mode}\\)`));
  }
  const dep = pr({ user: { ...F.DEPENDABOT }, head: { ref: "dependabot/github_actions/x", sha: HEAD, repo: { full_name: R } } });
  const link = world({ prs: [dep], files: withHead({ [QWF]: caller(MAIN, "reusable-quality.yml", "# v2") }), modes: { [QWF]: "120000" } });
  assert.match((await F.mergeReady(R, link.deps))[0].reason, /not a plain file/);
});

test("rollback with no SHA pin on the base (branch pin or missing caller): refused unless recorded or current, then rewritten", async () => {
  const OLDMAIN = OTHER;
  const pinned = pr({ head: { ref: "studio-fix/workflows-pinned", sha: HEAD, repo: { full_name: R } } });
  const base = { [QWF]: caller("main"), "package.json": "{}" };
  const pushedOld = { [BASE]: base, [HEAD]: { [QWF]: caller(OLDMAIN, "reusable-quality.yml", `# ${LABEL}`) } };
  // no record of writing it: only the current studio main counts
  const a = world({ prs: [pinned], files: pushedOld });
  const [r] = await F.mergeReady(R, a.deps);
  assert.equal(r.action, "skipped");
  assert.match(r.reason, /not the current studio main and the harness has no record/);
  assert.ok(!a.sent.some((x) => x.method === "PUT"));
  // the harness wrote MAIN; an older main commit pushed on top is refused and the branch is rewritten
  const b = world({ prs: [pinned], files: pushedOld, order: { [`${MAIN}...${OLDMAIN}`]: "behind" }, branch: { sha: HEAD, author: "attacker" } });
  b.deps.written.set(`${R}#studio-fix/workflows-pinned`, MAIN);
  assert.match((await F.mergeReady(R, b.deps))[0].reason, /older than ddddddd, which the harness wrote to this branch/);
  const fixed = await F.applyFix(R, "workflows-pinned", b.deps);
  assert.equal(fixed.action, "updated", fixed.reason);
  assert.equal(b.sent.find((x) => x.path.endsWith("/git/trees")).body.tree[0].content, caller(MAIN, "reusable-quality.yml", `# ${LABEL}`));
  assert.equal(b.deps.written.get(`${R}#studio-fix/workflows-pinned`), MAIN, "the rewrite is recorded");
  // no stall: the harness wrote OLDMAIN, studio main moved on since; the pull request still merges
  const c = world({ prs: [pinned], files: pushedOld });
  c.deps.written.set(`${R}#studio-fix/workflows-pinned`, OLDMAIN);
  assert.equal((await F.mergeReady(R, c.deps))[0].action, "merged");
  // a missing caller: the same rule
  const present = pr({ changed_files: 2, head: { ref: "studio-fix/workflows-present", sha: HEAD, repo: { full_name: R } }, files: [{ filename: QWF, status: "added" }, { filename: SWF, status: "added" }] });
  const render = (sha) => Object.fromEntries(TEMPLATES.map((t) => [t.path, F.renderTemplate(t.text, sha, LABEL)]));
  const d = world({ prs: [present], files: { [BASE]: { "package.json": "{}" }, [HEAD]: render(OLDMAIN) } });
  assert.match((await F.mergeReady(R, d.deps))[0].reason, /no record/);
  const e = world({ prs: [present], files: { [BASE]: { "package.json": "{}" }, [HEAD]: render(OLDMAIN) }, branch: { sha: HEAD, author: ME } });
  const re = await F.applyFix(R, "workflows-present", e.deps);
  assert.equal(re.action, "updated", re.reason);
  const g = world({ prs: [present], files: { [BASE]: { "package.json": "{}" }, [HEAD]: render(MAIN) } });
  assert.equal((await F.mergeReady(R, g.deps))[0].action, "merged", "the current main needs no record");
});

test("applyFix records the studio commit it wrote; deps-npmrc records nothing", async () => {
  const w = world();
  await F.applyFix(R, "workflows-current", w.deps);
  assert.equal(w.deps.written.get(`${R}#studio-fix/workflows-current`), MAIN);
  const n = world({ files: { [BASE]: { ".npmrc": "ignore-scripts=true\n", "package.json": "{}" } } });
  assert.equal((await F.applyFix(R, "deps-npmrc", n.deps)).action, "opened");
  assert.equal(n.deps.written.get(`${R}#studio-fix/deps-npmrc`), undefined);
});

test("a fix pull request refused for something a rewrite will not fix: one notice after two runs on the same head", async () => {
  const w = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }), modes: { [QWF]: "120000" } });
  const first = (await F.mergeReady(R, w.deps))[0];
  assert.equal(first.action, "skipped");
  assert.equal(first.told, undefined, "once can be a passing glitch");
  assert.equal(w.told.length, 0);
  const second = (await F.mergeReady(R, w.deps))[0];
  assert.equal(second.told, "notified");
  assert.match(w.told[0][3], /the harness refuses to merge it: .*not a plain file/);
  assert.equal(w.told[0][2].url, `https://github.com/${R}/pull/7`);
  assert.equal((await F.mergeReady(R, w.deps))[0].told, "already", "once per head");
  assert.equal(w.told.length, 1);
  // a passing run resets the count; a content mismatch never notifies (the fix run rewrites it)
  w.w.modes = {};
  assert.equal((await F.mergeReady(R, w.deps))[0].action, "merged");
  assert.equal(w.deps.refusals.get(`${R}#7`), undefined);
  const m = world({ prs: [pr()], files: withHead({ [QWF]: bumped().replace("contents: read", "contents: write") }) });
  await F.mergeReady(R, m.deps);
  await F.mergeReady(R, m.deps);
  assert.equal(m.told.length, 0);
  // Dependabot pull requests are not ours to chase
  const dep = pr({ user: { ...F.DEPENDABOT }, head: { ref: "dependabot/github_actions/x", sha: HEAD, repo: { full_name: R } } });
  const d = world({ prs: [dep], files: withHead({ [QWF]: caller(MAIN, "reusable-quality.yml", "# v2") }), modes: { [QWF]: "120000" } });
  await F.mergeReady(R, d.deps);
  await F.mergeReady(R, d.deps);
  assert.equal(d.told.length, 0);
});

test("jsonMap keeps a private file in the state folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "rf-map-"));
  try {
    const m = F.jsonMap(dir, "written");
    m.set("a", OLD);
    assert.equal(F.jsonMap(dir, "written").get("a"), OLD);
    assert.equal(statSync(join(dir, "repo-fix", "written.json")).mode & 0o777, 0o600);
    m.del("a");
    m.del("missing");
    assert.equal(m.get("a"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a review the rules require, or a merge GitHub refuses, needs a person: one notice per head, never fixing itself", async () => {
  const head = withHead({ [QWF]: bumped() });
  const owners = world({ prs: [pr()], files: head, codeOwners: true });
  const [a] = await F.mergeReady(R, owners.deps);
  assert.equal(a.action, "needs-review");
  assert.match(a.reason, /requires a code owner's review; review and merge it/);
  assert.equal(a.told, "notified");
  assert.ok(!owners.sent.some((x) => x.method === "PUT"), "not even tried");
  assert.equal((await F.mergeReady(R, owners.deps))[0].told, "already");
  const two = world({ prs: [pr()], files: head, approvals: 2, reviews: [{ user: { id: 1, login: "a" }, state: "APPROVED" }] });
  assert.match((await F.mergeReady(R, two.deps))[0].reason, /requires 2 approving review/);
  const approved = world({ prs: [pr()], files: head, approvals: 1, reviews: [{ user: { id: 1, login: "a" }, state: "APPROVED" }] });
  assert.equal((await F.mergeReady(R, approved.deps))[0].action, "merged", "the approval is there");
  for (const status of [405, 422]) {
    const w = world({ prs: [pr()], files: head, merge: { ok: false, status, kind: "error", message: "Repository rule violations found" } });
    const [r] = await F.mergeReady(R, w.deps);
    assert.equal(r.action, "needs-review", String(status));
    assert.match(r.reason, new RegExp(`HTTP ${status}.*Repository rule violations found; review and merge it`));
    assert.equal(r.told, "notified");
  }
  // in the report: Needs you with the link, not "Fixing itself"
  const rep = world({ prs: [pr()], files: head, codeOwners: true });
  const report = { repos: [{ repo: R, kind: "product", checks: [{ id: "workflows-current", status: "warn" }] }] };
  await F.autofix(report, rep.deps);
  const c = report.repos[0].checks[0];
  assert.equal(c.fixing, undefined);
  assert.equal(c.manual, true);
  assert.deepEqual({ number: c.review.number, url: c.review.url }, { number: 7, url: `https://github.com/${R}/pull/7` });
  assert.equal(report.repos[0].counts.warn, 1);
});

test("an open pin pull request with an older target is brought up to the commit the fixer wants now", async () => {
  // valid (the harness wrote OTHER, on main, newer than the base pin), but studio main has moved to MAIN since
  const w = world({ prs: [pr()], files: withHead({ [QWF]: caller(OTHER, "reusable-quality.yml", `# ${LABEL}`) }), branch: { sha: HEAD, author: ME } });
  w.deps.written.set(`${R}#studio-fix/workflows-current`, OTHER);
  const a = await F.applyFix(R, "workflows-current", w.deps);
  assert.equal(a.action, "updated", a.reason);
  assert.equal(w.sent.find((x) => x.path.endsWith("/git/trees")).body.tree[0].content, bumped());
  assert.equal(w.deps.written.get(`${R}#studio-fix/workflows-current`), MAIN);
});

test("templates name the configured harness and trigger on the product's default branch", () => {
  const tpl = "name: x\non:\n  push:\n    branches: [main]\njobs:\n  q:\n    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@__STUDIO_SHA__ # __STUDIO_VERSION__\n";
  const out = F.renderTemplate(tpl, MAIN, LABEL, "example-org/studio-example", "trunk");
  assert.match(out, /branches: \[trunk\]/);
  assert.match(out, new RegExp(`uses: example-org/studio-example/\\.github/workflows/reusable-quality\\.yml@${MAIN} # ${LABEL.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
  assert.doesNotMatch(out, /OneBitForward/);
  assert.match(F.renderTemplate(tpl, MAIN, LABEL, H, "release: 1"), /branches: \["release: 1"\]/);
  // the real templates through the fixer, and the guard validates the same rendering
  const real = F.loadTemplates();
  const r = F.runFixer("workflows-present", snap({ workflows: [] }), { ...ctx, templates: real, defaultBranch: "trunk" });
  assert.ok(r.edits.length >= 2);
  for (const e of r.edits) {
    assert.doesNotMatch(e.content, /OneBitForward\/studio|__STUDIO_/);
    assert.match(e.content, /branches: \[trunk\]/);
    assert.match(e.content, new RegExp(`${H}/\\.github/workflows/reusable-[a-z-]+\\.yml@${MAIN}`));
  }
});

// ---------- last round: re-runs, per-file lines, fold, record cleanup ----------

test("only the latest run of each check counts: failed then re-run green is green, green then re-run red is red", async () => {
  const head = withHead({ [QWF]: bumped() });
  const failedRun = { id: 1, name: "quality / test", status: "completed", conclusion: "failure", started_at: "2026-12-30T10:00:00Z", app: { id: 15368 } };
  const greenRun = { id: 2, name: "quality / test", status: "completed", conclusion: "success", started_at: "2026-12-30T10:05:00Z", app: { id: 15368 } };
  const codeql = greenRuns[1];
  const up = world({ prs: [pr()], files: head, runs: [failedRun, greenRun, codeql] });
  assert.equal((await F.mergeReady(R, up.deps))[0].action, "merged");
  assert.ok(up.calls.some((c) => c.includes("check-runs?filter=all&")), "all runs are read, not GitHub's latest-only view");
  const down = world({ prs: [pr()], files: head, runs: [{ ...greenRun, started_at: "2026-12-30T09:00:00Z" }, failedRun, codeql] });
  const [d] = await F.mergeReady(R, down.deps);
  assert.equal(d.action, "blocked");
  assert.match(d.reason, /failed: quality \/ test/);
  // same start time: the higher id is the later run (another check suite); another app is another check
  const tie = world({ prs: [pr()], files: head, runs: [{ ...failedRun, started_at: greenRun.started_at, id: 3 }, greenRun, codeql] });
  assert.equal((await F.mergeReady(R, tie.deps))[0].action, "blocked");
  const other = world({ prs: [pr()], files: head, runs: [{ ...failedRun, app: { id: 99 } }, greenRun, codeql] });
  assert.equal((await F.mergeReady(R, other.deps))[0].action, "blocked", "another app's failure is not replaced by this app's re-run");
  // a re-run in progress after a failure: waiting, not red
  const rerun = world({ prs: [pr()], files: head, runs: [failedRun, { ...greenRun, status: "in_progress", conclusion: null }, codeql] });
  assert.equal((await F.mergeReady(R, rerun.deps))[0].action, "waiting");
});

test("changed lines are compared per file: a pin line that already exists in another file still validates", async () => {
  const EXTRA = ".github/workflows/extra.yml";
  const same = caller(MAIN, "reusable-quality.yml", `# ${LABEL}`);
  const base = { [QWF]: caller(OLD), [EXTRA]: same, "package.json": "{}" };
  const w = world({ prs: [pr()], files: { [BASE]: base, [HEAD]: { [QWF]: same } } });
  const [r] = await F.mergeReady(R, w.deps);
  assert.equal(r.action, "merged", r.reason);
  // the copied-line protection still holds within one file: re-adding the file's own base line introduces nothing
  const copied = world({ prs: [pr()], files: { [BASE]: base, [HEAD]: { [QWF]: `${caller(OLD)}# touched\n` } } });
  assert.match((await F.mergeReady(R, copied.deps))[0].reason, /do not pin exactly one studio commit/);
});

test("attack, per-file variant: an older pin copied from another file of the base is refused and put back", async () => {
  const ANCIENT = "8".repeat(40);
  const EXTRA = ".github/workflows/extra.yml";
  const oldLine = caller(ANCIENT, "reusable-quality.yml", `# ${LABEL}`);
  const files = { [BASE]: { [QWF]: caller(OLD), [EXTRA]: oldLine, "package.json": "{}" }, [HEAD]: { [QWF]: oldLine } };
  const order = { [`${OLD}...${ANCIENT}`]: "behind" };
  const m = world({ prs: [pr()], files, order });
  const [r] = await F.mergeReady(R, m.deps);
  assert.equal(r.action, "skipped");
  assert.match(r.reason, /older than aaaaaaa, which the default branch already pins/);
  assert.ok(!m.sent.some((x) => x.method === "PUT"));
  // every base pin is that old commit: the recorded floor (or the current main) still refuses it
  const only = { [BASE]: { [QWF]: oldLine.replace("# " + LABEL, "# v0"), [EXTRA]: oldLine, "package.json": "{}" }, [HEAD]: { [QWF]: oldLine } };
  const n = world({ prs: [pr()], files: only });
  assert.match((await F.mergeReady(R, n.deps))[0].reason, /not the current studio main and the harness has no record/);
  const f = world({ prs: [pr()], files, order, branch: { sha: HEAD, author: "attacker" } });
  assert.equal((await F.applyFix(R, "workflows-current", f.deps)).action, "updated");
});

test("the record of a fix branch goes when the merged branch is deleted, and stays when the delete fails", async () => {
  const ok = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }) });
  ok.deps.written.set(`${R}#studio-fix/workflows-current`, MAIN);
  assert.equal((await F.mergeReady(R, ok.deps))[0].action, "merged");
  assert.equal(ok.deps.written.get(`${R}#studio-fix/workflows-current`), undefined);
  const bad = world({ prs: [pr()], files: withHead({ [QWF]: bumped() }), deleteFails: true });
  bad.deps.written.set(`${R}#studio-fix/workflows-current`, MAIN);
  assert.equal((await F.mergeReady(R, bad.deps))[0].action, "merged");
  assert.equal(bad.deps.written.get(`${R}#studio-fix/workflows-current`), MAIN);
});

test("latest run per check suite: a green job in one workflow never hides a failed same-named job in another; unfinished runs make it wait", async () => {
  const head = withHead({ [QWF]: bumped() });
  const job = { name: "quality / test", status: "completed", app: { id: 15368 } };
  const codeql = greenRuns[1];
  // two workflows (two suites), same job name: the later green one does not hide the earlier red one
  const red = { ...job, id: 21, conclusion: "failure", started_at: "2026-12-30T10:00:00Z", check_suite: { id: 601 } };
  const green = { ...job, id: 22, conclusion: "success", started_at: "2026-12-30T10:05:00Z", check_suite: { id: 602 } };
  const two = world({ prs: [pr()], files: head, runs: [red, green, codeql] });
  const [a] = await F.mergeReady(R, two.deps);
  assert.equal(a.action, "blocked");
  assert.match(a.reason, /failed: quality \/ test/);
  // the same suite re-run green: green
  const same = world({ prs: [pr()], files: head, runs: [red, { ...green, check_suite: { id: 601 } }, codeql] });
  assert.equal((await F.mergeReady(R, same.deps))[0].action, "merged");
  // a queued re-run after a failure: wait (not red, not green)
  const queued = { ...job, id: 23, status: "queued", conclusion: null, started_at: null, check_suite: { id: 601 } };
  const q1 = world({ prs: [pr()], files: head, runs: [red, queued, codeql] });
  assert.equal((await F.mergeReady(R, q1.deps))[0].action, "waiting");
  // a queued re-run after a green run: wait, even though the earlier run passed (and an older id, too)
  const q2 = world({ prs: [pr()], files: head, runs: [{ ...green, check_suite: { id: 601 } }, { ...queued, id: 1 }, codeql] });
  const [b] = await F.mergeReady(R, q2.deps);
  assert.equal(b.action, "waiting");
  assert.ok(!q2.sent.some((x) => x.method === "PUT"));
  // in progress, and a completed run without a start time, wait too
  const prog = world({ prs: [pr()], files: head, runs: [{ ...green, check_suite: { id: 601 } }, { ...queued, status: "in_progress", started_at: "2026-12-30T09:00:00Z" }, codeql] });
  assert.equal((await F.mergeReady(R, prog.deps))[0].action, "waiting");
  const nostart = world({ prs: [pr()], files: head, runs: [{ ...green, started_at: null }, codeql] });
  assert.equal((await F.mergeReady(R, nostart.deps))[0].action, "waiting");
});

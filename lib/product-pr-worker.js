// studio product pr: the detached worker that takes one pushed slice from its branch to a merged pull request. Started
// by `studio product pr ship` (lib/product-pr.js), one per product (the slice records its pid and a token; a worker
// whose token is no longer the slice's stops). Every step is re-derived from GitHub and the state file, never from
// memory, so a worker that crashed or was stopped is simply started again:
//
//   pushed/open  find the slice's pull request by its head branch (or open it), check it is the harness's own
//   checks       every required check of the default branch green on the pushed head H (polled every 30 s, 60 min)
//   reviewing    the Code Reviewer and the security review (`studio review --sha H --json-out`), each once per head
//   findings     high or medium on H: changes-needed for the session; after three rounds the Director is asked
//   director     migrations, deploy configuration, a new direct dependency, a foreign thread or review, a refused merge
//   merging      re-validated from the API, then a squash merge bound to H; the harness's own branch is deleted
//
// The worker never reads or runs anything of the product's checkout itself: the reviewers run in their own throwaway
// worktree through lib/review.sh, and everything else is the GitHub API through the machine's gh login.
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiRefusal, changesRequested, checksState, decodeFile, ghEnv, listReviews, makeSend, need, regularFiles, requiredOf, resolveThread, reviewRule, reviewThreads } from "./github-pr.js";
import { makeGh } from "./repos.js";
import { ask as directorAsk, findByRequestKey, findQuestion } from "./director.js";
import { childEnv } from "./child-env.js";
import { NAME_RE } from "./product-check.js";
import { git } from "./product-git.js";
import { remoteHead, repoUrl } from "./product-pr.js";
import { cleanFinding, sizeProblem, directorPaths, isPackageJson, LIMITS, lockfileChanges, mergeMessage, one, packageJsonChanges, pathRules, prBody, prTitle, sliceNumber } from "./product-pr-rules.js";
import { ensureDirs, LockBusy, productPrDir, readSlices, update } from "./product-pr-state.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SHA = /^[0-9a-f]{40}$/;
const enc = encodeURIComponent;
export const TIMING = Object.freeze({ pollMs: 30_000, ciTimeoutMs: 60 * 60_000, answerWaitMs: 60 * 60_000, reviewTimeoutMs: 45 * 60_000 });
export const REVIEW_KINDS = Object.freeze(["code", "security"]);

// The Director's options per reason, the approving one first. "hold" leaves the pull request open; the harness adds
// "changes" (with a note) to every question (lib/director.js directorOptions).
export const QUESTION_OPTIONS = Object.freeze({
  director: Object.freeze(["merge", "hold"]),
  rounds: Object.freeze(["another round", "hold"]),
  foreign: Object.freeze(["retry", "hold"]),
  refused: Object.freeze(["retry", "hold"]),
  secret: Object.freeze(["retry", "hold"]),
});
// Reasons asked at dashboard tier whatever their action (migration and deploy are dashboard tier by their action):
// a new dependency, someone else's review activity, a merge the harness cannot make, a reviewer's output that
// looked like a credential. Never answered from Telegram.
export const DASHBOARD_REASONS = Object.freeze(["foreign", "refused", "secret"]);

const refuse = (msg) => {
  throw new ApiRefusal(msg);
};
// Superseded: the slice no longer names this worker (a newer one took over, or the slice moved on); it stops quietly.
class Superseded extends Error {}
// HeadMoved: a ship pushed a newer head while this step worked on the old one; its result is dropped, the loop goes on.
class HeadMoved extends Error {}
const reasonOf = (e) => (e instanceof ApiRefusal ? e.message : `unexpected error: ${one(e && e.message, 200)}`);
const short = (sha) => String(sha ?? "").slice(0, 7);

// ---------- reading GitHub ----------

async function readText(gh, repo, path, sha) {
  const r = await gh(`repos/${repo}/contents/${path.split("/").map(enc).join("/")}?ref=${sha}`);
  if (!r.ok && r.kind === "notfound") return null;
  if (!r.ok) refuse(`could not read ${one(path, 120)} (${r.status ? `HTTP ${r.status}` : r.kind})`);
  const t = decodeFile(r.data);
  if (t === null) refuse(`${one(path, 120)} is not a plain UTF-8 text file`);
  return t;
}

/**
 * checkPr(pr, ctx) -> null when the pull request is the harness's own for this slice, else why not: opened by this
 * machine's gh account, in the product repository itself (not a fork), against the default branch, from the slice's
 * branch.
 */
export function prProblem(pr, { repo, base, branch, me }) {
  const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
  if (!pr || !Number.isSafeInteger(pr.number)) return "GitHub did not answer with a pull request";
  if (!me || !pr.user || pr.user.login !== me) return "it was not opened by this machine's gh account";
  if (!pr.base || !same(pr.base.repo && pr.base.repo.full_name, repo)) return "it belongs to another repository";
  if (!pr.head || !same(pr.head.repo && pr.head.repo.full_name, repo)) return "it comes from a fork";
  if (pr.base.ref !== base) return `it does not target ${base}`;
  if (pr.head.ref !== branch) return `its branch is not ${branch}`;
  if (!SHA.test(pr.head.sha || "")) return "it has no head commit";
  return null;
}

/**
 * apiFiles(gh, repo, pr) -> the changed files from the API, complete or refused: their names (a rename counts on both
 * sides), the same path rules as before the push, and every file that exists at the head a plain file (100644 or
 * 100755: no symbolic link or submodule).
 */
export async function apiFiles(gh, repo, pr, name) {
  if (!Number.isSafeInteger(pr.changed_files)) refuse("the pull request has no file count");
  const files = await need(gh, `repos/${repo}/pulls/${pr.number}/files?per_page=${LIMITS.apiFiles}`, "the pull request files");
  if (!Array.isArray(files) || files.length !== pr.changed_files || files.length >= LIMITS.apiFiles) refuse("the file list is incomplete");
  const entries = [];
  const present = [];
  for (const f of files) {
    if (!f || typeof f.filename !== "string") refuse("a changed file has no name");
    entries.push({ path: f.filename });
    if (typeof f.previous_filename === "string") entries.push({ path: f.previous_filename });
    if (f.status !== "removed") present.push(f.filename);
  }
  const rules = pathRules(name, entries);
  if (rules.refused.length) return { files, rules, refused: rules.refused };
  await regularFiles(gh, repo, pr.head.sha, present, ["100644", "100755"]);
  // The same size limits as ship's preflight (sizeProblem), on GitHub's own file list.
  if (files.some((f) => !Number.isSafeInteger(f.additions) || !Number.isSafeInteger(f.deletions))) refuse("a changed file has no line counts");
  const size = sizeProblem(files.map((f) => ({ path: f.filename, added: f.additions, removed: f.deletions })));
  return { files, rules, refused: [], size };
}

/**
 * readAt(deps, cur, sha, path) -> the file's text at that commit, or null when the commit has no such file. From the
 * product checkout's own object store by commit id (the same bytes GitHub has: a commit id names its whole tree),
 * else from the contents API.
 */
export async function readAt(deps, cur, sha, path) {
  if (deps.readBlob) return deps.readBlob(sha, path);
  try {
    git(cur.checkout, ["cat-file", "-e", `${sha}^{commit}`]);
  } catch {
    return readText(deps.gh, cur.repo, path, sha);
  }
  try {
    return git(cur.checkout, ["cat-file", "blob", `${sha}:${path}`], { maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

/**
 * triggersOf(deps, cur, pr, name, files) -> [{ trigger, paths }]: what in the pull request needs the Director: a
 * migration or schema, deploy configuration (by file name: lib/product-pr-rules.js MIGRATION and DEPLOY), and a
 * dependency change (a product package.json: a new direct dependency, an alias, a git, URL or file source, changed
 * scripts; the lockfile: a new real package, an alias, a source outside the npm registry).
 */
export async function triggersOf(deps, cur, pr, name, files) {
  const { gh } = deps;
  const repo = cur.repo;
  const names = files.flatMap((f) => [f.filename, ...(typeof f.previous_filename === "string" ? [f.previous_filename] : [])]);
  const d = directorPaths(names);
  const out = [];
  if (d.migration.length) out.push({ trigger: "migration", paths: d.migration });
  if (d.deploy.length) out.push({ trigger: "deploy", paths: d.deploy });
  const pkgs = files.filter((f) => isPackageJson(name, f.filename) || isPackageJson(name, f.previous_filename ?? "") || f.filename === "package-lock.json");
  if (pkgs.length) {
    const cmp = await need(gh, `repos/${repo}/compare/${pr.base.sha}...${pr.head.sha}?per_page=1`, "the merge base");
    const mb = cmp.merge_base_commit && cmp.merge_base_commit.sha;
    if (!SHA.test(mb || "")) refuse("the merge base is unknown");
    const changes = [];
    for (const f of pkgs) {
      const before = f.status === "added" ? null : await readAt(deps, cur, mb, f.previous_filename ?? f.filename);
      const after = f.status === "removed" ? null : await readAt(deps, cur, pr.head.sha, f.filename);
      if (after === null) continue;
      changes.push(...(f.filename === "package-lock.json" ? lockfileChanges(before, after) : packageJsonChanges(before, after)).map((n) => one(n, 100)));
    }
    if (changes.length) out.push({ trigger: "dependency", paths: [...new Set(changes)].slice(0, 20) });
  }
  return out;
}

/**
 * deleteBranchLeased(cur, sha) -> "deleted" | "moved" | "gone" | "failed": deletes the slice's branch on GitHub only
 * while it still points at sha (git push with a lease on that commit, to the configured repository's URL, hooks off),
 * so a commit pushed after the merge is never discarded.
 */
export function deleteBranchLeased(cur, sha) {
  const url = repoUrl(cur.repo);
  try {
    git(cur.checkout, ["push", "--no-verify", "--porcelain", "--quiet", `--force-with-lease=refs/heads/${cur.branch}:${sha}`, url, `:refs/heads/${cur.branch}`], { timeout: 60_000 });
    return "deleted";
  } catch {
    try {
      const now = remoteHead(cur.checkout, url, cur.branch);
      return now === null ? "gone" : now === sha ? "failed" : "moved";
    } catch {
      return "failed";
    }
  }
}

// After a merge: the branch goes only with a lease on the merged head; one that moved stays, and status says so.
async function dropMergedBranch(name, cur, deps, sha, set) {
  const r = await (deps.deleteBranch ?? deleteBranchLeased)(cur, sha);
  if (r === "moved" || r === "failed") {
    await set((s) => {
      s.lastError = r === "moved" ? `the branch ${cur.branch} moved after the merge (a commit was pushed after ${short(sha)}); the harness left it, and that commit is not in the default branch` : `the branch ${cur.branch} could not be deleted after the merge; it is left on GitHub`;
    });
  }
  return r;
}

// ---------- the review runner ----------

/**
 * reviewResult(json, sha) -> { ok, findings, reviewIds, counts, error }: the --json-out of lib/review.sh, checked:
 * for exactly this head, every reviewer completed, its output parsed and its review posted with an id.
 */
export function reviewResult(json, sha, { confined = true } = {}) {
  if (!json || typeof json !== "object" || json.v !== 1 || json.sha !== sha || !Array.isArray(json.results)) return { ok: false, error: "the review runner gave no result for this commit" };
  const postedIds = json.results.filter((r) => r && r.posted === true && Number.isSafeInteger(r.reviewId)).map((r) => r.reviewId);
  // uncertain: a post whose outcome is not known (no answer, a timeout, a 5xx, no id): it may have landed.
  const uncertain = json.results.some((r) => r && (r.uncertain === true || (r.posted === true && !Number.isSafeInteger(r.reviewId))));
  const fail = (x) => ({ ok: false, postedIds, uncertain, ...x });
  if (confined && json.confined !== true) return fail({ error: "the review did not run confined to the reviewed tree" });
  if (json.results.some((r) => r && r.secret === true)) return fail({ secret: true, error: "a reviewer's output looked like it held a credential; nothing of it was posted or kept" });
  if (!json.results.length) return fail({ error: "no Code Reviewer is configured (STUDIO_REVIEWER is none); the harness merges only after its reviews" });
  const findings = [];
  const reviewIds = [];
  for (const r of json.results) {
    if (!r || r.ok !== true) return fail({ error: `the ${one(r && r.reviewer, 20)} reviewer did not complete` });
    if (r.parsed !== true) return fail({ error: `the ${one(r.reviewer, 20)} reviewer's output was not a list of findings` });
    if (r.posted !== true || !Number.isSafeInteger(r.reviewId)) return fail({ error: `the ${one(r.reviewer, 20)} review could not be posted` });
    reviewIds.push(r.reviewId);
    for (const f of (Array.isArray(r.findings) ? r.findings : []).slice(0, LIMITS.findings)) findings.push({ ...cleanFinding(f), reviewer: one(r.reviewer, 20) });
  }
  // cleanFinding turns every severity other than medium or low (unknown included) into high.
  const counts = { high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return { ok: true, findings, reviewIds, counts };
}

const STAMP = /<!-- studio-findings:v1:(ok|secret|unparsed|omitted):([A-Za-z0-9+/=]{0,80000}) -->/g;
const UNKNOWN = { severity: "high", path: "", line: null, title: "Findings unknown", body: "A review the harness posted before a restart could not be read back exactly, so this commit counts as having a high finding. Read the review on the pull request, fix what it says, and ship a new commit." };

/**
 * postedResult(reviews) -> the result of reviews the harness posted for one kind and head before a crash, read back
 * from what each review's body carries (lib/review.sh review_stamp), never from a second run. Anything that cannot be
 * read back exactly fails closed: one high finding (UNKNOWN), so the slice goes back to its session and is not merged.
 */
export function postedResult(reviews) {
  const reviewIds = reviews.map((r) => r.id);
  const findings = [];
  let unknown = false;
  for (const r of reviews) {
    const stamps = [...String(r.body).matchAll(STAMP)];
    if (stamps.length !== 1) {
      unknown = true;
      continue;
    }
    const [, state, data] = stamps[0];
    if (state === "secret") return { ok: false, secret: true, postedIds: reviewIds, error: "a reviewer's output looked like it held a credential; nothing of it was posted or kept" };
    if (state !== "ok") {
      unknown = true;
      continue;
    }
    let list = null;
    try {
      list = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    } catch {
      list = null;
    }
    if (!Array.isArray(list) || list.length > LIMITS.findings) {
      unknown = true;
      continue;
    }
    for (const f of list) findings.push({ ...cleanFinding(f), reviewer: "claude" });
  }
  if (unknown) findings.push({ ...UNKNOWN });
  const counts = { high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return { ok: true, findings, reviewIds, counts, adopted: true };
}

/**
 * requestKeyOf(secret, name, n, key) -> the request key of one question of slice n: a keyed hash (HMAC-SHA-256) of
 * the question's key under a random secret the harness keeps in the state folder only (never printed, never in a
 * summary), so no session can name the key of a question the harness will ask (lib/director.js REQUEST_KEY_RE).
 */
export function requestKeyOf(secret, name, n, key) {
  if (!/^[0-9a-f]{64}$/.test(String(secret))) throw new Error("no request-key secret");
  return `studio-pr:${name}:${n}:${createHmac("sha256", Buffer.from(secret, "hex")).update(`${name}\0${n}\0${key}`).digest("hex").slice(0, 40)}`;
}
export const newAskSecret = () => randomBytes(32).toString("hex");
const digest = (t) => createHash("sha256").update(String(t)).digest("hex");

/**
 * askedProblem(q, expect) -> null | why: the stored question q (from the question store, never a ref alone) is the
 * one the harness asked: same project, action, options, request key and summary (which names the head), dashboard
 * tier where expect.dashboard, and an answer, if any, from a source allowed for it (never Telegram at dashboard tier).
 */
export function askedProblem(q, expect) {
  if (!q || typeof q !== "object") return "it is not in the question store";
  if (q.project !== expect.project) return "it is about another project";
  if (q.action !== expect.action) return "its action differs";
  if (JSON.stringify(q.options ?? []) !== JSON.stringify(expect.options)) return "its options differ";
  if (q.requestKey !== expect.requestKey) return "it was not asked with the harness's request key";
  if (typeof q.summary !== "string" || !q.summary.includes(expect.head) || (expect.sum && digest(q.summary) !== expect.sum)) return "its summary is not the harness's";
  if (expect.dashboard && q.tier !== "dashboard") return "it is not a dashboard-tier question";
  // An answer a Product Lead recorded from its conversation never counts for a question the harness asked, at any tier.
  if (q.answer && q.answer.source === "conversation") return "its answer was recorded by the Product Lead, which never counts for a harness question";
  if (q.answer && expect.dashboard && (q.answer.source === "telegram" || !["cli", "console"].includes(q.answer.source))) return "its answer came from a source that does not count for it";
  return null;
}

/**
 * askOnce({ stateDir, name, requestKey, intended, intend, ask, findRequest, question }) -> ref | null: the one way
 * studio product pr asks the Director. When an intent with this request key was recorded before (a crash came
 * between asking and recording the ref), the question is looked up by its key in the question store first; otherwise
 * the intent is recorded (intend) before `studio ask` runs with the key, so it is never asked twice.
 */
export async function askOnce({ stateDir, name, requestKey, intended, intend, ask, findRequest, question }) {
  if (intended) {
    let found = null;
    try {
      found = (findRequest ?? ((k) => findByRequestKey(stateDir, name, k)))(requestKey);
    } catch {
      found = null;
    }
    // Adopted only when it is exactly the question this would ask; anything else is refused (null).
    if (found && /^Q-\d{1,9}$/.test(String(found.ref))) {
      const same = found.project === question.project && found.action === question.action && found.summary === question.summary && JSON.stringify(found.options ?? []) === JSON.stringify(question.options ?? []) && found.requestKey === requestKey;
      return same ? found.ref : null;
    }
  }
  await intend();
  return ask({ ...question, requestKey });
}

// Who the reviewers get: an allowlist (lib/child-env.js), never a token or API key (lib/review.sh unsets those again).
export const reviewEnv = (env) => childEnv("review", env);

/**
 * makeRunReview(env): runs `bin/studio review <pr> --sha H --prompt code|security --json-out F --confined` in the
 * product checkout: the Claude reviewer only, confined to a throwaway export of the reviewed tree (lib/review.sh).
 */
export function makeRunReview(env, { run = execFile, studio = join(ROOT, "bin", "studio") } = {}) {
  return ({ name, checkout, pr, sha, kind, marker }) =>
    new Promise((done) => {
      const dir = ensureDirs(env.STUDIO_STATE_DIR, name);
      const file = join(dir, `review-${kind}-${randomBytes(6).toString("hex")}.json`);
      run(studio, ["review", String(pr), "--sha", sha, "--prompt", kind, "--json-out", file, ...(marker ? ["--marker", marker] : []), "--confined"], { cwd: checkout, env: reviewEnv(env), timeout: TIMING.reviewTimeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err) => {
        let json = null;
        try {
          json = JSON.parse(readFileSync(file, "utf8"));
        } catch {
          json = null;
        }
        rmSync(file, { force: true });
        if (!json && err) return done({ ok: false, error: `the review runner failed${err.code === 5 ? " (the pull request's head moved)" : ""}` });
        done(reviewResult(json, sha));
      });
    });
}

// ---------- asking and telling ----------

const notifyEnv = (env) => childEnv("notify", env);

/**
 * makeAsk(env): asks the Director through the question store in this process (lib/director.js ask, the same store
 * `studio ask` writes), so the request key never travels on a command line a session could also use; `studio ask`
 * refuses --request-key from agent and CI sessions. -> ref, or null when the store refused (logged as the reason).
 */
export function makeAsk(env, { askFn = directorAsk } = {}) {
  return async ({ project, action, summary, options, link, tier, kind = "question", requestKey }) => {
    try {
      const { question } = askFn(env.STUDIO_STATE_DIR, { project, action, kind, summary, options, ...(tier ? { tier } : {}), ...(link ? { link } : {}), ...(requestKey ? { requestKey } : {}) });
      return question && /^Q-\d{1,9}$/.test(String(question.ref)) ? question.ref : null;
    } catch {
      return null;
    }
  };
}

/** makeNotify(env): `studio notify --project <name> --kind info "<text>" [--link url]` (best effort). */
export function makeNotify(env, { run = execFile, studio = join(ROOT, "bin", "studio") } = {}) {
  return ({ project, text, link }) =>
    new Promise((done) => {
      run(studio, ["notify", "--project", project, "--kind", "info", text.slice(0, 900), ...(link ? ["--link", link] : [])], { env: notifyEnv(env), timeout: 60_000 }, () => done());
    });
}

// ---------- the worker ----------

/**
 * runWorker(name, token, deps) -> the reason it stopped. deps: { stateDir, gh, send, me, runReview, ask, notify,
 * readQuestion, sleep, now, timing }. It works on the current slice only, for as long as the slice names it (token).
 */
export async function runWorker(name, token, deps) {
  try {
    return await loop(name, token, deps);
  } finally {
    // Whatever stopped it, a worker never leaves its pid behind on a slice that still names it.
    await save(deps.stateDir, name, token, (s) => {
      s.worker = null;
    }).catch(() => {});
  }
}

async function loop(name, token, deps) {
  const timing = { ...TIMING, ...(deps.timing ?? {}) };
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  for (let i = 0; ; i++) {
    let r = readSlices(deps.stateDir, name);
    let cur = r.ok ? r.slices.at(-1) : null;
    // At start, a record not written yet (or a file being replaced) is waited for briefly, never taken as superseded.
    for (let t = 0; i === 0 && t < (deps.startTries ?? 10) && !(cur && cur.worker && cur.worker.token === token); t++) {
      await sleep(deps.startWaitMs ?? 200);
      r = readSlices(deps.stateDir, name);
      cur = r.ok ? r.slices.at(-1) : null;
    }
    if (!cur || !cur.worker || cur.worker.token !== token) return "superseded";
    let out;
    try {
      out = await step(name, cur, { ...deps, timing, now, token });
    } catch (e) {
      if (e instanceof Superseded) return "superseded";
      if (e instanceof HeadMoved) continue;
      if (e instanceof LockBusy) out = { wait: timing.pollMs };
      else {
        const why = reasonOf(e);
        try {
          await save(deps.stateDir, name, token, (s) => {
            s.state = "error";
            s.lastError = why;
          });
        } catch (e2) {
          if (e2 instanceof LockBusy) out = { wait: timing.pollMs };
          else return "superseded";
        }
        out = out ?? { stop: "error" };
      }
    }
    if (out.stop) return out.stop;
    await sleep(out.wait ?? timing.pollMs);
    if (deps.maxSteps && i + 1 >= deps.maxSteps) return "max-steps";
  }
}

// save(fn, sha): change the current slice under the lock, only while it is still this worker's (and, given sha, while
// its pushed head is still that commit: a step's findings about an older head are never written over a newer one).
async function save(stateDir, name, token, fn, sha = null, lockWaitMs = undefined) {
  let mine = false;
  let moved = false;
  await update(stateDir, name, (slices) => {
    const s = slices.at(-1);
    if (!s || !s.worker || s.worker.token !== token) return;
    mine = true;
    if (sha && s.pushedSha !== sha) {
      moved = true;
      return;
    }
    fn(s);
  }, lockWaitMs === undefined ? undefined : { waitMs: lockWaitMs });
  if (!mine) throw new Superseded("superseded");
  if (moved) throw new HeadMoved("the head moved");
  return mine;
}

async function step(name, cur, deps) {
  const { gh, send, me, stateDir, token, timing, now } = deps;
  const set = (fn) => save(stateDir, name, token, fn, cur.pushedSha, deps.lockWaitMs);
  // The ids of every review the harness posted, for any head: saved without the head guard, the moment they are
  // known, so a review of an older head is never read as someone else's later.
  const keepOwn = async (ids) => {
    const add = (ids ?? []).filter((id) => Number.isSafeInteger(id));
    if (!add.length) return;
    await save(stateDir, name, token, (s) => {
      s.reviewIds = [...new Set([...s.reviewIds, ...add])].slice(-500);
    }, null, deps.lockWaitMs);
    cur.reviewIds = [...new Set([...(cur.reviewIds ?? []), ...add])];
  };
  // A slice over the size limits, as GitHub lists it: back to the session (split it), never merged or asked about.
  const tooLarge = async (why) => {
    await set((s) => {
      s.state = "changes-needed";
      s.lastError = one(why, 300);
    });
    return { stop: "changes-needed" };
  };
  const repo = cur.repo;
  const base = cur.base;
  const H = cur.pushedSha;
  if (!SHA.test(H || "")) return { stop: "nothing-pushed" };
  const meta = { repo, base, branch: cur.branch, me };
  // A question asked about this head and not answered yet: only its answer is read; nothing is run again meanwhile.
  if (cur.state === "needs-director" && cur.question && !cur.question.answered && cur.question.sha === H && QUESTION_OPTIONS[cur.question.reason]) {
    const q = cur.question;
    return director(name, cur, deps, q.reason, { key: q.key, action: q.action, tier: q.tier, detail: "", ack: q.ack ?? [], pr: cur.pr ? { number: cur.pr.number, html_url: cur.pr.url } : null });
  }

  // 1. The pull request: the recorded one, else the open one of this branch, else a new one.
  let pr = null;
  if (cur.pr) pr = await need(gh, `repos/${repo}/pulls/${cur.pr.number}`, "the pull request");
  else {
    const owner = repo.split("/")[0];
    const list = await need(gh, `repos/${repo}/pulls?head=${enc(`${owner}:${cur.branch}`)}&state=all&per_page=20`, "the pull requests of the slice's branch");
    const listed = (Array.isArray(list) ? list : []).filter((p) => p && p.head && p.head.ref === cur.branch).sort((a, b) => b.number - a.number);
    const open = listed.find((p) => p.state === "open") ?? listed.find((p) => p.merged_at) ?? listed[0];
    if (open) pr = await need(gh, `repos/${repo}/pulls/${open.number}`, "the pull request");
    else {
      const made = await send("POST", `repos/${repo}/pulls`, { title: prTitle(name, cur.n, cur.slug), head: cur.branch, base, body: prBody({ name, n: cur.n, slug: cur.slug, summary: cur.summary ?? "" }), maintainer_can_modify: false, draft: false });
      if (!made.ok || !made.data || !Number.isSafeInteger(made.data.number)) refuse(`could not open the pull request (${made.status ? `HTTP ${made.status}` : made.kind}): ${one(made.message, 160)}`);
      pr = await need(gh, `repos/${repo}/pulls/${made.data.number}`, "the new pull request");
    }
    const number = pr.number;
    await set((s) => {
      s.pr = { number, url: one(pr.html_url, 200) };
      s.state = "open";
    });
  }
  const why = prProblem(pr, meta);
  if (why) return director(name, cur, deps, "refused", { detail: `the pull request #${pr && pr.number} is not the harness's own: ${why}`, pr });
  const link = one(pr.html_url, 200);
  if (pr.merged_at) {
    // Merged (by the harness before a crash, or by a person): recorded once; its branch is deleted only when the
    // merged head is the commit the harness pushed.
    await set((s) => {
      s.state = "merged";
      s.mergedSha = pr.head.sha;
      s.mergedAt = one(pr.merged_at, 40);
      s.mergeCommit = SHA.test(pr.merge_commit_sha || "") ? pr.merge_commit_sha : null;
    });
    if (pr.head.sha === H) await dropMergedBranch(name, cur, deps, H, set);
    return { stop: "merged" };
  }
  if (pr.state !== "open") {
    await set((s) => {
      s.state = "closed";
    });
    await deps.notify({ project: name, text: `${name}: the pull request of slice ${sliceNumber(cur.n)} (#${pr.number}) was closed without a merge. The harness leaves it; reopen it on GitHub to continue.`, link });
    return { stop: "closed" };
  }
  if (pr.draft === true) return director(name, cur, deps, "refused", { detail: `#${pr.number} was made a draft`, pr });
  if (pr.head.sha !== H) {
    // Right after a ship the branch may be ahead of what this worker read; a head that stays foreign is someone else's.
    if (cur.foreignHead === pr.head.sha) return director(name, cur, deps, "refused", { detail: `the branch moved to ${short(pr.head.sha)}, a commit the harness did not push`, pr });
    await set((s) => {
      s.foreignHead = pr.head.sha;
    });
    return { wait: timing.pollMs };
  }

  // 2. The checks on H.
  const rules = await need(gh, `repos/${repo}/rules/branches/${enc(base)}?per_page=100`, "the default branch rules");
  if (!Array.isArray(rules) || rules.length >= 100) refuse("the default branch rules could not be read completely");
  const cs = await checksState(gh, repo, H, requiredOf(rules));
  if (cs.state === "blocked") return director(name, cur, deps, "refused", { detail: cs.reason, pr });
  if (cs.state === "red") {
    await set((s) => {
      s.state = "ci-failed";
      s.checks = { sha: H, state: "red", failed: (cs.failed ?? []).slice(0, 20).map((f) => one(f, 80)), since: s.checks && s.checks.sha === H ? s.checks.since : now() };
    });
    return { stop: "ci-failed" };
  }
  if (cs.state === "pending") {
    const since = cur.checks && cur.checks.sha === H && Number.isSafeInteger(cur.checks.since) ? cur.checks.since : now();
    if (now() - since > timing.ciTimeoutMs) {
      await set((s) => {
        s.state = "stalled";
        s.lastError = `the checks on ${short(H)} did not finish within ${Math.round(timing.ciTimeoutMs / 60_000)} minutes (${one(cs.reason, 200)})`;
      });
      await deps.notify({ project: name, text: `${name}: the checks of slice ${sliceNumber(cur.n)} (#${pr.number}) did not finish within an hour. Ship again to keep waiting.`, link });
      return { stop: "stalled" };
    }
    await set((s) => {
      s.state = "open";
      s.checks = { sha: H, state: "pending", failed: [], since };
    });
    return { wait: timing.pollMs };
  }
  await set((s) => {
    s.checks = { sha: H, state: "green", failed: [], since: s.checks && s.checks.sha === H ? s.checks.since : now() };
  });

  // 3. The harness's reviews of H, each once per head.
  for (const kind of REVIEW_KINDS) {
    if (cur.reviews[kind] && cur.reviews[kind].sha === H) continue;
    // The marker every review the harness posts carries (hidden, fixed format): the kind, the head and the slice's
    // nonce, which is stored before anything is posted. A review already on the pull request with exactly this
    // marker, from this machine's gh account, is one the harness posted before a crash kept its id from the state:
    // its id is adopted and its findings are read back from its body; the reviewer is not run again, so nothing is
    // posted twice, its threads stay the harness's own, and what was posted is what counts. Without the nonce (kept
    // in the 0600 state only until it is posted) no one can make one.
    let nonce = cur.reviewNonce;
    await set((s) => {
      s.state = "reviewing";
      if (!s.reviewNonce) s.reviewNonce = randomBytes(16).toString("hex");
      nonce = s.reviewNonce;
    });
    cur.reviewNonce = nonce;
    const marker = `studio-review:${kind}:${H}:${nonce}`;
    const marked = async () => (await listReviews(gh, repo, pr.number)).filter((r) => r && Number.isSafeInteger(r.id) && r.user && r.user.login === me && typeof r.body === "string" && r.body.includes(`<!-- ${marker} -->`));
    const posted = await marked();
    // An adopted review is never run again: what it found is read back from the review itself (postedResult).
    let res = posted.length ? postedResult(posted) : await deps.runReview({ name, repo, checkout: cur.checkout, pr: pr.number, sha: H, kind, marker });
    // A post whose outcome is not known may have landed: GitHub is asked by the marker before anything is decided.
    if (!res.ok && res.uncertain) {
      const landed = await marked();
      if (res.secret) res = { ...res, postedIds: [...(res.postedIds ?? []), ...landed.map((r) => r.id)] };
      else if (landed.length) res = postedResult(landed);
    }
    await keepOwn(res.ok ? res.reviewIds : res.postedIds);
    if (!res.ok && res.secret) return director(name, cur, deps, "secret", { detail: `the ${kind === "security" ? "security review" : "Code Reviewer"}'s output looked like it held a credential, so nothing of it was posted or kept; the slice may hold one, or the reviewer read one`, pr });
    if (!res.ok) {
      // A review it did post (fixed text) is still the harness's own; the next run uses a new marker, so it is
      // never adopted as this head's result. When the post's outcome is not known, the marker stays: the next run
      // looks for it on GitHub again before posting.
      await set((s) => {
        s.state = "error";
        s.lastError = one(res.error, 300);
        if (!res.uncertain) s.reviewNonce = null;
      });
      return { stop: "review-failed" };
    }
    await set((s) => {
      s.reviews[kind] = { sha: H, at: new Date(now()).toISOString(), ...res.counts, findings: res.findings, reviewIds: res.reviewIds };
      s.reviewIds = [...new Set([...s.reviewIds, ...res.reviewIds])].slice(-500);
    });
    cur.reviews[kind] = { sha: H, ...res.counts, findings: res.findings };
  }
  const serious = REVIEW_KINDS.reduce((n, k) => n + cur.reviews[k].high + cur.reviews[k].medium, 0);
  if (serious > 0) {
    const round = cur.roundSha === H ? cur.round : cur.round + 1;
    await set((s) => {
      s.round = round;
      s.roundSha = H;
    });
    if (round >= cur.roundLimit) return director(name, { ...cur, round }, deps, "rounds", { detail: `${serious} high or medium finding(s) are still open after ${round} review rounds`, pr });
    await set((s) => {
      s.state = "changes-needed";
    });
    return { stop: "changes-needed" };
  }

  // 4. What the API says changed: the same path rules, and what needs the Director.
  const af = await apiFiles(gh, repo, pr, name);
  if (af.size) return tooLarge(af.size);
  if (af.refused.length) return director(name, cur, deps, "refused", { detail: `GitHub lists changes outside the slice's paths: ${af.refused.slice(0, 3).map((r) => `${r.path} ${r.why}`).join("; ")}`, pr });
  const triggers = await triggersOf(deps, cur, pr, name, af.files);
  if (triggers.length) {
    const key = `director:${H}:${triggers.map((t) => `${t.trigger}=${t.paths.join(",")}`).join(";")}`;
    if (!(cur.approved && cur.approved.key === key)) {
      const action = triggers.some((t) => t.trigger === "migration") ? "migration" : triggers.some((t) => t.trigger === "deploy") ? "deploy" : "question";
      const what = triggers.map((t) => (t.trigger === "migration" ? `a database migration or schema (${t.paths.slice(0, 3).join(", ")})` : t.trigger === "deploy" ? `deploy configuration (${t.paths.slice(0, 3).join(", ")})` : `dependency changes (${t.paths.slice(0, 5).join(", ")})`)).join("; ");
      return director(name, cur, deps, "director", { key, action, tier: "dashboard", detail: `it adds ${what}`, pr });
    }
  }

  // 5. Threads and reviews: only the harness's own may be open, and only they are resolved by it.
  const r2 = readSlices(stateDir, name);
  if (!r2.ok) refuse(`the slice state cannot be read (${r2.problem})`);
  const now2 = r2.slices.at(-1);
  const ours = new Set(now2 ? now2.reviewIds : cur.reviewIds);
  const threads = await reviewThreads(send, repo, pr.number);
  const reviews = await listReviews(gh, repo, pr.number);
  const changes = await changesRequested(gh, repo, pr.number);
  // A thread is the harness's own only when every comment in it belongs to a review the harness recorded posting:
  // a reply from anyone else (even from the same gh account) makes it someone else's.
  const own = (t) => Array.isArray(t.reviewIds) && t.reviewIds.length > 0 && t.reviewIds.every((id) => id !== null && ours.has(id));
  const foreignThreads = threads.filter((t) => !t.resolved && !own(t));
  const foreignReviews = reviews.filter((r) => r && Number.isSafeInteger(r.id) && !ours.has(r.id) && !(cur.ackForeign ?? []).includes(r.id));
  if (foreignThreads.length || foreignReviews.length || changes.length) {
    // One question at a time per head for what someone else did on it, however many comments come while it is open.
    // The Director's retry acknowledges exactly the reviews that question named (director() records them); a review
    // that came later is new activity, and asks again. An open thread or change request of someone else is theirs
    // to resolve or dismiss on GitHub: the harness never does, and it holds without asking again.
    const ids = foreignReviews.map((r) => r.id);
    const prev = cur.question && cur.question.reason === "foreign" && cur.question.sha === H ? cur.question : null;
    if (prev && prev.answered === QUESTION_OPTIONS.foreign[0]) {
      if (!ids.length) {
        await set((s) => {
          s.state = "needs-director";
          s.lastError = `${foreignThreads.length ? `${foreignThreads.length} review thread(s)` : "a change request"} from someone else still open on #${pr.number}; resolve or dismiss it on GitHub (the harness never does), then ship again`;
        });
        return { stop: "held" };
      }
    }
    const key = prev && prev.answered === QUESTION_OPTIONS.foreign[0] ? `foreign:${H}:after:${prev.ref}` : prev ? prev.key : `foreign:${H}`;
    const parts = [foreignThreads.length ? `${foreignThreads.length} open review thread(s) from someone else` : "", foreignReviews.length ? `${foreignReviews.length} review(s) from someone else` : "", changes.length ? `changes requested by ${changes.join(", ")}` : ""].filter(Boolean);
    return director(name, cur, deps, "foreign", { key, ack: ids, detail: parts.join("; "), pr });
  }

  // 6. Low findings on H are accepted: listed in the pull request's body, then their threads resolved.
  const lows = REVIEW_KINDS.flatMap((k) => cur.reviews[k].findings.filter((f) => f.severity === "low").map((f) => ({ kind: k, title: f.title, path: f.path, line: f.line })));
  if (lows.length && cur.acceptedSha !== H) {
    const body = prBody({ name, n: cur.n, slug: cur.slug, summary: cur.summary ?? "", accepted: lows });
    const p = await send("PATCH", `repos/${repo}/pulls/${pr.number}`, { body });
    if (!p.ok) refuse(`could not record the accepted low findings in the pull request (${p.status ? `HTTP ${p.status}` : p.kind})`);
    await set((s) => {
      s.acceptedLows = lows.slice(0, LIMITS.acceptedLows);
      s.acceptedSha = H;
    });
  }
  for (const t of threads.filter((x) => !x.resolved && own(x))) {
    if (!t.id || !(await resolveThread(send, t.id))) refuse("could not resolve one of the harness's own review threads");
  }

  // 7. The merge, re-validated from the API first.
  const fresh = await need(gh, `repos/${repo}/pulls/${pr.number}`, "the pull request");
  const again = prProblem(fresh, meta);
  if (again || fresh.state !== "open" || fresh.draft === true) return director(name, cur, deps, "refused", { detail: `just before the merge: ${again ?? "the pull request is no longer open"}`, pr });
  if (fresh.head.sha !== H) return { wait: timing.pollMs };
  const af2 = await apiFiles(gh, repo, fresh, name);
  if (af2.size) return tooLarge(af2.size);
  if (af2.refused.length) return director(name, cur, deps, "refused", { detail: "just before the merge, GitHub lists changes outside the slice's paths", pr });
  // What needs the Director, from the files as GitHub lists them now: the same approval must still cover them.
  const tr2 = await triggersOf(deps, cur, fresh, name, af2.files);
  const key2 = tr2.length ? `director:${H}:${tr2.map((t) => `${t.trigger}=${t.paths.join(",")}`).join(";")}` : null;
  // The branch rules as they are now (a required check or approving review could have been added since step 2).
  const rules2 = await need(gh, `repos/${repo}/rules/branches/${enc(base)}?per_page=100`, "the default branch rules");
  if (!Array.isArray(rules2) || rules2.length >= 100) refuse("the default branch rules could not be read completely");
  const cs2 = await checksState(gh, repo, H, requiredOf(rules2));
  if (cs2.state !== "green") return { wait: timing.pollMs };
  const t2 = await reviewThreads(send, repo, pr.number);
  if (t2.some((t) => !t.resolved)) return { wait: timing.pollMs };
  if ((await changesRequested(gh, repo, pr.number)).length) return { wait: timing.pollMs };
  const r3 = readSlices(stateDir, name);
  if (!r3.ok) refuse(`the slice state cannot be read (${r3.problem})`);
  const latest = r3.slices.at(-1);
  // Reviews too: one that came after step 5 (a body-only review has no thread) goes back to step 5, which asks the
  // Director about it.
  const ours2 = new Set(latest ? latest.reviewIds : []);
  const acked2 = new Set(latest ? latest.ackForeign ?? [] : []);
  if ((await listReviews(gh, repo, pr.number)).some((r) => !(r && Number.isSafeInteger(r.id) && (ours2.has(r.id) || acked2.has(r.id))))) return { wait: timing.pollMs };
  if (!latest || latest.pushedSha !== H || REVIEW_KINDS.some((k) => !latest.reviews[k] || latest.reviews[k].sha !== H || latest.reviews[k].high + latest.reviews[k].medium > 0)) return { wait: timing.pollMs };
  if (key2 && !(latest.approved && latest.approved.key === key2)) return { wait: timing.pollMs };
  if (REVIEW_KINDS.some((k) => latest.reviews[k].low > 0) && latest.acceptedSha !== H) return { wait: timing.pollMs };
  const rr = reviewRule(rules2);
  if (rr.approvals > 0 || rr.codeOwners) return director(name, cur, deps, "refused", { detail: rr.approvals > 0 ? `the default branch requires ${rr.approvals} approving review(s) from a person` : "the default branch requires a code owner's review", pr });
  await set((s) => {
    s.state = "merging";
  });
  const m = await send("PUT", `repos/${repo}/pulls/${pr.number}/merge`, { sha: H, merge_method: "squash", commit_title: `${prTitle(name, cur.n, cur.slug)} (#${pr.number})`, commit_message: mergeMessage({ name, n: cur.n, slug: cur.slug }) });
  if (!m.ok) {
    if (m.status === 409) return { wait: timing.pollMs };
    return director(name, cur, deps, "refused", { detail: `GitHub refused the merge (${m.status ? `HTTP ${m.status}` : m.kind}): ${one(m.message, 160)}`, pr });
  }
  await set((s) => {
    s.state = "merged";
    s.mergedSha = H;
    s.mergedAt = new Date(now()).toISOString();
    s.mergeCommit = m.data && SHA.test(m.data.sha || "") ? m.data.sha : null;
  });
  await dropMergedBranch(name, cur, deps, H, set);
  await deps.notify({ project: name, text: `${name}: slice ${sliceNumber(cur.n)} merged (#${pr.number}) after its checks and the harness's reviews passed.`, link });
  return { stop: "merged" };
}

/**
 * director(name, cur, deps, reason, { key, action, detail, ack, pr }): the slice needs the Director. One question per
 * reason and head (studio ask with the honest action, the PR as its link) and a notice; then the answer decides:
 *   the approving option (merge, another round, retry) resumes, and only that exact word does;
 *   hold leaves the pull request open; changes (with the Director's note) goes back to the session;
 *   no answer yet: the worker waits up to an hour, then stops (ship again resumes it).
 */
async function director(name, cur, deps, reason, { key: given, action = "question", tier, detail, ack = [], pr }) {
  const { stateDir, token, timing, now } = deps;
  const set = (fn) => save(stateDir, name, token, fn, cur.pushedSha, deps.lockWaitMs);
  const H = cur.pushedSha;
  const key = given ?? `${reason}:${H}`;
  const options = QUESTION_OPTIONS[reason];
  const link = pr && typeof pr.html_url === "string" ? one(pr.html_url, 200) : undefined;
  const q0 = cur.question && cur.question.key === key ? cur.question : null;
  // One question per reason and head: once answered, the same reason on the same head never asks again. The approving
  // answers have taken effect already (an approval, the acknowledged reviews, more rounds); what is left is a hold,
  // or a merge that is still refused, which a new commit or the Director's own fix on GitHub must change.
  if (q0 && q0.answered) {
    if (q0.answered === "changes") return { stop: "changes-needed" };
    await set((s) => {
      s.state = "needs-director";
      s.lastError = `${q0.ref} was answered "${one(q0.answered, 40)}" for this commit and ${one(detail, 200) || "it still holds"}; nothing more is asked about this commit`;
    });
    return { stop: "held" };
  }
  if (!q0) {
    const what = { director: "needs your decision before the merge", rounds: "still has review findings", foreign: "has review activity from someone other than the harness", refused: "cannot be merged by the harness", secret: "stopped before anything of its review was posted" }[reason];
    const tail = { director: "merge: the harness merges it once every check and review passes; hold: it stays open", rounds: "another round: the Product Lead gets three more rounds; hold: it stays open", foreign: "retry: you have resolved or dismissed it on GitHub, check again; hold: it stays open", refused: "retry: you have fixed it, try again; hold: it stays open", secret: "retry: review this commit again; hold: it stays open (rotate the credential if it is real)" }[reason];
    const summary = one(`${name}: slice ${sliceNumber(cur.n)}${pr ? ` (#${pr.number})` : ""} at ${H.slice(0, 12)} ${what}: ${detail}. ${tail}.`, 480);
    const askTier = tier ?? (DASHBOARD_REASONS.includes(reason) ? "dashboard" : undefined);
    // The intent is recorded before asking, with a request key the question store keeps: after a crash between
    // asking and recording the ref, the question is found by that key (lib/director.js findByRequestKey), never
    // asked twice.
    let secret = cur.askSecret;
    if (!secret) {
      await set((s) => {
        if (!s.askSecret) s.askSecret = newAskSecret();
        secret = s.askSecret;
      });
      cur.askSecret = secret;
    }
    const requestKey = requestKeyOf(secret, name, cur.n, key);
    const ref = await askOnce({
      stateDir,
      name,
      requestKey,
      intended: Boolean(cur.asking && cur.asking.requestKey === requestKey),
      intend: () => set((s) => {
        s.asking = { key, requestKey, reason, sha: H, at: new Date(now()).toISOString() };
      }),
      ask: deps.ask,
      findRequest: deps.findRequest,
      question: { project: name, action, summary, options: [...options], link, ...(askTier ? { tier: askTier } : {}), ...(reason === "secret" ? { kind: "blocker" } : {}) },
    });
    if (!ref) {
      // Never proceeds: the store refused (a different question under the key) or could not be written.
      await set((s) => {
        s.state = "needs-director";
        s.lastError = "the question to the Director could not be asked (the question store refused it); the slice waits; ship again to retry";
      });
      await deps.notify({ project: name, text: `${name}: slice ${sliceNumber(cur.n)} needs you, but its question could not be asked (the question store refused it). It waits; nothing is merged.`, link });
      return { stop: "ask-failed" };
    }
    await set((s) => {
      s.state = "needs-director";
      s.question = { key, ref, reason, action, ...(askTier ? { tier: askTier } : {}), sha: H, askedAt: new Date(now()).toISOString(), ack, requestKey, sum: digest(summary) };
      s.asking = null;
      s.lastError = null;
    });
    await deps.notify({ project: name, text: `${name}: slice ${sliceNumber(cur.n)} needs you (${ref}): ${one(detail, 300)}`, link });
    return { wait: timing.pollMs };
  }
  let q = null;
  try {
    q = (deps.readQuestion ?? ((ref) => findQuestion(stateDir, ref)))(q0.ref);
  } catch {
    q = null;
  }
  // Never a ref alone: the stored question must be the one the harness asked, before any answer counts.
  const why = q && (q.status === "answered" || q.status === "open") ? askedProblem(q, { project: name, action: q0.action, options: [...options], requestKey: q0.requestKey, head: H.slice(0, 12), sum: q0.sum, dashboard: q0.tier === "dashboard" }) : null;
  if (why) {
    await set((s) => {
      s.state = "needs-director";
      s.lastError = `${q0.ref} is not the question the harness asked (${why}); its answer does not count, and nothing is merged`;
    });
    await deps.notify({ project: name, text: `${name}: slice ${sliceNumber(cur.n)}: ${q0.ref} is not the question the harness asked (${why}); its answer does not count. The slice waits.`, link });
    return { stop: "question-mismatch" };
  }
  if (q && q.status === "answered" && q.answer) {
    const a = q.answer.answer;
    const note = typeof q.answer.note === "string" ? q.answer.note : null;
    if (a === options[0]) {
      await set((s) => {
        s.question = { ...q0, answered: a };
        s.lastError = null;
        if (reason === "director") s.approved = { key, ref: q0.ref, sha: H };
        if (reason === "foreign") s.ackForeign = [...new Set([...(s.ackForeign ?? []), ...(q0.ack ?? [])])].slice(-500);
        // retry on a held review: the reviews of this head run again.
        // A new nonce too: the held warning review (recorded as the harness's own) is never adopted as a result.
        if (reason === "secret") {
          s.reviews = {};
          s.reviewNonce = null;
        }
        if (reason === "rounds") {
          s.roundLimit = s.round + LIMITS.rounds;
          s.state = "changes-needed";
        } else s.state = "reviewing";
      });
      return reason === "rounds" ? { stop: "changes-needed" } : { wait: 0 };
    }
    if (a === "changes" && note) {
      await set((s) => {
        s.question = { ...q0, answered: a };
        s.directorNote = { ref: q0.ref, note: note.slice(0, 1000) };
        s.state = "changes-needed";
      });
      return { stop: "changes-needed" };
    }
    await set((s) => {
      s.question = { ...q0, answered: one(a, 40) };
      s.state = "needs-director";
      s.lastError = `the Director answered ${q0.ref} "${one(a, 40)}": the pull request stays open`;
    });
    return { stop: "held" };
  }
  if (q && q.status === "withdrawn") {
    await set((s) => {
      s.state = "needs-director";
      s.lastError = `the Director withdrew ${q0.ref}; ship again to ask again`;
      s.question = null;
    });
    return { stop: "withdrawn" };
  }
  const askedAt = Date.parse(q0.askedAt);
  if (Number.isFinite(askedAt) && now() - askedAt > timing.answerWaitMs) return { stop: "waiting-for-director" };
  return { wait: timing.pollMs };
}

// ---------- the detached process ----------

/** workerDeps(env, token): the real clients (the machine's gh login, the review runner, studio ask and notify). */
export async function workerDeps(env) {
  const gh = makeGh();
  const send = makeSend({ env: ghEnv(env) });
  const u = await gh("user");
  const me = u.ok && u.data && typeof u.data.login === "string" ? u.data.login : "";
  return { stateDir: env.STUDIO_STATE_DIR, gh, send, me, runReview: makeRunReview(env), ask: makeAsk(env), notify: makeNotify(env) };
}

// node lib/product-pr-worker.js <name> <token>: started detached by studio product pr ship, with an allowlisted environment.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [name, token] = process.argv.slice(2);
  if (!NAME_RE.test(name ?? "") || !/^[0-9a-f]{32}$/.test(token ?? "") || typeof process.env.STUDIO_STATE_DIR !== "string") {
    process.stderr.write("usage: node lib/product-pr-worker.js <name> <token>\n");
    process.exit(2);
  }
  productPrDir(process.env.STUDIO_STATE_DIR, name);
  workerDeps(process.env)
    .then(async (deps) => {
      if (deps.me) return runWorker(name, token, deps);
      await save(deps.stateDir, name, token, (s) => {
        s.state = "error";
        s.lastError = "gh is not signed in on this machine (gh auth login); ship again afterwards";
        s.worker = null;
      }).catch(() => {});
      return "gh is not signed in";
    })
    .then((why) => process.stdout.write(`worker stopped: ${why}\n`))
    .catch((e) => {
      process.stderr.write(`worker failed: ${one(e && e.message, 300)}\n`);
      process.exitCode = 1;
    });
}

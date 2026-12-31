// Shared pull request plumbing for the harness's own merges (lib/repo-fix.js for `studio repo fix`, lib/product-pr-worker.js
// for `studio product pr`): reading checks, reviews and threads from the GitHub API through the machine's gh login,
// and the one way a JSON body is sent. Node built-ins only. Nothing here decides whether a pull request may merge;
// each caller keeps its own rules.
//
// A client is two functions: gh(path) -> { ok, status, kind, data, message } for a GET (lib/repos.js makeGh) and
// send(method, path, body) for everything else (makeSend below). Tests pass fakes of both.
import { spawn } from "node:child_process";
import { clean } from "./text.js";
import { childEnv } from "./child-env.js";

const SHA = /^[0-9a-f]{40}$/;

// ApiRefusal: an answer that cannot be judged or a rule that does not hold. Callers turn its message into their
// own reason; any other error is unexpected.
export class ApiRefusal extends Error {}
const refuse = (msg) => {
  throw new ApiRefusal(msg);
};

/** need(gh, path, what): the answer's data, or an ApiRefusal that names what could not be read. */
export async function need(gh, path, what) {
  const r = await gh(path);
  if (!r || !r.ok || r.data === null || typeof r.data !== "object") refuse(`could not read ${what} (${r && r.status ? `HTTP ${r.status}` : (r && r.kind) || "no answer"})`);
  return r.data;
}

/** requiredOf(rules): the required status checks of a branch's rules (rules/branches/<branch>). */
export function requiredOf(rules) {
  return (Array.isArray(rules) ? rules : [])
    .filter((r) => r && r.type === "required_status_checks" && r.parameters && Array.isArray(r.parameters.required_status_checks))
    .flatMap((r) => r.parameters.required_status_checks)
    .filter((q) => q && typeof q.context === "string")
    .map((q) => ({ context: q.context, integration_id: Number.isInteger(q.integration_id) ? q.integration_id : null }));
}

/** reviewRule(rules): what the branch's pull request rule asks of reviews. */
export function reviewRule(rules) {
  const pr = (Array.isArray(rules) ? rules : []).filter((r) => r && r.type === "pull_request" && r.parameters);
  return {
    approvals: Math.max(0, ...pr.map((r) => Number(r.parameters.required_approving_review_count) || 0)),
    codeOwners: pr.some((r) => r.parameters.require_code_owner_review === true),
  };
}

// checksState(sha): green only when every required check is there and succeeded and no check failed.
export async function checksState(gh, repo, sha, required) {
  if (!required.length) return { state: "blocked", reason: "the default branch requires no status checks" };
  const cr = await need(gh, `repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100`, "the check runs");
  const allRuns = Array.isArray(cr.check_runs) ? cr.check_runs : [];
  if (cr.total_count !== allRuns.length) return { state: "pending", reason: "more check runs than one page" };
  const st = await need(gh, `repos/${repo}/commits/${sha}/status`, "the commit statuses");
  // Only the latest status of each context counts (an older failure that was re-run is not a failure).
  const latest = new Map();
  for (const x of Array.isArray(st.statuses) ? st.statuses : []) {
    if (!x || typeof x.context !== "string") continue;
    const prev = latest.get(x.context);
    const newer = !prev || String(x.updated_at || "") > String(prev.updated_at || "") || (String(x.updated_at || "") === String(prev.updated_at || "") && Number(x.id || 0) > Number(prev.id || 0));
    if (newer) latest.set(x.context, x);
  }
  const statuses = [...latest.values()];
  const OK = new Set(["success", "neutral", "skipped"]);
  // Only the latest run of each check counts, grouped by name + app + check suite (a re-run stays in its
  // suite, so a green job in one workflow never hides a failed job of the same name in another): a failed run
  // re-run green is green, a green run re-run red is red. A run not yet finished (or without a start time)
  // is the newest of its group, so the pull request waits for it.
  const unfinished = (r) => r.status !== "completed" || !r.started_at;
  const later = (a, b) => {
    if (unfinished(a) !== unfinished(b)) return unfinished(a);
    const at = String(a.started_at || "");
    const bt = String(b.started_at || "");
    return at > bt || (at === bt && Number(a.id || 0) > Number(b.id || 0));
  };
  const latestRun = new Map();
  for (const r of allRuns) {
    if (!r || typeof r.name !== "string") continue;
    const suite = r.check_suite && r.check_suite.id != null ? r.check_suite.id : "";
    const key = `${r.name}\u0000${r.app && r.app.id != null ? r.app.id : ""}\u0000${suite}`;
    const prev = latestRun.get(key);
    if (!prev || later(r, prev)) latestRun.set(key, r);
  }
  const runs = [...latestRun.values()];
  const failed = runs.filter((r) => r && r.status === "completed" && !OK.has(r.conclusion)).map((r) => clean(r.name, 80));
  failed.push(...statuses.filter((s) => s && (s.state === "failure" || s.state === "error")).map((s) => clean(s.context, 80)));
  if (failed.length) return { state: "red", reason: `failed: ${[...new Set(failed)].join(", ")}`, failed: [...new Set(failed)] };
  const missing = [];
  for (const q of required) {
    const mine = runs.filter((r) => r && r.name === q.context && (q.integration_id == null || (r.app && r.app.id === q.integration_id)));
    const stat = q.integration_id == null ? statuses.filter((s) => s && s.context === q.context) : [];
    const done = mine.some((r) => r.status === "completed" && OK.has(r.conclusion)) || stat.some((s) => s.state === "success");
    if (!done || mine.some(unfinished)) missing.push(q.context);
  }
  if (missing.length) return { state: "pending", reason: `waiting for: ${missing.join(", ")}` };
  return { state: "green" };
}

const THREADS = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { totalCount nodes { isResolved } } } } }";
/** unresolvedThreads(send, repo, number): how many review threads are open. A full page cannot be judged: refused. */
export async function unresolvedThreads(send, repo, number) {
  const [owner, name] = repo.split("/");
  const r = await send("POST", "graphql", { query: THREADS, variables: { owner, name, number } });
  const t = r.ok && r.data && r.data.data && r.data.data.repository && r.data.data.repository.pullRequest && r.data.data.repository.pullRequest.reviewThreads;
  if (!t || !Array.isArray(t.nodes) || t.totalCount !== t.nodes.length) refuse("the review threads could not be read");
  return t.nodes.filter((n) => !n || n.isResolved !== true).length;
}

const THREAD_DETAIL = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { totalCount nodes { id isResolved comments(first: 100) { totalCount nodes { databaseId author { login } pullRequestReview { databaseId } } } } } } } }";
/**
 * reviewThreads(send, repo, number) -> [{ id, resolved, reviewId, reviewIds, commentIds, author }]: every review
 * thread with the review of EVERY comment in it (reviewIds, in order; null for a comment in no review) and the
 * comments' own ids. reviewId is the first comment's. A thread is someone else's as soon as one of its comments
 * is: callers key on these ids, never on a login. More than one page of threads or of a thread's comments cannot be
 * judged: refused.
 */
export async function reviewThreads(send, repo, number) {
  const [owner, name] = repo.split("/");
  const r = await send("POST", "graphql", { query: THREAD_DETAIL, variables: { owner, name, number } });
  const t = r && r.ok && r.data && r.data.data && r.data.data.repository && r.data.data.repository.pullRequest && r.data.data.repository.pullRequest.reviewThreads;
  if (!t || !Array.isArray(t.nodes) || t.totalCount !== t.nodes.length || t.nodes.length >= 100) refuse("the review threads could not be read completely");
  return t.nodes.map((n) => {
    const c = n && n.comments;
    if (!c || !Array.isArray(c.nodes) || c.totalCount !== c.nodes.length || c.nodes.length >= 100) refuse("the comments of a review thread could not be read completely");
    const reviewIds = c.nodes.map((x) => (x && x.pullRequestReview && Number.isSafeInteger(x.pullRequestReview.databaseId) ? x.pullRequestReview.databaseId : null));
    const commentIds = c.nodes.map((x) => (x && Number.isSafeInteger(x.databaseId) ? x.databaseId : null));
    const first = c.nodes[0] ?? null;
    return { id: n && typeof n.id === "string" ? n.id : null, resolved: Boolean(n && n.isResolved === true), reviewId: reviewIds[0] ?? null, reviewIds, commentIds, author: clean(first && first.author && first.author.login, 40) };
  });
}

const RESOLVE = "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }";
/** resolveThread(send, id) -> true when GitHub says the thread is resolved now. */
export async function resolveThread(send, id) {
  const r = await send("POST", "graphql", { query: RESOLVE, variables: { id } });
  const t = r && r.ok && r.data && r.data.data && r.data.data.resolveReviewThread && r.data.data.resolveReviewThread.thread;
  return Boolean(t && t.isResolved === true);
}

/** listReviews(gh, repo, number) -> the reviews (one page; a full page cannot be judged: refused). */
export async function listReviews(gh, repo, number) {
  const list = await need(gh, `repos/${repo}/pulls/${number}/reviews?per_page=100`, "the reviews");
  if (!Array.isArray(list) || list.length >= 100) refuse("the reviews could not be read completely");
  return list;
}

// changesRequested: reviewers whose latest review asks for changes. A full page cannot be judged: refused.
export async function changesRequested(gh, repo, number) {
  const list = await listReviews(gh, repo, number);
  const last = new Map();
  for (const r of list) {
    const who = r && r.user && (Number.isSafeInteger(r.user.id) ? r.user.id : r.user.login);
    if (who === undefined || who === null) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") last.set(who, { state: r.state, login: clean(r.user.login, 40) });
  }
  const changes = [...last.values()].filter((v) => v.state === "CHANGES_REQUESTED").map((v) => v.login);
  changes.approvals = [...last.values()].filter((v) => v.state === "APPROVED").length;
  return changes;
}

/**
 * regularFiles(gh, repo, sha, paths, modes): every path is a file of one of these tree modes at that commit (by
 * default a plain file, 100644); a symbolic link, a submodule or another mode is refused. Reads the commit's tree,
 * one directory at a time. A deleted path is not looked for: pass only paths that exist at sha.
 */
export async function regularFiles(gh, repo, sha, paths, modes = ["100644"]) {
  if (!paths.length) return;
  const commit = await need(gh, `repos/${repo}/git/commits/${sha}`, "the head commit");
  const trees = new Map();
  const tree = async (t) => {
    if (!trees.has(t)) {
      const d = await need(gh, `repos/${repo}/git/trees/${t}`, "the head tree");
      if (!Array.isArray(d.tree) || d.truncated === true) refuse("the head tree could not be read completely");
      trees.set(t, d.tree);
    }
    return trees.get(t);
  };
  for (const path of paths) {
    let at = commit.tree && commit.tree.sha;
    if (!SHA.test(at || "")) refuse("the head commit has no tree");
    const parts = path.split("/");
    let entry = null;
    for (let i = 0; i < parts.length; i++) {
      entry = (await tree(at)).find((e) => e && e.path === parts[i]) || null;
      if (!entry) refuse(`${path} is not in the head commit`);
      if (i < parts.length - 1) {
        if (entry.type !== "tree") refuse(`${path} is not under a plain folder`);
        at = entry.sha;
      }
    }
    if (entry.type !== "blob" || !modes.includes(entry.mode)) refuse(`${path} is not a plain file (mode ${clean(entry.mode, 10)})`);
  }
}

// decodeFile(data, maxBytes): a contents API answer for a regular file of at most maxBytes, as text. Null when it
// is anything else.
export function decodeFile(data, maxBytes = 1_000_000) {
  if (!data || data.type !== "file" || data.encoding !== "base64" || typeof data.content !== "string") return null;
  if (!Number.isSafeInteger(data.size) || data.size > maxBytes) return null;
  const bytes = Buffer.from(data.content, "base64");
  if (bytes.length !== data.size) return null;
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return text.includes("\0") ? null : text;
}

// The environment gh runs with: only what it needs to find its own login (HOME, the XDG folders, the keychain on
// Linux), never a token variable of the caller (GH_TOKEN, GITHUB_TOKEN), so the machine's gh login is what acts.
/** ghEnv(env): gh's environment (lib/child-env.js "gh"), plus no prompts and no colour. */
export function ghEnv(env = process.env) {
  return { GH_PROMPT_DISABLED: "1", NO_COLOR: "1", ...childEnv("gh", env) };
}

// makeSend: gh api with a method and a JSON body on stdin. -> { ok, status, kind, data, message }.
// env: the variables gh gets (by default this process's, as studio repo fix has always run it).
export function makeSend({ bin = "gh", timeoutMs = 30_000, spawnImpl = spawn, env } = {}) {
  return (method, path, body) =>
    new Promise((done) => {
      const args = ["api", "--method", method, path];
      if (body !== null && body !== undefined) args.push("--input", "-");
      let child;
      try {
        child = spawnImpl(bin, args, { env: env ?? { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, timeout: timeoutMs });
      } catch {
        return done({ ok: false, status: 0, kind: "nogh", data: null, message: "gh could not start" });
      }
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        if (stdout.length < 8_000_000) stdout += d;
      });
      child.stderr.on("data", (d) => {
        if (stderr.length < 20_000) stderr += d;
      });
      child.on("error", () => done({ ok: false, status: 0, kind: "nogh", data: null, message: "gh could not start" }));
      child.on("close", (code) => {
        let data = null;
        try {
          data = stdout.trim() ? JSON.parse(stdout) : null;
        } catch {
          data = null;
        }
        if (code === 0) return done({ ok: true, status: 200, kind: "ok", data, message: "" });
        const m = /HTTP (\d{3})/.exec(stderr);
        done({ ok: false, status: m ? Number(m[1]) : 0, kind: "error", data, message: clean(data && data.message ? data.message : stderr, 160) });
      });
      if (body !== null && body !== undefined) child.stdin.end(JSON.stringify(body));
      else child.stdin.end();
    });
}

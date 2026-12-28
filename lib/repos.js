// studio repo check: is each managed GitHub repository set up the way the harness requires?
// Node built-ins only. GitHub is read through `gh api --method GET <path>` with an argv array
// (never a shell). Nothing here writes to GitHub.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const RANK = { info: 0, pass: 1, manual: 2, warn: 3, fail: 4 };
export const STATUSES = ["pass", "warn", "fail", "manual", "info"];
const BAD_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
const GOOD_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

export const isValidRepo = (name) => typeof name === "string" && name.length <= 140 && REPO_RE.test(name) && !name.includes("..");

// Parse a comma-separated list; returns {repos, invalid}.
export function parseRepoList(text) {
  const repos = [];
  const invalid = [];
  for (const part of String(text ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!isValidRepo(part)) invalid.push(part);
    else if (!repos.includes(part)) repos.push(part);
  }
  return { repos, invalid };
}

export const clean = (s, max = 200) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);

export function loadJson(name, root = ROOT) {
  return JSON.parse(readFileSync(join(root, "config", name), "utf8"));
}

// ---------- gh runner ----------

// makeGh({bin, timeoutMs, runner}): returns async gh(path) -> {ok, status, kind, data, message}.
// kind: ok | notfound | forbidden | ratelimit | noauth | nogh | timeout | error
export function makeGh({ bin = "gh", timeoutMs = 20_000, execute = execFile } = {}) {
  return (path) =>
    new Promise((done) => {
      execute(
        bin,
        ["api", "--method", "GET", path],
        { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
        (err, stdout, stderr) => {
          const out = String(stdout ?? "");
          let data = null;
          try {
            data = out.trim() ? JSON.parse(out) : null;
          } catch {
            data = null;
          }
          if (!err) return done({ ok: true, status: out.trim() ? 200 : 204, kind: "ok", data, message: "" });
          if (err.code === "ENOENT") return done({ ok: false, status: 0, kind: "nogh", data: null, message: "gh is not installed" });
          if (err.killed || err.signal === "SIGTERM") return done({ ok: false, status: 0, kind: "timeout", data: null, message: "GitHub did not answer in time" });
          const text = `${stderr ?? ""} ${data && data.message ? data.message : ""}`;
          const m = /HTTP (\d{3})/.exec(text);
          const status = m ? Number(m[1]) : data && Number(data.status) ? Number(data.status) : 0;
          let kind = "error";
          if (/rate limit/i.test(text) || status === 429) kind = "ratelimit";
          else if (status === 401 || /gh auth login|not logged in|authentication/i.test(text)) kind = "noauth";
          else if (status === 404) kind = "notfound";
          else if (status === 403) kind = "forbidden";
          done({ ok: false, status, kind, data, message: clean(data && data.message ? data.message : stderr, 160) });
        },
      );
    });
}

// Run at most n calls at once.
export function limited(fn, n) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < n && queue.length) {
      const [args, resolveFn] = queue.shift();
      active++;
      fn(...args).then(resolveFn, (e) => resolveFn({ ok: false, status: 0, kind: "error", data: null, message: clean(e && e.message) })).finally(() => {
        active--;
        pump();
      });
    }
  };
  return (...args) => new Promise((r) => { queue.push([args, r]); pump(); });
}

export async function detectHarness(env = process.env, root = ROOT) {
  if (env.STUDIO_HARNESS_REPO && isValidRepo(env.STUDIO_HARNESS_REPO)) return env.STUDIO_HARNESS_REPO;
  return new Promise((done) => {
    execFile("git", ["-C", root, "remote", "get-url", "origin"], { timeout: 5000 }, (err, out) => {
      if (err) return done("");
      const m = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\s*$/.exec(String(out));
      done(m && isValidRepo(`${m[1]}/${m[2]}`) ? `${m[1]}/${m[2]}` : "");
    });
  });
}

// ---------- evaluation ----------

const enc = encodeURIComponent;
export const CHECK_IDS = [
  "gh", "access", "rules-pull-request", "rules-required-checks", "rules-thread-resolution", "rules-no-force-push",
  "rules-no-deletion", "workflows-present", "workflows-pinned", "workflows-current", "workflows-other-unpinned",
  "main-runs", "dependency-graph", "secret-scanning", "push-protection", "dependabot-alerts", "dependabot-updates",
  "open-prs", "coverage",
];

export function summarise(checks) {
  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 };
  let status = "info";
  for (const c of checks) {
    counts[c.status]++;
    if (RANK[c.status] > RANK[status]) status = c.status;
  }
  if (status === "info" && counts.pass > 0) status = "pass";
  return { status, counts };
}

// A reader for one repository. `catalogue` supplies titles, steps and settings paths.
function makeBuilder(repo, catalogue) {
  return (id, status, detail, extra = {}) => {
    const entry = catalogue[id] || {};
    const fix = {
      steps: status === "pass" || status === "info" ? [] : entry.steps || [],
      url: entry.settings !== undefined ? `https://github.com/${repo}${entry.settings}` : "",
    };
    if (extra.command) fix.command = extra.command;
    if (extra.copy && extra.copy.length) fix.copy = extra.copy;
    if (extra.links && extra.links.length) fix.links = extra.links;
    return { id, title: extra.title || entry.title || id, status, detail: clean(detail, 600), fix };
  };
}

// When a read failed, never report pass: say why and what to do.
function unreadable(mk, id, res, what) {
  if (res.kind === "ratelimit") return mk(id, "warn", `GitHub rate limit reached while reading ${what}. Wait a few minutes (limits reset hourly) and run the check again.`);
  if (res.kind === "forbidden") return mk(id, "manual", `This account is not allowed to read ${what}. Check it by hand with the steps below.`);
  if (res.kind === "timeout") return mk(id, "warn", `GitHub did not answer in time while reading ${what}. Run the check again.`);
  return mk(id, "warn", `Could not read ${what} (${res.status ? `HTTP ${res.status}` : res.kind}). Run the check again later.`);
}

function ruleChecks(mk, rulesRes, required, common) {
  if (!rulesRes.ok) {
    return ["rules-pull-request", "rules-required-checks", "rules-thread-resolution", "rules-no-force-push", "rules-no-deletion"].map((id) =>
      unreadable(mk, id, rulesRes, "the branch rules"),
    );
  }
  const rules = Array.isArray(rulesRes.data) ? rulesRes.data : [];
  const out = [];
  const pr = rules.find((r) => r.type === "pull_request");
  if (!common.pullRequestRequired) out.push(mk("rules-pull-request", "info", "Not required by the harness rules."));
  else out.push(pr ? mk("rules-pull-request", "pass", "Changes to the default branch need a pull request.") : mk("rules-pull-request", "fail", "No rule requires a pull request on the default branch."));
  const present = [];
  for (const r of rules) {
    if (r.type !== "required_status_checks") continue;
    for (const c of (r.parameters && r.parameters.required_status_checks) || []) if (c && typeof c.context === "string" && !present.includes(c.context)) present.push(c.context);
  }
  const missing = required.filter((n) => !present.includes(n));
  const extra = present.filter((n) => !required.includes(n));
  if (missing.length) {
    out.push(mk("rules-required-checks", "fail", `Missing required checks: ${missing.join(", ")}.${extra.length ? ` Also required but not in the harness list: ${extra.join(", ")}.` : ""}`, { copy: missing }));
  } else {
    out.push(mk("rules-required-checks", extra.length ? "info" : "pass", `All ${required.length} required checks are in place.${extra.length ? ` Also required, not in the harness list: ${extra.join(", ")}.` : ""}`));
  }
  const threads = pr && pr.parameters && pr.parameters.required_review_thread_resolution === true;
  if (!common.reviewThreadsMustBeResolved) out.push(mk("rules-thread-resolution", "info", "Not required by the harness rules."));
  else if (!pr) out.push(mk("rules-thread-resolution", "fail", "There is no pull request rule, so review threads are not enforced."));
  else out.push(threads ? mk("rules-thread-resolution", "pass", "Review threads must be resolved before merging.") : mk("rules-thread-resolution", "fail", "The pull request rule does not require review threads to be resolved."));
  const nff = rules.some((r) => r.type === "non_fast_forward");
  out.push(nff ? mk("rules-no-force-push", "pass", "Force pushes are blocked.") : mk("rules-no-force-push", common.noForcePush ? "fail" : "info", "Force pushes to the default branch are allowed."));
  const del = rules.some((r) => r.type === "deletion");
  out.push(del ? mk("rules-no-deletion", "pass", "The default branch cannot be deleted.") : mk("rules-no-deletion", common.noBranchDeletion ? "fail" : "info", "The default branch can be deleted."));
  return out;
}

const USES_RE = /^\s*(?:-\s*)?uses:\s*["']?([^\s"'#]+)/;

// scanWorkflow(text, sharedRepo, files): returns {shared: [{file, line, repo, ref}], unpinned: count}
export function scanWorkflow(text, file, sharedFiles, harness) {
  const shared = [];
  let unpinned = 0;
  String(text).split("\n").forEach((line, i) => {
    const m = USES_RE.exec(line);
    if (!m) return;
    const value = m[1];
    if (value.startsWith("./")) return;
    const at = value.lastIndexOf("@");
    const target = at < 0 ? value : value.slice(0, at);
    const ref = at < 0 ? "" : value.slice(at + 1);
    const sm = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/([A-Za-z0-9_.-]+)$/.exec(target);
    if (sm && sharedFiles.includes(sm[2]) && (!harness || sm[1] === harness)) {
      shared.push({ file, line: i + 1, repo: sm[1], workflow: sm[2], ref });
      return;
    }
    const pinned = value.startsWith("docker://") ? /@sha256:[0-9a-f]{64}$/.test(value) : SHA_RE.test(ref);
    if (!pinned) unpinned++;
  });
  return { shared, unpinned };
}

async function readWorkflows(gh, repo, branch) {
  const list = await gh(`repos/${repo}/contents/.github/workflows?ref=${enc(branch)}`);
  if (list.kind === "notfound") return { ok: true, files: [] };
  if (!list.ok) return { ok: false, res: list };
  const entries = (Array.isArray(list.data) ? list.data : [])
    .filter((e) => e && e.type === "file" && /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(e.path || ""))
    .slice(0, 30);
  const files = [];
  for (const res of await Promise.all(entries.map((e) => gh(`repos/${repo}/contents/${e.path}?ref=${enc(branch)}`)))) {
    if (!res.ok) return { ok: false, res };
    const d = res.data || {};
    files.push({ name: String(d.name || d.path || ""), text: d.encoding === "base64" ? Buffer.from(String(d.content || ""), "base64").toString("utf8") : "" });
  }
  return { ok: true, files };
}

async function workflowChecks({ gh, mk, repo, kind, branch, rules, harness }) {
  const wf = await readWorkflows(gh, repo, branch);
  if (!wf.ok) return ["workflows-present", "workflows-other-unpinned"].map((id) => unreadable(mk, id, wf.res, "the workflow files"));
  const out = [];
  const shared = [];
  const others = [];
  for (const f of wf.files) {
    const s = scanWorkflow(f.text, f.name, rules.sharedWorkflowFiles, harness);
    shared.push(...s.shared);
    if (s.unpinned) others.push(`${f.name} (${s.unpinned})`);
  }
  if (kind === "product") {
    const missing = rules.sharedWorkflowFiles.filter((w) => !shared.some((s) => s.workflow === w));
    if (missing.length) out.push(mk("workflows-present", "fail", `No caller workflow on the default branch for: ${missing.join(", ")}.`));
    else out.push(mk("workflows-present", "pass", "Callers for both shared workflows are on the default branch."));
    if (shared.length) {
      const loose = shared.filter((s) => !SHA_RE.test(s.ref));
      if (loose.length) out.push(mk("workflows-pinned", "fail", `Not pinned to a 40-character SHA: ${loose.map((s) => `${s.file} line ${s.line} (@${clean(s.ref, 40) || "none"})`).join(", ")}.`));
      else out.push(mk("workflows-pinned", "pass", `${shared.length} shared workflow reference(s), all pinned to a commit SHA.`));
      const source = harness || shared[0].repo;
      const shas = [...new Set(shared.filter((s) => SHA_RE.test(s.ref)).map((s) => s.ref))];
      const cmp = await Promise.all(shas.map((sha) => gh(`repos/${source}/compare/${sha}...main`)));
      const notes = [];
      let worst = "pass";
      cmp.forEach((r, i) => {
        const short = shas[i].slice(0, 7);
        if (r.ok && r.data && Number.isInteger(r.data.ahead_by)) {
          if (r.data.ahead_by > 0) {
            notes.push(`${short} is ${r.data.ahead_by} commit${r.data.ahead_by === 1 ? "" : "s"} behind main`);
            worst = "warn";
          } else notes.push(`${short} is the current main`);
        } else if (r.kind === "notfound") {
          notes.push(`${short} was not found in ${source}`);
          worst = "fail";
        } else {
          notes.push(`${short} could not be compared (${r.kind})`);
          if (worst === "pass") worst = "warn";
        }
      });
      if (shas.length) {
        const links = shas.map((sha) => ({ label: `Compare ${sha.slice(0, 7)} with main`, url: `https://github.com/${source}/compare/${sha}...main` }));
        out.push(mk("workflows-current", worst, `${notes.join("; ")}.`, { links }));
      }
    }
  }
  if (others.length) out.push(mk("workflows-other-unpinned", "fail", `Actions not pinned to a commit SHA, by file (lines): ${others.join(", ")}.`));
  else out.push(mk("workflows-other-unpinned", "pass", `${wf.files.length} workflow file(s); every action is pinned to a commit SHA.`));
  return out;
}

async function runChecks({ gh, mk, repo, branch, rules }) {
  const res = await gh(`repos/${repo}/actions/runs?branch=${enc(branch)}&status=completed&per_page=30`);
  if (!res.ok) return { checks: [unreadable(mk, "main-runs", res, "the workflow runs"), unreadable(mk, "coverage", res, "the workflow runs")], sha: "" };
  const runs = Array.isArray(res.data && res.data.workflow_runs) ? res.data.workflow_runs : [];
  if (!runs.length) {
    return { checks: [mk("main-runs", "info", "No completed workflow runs on the default branch yet."), mk("coverage", "info", "No completed runs, so no coverage result.")], sha: "" };
  }
  const sha = String(runs[0].head_sha || "");
  const seen = new Map();
  for (const r of runs) if (r.head_sha === sha && !seen.has(r.name)) seen.set(r.name, r);
  const bad = [...seen.values()].filter((r) => BAD_CONCLUSIONS.has(r.conclusion));
  const odd = [...seen.values()].filter((r) => !BAD_CONCLUSIONS.has(r.conclusion) && !GOOD_CONCLUSIONS.has(r.conclusion));
  const summary = [...seen.values()].map((r) => `${clean(r.name, 60)}: ${clean(r.conclusion, 20)}`).join(", ");
  const links = [...bad, ...odd].filter((r) => typeof r.html_url === "string" && r.html_url.startsWith("https://github.com/")).map((r) => ({ label: `Open run: ${clean(r.name, 60)}`, url: r.html_url }));
  const checks = [];
  if (bad.length) checks.push(mk("main-runs", "fail", `Default branch head ${sha.slice(0, 7)}: ${summary}.`, { links }));
  else if (odd.length) checks.push(mk("main-runs", "warn", `Default branch head ${sha.slice(0, 7)}: ${summary}.`, { links }));
  else checks.push(mk("main-runs", "pass", `Default branch head ${sha.slice(0, 7)}: ${summary}.`));
  const cr = await gh(`repos/${repo}/commits/${sha}/check-runs?per_page=100`);
  if (!cr.ok) checks.push(unreadable(mk, "coverage", cr, "the check runs"));
  else {
    const found = (Array.isArray(cr.data && cr.data.check_runs) ? cr.data.check_runs : []).find((c) => rules.coverageCheckNames.includes(c.name));
    if (!found) checks.push(mk("coverage", "info", "No coverage-check run on the default branch head."));
    else if (found.status !== "completed") checks.push(mk("coverage", "info", `${clean(found.name, 60)} is ${clean(found.status, 20)}.`));
    else if (found.conclusion === "success") checks.push(mk("coverage", "pass", `${clean(found.name, 60)} passed on ${sha.slice(0, 7)}.`));
    else checks.push(mk("coverage", "fail", `${clean(found.name, 60)} concluded ${clean(found.conclusion, 20)} on ${sha.slice(0, 7)}.`));
  }
  return { checks, sha };
}

async function prCheck({ gh, mk, repo, required }) {
  const res = await gh(`repos/${repo}/pulls?state=open&per_page=20`);
  if (!res.ok) return unreadable(mk, "open-prs", res, "the open pull requests");
  const prs = Array.isArray(res.data) ? res.data : [];
  if (!prs.length) return mk("open-prs", "pass", "No open pull requests.");
  const problems = [];
  const sample = prs.slice(0, 10);
  const results = await Promise.all(sample.map((p) => gh(`repos/${repo}/commits/${enc(String(p.head && p.head.sha))}/check-runs?per_page=100`)));
  sample.forEach((p, i) => {
    const r = results[i];
    const label = `#${Number(p.number)} ${clean(p.title, 80)}`;
    if (!r.ok) return problems.push(`${label}: checks unreadable`);
    const runs = Array.isArray(r.data && r.data.check_runs) ? r.data.check_runs : [];
    const failing = [];
    const pending = [];
    for (const name of required) {
      const mine = runs.filter((c) => c.name === name);
      if (mine.some((c) => c.status === "completed" && BAD_CONCLUSIONS.has(c.conclusion))) failing.push(name);
      else if (!mine.length || mine.some((c) => c.status !== "completed")) pending.push(name);
    }
    if (failing.length) problems.push(`${label}: failing ${failing.length}`);
    else if (pending.length) problems.push(`${label}: ${pending.length} pending`);
  });
  const total = `${prs.length}${prs.length === 20 ? "+" : ""} open`;
  if (!problems.length) return mk("open-prs", "pass", `${total}; required checks are passing or ran clean on the ${sample.length} newest.`);
  return mk("open-prs", "warn", `${total}. Needing attention: ${problems.join("; ")}.`);
}

export async function checkRepo(repo, { gh, rules, catalogue, harness }) {
  const mk = makeBuilder(repo, catalogue);
  const kind = repo === harness ? "harness" : "product";
  const result = (checks) => ({ repo, kind, ...summarise(checks), checks });
  const info = await gh(`repos/${repo}`);
  if (!info.ok) {
    if (info.kind === "nogh" || info.kind === "noauth") {
      return result([mk("gh", "fail", info.kind === "nogh" ? "The gh command is not installed." : "gh is not signed in to GitHub.", { command: info.kind === "nogh" ? "brew install gh" : "gh auth login" })]);
    }
    if (info.kind === "notfound" || info.kind === "forbidden") {
      return result([mk("access", "fail", `This account cannot read ${repo} (HTTP ${info.status}). The name may be wrong, or the account has no access.`, { command: "gh auth status" })]);
    }
    return result([unreadable(mk, "access", info, "the repository")]);
  }
  const d = info.data || {};
  const branch = typeof d.default_branch === "string" && /^[A-Za-z0-9._\/-]+$/.test(d.default_branch) ? d.default_branch : "";
  const checks = [mk("access", "info", `Reachable. Visibility: ${d.private === true ? "private" : d.visibility || "public"}. Default branch: ${clean(d.default_branch, 60) || "unknown"}.`)];
  if (!branch) {
    checks.push(mk("rules-required-checks", "warn", "The default branch name is unusual, so the branch rules were not read."));
    return result(checks);
  }
  const required = rules.kinds[kind].requiredChecks;
  const sa = d.security_and_analysis && typeof d.security_and_analysis === "object" ? d.security_and_analysis : null;
  const [rulesRes, runsPart, prs, sbom, alerts, fixes] = await Promise.all([
    gh(`repos/${repo}/rules/branches/${enc(branch)}`),
    runChecks({ gh, mk, repo, branch, rules }),
    prCheck({ gh, mk, repo, required }),
    gh(`repos/${repo}/dependency-graph/sbom`),
    gh(`repos/${repo}/vulnerability-alerts`),
    gh(`repos/${repo}/automated-security-fixes`),
  ]);
  const wf = await workflowChecks({ gh, mk, repo, kind, branch, rules, harness });
  checks.push(...ruleChecks(mk, rulesRes, required, rules.common), ...wf, ...runsPart.checks);
  // Dependency graph: the SBOM endpoint answers 200 only when the graph is on; a readable repo that answers 404 has it off.
  if (sbom.ok) checks.push(mk("dependency-graph", "pass", "The SBOM endpoint answers, so the dependency graph is on."));
  else if (sbom.kind === "notfound") checks.push(mk("dependency-graph", "fail", "The SBOM endpoint answers 404 for a repository this account can read: the dependency graph is off."));
  else checks.push(unreadable(mk, "dependency-graph", sbom, "the dependency graph"));
  const setting = (id, key, label) => {
    const v = sa && sa[key] && sa[key].status;
    if (v === "enabled") checks.push(mk(id, "pass", `${label} is enabled.`));
    else if (v === "disabled") checks.push(mk(id, "fail", `${label} is disabled.`));
    else checks.push(mk(id, "manual", `${label} is not visible to this account (GitHub shows it to admins only). Check it by hand and confirm it is enabled.`));
  };
  setting("secret-scanning", "secret_scanning", "Secret scanning");
  setting("push-protection", "secret_scanning_push_protection", "Push protection");
  const viaApi = (id, res, label) => {
    if (res.ok) checks.push(mk(id, "pass", `${label} is enabled.`));
    else if (res.kind === "notfound" && sa) checks.push(mk(id, "fail", `${label} is not enabled.`));
    else if (res.kind === "notfound") checks.push(mk(id, "manual", `${label}: GitHub answers 404 both when it is off and when this account may not see it. Check it by hand and confirm it is enabled.`));
    else checks.push(unreadable(mk, id, res, label));
  };
  viaApi("dependabot-alerts", alerts, "Dependabot alerts");
  if (sa && sa.dependabot_security_updates && sa.dependabot_security_updates.status) setting("dependabot-updates", "dependabot_security_updates", "Dependabot security updates");
  else viaApi("dependabot-updates", fixes, "Dependabot security updates");
  checks.push(prs);
  return result(checks);
}

export async function checkAll(repos, { gh, rules, catalogue, harness, concurrency = 4, now = () => new Date() }) {
  const limitedGh = limited(gh, concurrency);
  const results = await Promise.all(repos.map((r) => checkRepo(r, { gh: limitedGh, rules, catalogue, harness })));
  return { at: now().toISOString(), repos: results };
}

export function overall(report) {
  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 };
  for (const r of report.repos) counts[r.status === "pass" ? "pass" : r.status]++;
  return counts;
}

// ---------- text output and cache ----------

export function renderText(report) {
  const lines = [];
  for (const r of report.repos) {
    lines.push(`${r.repo} (${r.kind}): ${r.status.toUpperCase()}  ${r.counts.pass} pass, ${r.counts.warn} warn, ${r.counts.fail} fail, ${r.counts.manual} need you, ${r.counts.info} info`);
    for (const c of r.checks) {
      const label = c.status === "manual" ? "NEEDS YOU" : c.status.toUpperCase();
      lines.push(`  ${label.padEnd(9)} ${c.title}: ${c.detail}`);
      if (c.status !== "pass" && c.status !== "info") {
        if (c.fix.command) lines.push(`            run: ${c.fix.command}`);
        if (c.fix.copy) lines.push(`            exact names: ${c.fix.copy.join(" | ")}`);
        if (c.fix.url) lines.push(`            settings: ${c.fix.url}`);
      }
    }
  }
  return lines.join("\n");
}

export function writeCache(file, report) {
  if (!file) return;
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(report), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // the cache is optional
  }
}

export function readCache(file) {
  try {
    if (!file || !existsSync(file)) return null;
    const d = JSON.parse(readFileSync(file, "utf8"));
    return d && Array.isArray(d.repos) ? d : null;
  } catch {
    return null;
  }
}

// Lines for `studio doctor`: "<status>\t<repo>\t<detail>" from the cache; never touches the network.
export function doctorLines(repos, cache, now = Date.now()) {
  return repos.map((repo) => {
    const r = cache && cache.repos.find((x) => x.repo === repo);
    if (!r) return `info\t${repo}\tnot checked yet. Run: studio repo check`;
    const ageH = Math.max(0, Math.round((now - Date.parse(cache.at)) / 3_600_000));
    const c = r.counts;
    const tail = `${c.pass} pass, ${c.warn} warn, ${c.fail} fail, ${c.manual} need you (checked ${ageH}h ago). Details: studio repo check ${repo}`;
    const map = { pass: "pass", info: "pass", warn: "warn", fail: "warn", manual: "manual" };
    return `${map[r.status] || "warn"}\t${repo}\t${r.status === "fail" ? "fails rules; " : ""}${tail}`;
  });
}

// ---------- CLI ----------

export async function main(argv, env = process.env, { gh, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const [cmd, ...rest] = argv;
  const cacheFile = env.STUDIO_REPO_CACHE || "";
  const { repos: configured, invalid } = parseRepoList(env.STUDIO_REPOS);
  if (cmd === "doctor-lines") {
    out(`${doctorLines(configured, readCache(cacheFile)).join("\n")}${configured.length ? "\n" : ""}`);
    return 0;
  }
  if (cmd !== "check") {
    err("usage: studio repo check [owner/name] [--json]\n");
    return 2;
  }
  const json = rest.includes("--json");
  const names = rest.filter((a) => a !== "--json");
  if (names.length > 1 || names.some((n) => n.startsWith("-"))) {
    err("usage: studio repo check [owner/name] [--json]\n");
    return 2;
  }
  let repos = configured;
  if (names.length) {
    if (!isValidRepo(names[0])) {
      err("not a valid repository name; use owner/name (letters, digits, _ . -)\n");
      return 2;
    }
    repos = [names[0]];
  }
  if (invalid.length && !names.length) err(`ignoring invalid STUDIO_REPOS entries: ${invalid.map((s) => clean(s, 40)).join(", ")}\n`);
  if (!repos.length) {
    err("no managed repositories. Add one with: studio repo add owner/name\n");
    if (json) out(`${JSON.stringify({ at: new Date().toISOString(), repos: [] })}\n`);
    return 0;
  }
  const harness = await detectHarness(env);
  const report = await checkAll(repos, {
    gh: gh || makeGh({ timeoutMs: Number(env.STUDIO_REPO_TIMEOUT_MS) || 20_000 }),
    rules: loadJson("repo-rules.json"),
    catalogue: loadJson("repo-checks.json"),
    harness,
  });
  if (!names.length) writeCache(cacheFile, report);
  out(json ? `${JSON.stringify(report, null, 2)}\n` : `${renderText(report)}\n`);
  return report.repos.some((r) => r.status === "fail") ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

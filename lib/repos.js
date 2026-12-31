// studio repo check: is each managed GitHub repository set up the way the harness requires?
// Node built-ins only. GitHub is read through `gh api --method GET <path>` with an argv array
// (never a shell). Nothing here writes to GitHub.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, openSync, fstatSync, readSync, closeSync, constants as FS } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadWorkflowPins } from "./workflow-pins-loader.js";
import { clean } from "./text.js";
import { checkNpmrc, updateNotifierState, updateNotifierAdvice, UPDATE_NOTIFIER_LINE, MIN_AGE_DAYS } from "./product-deps.js";
import { applyConfirmations, daysLeft, isConfirmable, loadValid, EXPIRY_NOTICE_DAYS } from "./confirmations.js";
import { adminReadChecks, makeAdminReader, readTokenStream, slimToken, tokenHealth } from "./github-admin-read.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

// One rule for repository names, mirrored in lib/config.sh (REPO_NAME_RE).
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
export const MAX_REPOS = 20;
export const RATE_FLOOR = 500;
const ACTIONS_APP = 15368;
const SHA_RE = /^[0-9a-f]{40}$/;
const RANK = { info: 0, pass: 1, manual: 2, warn: 3, fail: 4 };
export const STATUSES = ["pass", "warn", "fail", "manual", "info"];
const BAD_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
const GOOD_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

export function isValidRepo(name) {
  if (typeof name !== "string") return false;
  const parts = name.split("/");
  return parts.length === 2 && OWNER_RE.test(parts[0]) && NAME_RE.test(parts[1]);
}

// Parse a comma-separated list; returns {repos, invalid}. Exact entries only: no trimming, no empty items
// (lib/config.sh rejects the same strings).
export function parseRepoList(text) {
  const repos = [];
  const invalid = [];
  const value = String(text ?? "");
  if (!value) return { repos, invalid };
  for (const part of value.split(",")) {
    if (!isValidRepo(part)) invalid.push(part);
    else if (!repos.includes(part)) repos.push(part);
  }
  return { repos, invalid };
}

export { clean };

export function loadJson(name, root = ROOT) {
  return JSON.parse(readFileSync(join(root, "config", name), "utf8"));
}

// ---------- gh runner ----------

// makeGh({bin, timeoutMs, runner}): returns async gh(path, {maxBuffer}) -> {ok, status, kind, data, message, bytes}.
// kind: ok | notfound | forbidden | ratelimit | noauth | nogh | timeout | toolarge | error
export function makeGh({ bin = "gh", timeoutMs = 20_000, execute = execFile } = {}) {
  return (path, { maxBuffer = 8 * 1024 * 1024 } = {}) =>
    new Promise((done) => {
      execute(
        bin,
        ["api", "--method", "GET", path],
        { timeout: timeoutMs, maxBuffer, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
        (err, stdout, stderr) => {
          const out = String(stdout ?? "");
          if (err && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return done({ ok: false, status: 0, kind: "toolarge", data: null, message: "the answer was larger than allowed" });
          let data = null;
          try {
            data = out.trim() ? JSON.parse(out) : null;
          } catch {
            data = null;
          }
          if (!err) return done({ ok: true, status: out.trim() ? 200 : 204, kind: "ok", data, message: "", bytes: Buffer.byteLength(out) });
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
  "rules-no-deletion", "ruleset-enforcement", "ruleset-bypass", "workflows-present", "workflows-pinned", "workflows-current",
  "workflows-other-unpinned", "workflows-token-permissions", "main-runs", "dependency-graph", "secret-scanning", "push-protection", "dependabot-alerts",
  "dependabot-updates", "coverage", "auto-delete-branches", "deps-npmrc", "admin-read-token",
];

// Why a check is `manual` ("needs you"). Only reasons that mean "GitHub shows this to admins only" can be
// confirmed by the Director (lib/confirmations.js CONFIRMABLE_REASONS, and `reasons` in config/repo-checks.json);
// a read that failed or was refused, or anything the harness could read itself, never can.
export const REASONS = Object.freeze({
  "admin-only": "GitHub shows this setting to admins only",
  "admin-only-404": "GitHub answers 404 both when this is off and when the account may not see it (admins only)",
  "read-forbidden": "this account was refused (HTTP 403) while reading it",
  "read-failed": "it could not be read",
  "enforcement-unverified": "the enforcement of a ruleset behind it could not be read",
  "not-reported": "GitHub did not report the setting to this account",
});

// summarise: counts per status, plus counts.confirmed (manual checks the Director confirmed; they stay in
// counts.manual). The overall status treats a confirmed check as passing. A warning or failure that is fixing
// itself (lib/repo-fix.js set `fixing`: its pull request is open) counts as info and in counts.fixing.
export function summarise(checks) {
  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0, confirmed: 0 };
  let status = "info";
  let passed = false;
  for (const c of checks) {
    if (isFixing(c)) {
      counts.info++;
      counts.fixing = (counts.fixing || 0) + 1;
      continue;
    }
    counts[c.status]++;
    const confirmed = c.status === "manual" && Boolean(c.confirmation);
    if (confirmed) counts.confirmed++;
    const eff = confirmed ? "pass" : c.status;
    if (eff === "pass") passed = true;
    if (RANK[eff] > RANK[status]) status = eff;
  }
  if (status === "info" && passed) status = "pass";
  return { status, counts };
}

// isFixing: a warning or failure whose self-fix pull request is open.
export const isFixing = (c) => Boolean(c && (c.status === "warn" || c.status === "fail") && c.fixing && Number.isSafeInteger(c.fixing.number) && /^https:\/\/github\.com\//.test(c.fixing.url || ""));

// Builds checks for one repository. `catalogue` supplies titles, steps and settings paths.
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
    const item = { id, title: extra.title || entry.title || id, status, detail: clean(detail, extra.max || 700), fix };
    if (status === "manual") {
      item.reason = Object.hasOwn(REASONS, extra.reason) ? extra.reason : "read-failed";
      if (isConfirmable(catalogue, id, item.reason)) item.confirmable = true;
    }
    return item;
  };
}

// When a read failed, never report pass: say why and what to do.
function unreadable(mk, id, res, what) {
  if (res.kind === "ratelimit") return mk(id, "warn", `GitHub rate limit reached while reading ${what}. Wait a few minutes (limits reset hourly) and run the check again.`);
  if (res.kind === "forbidden") return mk(id, "manual", `This account is not allowed to read ${what}. Check it by hand with the steps below.`, { reason: "read-forbidden" });
  if (res.kind === "timeout") return mk(id, "warn", `GitHub did not answer in time while reading ${what}. Run the check again.`);
  return mk(id, "warn", `Could not read ${what} (${res.status ? `HTTP ${res.status}` : res.kind}). Run the check again later.`);
}

const sameRepo = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

// An integration (app) may supply a required check when it is GitHub Actions, or the app named for that context.
function integrationOk(rulesCfg, context, id) {
  if (id === ACTIONS_APP) return true;
  return (rulesCfg.allowedIntegrations && rulesCfg.allowedIntegrations[context] || []).includes(id);
}

// Rulesets behind the branch rules: enforcement and bypass actors.
async function rulesetChecks(gh, mk, repo, rulesList) {
  const ids = [...new Set(rulesList.map((r) => r.ruleset_id).filter((i) => Number.isInteger(i)))];
  const results = await Promise.all(ids.map((id) => gh(`repos/${repo}/rulesets/${id}`)));
  const inactive = new Set();
  const active = new Set();
  const bypass = [];
  let unknownBypass = 0;
  let unreadableRes = null;
  const lines = [];
  results.forEach((res, i) => {
    if (!res.ok) {
      unreadableRes = unreadableRes || res;
      return;
    }
    const d = res.data || {};
    const name = clean(d.name || `ruleset ${ids[i]}`, 60);
    if (d.enforcement === "active") active.add(ids[i]);
    else {
      inactive.add(ids[i]);
      lines.push(`${name} is ${clean(d.enforcement, 20) || "not active"}`);
    }
    if (Array.isArray(d.bypass_actors)) {
      for (const a of d.bypass_actors) bypass.push(`${name}: ${clean(a && a.actor_type, 30)} (${clean(a && a.bypass_mode, 30)})`);
    } else unknownBypass++;
  });
  const out = [];
  if (!ids.length) out.push(mk("ruleset-enforcement", "warn", "The branch rules do not come from a ruleset this check can read, so enforcement could not be confirmed."));
  else if (inactive.size) out.push(mk("ruleset-enforcement", "fail", `Not enforced: ${lines.join("; ")}. Rules in a ruleset that is not active do not block anything.`));
  else if (unreadableRes) out.push(unreadable(mk, "ruleset-enforcement", unreadableRes, "the ruleset"));
  else out.push(mk("ruleset-enforcement", "pass", `${ids.length} ruleset(s) behind the branch rules, all active.`));
  if (bypass.length) out.push(mk("ruleset-bypass", "warn", `Some actors can bypass the rules: ${bypass.join("; ")}.`));
  else if (!ids.length || unreadableRes) out.push(mk("ruleset-bypass", "manual", "Bypass actors could not be read. Check them by hand.", { reason: "read-failed" }));
  else if (unknownBypass) out.push(mk("ruleset-bypass", "manual", "GitHub does not show the bypass list to this account (admins only). Open the ruleset and confirm that nobody can bypass it, or that every bypass is intended.", { reason: "admin-only" }));
  else out.push(mk("ruleset-bypass", "pass", "No actor can bypass the rules."));
  return { checks: out, inactive, active };
}

// `enf` = {active, inactive}: only rules of a ruleset that was read and is active count. Rules of an inactive
// ruleset count for nothing; rules whose ruleset could not be read turn failures into "not verified".
// `headChecks` (check runs on the default branch head, or null) tells a rollout check that has not run yet
// (the repository still pins an older harness) from one that runs but is not required.
function ruleChecks(mk, rulesRes, required, rulesCfg, enf, headChecks = null) {
  const common = rulesCfg.common;
  if (!rulesRes.ok) {
    return ["rules-pull-request", "rules-required-checks", "rules-thread-resolution", "rules-no-force-push", "rules-no-deletion"].map((id) =>
      unreadable(mk, id, rulesRes, "the branch rules"),
    );
  }
  const all = (Array.isArray(rulesRes.data) ? rulesRes.data : []).filter(Boolean);
  const rules = all.filter((r) => enf.active.has(r.ruleset_id));
  const unverified = all.some((r) => !enf.active.has(r.ruleset_id) && !enf.inactive.has(r.ruleset_id));
  const out = [];
  const prRules = rules.filter((r) => r.type === "pull_request");
  const pr = prRules[0];
  if (!common.pullRequestRequired) out.push(mk("rules-pull-request", "info", "Not required by the harness rules."));
  else out.push(pr ? mk("rules-pull-request", "pass", "Changes to the default branch need a pull request.") : mk("rules-pull-request", "fail", "No active rule requires a pull request on the default branch."));
  const present = [];
  const entries = [];
  for (const r of rules) {
    if (r.type !== "required_status_checks") continue;
    for (const c of (r.parameters && r.parameters.required_status_checks) || []) {
      if (!c || typeof c.context !== "string") continue;
      entries.push(c);
      if (!present.includes(c.context)) present.push(c.context);
    }
  }
  const missing = required.filter((n) => !present.includes(n));
  const extra = present.filter((n) => !required.includes(n));
  const badSource = entries.filter((c) => required.includes(c.context) && !integrationOk(rulesCfg, c.context, c.integration_id));
  const rollout = rulesCfg.rolloutChecks || {};
  const ranOnHead = (n) => Array.isArray(headChecks) && headChecks.some((c) => c && c.name === n && fromActions(c));
  const notYet = missing.filter((n) => typeof rollout[n] === "string" && !ranOnHead(n));
  const rolloutNote = notYet.length ? ` Not running on the default branch yet (new in a later harness version): ${notYet.map((n) => `${n}: ${rollout[n]}`).join(" ")}` : "";
  if (missing.length > notYet.length) {
    out.push(mk("rules-required-checks", "fail", `Missing required checks: ${missing.join(", ")}.${extra.length ? ` Also required but not in the harness list: ${extra.join(", ")}.` : ""}${rolloutNote}`, { copy: missing }));
  } else if (notYet.length) {
    out.push(mk("rules-required-checks", "warn", `Every current required check is in place, but ${notYet.join(", ")} is not required yet.${rolloutNote}`, { copy: notYet }));
  } else if (badSource.length) {
    out.push(mk("rules-required-checks", "warn", `All required checks are listed, but these are not tied to GitHub Actions, so another app could report them: ${badSource.map((c) => `${clean(c.context, 60)} (${c.integration_id === undefined || c.integration_id === null ? "any app" : `app ${clean(c.integration_id, 12)}`})`).join(", ")}.`));
  } else {
    out.push(mk("rules-required-checks", extra.length ? "info" : "pass", `All ${required.length} required checks are in place, tied to GitHub Actions${Object.keys(rulesCfg.allowedIntegrations || {}).some((k) => present.includes(k)) ? " (code scanning for its own check)" : ""}.${extra.length ? ` Also required, not in the harness list: ${extra.join(", ")}.` : ""}`));
  }
  const threads = prRules.some((r) => r.parameters && r.parameters.required_review_thread_resolution === true);
  if (!common.reviewThreadsMustBeResolved) out.push(mk("rules-thread-resolution", "info", "Not required by the harness rules."));
  else if (!pr) out.push(mk("rules-thread-resolution", "fail", "There is no pull request rule, so review threads are not enforced."));
  else out.push(threads ? mk("rules-thread-resolution", "pass", "Review threads must be resolved before merging.") : mk("rules-thread-resolution", "fail", "The pull request rule does not require review threads to be resolved."));
  const nff = rules.some((r) => r.type === "non_fast_forward");
  out.push(nff ? mk("rules-no-force-push", "pass", "Force pushes are blocked.") : mk("rules-no-force-push", common.noForcePush ? "fail" : "info", "Force pushes to the default branch are allowed."));
  const del = rules.some((r) => r.type === "deletion");
  out.push(del ? mk("rules-no-deletion", "pass", "The default branch cannot be deleted.") : mk("rules-no-deletion", common.noBranchDeletion ? "fail" : "info", "The default branch can be deleted."));
  if (!unverified) return out;
  return out.map((c) => (c.status === "pass" ? c : mk(c.id, "manual", `${c.detail} Some rules come from a ruleset whose enforcement could not be read, so enforcement is not verified.`, { reason: "enforcement-unverified" })));
}

// ---------- workflow files ----------

// Any `uses` key, however it is written (plain, quoted, any case, in a flow mapping).
const USES_ANY = /(^|[\s{[,"'?])uses["']?\s*:/i;
// The one form that is positively recognised: a plain `uses: value` key.
const USES_RE = /^(\s*)(-\s*)?uses\s*:\s*["']?([^\s"'#]+)["']?\s*(?:#.*)?$/i;
const EXPLICIT_KEY = /^\s*(?:-\s*)?\?(\s|$)/;
const ALIAS_KEY = /(^|[\s{,\-])\*[^\s,\]}]+\s*:/;
const BLOCK_START = /:\s*[|>][+-]?\d*\s*(?:#.*)?$/;
const SHARED_MENTION = /\.github\/workflows\/reusable-/;
const ESCAPED_KEY = /["'][^"'\n]*\\[^"'\n]*["']\s*:/;

// scanWorkflow: {shared, unpinned, unclear, locals}. `shared` holds job-level references in files under
// .github/workflows only; everything the parser does not positively recognise counts as unclear.
// `own` is true for the harness itself: it owns the shared workflows, so naming their paths (for example in a `paths:` filter) is expected.
export function scanWorkflow(text, file, sharedFiles, harness, own = false) {
  const shared = [];
  const locals = [];
  let unpinned = 0;
  let unclear = 0;
  const isWorkflow = String(file).startsWith("workflows/");
  let blockIndent = -1; // indentation of the key that opened a block scalar; its content is skipped
  String(text).replace(/\r\n|[\r\u0085\u2028\u2029]/g, "\n").split("\n").forEach((line, i) => {
    const indent = line.length - line.trimStart().length;
    if (blockIndent >= 0) {
      if (line.trim() === "" || indent > blockIndent) return;
      blockIndent = -1;
    }
    // A block scalar indicator counts only in the code part of a line, never in a trailing comment.
    // When the `#` could sit inside a quoted string, the line cannot be told apart and is unclear.
    const hash = /(^|\s)#/.exec(line);
    const code = hash ? line.slice(0, hash.index) : line;
    if (hash && !line.trim().startsWith("#") && /[|>]/.test(line.slice(hash.index)) && /["']/.test(code) && (code.split('"').length % 2 === 0 || code.split("'").length % 2 === 0)) unclear++;
    if (BLOCK_START.test(code)) blockIndent = /^(\s*(?:-\s+)*)/.exec(code)[1].length;
    if (line.trim().startsWith("#")) return;
    if (ESCAPED_KEY.test(line) || EXPLICIT_KEY.test(line) || ALIAS_KEY.test(line)) {
      unclear++;
      return;
    }
    const mention = !own && SHARED_MENTION.test(line);
    if (!USES_ANY.test(line)) {
      if (mention) unclear++; // a shared-workflow path anywhere but a job-level `uses:`
      return;
    }
    const m = USES_RE.exec(line);
    if (!m) {
      unclear++;
      return;
    }
    const value = m[3];
    if (value.startsWith("./")) {
      locals.push(value);
      return;
    }
    const at = value.lastIndexOf("@");
    const target = at < 0 ? value : value.slice(0, at);
    const ref = at < 0 ? "" : value.slice(at + 1);
    const sm = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/([A-Za-z0-9_.-]+)$/.exec(target);
    const jobLevel = isWorkflow && !m[2] && m[1].length > 0;
    if (sm && sharedFiles.includes(sm[2]) && sameRepo(sm[1], harness) && jobLevel) {
      shared.push({ file, line: i + 1, repo: sm[1], workflow: sm[2], ref });
      return;
    }
    if (mention) unclear++; // a shared workflow referenced in a form that is not a job-level caller
    const pinned = value.startsWith("docker://") ? /@sha256:[0-9a-f]{64}$/.test(value) : SHA_RE.test(ref);
    if (!pinned) unpinned++;
  });
  return { shared, unpinned, unclear, locals };
}

const MAX_FILES = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIRS = 50;
const MAX_DEPTH = 4;
const WF_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const ACTION_PATH = /^\.github\/actions\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/action\.ya?ml$/;
const DIR_PATH = /^\.github\/actions(?:\/[A-Za-z0-9_.-]+)*$/;
const YAML_NAME = /\.ya?ml$/i;

// Lists and reads every workflow file and composite action. Whatever cannot be read, or is skipped, is returned
// in `unscanned`: nothing is dropped silently.
async function readWorkflows(gh, repo, branch) {
  const list = await gh(`repos/${repo}/contents/.github/workflows?ref=${enc(branch)}`);
  if (!list.ok && list.kind !== "notfound") return { ok: false, res: list };
  const candidates = [];
  const unscanned = [];
  const note = (path, why) => unscanned.push(`${clean(path, 80)} (${why})`);
  if (list.ok && !Array.isArray(list.data)) note(".github/workflows", "unexpected listing");
  for (const e of list.ok && Array.isArray(list.data) ? list.data : []) {
    if (!e || typeof e.path !== "string") continue;
    if (e.type === "file" && WF_PATH.test(e.path)) candidates.push(e);
    else if (YAML_NAME.test(e.path)) note(e.path, e.type === "file" ? "unusual file name" : `${clean(e.type, 12)} entry`);
  }
  // Composite actions: walk .github/actions, bounded in depth and count.
  let level = ["/.github/actions"];
  for (let depth = 0; level.length; depth++) {
    if (depth >= MAX_DEPTH) {
      for (const d of level) note(d.slice(1), "directory too deep to scan");
      break;
    }
    const dirs = level;
    const results = await Promise.all(dirs.map((d) => gh(`repos/${repo}/contents${d}?ref=${enc(branch)}`)));
    level = [];
    results.forEach((r, i) => {
      if (r.kind === "notfound") return;
      if (!r.ok) return note(dirs[i].slice(1), "listing failed");
      if (!Array.isArray(r.data)) return note(dirs[i].slice(1), "unexpected listing");
      for (const e of Array.isArray(r.data) ? r.data : []) {
        if (!e || typeof e.path !== "string") continue;
        if (e.type === "dir") {
          if (!DIR_PATH.test(e.path)) note(e.path, "unusual directory name");
          else if (level.length >= MAX_DIRS) note(e.path, `over the ${MAX_DIRS} directory limit`);
          else level.push(`/${e.path}`);
        } else if (e.type === "file" && ACTION_PATH.test(e.path)) candidates.push(e);
        else if (/(^|\/)action\.ya?ml$/i.test(e.path)) note(e.path, e.type === "file" ? "unusual file name" : `${clean(e.type, 12)} entry`);
      }
    });
  }
  const chosen = candidates.slice(0, MAX_FILES);
  for (const e of candidates.slice(MAX_FILES)) note(e.path, `over the ${MAX_FILES} file limit`);
  const files = [];
  const fetched = await Promise.all(
    chosen.map((e) => (Number(e.size) > MAX_FILE_BYTES ? Promise.resolve(null) : gh(`repos/${repo}/contents/${e.path}?ref=${enc(branch)}`))),
  );
  fetched.forEach((res, i) => {
    const e = chosen[i];
    if (!res) return note(e.path, "too large");
    if (!res.ok) return note(e.path, "could not be read");
    const d = res.data || {};
    if (d.encoding !== "base64" || typeof d.content !== "string" || Number(d.size) > MAX_FILE_BYTES) return note(e.path, "content not readable");
    const buf = Buffer.from(d.content, "base64");
    if (buf.includes(0) || (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) return note(e.path, "binary or UTF-16 content");
    files.push({ name: e.path.replace(/^\.github\//, ""), text: buf.toString("utf8") });
  });
  return { ok: true, files, unscanned };
}

// What GitHub's own execution records say about the shared workflows: completed push runs of this repository
// whose `referenced_workflows` name the harness reusable workflows. This, not the text of the files, is the proof.
async function verifyRuns({ gh, repo, branch, runPart, rules, harness }) {
  let { sha, runs } = runPart;
  const head = sha;
  let fromHead = true;
  const limits = [...(runPart.limits || [])];
  if (!isSha(sha)) return { none: true };
  let checkRuns = runPart.checkRuns;
  if (!runs.length) {
    fromHead = false;
    const res = (runPart.prev && runPart.prev.res) || await gh(`repos/${repo}/actions/runs?branch=${enc(branch)}&event=push&status=completed&per_page=30`);
    const list = res.ok && Array.isArray(res.data && res.data.workflow_runs) ? res.data.workflow_runs.filter((r) => r && isSha(r.head_sha) && r.event === "push" && sameRepo(r.head_repository && r.head_repository.full_name, repo)) : [];
    if (!list.length) return { none: true, unreadable: res.ok ? null : res };
    sha = list[0].head_sha;
    runs = list.filter((r) => r.head_sha === sha);
    const cr = await gh(`repos/${repo}/commits/${sha}/check-runs?per_page=100`);
    checkRuns = cr.ok && Array.isArray(cr.data && cr.data.check_runs) ? cr.data.check_runs : null;
    if (checkRuns && Number(cr.data.total_count) > checkRuns.length) limits.push("the check list is longer than one page");
  }
  // every completed run on the commit is read (not one per workflow: two runs of one workflow can call different versions)
  const used = runs.slice(0, 20);
  if (runs.length > 20) limits.push("more than 20 runs on the commit");
  const details = await Promise.all(used.map((r) => gh(`repos/${repo}/actions/runs/${Number(r.id)}`)));
  const refs = [];
  details.forEach((res, di) => {
    const d = res.ok ? res.data || {} : {};
    if (!res.ok) limits.push(`run ${Number(used[di].id)} details could not be read`);
    for (const w of Array.isArray(d.referenced_workflows) ? d.referenced_workflows : []) {
      const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/([A-Za-z0-9_.-]+)@(.+)$/.exec(String((w && w.path) || ""));
      if (!m || !sameRepo(m[1], harness)) continue;
      const resolved = String((w && w.sha) || "");
      // pinned = GitHub resolved a 40-hex SHA and the caller named exactly that SHA (no branch or tag in between)
      const pinned = SHA_RE.test(resolved) && m[3].toLowerCase() === resolved.toLowerCase() && !(w && w.ref);
      refs.push({ workflow: m[2], sha: resolved, named: m[3], ref: w && w.ref, pinned, suite: d.check_suite_id, runId: Number(used[di].id), workflowId: used[di].workflow_id });
    }
  });
  // the jobs of every run that calls a shared workflow: check names are not unique, so each is matched to one job
  const jobs = new Map();
  await Promise.all([...new Set(refs.map((r) => r.runId))].map(async (id) => {
    const res = await gh(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`);
    const list = res.ok && Array.isArray(res.data && res.data.jobs) ? res.data.jobs : null;
    jobs.set(id, list ? { list, truncated: Number(res.data.total_count) > list.length } : null);
  }));
  return { sha, head, fromHead, refs, checkRuns, jobs, limits };
}

// A required check counts only when it is one completed, successful job of the run that references the shared workflow.
function checkProblem(name, ref, verify) {
  const crs = (verify.checkRuns || []).filter((c) => c && c.name === name && fromActions(c) && c.check_suite && c.check_suite.id === ref.suite);
  if (!crs.length) return "no check from that run";
  if (crs.length > 1) return "more than one check run with that name";
  const cr = crs[0];
  if (cr.status !== "completed" || cr.conclusion !== "success") return `it is ${cr.status !== "completed" ? "not completed" : clean(cr.conclusion, 20)}`;
  const jobs = verify.jobs && verify.jobs.get(ref.runId);
  if (!jobs) return "the run's jobs could not be read";
  if (jobs.truncated) return "the run has more jobs than one page";
  const mine = jobs.list.filter((j) => j && j.name === name);
  if (mine.length !== 1) return `${mine.length} jobs in the run have that name`;
  const j = mine[0];
  if (!name.includes(" / ")) return "the name does not have the caller / job form of a called workflow";
  if (j.status !== "completed" || j.conclusion !== "success") return "its job did not complete successfully";
  if (j.id !== cr.id) return "the check run is not that job";
  return "";
}

function sharedChecks({ mk, harness, rules, verify, textFound, textConclusive, gh }) {
  const out = [];
  const notVerified = (id, why) => mk(id, "warn", `${why} Not verified by a run yet: the shared workflows are only proven by completed runs on the default branch, never by file text alone.`);
  const files = rules.sharedWorkflowFiles;
  if (!harness) {
    return ["workflows-present", "workflows-pinned", "workflows-current"].map((id) => mk(id, "warn", "The harness repository is unknown (this checkout has no GitHub origin), so the shared workflows cannot be verified. Set STUDIO_HARNESS_REPO or run from the studio checkout."));
  }
  if (verify.none || !verify.refs) {
    const missing = textConclusive && files.every((f) => !textFound.includes(f));
    out.push(missing ? mk("workflows-present", "fail", `No caller workflow for the shared workflows (${files.join(", ")}) was found on the default branch, and no run uses them.`) : notVerified("workflows-present", verify.unreadable ? "The workflow runs could not be read." : "No completed push run on the default branch uses the shared workflows."));
    out.push(notVerified("workflows-pinned", "No run to read the pin from."));
    out.push(notVerified("workflows-current", "No run to read the pinned commit from."));
    return { out };
  }
  const where = verify.fromHead ? `the default branch head ${verify.sha.slice(0, 7)}` : `commit ${verify.sha.slice(0, 7)} (the head has no completed run yet; this is the most recent completed push run)`;
  // every reference to each shared workflow, across all runs on the commit, is evaluated
  const group = new Map();
  for (const r of verify.refs) group.set(r.workflow, [...(group.get(r.workflow) || []), r]);
  const absent = files.filter((f) => !group.has(f));
  const cfg = rules.sharedWorkflowChecks || {};
  const badChecks = [];
  for (const f of files) {
    const list = group.get(f);
    if (!list || !cfg[f]) continue;
    const reasons = list.map((r) => checkProblem(cfg[f], r, verify));
    if (!reasons.some((w) => !w)) badChecks.push(`${cfg[f]} (${reasons[0]})`);
  }
  if (absent.length) out.push(notVerified("workflows-present", `Runs on ${where} do not reference: ${absent.join(", ")}.`));
  else if (badChecks.length) out.push(mk("workflows-present", "warn", `Runs on ${where} reference both shared workflows, but these checks could not be tied to them: ${badChecks.join("; ")}. Not verified.`));
  else out.push(mk("workflows-present", "pass", `A run that references the shared workflow produced these checks on ${where}: ${files.map((f) => cfg[f]).filter(Boolean).join(", ")}. Each is one completed, successful job of that run.`));
  const seen = [...group.values()].flat();
  const loose = seen.filter((r) => !r.pinned);
  if (loose.length) out.push(mk("workflows-pinned", "fail", `GitHub resolved these calls from a branch or tag, not a pinned commit SHA: ${[...new Set(loose.map((r) => `${r.workflow}@${clean(r.named, 40)}${r.ref ? ` (${clean(r.ref, 40)})` : ""}`))].join(", ")}.`));
  else if (absent.length) out.push(notVerified("workflows-pinned", `Only ${group.size} of ${files.length} shared workflows were seen in runs.`));
  else out.push(mk("workflows-pinned", "pass", `GitHub resolved every call to a pinned commit SHA on ${where} (${seen.length} reference${seen.length === 1 ? "" : "s"} checked).`));
  return { out, shas: [...new Set(seen.filter((r) => r.pinned).map((r) => r.sha))], absent: absent.length };
}

// What a product can consume through a pin: the reusable workflows and everything they load from the studio
// checkout at the same ref (.studio-ci). test/studio-repos-pin-paths.test.js fails when a reusable workflow
// reaches a path that is not covered here.
export const SHARED_PATH_PREFIXES = [".github/scripts/", ".github/actions/"];
export const SHARED_PATH_FILES = [
  ".github/workflows/reusable-quality.yml",
  ".github/workflows/reusable-security.yml",
  ".github/coverage-thresholds.json",
  "config/dependencies.json",
  "package-lock.json",
  "lib/product-deps.js",
  "lib/npm-registry.js",
  "lib/text.js",
  "lib/workflow-pins-loader.js",
  "lib/workflow-pins.js",
  "package.json", // its "type": "module" decides how the lib files load
];
export const isSharedPath = (p) => typeof p === "string" && (SHARED_PATH_FILES.includes(p) || SHARED_PATH_PREFIXES.some((x) => p.startsWith(x)));
const FILE_CAP = 300; // GitHub lists at most 300 files in a compare
const LIST_FILES = 5;
const COUNT_FILES = 10;

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Of an ancestor pin that is behind main: did the shared paths change? Returns {changed, note} or null when it cannot be judged.
async function sharedDiff({ gh, harness, sha, d }) {
  const behindAll = plural(d.ahead_by, "commit");
  if (!Array.isArray(d.files)) return null;
  const short = sha.slice(0, 7);
  if (d.files.length >= FILE_CAP) {
    return { changed: true, note: `${short} is ${behindAll} behind main, and GitHub lists at most ${FILE_CAP} changed files, so changes to the shared checks cannot be ruled out` };
  }
  const hit = d.files.filter((f) => f && (isSharedPath(f.filename) || isSharedPath(f.previous_filename)));
  if (!hit.length) return { changed: false, note: `The shared checks are unchanged since the pinned commit (${short}, ${behindAll} behind main overall)` };
  const names = [...new Set(hit.map((f) => clean(f.filename, 120)))];
  const shown = names.slice(0, LIST_FILES).join(", ") + (names.length > LIST_FILES ? `, and ${names.length - LIST_FILES} more` : "");
  // how many commits touched them: one commit listing per changed file, limited
  const since = d.merge_base_commit && d.merge_base_commit.commit && d.merge_base_commit.commit.committer && d.merge_base_commit.commit.committer.date;
  let count = null;
  if (typeof since === "string" && !Number.isNaN(Date.parse(since))) {
    const lists = await Promise.all(names.slice(0, COUNT_FILES).map((n) => gh(`repos/${harness}/commits?path=${encodeURIComponent(n)}&sha=main&since=${encodeURIComponent(since)}&per_page=100`)));
    if (lists.every((r) => r.ok && Array.isArray(r.data))) {
      const inRange = Array.isArray(d.commits) && d.commits.length >= d.ahead_by ? new Set(d.commits.map((c) => c && c.sha)) : null;
      const set = new Set(lists.flatMap((r) => r.data.map((c) => c && c.sha)).filter((x) => isSha(x) && x !== sha && (!inRange || inRange.has(x))));
      if (set.size) count = { n: set.size, atLeast: names.length > COUNT_FILES };
    }
  }
  const counted = count ? `${count.atLeast ? "at least " : ""}${plural(count.n, "commit")} changed the shared checks since ${short}` : `the shared checks changed since ${short}`;
  return { changed: true, note: `${short} is ${behindAll} behind main; ${counted}. Changed: ${shown}` };
}

async function compareChecks({ gh, mk, harness, shas }) {
  const cmp = await Promise.all(shas.map((sha) => gh(`repos/${harness}/compare/${sha}...main`)));
  const notes = [];
  let worst = "pass";
  const raise = (to) => { if (RANK[to] > RANK[worst]) worst = to; };
  const diffs = await Promise.all(cmp.map((r, i) => {
    const d = r.data || {};
    const base = d.merge_base_commit && d.merge_base_commit.sha;
    return r.ok && d.status === "ahead" && Number.isInteger(d.ahead_by) && d.ahead_by > 0 && base === shas[i] ? sharedDiff({ gh, harness, sha: shas[i], d }) : null;
  }));
  cmp.forEach((r, i) => {
    const short = shas[i].slice(0, 7);
    const d = r.data || {};
    const base = d.merge_base_commit && d.merge_base_commit.sha;
    if (diffs[i]) {
      notes.push(diffs[i].note);
      if (diffs[i].changed) raise("warn");
    } else if (r.ok && (d.status === "identical" || d.status === "ahead") && !isSha(base)) {
      notes.push(`${short}: GitHub did not report the merge base, so it could not be verified as an ancestor of main`);
      raise("warn");
    } else if (r.ok && d.status === "identical" && base === shas[i]) notes.push(`${short} is the current main`);
    else if (r.ok && d.status === "ahead" && Number.isInteger(d.ahead_by) && base === shas[i]) {
      notes.push(`${short} is ${d.ahead_by} commit${d.ahead_by === 1 ? "" : "s"} behind main`);
      raise("warn");
    } else if (r.ok) {
      notes.push(`${short} is not on the main branch of ${harness} (compare status: ${clean(d.status, 20) || "unknown"})`);
      raise("fail");
    } else if (r.kind === "notfound") {
      notes.push(`${short} was not found in ${harness}`);
      raise("fail");
    } else {
      notes.push(`${short} could not be compared (${r.kind})`);
      raise("warn");
    }
  });
  const links = shas.map((sha) => ({ label: `Compare ${sha.slice(0, 7)} with main`, url: `https://github.com/${harness}/compare/${sha}...main` }));
  return mk("workflows-current", worst, `${notes.join("; ")}.`, { links });
}

// A run or check still in progress is information; it becomes a warning only once it has been going this long.
export const RUN_STUCK_MS = 60 * 60_000;
const stuckSince = (iso, now) => {
  const t = Date.parse(iso);
  return !Number.isNaN(t) && now - t > RUN_STUCK_MS; // an age that cannot be established is not "stuck"
};
// when a check run started: its own started_at, else (queued checks have none) the creation time of its run
const checkAge = (c, pending) => {
  if (c && c.started_at) return c.started_at;
  const r = (pending || []).find((p) => c && c.check_suite && p.check_suite_id === c.check_suite.id);
  return r ? r.run_started_at || r.created_at : undefined;
};
const names = (list) => list.map((r) => clean(r.name, 40)).join(", ");

// The workflow-lint gate on the head commit. It counts only when its check run comes from the run we can tie it to.
function lintGate({ rules, kind, runPart, verify, lintName, now = Date.now() }) {
  const tooLong = (c) => stuckSince(checkAge(c, runPart.pending), now);
  const all = (runPart.checkRuns || []).filter((c) => c && c.name === lintName);
  const sha7 = isSha(runPart.sha) ? runPart.sha.slice(0, 7) : "";
  if (!runPart.checkRuns) return { state: "none" };
  if (!all.length) return { state: "none" };
  const actions = all.filter((c) => fromActions(c));
  const bad = actions.filter((c) => c.status === "completed" && c.conclusion !== "success" && !["skipped", "neutral", "stale"].includes(c.conclusion));
  if (bad.length) return { state: "fail", why: `The ${lintName} gate failed on ${sha7} (${clean(bad[0].conclusion, 20)}); it checks that every action is pinned.` };
  if (all.length !== actions.length) return { state: "warn", why: `A check called ${lintName} on ${sha7} was not reported by GitHub Actions, so it is not trusted.` };
  const going = actions.filter((c) => c.status !== "completed");
  if (going.length) {
    if (going.some(tooLong)) return { state: "warn", why: `The ${lintName} gate has been running on ${sha7} for more than 60 minutes, so it looks stuck.` };
    // the caller must still prove that it is the security workflow's check (proveRunningGate) before this counts
    return { state: "running", suites: going.map((c) => c.check_suite && c.check_suite.id), why: `The ${lintName} gate is still running on ${sha7} and will confirm it when it finishes.` };
  }
  if (actions.some((c) => c.conclusion !== "success")) return { state: "warn", why: `The ${lintName} gate on ${sha7} ended as ${clean(actions.find((c) => c.conclusion !== "success").conclusion, 20)}, not success.` };
  let suite;
  let jobWhy = "";
  if (kind === "product") {
    const ref = verify && verify.fromHead && verify.refs && verify.refs.find((r) => r.workflow === "reusable-security.yml");
    if (ref) {
      suite = ref.suite;
      jobWhy = checkProblem(lintName, ref, verify);
    }
  } else {
    const path = rules.kinds.harness.lintWorkflowPath;
    const run = (runPart.runs || []).find((r) => r && path && r.path === path);
    if (run) suite = run.check_suite_id;
  }
  if (suite === undefined || suite === null) return { state: "warn", why: `The ${lintName} gate passed on ${sha7}, but it could not be tied to the security workflow run, so it is not trusted.` };
  if (!actions.some((c) => c.check_suite && c.check_suite.id === suite)) return { state: "warn", why: `The ${lintName} check on ${sha7} did not come from the security workflow run, so it is not trusted.` };
  if (jobWhy) return { state: "warn", why: `The ${lintName} check could not be tied to one job of the security workflow run (${jobWhy}).` };
  if (runPart.limits && runPart.limits.length) return { state: "warn", why: `The ${lintName} gate passed on ${sha7}, but it is not fully verified: ${runPart.limits.join("; ")}.` };
  return { state: "pass", why: `The ${lintName} gate passed on ${sha7} in the security workflow run.` };
}

async function workflowChecks({ gh, mk, repo, kind, branch, rules, harness, runPart, loadPins, tree, now }) {
  const out = [];
  let verify = null;
  // 1. the shared workflows (product): GitHub's run records are the authority
  if (kind === "product") {
    const wf = await readWorkflows(gh, repo, branch);
    verify = await verifyRuns({ gh, repo, branch, runPart, rules, harness });
    let textFound = [];
    let textConclusive = false;
    if (wf.ok) {
      const found = [];
      let anyUnclear = wf.unscanned.length > 0;
      for (const f of wf.files) {
        const sc = scanWorkflow(f.text, f.name, rules.sharedWorkflowFiles, harness);
        found.push(...sc.shared.map((x) => x.workflow));
        if (sc.unclear) anyUnclear = true;
      }
      textFound = found;
      textConclusive = !anyUnclear;
    }
    const sc = sharedChecks({ mk, harness, rules, verify, textFound, textConclusive, gh });
    const list = Array.isArray(sc) ? sc : sc.out;
    if (!Array.isArray(sc) && sc.shas && sc.shas.length) list.push(await compareChecks({ gh, mk, harness, shas: sc.shas }));
    if (!list.some((c) => c.id === "workflows-current")) list.push(mk("workflows-current", "warn", "Whether the pinned shared workflows are current could not be verified: no run showed a pinned reference to compare with the harness."));
    // evidence from an older commit never passes: the head must have been verified by a run
    const stale = !Array.isArray(sc) && verify.refs && !verify.fromHead;
    const limits = verify.limits || [];
    // The earlier pass may stand in only when every workflow that verified it is itself in progress on the head.
    const inProgressSame = Boolean(stale && verify.refs.length && verify.refs.every((r) => r.workflowId !== undefined && r.workflowId !== null && (runPart.running || []).some((p) => p.workflow_id === r.workflowId)));
    for (const c of list) {
      const capped = /^workflows-(present|pinned|current)$/.test(c.id) && (c.status === "pass" || (c.status === "fail" && stale));
      if (capped && stale && c.status === "pass" && inProgressSame) out.push(mk(c.id, "pass", `${c.detail} Last verified on ${verify.sha.slice(0, 7)}; a newer run is in progress on ${String(verify.head).slice(0, 7)} (${names((runPart.running || []).filter((p) => verify.refs.some((r) => r.workflowId === p.workflow_id)))}).`, { links: c.fix.links }));
      else if (capped && stale) out.push(mk(c.id, "warn", `Last verified on ${verify.sha.slice(0, 7)}, head ${String(verify.head).slice(0, 7)} not verified by a run. Earlier result: ${c.status}. ${c.detail}`, { links: c.fix.links }));
      else if (capped && limits.length) out.push(mk(c.id, "warn", `${c.detail} Not fully verified: ${limits.join("; ")}.`, { links: c.fix.links }));
      else out.push(c);
    }
  }
  // 2. other actions pinned: the workflow-lint gate AND a YAML-parsed scan of the head commit must both agree
  out.push(await otherPinnedCheck({ gh, mk, repo, kind, rules, runPart, verify, loadPins, tree, now, harness }));
  return out;
}

// ---------- parsed scan of the default branch head ----------

// Bounds for reading one repository's workflow tree through the API. Every request and every byte of every
// answer (commit, trees, blobs) counts; running out, a directory with more entries than the scanner's
// LIMITS.maxEntries, or the deadline is "could not verify", never a pass. The first timeout or rate-limit
// answer stops all further requests. `maxBuffer` caps one answer: a 1 MB file is about 1.4 MB as base64,
// and 5000 tree entries are about 1 MB of JSON.
export const TREE_LIMITS = Object.freeze({ maxRequests: 200, maxBytes: 8 * 1024 * 1024, maxBlobBytes: 1024 * 1024, maxEntries: 5000, maxBuffer: 2 * 1024 * 1024, deadlineMs: 60_000 });

class TreeReadError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const readFailure = (res) => (res.kind === "ratelimit" ? "rate limit" : res.kind === "timeout" ? "timeout" : res.kind === "toolarge" ? "answer too large" : res.status ? `HTTP ${res.status}` : clean(res.kind, 20));
const SAFE_NAME = (n) => typeof n === "string" && n.length > 0 && n.length <= 255 && n !== "." && n !== ".." && !/[/\u0000]/.test(n);

// githubTree(gh, repo, commit, limits, now): a { list, read } adapter for lib/workflow-pins.js scanTree that
// reads the repository at ONE commit through the git data API (commit -> trees -> blobs). Everything is
// addressed by SHA, so the scan sees one consistent snapshot; each blob is checked against its git hash.
// Symbolic links (mode 120000) are reported as such and submodules as "submodule"; the scanner refuses both.
// Only parsed tree entries are cached (never blob contents), and every cached tree was paid for from the
// byte budget, so the cache can never hold more than limits.maxBytes of answers.
export function githubTree(gh, repo, commit, limits = TREE_LIMITS, now = Date.now) {
  const L = { ...TREE_LIMITS, ...limits };
  const deadline = now() + L.deadlineMs;
  let requests = 0;
  let bytes = 0;
  let stopped = "";
  const trees = new Map();
  const call = async (path) => {
    if (stopped) throw new TreeReadError(stopped);
    if (now() > deadline) throw new TreeReadError((stopped = "scan timed out"));
    if (++requests > L.maxRequests) throw new TreeReadError((stopped = `more than ${L.maxRequests} GitHub requests`));
    const res = await gh(path, { maxBuffer: L.maxBuffer });
    if (!res.ok) {
      if (res.kind === "ratelimit" || res.kind === "timeout") stopped = readFailure(res);
      throw new TreeReadError(readFailure(res));
    }
    bytes += Number.isFinite(res.bytes) ? res.bytes : Buffer.byteLength(JSON.stringify(res.data ?? null));
    if (bytes > L.maxBytes) throw new TreeReadError((stopped = `more than ${L.maxBytes} bytes to read`));
    if (!res.data || typeof res.data !== "object") throw new TreeReadError("empty answer");
    return res.data;
  };
  const tree = (sha) => {
    if (!trees.has(sha)) {
      trees.set(sha, (async () => {
        const d = await call(`repos/${repo}/git/trees/${sha}`);
        if (d.sha !== sha || !Array.isArray(d.tree)) throw new TreeReadError("unexpected tree");
        if (d.truncated === true) throw new TreeReadError("tree truncated by GitHub");
        if (d.tree.length > L.maxEntries) throw new TreeReadError(`directory too large (more than ${L.maxEntries} entries)`);
        return d.tree.map((e) => {
          if (!e || !SAFE_NAME(e.path) || !isSha(e.sha)) throw new TreeReadError("unusual tree entry");
          const type = e.mode === "120000" ? "symlink" : e.type === "tree" && e.mode === "040000" ? "dir" : e.type === "blob" && (e.mode === "100644" || e.mode === "100755") ? "file" : e.type === "commit" ? "submodule" : "other";
          return { name: e.path, type, size: Number(e.size) || 0, sha: e.sha };
        });
      })().catch((e) => {
        trees.delete(sha); // only trees that were read and paid for stay cached
        throw e;
      }));
    }
    return trees.get(sha);
  };
  let root = null;
  const rootTree = () => {
    root ??= (async () => {
      const d = await call(`repos/${repo}/git/commits/${commit}`);
      if (d.sha !== commit || !d.tree || !isSha(d.tree.sha)) throw new TreeReadError("unexpected commit");
      return d.tree.sha;
    })();
    return root;
  };
  const list = async (path) => {
    if (typeof path !== "string" || path.startsWith("/")) throw new TreeReadError("path outside the repository");
    if (path === "") return tree(await rootTree());
    const i = path.lastIndexOf("/");
    const parent = await list(i < 0 ? "" : path.slice(0, i));
    const e = parent && parent.find((x) => x.name === path.slice(i + 1));
    return e && e.type === "dir" ? tree(e.sha) : null;
  };
  const read = async (path) => {
    const i = path.lastIndexOf("/");
    const parent = await list(i < 0 ? "" : path.slice(0, i));
    const e = parent && parent.find((x) => x.name === path.slice(i + 1));
    if (!e || e.type !== "file") throw new TreeReadError("not a file");
    if (e.size > L.maxBlobBytes) throw new TreeReadError("file too large");
    if (bytes + e.size > L.maxBytes) throw new TreeReadError((stopped = `more than ${L.maxBytes} bytes to read`));
    const d = await call(`repos/${repo}/git/blobs/${e.sha}`);
    if (d.sha !== e.sha || d.encoding !== "base64" || typeof d.content !== "string") throw new TreeReadError("content not readable");
    const buf = Buffer.from(d.content, "base64");
    const hash = createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    if (buf.length !== e.size || hash !== e.sha) throw new TreeReadError("content does not match its hash");
    return buf;
  };
  return { list, read, stats: () => ({ requests, bytes, trees: trees.size, stopped }) };
}

// Scanner problem codes that mean "could not read everything", as opposed to a finding.
const INCOMPLETE_CODES = new Set(["unreadable", "too-large", "too-many-files", "too-deep", "missing"]);
const MAX_LISTED = 10;

// scanHead: { state: "deps", code } | { state: "unread", why } | { state: "done", files, uses, findings, incomplete }
async function scanHead({ gh, repo, sha, loadPins, tree }) {
  if (!isSha(sha)) return { state: "unread", why: "the default branch head commit could not be read" };
  let pins;
  try {
    pins = await loadPins();
  } catch (e) {
    if (typeof (e && e.code) === "string" && e.code.startsWith("HARNESS_DEPS_")) return { state: "deps", code: e.code };
    return { state: "unread", why: "the workflow scanner could not be loaded" };
  }
  let report;
  let adapter;
  try {
    adapter = tree || githubTree(gh, repo, sha, { maxEntries: pins.LIMITS.maxEntries });
    report = await pins.scanTree(adapter);
  } catch {
    return { state: "unread", why: "the workflow scan stopped with an error" };
  }
  const findings = report.problems.filter((p) => !INCOMPLETE_CODES.has(p.code));
  const incomplete = report.problems.filter((p) => INCOMPLETE_CODES.has(p.code));
  return { state: "done", files: report.files.length, uses: report.uses.length, findings, incomplete, stopped: adapter.stats().stopped };
}

const listProblems = (list, withCode) => {
  const shown = list.slice(0, MAX_LISTED).map((p) => `${clean(p.file, 120)}${p.line ? `:${Number(p.line)}` : ""}${withCode ? ` [${clean(p.code, 30)}]` : ""} ${clean(p.message, 200)}`);
  return `${shown.join("; ")}${list.length > MAX_LISTED ? `; and ${list.length - MAX_LISTED} more` : ""}`;
};

// A gate still running counts as "in progress" only when it belongs to a run in progress on the head that is the
// security workflow itself: the harness's own security workflow (by path) or, for a product, a run that calls
// reusable-security.yml from the harness. Anything else is not trusted, exactly as for a completed gate.
async function proveRunningGate({ gh, repo, kind, rules, runPart, gate, lintName, harness }) {
  const sha7 = isSha(runPart.sha) ? runPart.sha.slice(0, 7) : "";
  const untrusted = (why) => ({ state: "warn", why: `The ${lintName} check on ${sha7} ${why}, so it is not trusted.` });
  const runs = (gate.suites || []).map((sid) => (runPart.pending || []).find((r) => r.check_suite_id === sid));
  if (!runs.length || runs.some((r) => !r)) return untrusted("did not come from a run in progress on the head");
  if (kind === "harness") {
    const path = rules.kinds.harness.lintWorkflowPath;
    return runs.every((r) => path && r.path === path) ? gate : untrusted("did not come from the security workflow run");
  }
  for (const r of runs) {
    const d = await gh(`repos/${repo}/actions/runs/${Number(r.id)}`);
    const refs = d.ok && d.data && Array.isArray(d.data.referenced_workflows) ? d.data.referenced_workflows : [];
    const hit = refs.some((w) => {
      const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/([A-Za-z0-9_.-]+)@(.+)$/.exec(String((w && w.path) || ""));
      return m && sameRepo(m[1], harness) && m[2] === "reusable-security.yml";
    });
    if (!hit) return untrusted("could not be tied to the security workflow run");
  }
  return gate;
}

async function otherPinnedCheck({ gh, mk, repo, kind, rules, runPart, verify, loadPins, tree, now, harness }) {
  const id = "workflows-other-unpinned";
  const lintName = rules.kinds[kind].lintCheck;
  let gate = lintGate({ rules, kind, runPart, verify, lintName, now: now() });
  if (gate.state === "running") gate = await proveRunningGate({ gh, repo, kind, rules, runPart, gate, lintName, harness });
  const sha7 = isSha(runPart.sha) ? runPart.sha.slice(0, 7) : "";
  const scan = await scanHead({ gh, repo, sha: runPart.sha, loadPins, tree });
  const findings = scan.state === "done" ? scan.findings : [];
  if (gate.state === "fail" || findings.length) {
    const parts = [];
    if (gate.state === "fail") parts.push(gate.why);
    if (findings.length) parts.push(`The YAML-parsed scan of ${sha7} found ${findings.length} unpinned or unclear reference${findings.length === 1 ? "" : "s"}: ${listProblems(findings, true)}.`);
    if (scan.state === "done" && scan.incomplete.length) parts.push(`Also not read${scan.stopped ? ` (the scan stopped early: ${clean(scan.stopped, 80)})` : ""}: ${listProblems(scan.incomplete, false)}.`);
    return mk(id, "fail", parts.join(" "), { max: 2500 });
  }
  const gateNote = gate.state === "none" ? `The ${lintName} gate has not confirmed it${sha7 ? ` on ${sha7}` : ""}.` : gate.why;
  if (scan.state === "deps") {
    return mk(id, "warn", `Not verified: the harness dependencies are missing or not the locked copy (${clean(scan.code, 40)}), so the workflow files could not be parsed. Run studio update. ${gateNote}`, { command: "studio update" });
  }
  if (scan.state === "unread") return mk(id, "warn", `Not verified: ${scan.why}. ${gateNote}`);
  if (scan.incomplete.length || !scan.files) {
    const what = scan.incomplete.length ? listProblems(scan.incomplete, false) : "no workflow file was found";
    const early = scan.stopped ? ` The scan stopped early: ${clean(scan.stopped, 80)}.` : "";
    return mk(id, "warn", `Not verified: the scan of ${sha7} could not read everything (${what}).${early} Nothing it read was unpinned. ${gateNote}`, { max: 2500 });
  }
  const scanned = `A YAML-parsed scan of ${sha7} read ${scan.files} file${scan.files === 1 ? "" : "s"} and found all ${scan.uses} reference${scan.uses === 1 ? "" : "s"} pinned.`;
  // the scan of the head already passed; a gate still in progress is only mentioned
  if (gate.state !== "pass" && gate.state !== "running") return mk(id, "warn", `${scanned} ${gateNote}`);
  // pinningVerifiable false keeps the old cap: the best result is a warning
  if (rules.pinningVerifiable !== true) return mk(id, "warn", `${gate.why} ${scanned} Pinning is still capped at a warning by pinningVerifiable in config/repo-rules.json.`);
  return mk(id, "pass", `${gate.why} ${scanned}`);
}

// ---------- npm settings ----------

const NPMRC_LINES = ["ignore-scripts=true", `min-release-age=${MIN_AGE_DAYS}`];
const NPMRC_MAX = 64 * 1024;

// deps-npmrc: the root .npmrc at the default branch head switches install scripts off and holds back new
// releases (the same rules lib/product-deps.js enforces in CI). Read through the head snapshot; anything
// that cannot be read is a warning, never a pass.
async function npmrcCheck({ gh, mk, repo, sha, tree }) {
  const id = "deps-npmrc";
  if (!tree) return mk(id, "warn", "The default branch head could not be read, so .npmrc was not checked.");
  const sha7 = sha.slice(0, 7);
  try {
    const root = await tree.list("");
    const pkg = root.find((e) => e.name === "package.json");
    const rc = root.find((e) => e.name === ".npmrc");
    if (!pkg) return mk(id, "info", `There is no package.json at the root of ${sha7}, so the npm settings do not apply.`);
    if (!rc) return mk(id, "fail", `${sha7} has no .npmrc at the root. Add one with ${NPMRC_LINES.join(" and ")}.`, { copy: NPMRC_LINES });
    if (rc.type !== "file") return mk(id, "fail", `.npmrc on ${sha7} is ${rc.type === "symlink" ? "a symbolic link" : "not a regular file"}; it must be a regular file.`, { copy: NPMRC_LINES });
    if (rc.size > NPMRC_MAX) return mk(id, "fail", `.npmrc on ${sha7} is larger than ${NPMRC_MAX} bytes.`);
    const rcText = (await tree.read(".npmrc")).toString("utf8");
    const problems = checkNpmrc(rcText);
    if (problems.length) return mk(id, "fail", `.npmrc on ${sha7}: ${problems.join("; ")}.`, { copy: NPMRC_LINES, max: 1500 });
    // Only the root .npmrc is allowed: one in a workspace or any other folder could change npm's settings
    // when it runs there. One recursive listing of the same commit; a truncated or failed answer warns.
    const all = await gh(`repos/${repo}/git/trees/${sha}?recursive=1`, { maxBuffer: 16 * 1024 * 1024 });
    if (!all.ok || !all.data || !Array.isArray(all.data.tree)) return mk(id, "warn", `The root .npmrc on ${sha7} is correct, but the folders could not be listed to look for other .npmrc files (${readFailure(all)}). Run the check again later.`);
    if (all.data.truncated === true) return mk(id, "warn", `The root .npmrc on ${sha7} is correct, but GitHub truncated the file list, so other .npmrc files could not all be looked for.`);
    // Any spelling counts (".NPMRC" is the same file on a case-insensitive disk); at the root, only the
    // exact name is allowed.
    const isOther = (p) => p.split("/").at(-1).toLowerCase() === ".npmrc" && (p.includes("/") || p !== ".npmrc");
    const nested = all.data.tree.filter((e) => e && typeof e.path === "string" && isOther(e.path) && !e.path.split("/").includes("node_modules")).map((e) => clean(e.path, 120));
    if (nested.length) return mk(id, "fail", `Only the root file named exactly .npmrc is allowed, but ${sha7} also has: ${nested.slice(0, 10).join(", ")}${nested.length > 10 ? `, and ${nested.length - 10} more` : ""}. Remove them.`, { max: 1500 });
    const notifier = updateNotifierState(rcText);
    if (notifier !== "ok") return mk(id, "warn", `.npmrc on ${sha7} sets ignore-scripts=true and min-release-age, but not ${UPDATE_NOTIFIER_LINE} (npm would check for a new npm version after every command). ${updateNotifierAdvice(notifier).replace(/^./, (c) => c.toUpperCase())}.`, { copy: [UPDATE_NOTIFIER_LINE] });
    return mk(id, "pass", `.npmrc on ${sha7} sets ignore-scripts=true and min-release-age of at least ${MIN_AGE_DAYS} days, with no other registry and no credentials.`);
  } catch (e) {
    return mk(id, "warn", `Could not read .npmrc on ${sha7} (${clean(e && e.message, 80)}). Run the check again later.`);
  }
}

// ---------- token permissions ----------

function tokenPermissionsCheck(mk, res) {
  const id = "workflows-token-permissions";
  if (!res.ok && (res.kind === "forbidden" || res.kind === "notfound")) {
    return mk(id, "manual", `This account cannot read the workflow token settings (HTTP ${res.status || (res.kind === "forbidden" ? 403 : 404)}; GitHub shows them to admins only). Check them by hand with the steps below.`, { reason: "admin-only" });
  }
  if (!res.ok) return unreadable(mk, id, res, "the workflow token settings");
  const d = res.data || {};
  const perm = d.default_workflow_permissions;
  const approve = d.can_approve_pull_request_reviews;
  if ((perm !== "read" && perm !== "write") || typeof approve !== "boolean") {
    return mk(id, "warn", "GitHub's answer did not include both workflow token settings, so they could not be verified. Check them by hand.");
  }
  const bad = [];
  if (perm === "write") bad.push("the default workflow token can read and write");
  if (approve) bad.push("GitHub Actions may create and approve pull requests");
  if (bad.length) return mk(id, "fail", `${bad.join("; ")}. Set the default to read-only and turn approval off.`);
  return mk(id, "pass", "The default workflow token is read-only, and GitHub Actions cannot create or approve pull requests.");
}

// ---------- default branch ----------

const isSha = (s) => typeof s === "string" && SHA_RE.test(s);
const fromActions = (c) => c && c.app && c.app.id === ACTIONS_APP;

const wfKey = (r) => r.workflow_id ?? r.name;

async function runChecks({ gh, mk, repo, branch, rules, now }) {
  const head = await gh(`repos/${repo}/branches/${enc(branch)}`);
  const empty = (checks) => ({ checks, sha: "", runs: [], checkRuns: null, limits: [], running: [], pending: [], prev: null });
  if (!head.ok) return empty([unreadable(mk, "main-runs", head, "the default branch"), unreadable(mk, "coverage", head, "the default branch")]);
  const sha = head.data && head.data.commit && head.data.commit.sha;
  if (!isSha(sha)) return empty([mk("main-runs", "warn", "The default branch head could not be read."), mk("coverage", "warn", "The default branch head could not be read.")]);
  const res = await gh(`repos/${repo}/actions/runs?branch=${enc(branch)}&event=push&head_sha=${sha}&per_page=100`);
  if (!res.ok) return { ...empty([unreadable(mk, "main-runs", res, "the workflow runs"), unreadable(mk, "coverage", res, "the workflow runs")]), sha };
  const rawRuns = Array.isArray(res.data && res.data.workflow_runs) ? res.data.workflow_runs : [];
  const all0 = rawRuns.filter(
    (r) => r && r.head_sha === sha && r.event === "push" && sameRepo(r.head_repository && r.head_repository.full_name, repo),
  );
  const runs = all0.filter((r) => r.status === "completed");
  const pending = all0.filter((r) => r.status !== "completed");
  // anything that makes the run list or the check list incomplete caps the run-based checks at warn
  const limits = [];
  if (Number(res.data && res.data.total_count) > rawRuns.length) limits.push("the run list is longer than one page");
  // A run in progress is not a result: the checks report the last completed result and only mention the newer run.
  // Only a run going past RUN_STUCK_MS is a problem (warn).
  const stuck = pending.filter((r) => stuckSince(r.run_started_at || r.created_at, now()));
  const running = pending.filter((r) => !stuck.includes(r));
  if (stuck.length) limits.push(`${stuck.length} run${stuck.length === 1 ? "" : "s"} on the head still running after more than 60 minutes`);
  // the one extra request: the newest earlier commit's completed runs, only when the head has runs in progress
  let prev = null;
  if (running.length) {
    const pr = await gh(`repos/${repo}/actions/runs?branch=${enc(branch)}&event=push&status=completed&per_page=30`);
    prev = { res: pr, sha: "", runs: [] };
    const list = pr.ok && Array.isArray(pr.data && pr.data.workflow_runs) ? pr.data.workflow_runs.filter((r) => r && isSha(r.head_sha) && r.head_sha !== sha && r.event === "push" && sameRepo(r.head_repository && r.head_repository.full_name, repo)) : [];
    if (list.length) {
      prev.sha = list[0].head_sha;
      prev.runs = list.filter((r) => r.head_sha === prev.sha);
    }
  }
  const sha7 = sha.slice(0, 7);
  const prevFailed = Boolean(prev && !prev.res.ok);
  const note = running.length ? ` A newer run is in progress on ${sha7} (${names(running)}).` : "";
  const doneKeys = new Set(runs.map(wfKey));
  const carried = running.length ? prev.runs.filter((r) => running.some((p) => wfKey(p) === wfKey(r)) && !doneKeys.has(wfKey(r))) : [];
  const evalRuns = [...runs, ...carried];
  const checks = [];
  if (!runs.length && stuck.length) {
    checks.push(mk("main-runs", "warn", `Default branch head ${sha7} has been running for more than 60 minutes (${names(stuck)}), so it looks stuck.`));
  } else if (!evalRuns.length && running.length && prevFailed) {
    checks.push(mk("main-runs", "warn", `Checks are still running on ${sha7} (${names(running)}) and the earlier result could not be read (${readFailure(prev.res)}). Run the check again later.`));
  } else if (!evalRuns.length && running.length) {
    checks.push(mk("main-runs", "info", `First run in progress on ${sha7} (${names(running)}); there is no earlier result yet. It will show when the run finishes.`));
  } else if (!evalRuns.length) {
    const when = Date.parse(head.data.commit && head.data.commit.commit && head.data.commit.commit.committer && head.data.commit.commit.committer.date);
    const old = Number.isNaN(when) || now() - when > 30 * 60_000;
    checks.push(mk("main-runs", old ? "warn" : "info", `No completed push run for the default branch head ${sha7}${Number.isNaN(when) ? " (its age is unknown)" : old ? " although the commit is more than 30 minutes old" : " yet (the commit is recent, so it may still be running)"}. Check that a workflow runs on push to the default branch.`));
  } else {
    // one result per workflow (by id, not display name): two workflows may share a name
    const seen = new Map();
    for (const r of evalRuns) if (!seen.has(r.workflow_id ?? `${r.name}#${r.id}`)) seen.set(r.workflow_id ?? `${r.name}#${r.id}`, r);
    const all = [...seen.values()];
    const bad = all.filter((r) => BAD_CONCLUSIONS.has(r.conclusion));
    const odd = all.filter((r) => !BAD_CONCLUSIONS.has(r.conclusion) && !GOOD_CONCLUSIONS.has(r.conclusion));
    const anySuccess = all.some((r) => r.conclusion === "success");
    const summary = all.map((r) => `${clean(r.name, 60)}: ${clean(r.conclusion, 20)}${carried.includes(r) ? ` (on ${r.head_sha.slice(0, 7)})` : ""}`).join(", ");
    const links = [...bad, ...odd].filter((r) => typeof r.html_url === "string" && r.html_url.startsWith("https://github.com/")).map((r) => ({ label: `Open run: ${clean(r.name, 60)}`, url: r.html_url }));
    const text = `Default branch head ${sha7}: ${summary}.${note}`;
    if (bad.length) checks.push(mk("main-runs", "fail", text, { links }));
    else if (odd.length) checks.push(mk("main-runs", "warn", text, { links }));
    else if (!anySuccess) checks.push(mk("main-runs", "warn", `${text} No CI completed on this commit: every run was skipped or neutral.`, { links }));
    else if (prevFailed) checks.push(mk("main-runs", "warn", `${text} The earlier result for the workflow still running could not be read (${readFailure(prev.res)}).`, { links }));
    else if (limits.length) checks.push(mk("main-runs", "warn", `${text} Not fully verified: ${limits.join("; ")}.`, { links }));
    else checks.push(mk("main-runs", "pass", text));
  }
  const cr = await gh(`repos/${repo}/commits/${sha}/check-runs?per_page=100`);
  let checkRuns = null;
  if (!cr.ok) checks.push(unreadable(mk, "coverage", cr, "the check runs"));
  else {
    const list = Array.isArray(cr.data && cr.data.check_runs) ? cr.data.check_runs : [];
    checkRuns = list;
    if (Number(cr.data && cr.data.total_count) > list.length) limits.push("the check list is longer than one page");
    const named = list.filter((c) => c && rules.coverageCheckNames.includes(c.name));
    const truncated = Number(cr.data && cr.data.total_count) > list.length;
    const nm = clean(named[0] && named[0].name, 60);
    if (named.some((c) => !fromActions(c))) checks.push(mk("coverage", "warn", `A check called ${nm} on ${sha7} was not reported by GitHub Actions, so its result is not trusted.`));
    else if (!named.length) checks.push(mk("coverage", truncated ? "warn" : "info", truncated ? "The check list is longer than one page and no coverage-check was in it." : `No coverage-check run on the default branch head ${sha7}.`));
    // a completed failure on the head fails at once, whatever else is still running
    else if (named.some((c) => c.status === "completed" && c.conclusion !== "success")) checks.push(mk("coverage", "fail", `${nm} did not pass on ${sha7}.`));
    else if (named.some((c) => c.status !== "completed")) {
      const going = named.filter((c) => c.status !== "completed");
      const tied = going.every((c) => c.check_suite && running.some((p) => p.check_suite_id === c.check_suite.id));
      if (going.some((c) => stuckSince(checkAge(c, pending), now()))) checks.push(mk("coverage", "warn", `${nm} has been running on ${sha7} for more than 60 minutes, so it looks stuck.`));
      else if (!tied) checks.push(mk("coverage", "warn", `${nm} is running on ${sha7}, but it does not belong to a run in progress on that commit, so it is not trusted.`));
      else if (named.some((c) => c.status === "completed")) checks.push(mk("coverage", "info", `${nm}: ${named.filter((c) => c.status === "completed").length} of ${named.length} passed on ${sha7}; the rest are still running.`));
      else if (prevFailed) checks.push(mk("coverage", "warn", `${nm} is running on ${sha7} and the earlier result could not be read (${readFailure(prev.res)}). Run the check again later.`));
      else {
        // last known result: the same check on the newest earlier commit with completed runs
        const p7 = prev.sha ? prev.sha.slice(0, 7) : "";
        let pc = null;
        if (prev.sha) pc = await gh(`repos/${repo}/commits/${prev.sha}/check-runs?per_page=100`);
        const pl = pc && pc.ok && Array.isArray(pc.data && pc.data.check_runs) ? pc.data.check_runs : null;
        const pn = pl ? pl.filter((c) => c && rules.coverageCheckNames.includes(c.name)) : [];
        if (!prev.sha) checks.push(mk("coverage", "info", `First ${nm} run in progress on ${sha7}; there is no earlier result yet.`));
        else if (!pl) checks.push(mk("coverage", "warn", `${nm} is running on ${sha7} and the earlier result on ${p7} could not be read (${readFailure(pc)}). Run the check again later.`));
        else if (Number(pc.data.total_count) > pl.length) checks.push(mk("coverage", "warn", `${nm} is running on ${sha7}; the earlier check list on ${p7} is longer than one page, so it is not fully verified.`));
        else if (!pn.length) checks.push(mk("coverage", "info", `First ${nm} run in progress on ${sha7}; ${p7} had no coverage-check to compare with.`));
        else if (!pn.every((c) => fromActions(c) && c.status === "completed")) checks.push(mk("coverage", "warn", `${nm} is running on ${sha7}; the earlier result on ${p7} could not be established (not completed or not reported by GitHub Actions).`));
        else {
          const suites = new Set(prev.runs.map((r) => r.check_suite_id));
          const good = pn.every((c) => c.conclusion === "success") && pn.every((c) => c.check_suite && suites.has(c.check_suite.id));
          checks.push(mk("coverage", good ? "pass" : "fail", good ? `${nm} passed on ${p7}; a newer run is in progress on ${sha7}.` : `${nm} did not pass on ${p7} (the last completed result); a newer run is in progress on ${sha7}.`));
        }
      }
    }
    else if (named.every((c) => c.conclusion === "success")) {
      const suites = new Set(runs.map((r) => r.check_suite_id));
      const untied = named.filter((c) => !(c.check_suite && suites.has(c.check_suite.id)));
      if (untied.length) checks.push(mk("coverage", "warn", `${nm} passed on ${sha7}, but it does not belong to a completed push run on that commit, so it is not trusted.`));
      else if (limits.length) checks.push(mk("coverage", "warn", `${nm} passed on ${sha7}. Not fully verified: ${limits.join("; ")}.`));
      else checks.push(mk("coverage", "pass", `${nm} passed on ${sha7}.${note}`));
    }
    else checks.push(mk("coverage", "fail", `${nm} did not pass on ${sha7}.`));
  }
  return { checks, sha, runs, checkRuns, limits, running, pending, prev };
}

// ---------- one repository ----------

export async function checkRepo(repo, ctx) {
  const { gh, rules, catalogue, harness, loadPins = loadWorkflowPins } = ctx;
  const mk = makeBuilder(repo, catalogue);
  const kind = sameRepo(repo, harness) ? "harness" : "product";
  // `meta` = {repoId, ownerId, defaultBranch} once GitHub reported them. Director confirmations (ctx.confirmations,
  // already read strictly) apply here and nowhere else: lib/confirmations.js decides which still hold.
  const result = (checks, meta = {}) => {
    const list = meta.repoId ? applyConfirmations({ checks, ...meta, catalogue, records: ctx.confirmations, now: (ctx.now || Date.now)() }) : checks;
    return { repo, kind, ...meta, ...summarise(list), checks: list };
  };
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
  const branch = typeof d.default_branch === "string" ? d.default_branch : "";
  const meta = {};
  if (Number.isSafeInteger(d.id) && d.id > 0) meta.repoId = d.id;
  const owner = d.owner && typeof d.owner === "object" ? d.owner.id : undefined;
  if (Number.isSafeInteger(owner) && owner > 0) meta.ownerId = owner;
  if (branch && branch.length <= 255 && !/[\u0000-\u001f\u007f-\u009f]/.test(branch)) meta.defaultBranch = branch;
  const checks = [mk("access", "info", `Reachable. Visibility: ${d.private === true ? "private" : d.visibility || "public"}. Default branch: ${clean(d.default_branch, 60) || "unknown"}.`)];
  if (!branch) {
    checks.push(mk("rules-required-checks", "warn", "GitHub did not report a default branch name, so the branch checks were not run."));
    return result(checks, meta);
  }
  // Any valid branch name is accepted and URL-encoded for paths and queries; control characters are flagged.
  if (/[\u0000-\u001f\u007f]/.test(branch)) checks.push(mk("rules-required-checks", "warn", "The default branch name contains control characters; it is URL-encoded for the requests, but check the name by hand."));
  const required = rules.kinds[kind].requiredChecks;
  const sa = d.security_and_analysis && typeof d.security_and_analysis === "object" ? d.security_and_analysis : null;
  const now = ctx.now || Date.now;
  const [rulesRes, runPart, sbom, alerts, fixes, tokenPerms] = await Promise.all([
    gh(`repos/${repo}/rules/branches/${enc(branch)}`),
    runChecks({ gh, mk, repo, branch, rules, now }),
    gh(`repos/${repo}/dependency-graph/sbom`),
    gh(`repos/${repo}/vulnerability-alerts`),
    gh(`repos/${repo}/automated-security-fixes`),
    gh(`repos/${repo}/actions/permissions/workflow`),
  ]);
  // One snapshot of the head commit, shared by the workflow scan and the .npmrc check.
  const tree = isSha(runPart.sha) ? githubTree(gh, repo, runPart.sha) : null;
  const wf = await workflowChecks({ gh, mk, repo, kind, branch, rules, harness, runPart, loadPins, tree, now });
  const npmrc = await npmrcCheck({ gh, mk, repo, sha: runPart.sha, tree });
  let rs = { checks: [], inactive: new Set(), active: new Set() };
  if (rulesRes.ok) rs = await rulesetChecks(gh, mk, repo, (Array.isArray(rulesRes.data) ? rulesRes.data : []).filter(Boolean));
  checks.push(...ruleChecks(mk, rulesRes, required, rules, rs, runPart.checkRuns), ...rs.checks, ...wf, npmrc, tokenPermissionsCheck(mk, tokenPerms), ...runPart.checks);
  // Dependency graph: the SBOM endpoint answers 200 only when the graph is on; a readable repo that answers 404 has it off.
  if (sbom.ok) checks.push(mk("dependency-graph", "pass", "The SBOM endpoint answers, so the dependency graph is on."));
  else if (sbom.kind === "notfound") checks.push(mk("dependency-graph", "fail", "The SBOM endpoint answers 404 for a repository this account can read: the dependency graph is off."));
  else checks.push(unreadable(mk, "dependency-graph", sbom, "the dependency graph"));
  const setting = (id, key, label) => {
    const v = sa && sa[key] && sa[key].status;
    if (v === "enabled") checks.push(mk(id, "pass", `${label} is enabled.`));
    else if (v === "disabled") checks.push(mk(id, "fail", `${label} is disabled.`));
    // security_and_analysis missing as a whole: GitHub hides it from non-admins. Present without this key: GitHub
    // left this one setting out, which is not the admin-only case and is never confirmable.
    else if (sa) checks.push(mk(id, "manual", `${label} was not reported by GitHub, although the other security settings were. Check it by hand and confirm it is enabled.`, { reason: "not-reported" }));
    else checks.push(mk(id, "manual", `${label} is not visible to this account (GitHub shows it to admins only). Check it by hand and confirm it is enabled.`, { reason: "admin-only" }));
  };
  setting("secret-scanning", "secret_scanning", "Secret scanning");
  setting("push-protection", "secret_scanning_push_protection", "Push protection");
  const viaApi = (id, res, label) => {
    if (res.ok) checks.push(mk(id, "pass", `${label} is enabled.`));
    else if (res.kind === "notfound" && sa) checks.push(mk(id, "fail", `${label} is not enabled.`));
    else if (res.kind === "notfound") checks.push(mk(id, "manual", `${label}: GitHub answers 404 both when it is off and when this account may not see it. Check it by hand and confirm it is enabled.`, { reason: "admin-only-404" }));
    else checks.push(unreadable(mk, id, res, label));
  };
  viaApi("dependabot-alerts", alerts, "Dependabot alerts");
  if (sa && sa.dependabot_security_updates && sa.dependabot_security_updates.status) setting("dependabot-updates", "dependabot_security_updates", "Dependabot security updates");
  else if (fixes.ok) {
    const f = fixes.data || {};
    if (f.enabled === true && f.paused !== true) checks.push(mk("dependabot-updates", "pass", "Dependabot security updates are enabled."));
    else if (f.enabled === true) checks.push(mk("dependabot-updates", "warn", "Dependabot security updates are enabled but paused."));
    else if (f.enabled === false) checks.push(mk("dependabot-updates", "fail", "Dependabot security updates are not enabled."));
    else checks.push(mk("dependabot-updates", "warn", "Whether Dependabot security updates are enabled could not be verified: the answer had no enabled value."));
  } else viaApi("dependabot-updates", fixes, "Dependabot security updates");
  if (d.delete_branch_on_merge === true) checks.push(mk("auto-delete-branches", "pass", "Head branches are deleted automatically after a pull request merges."));
  else if (d.delete_branch_on_merge === false) checks.push(mk("auto-delete-branches", "warn", "Head branches are not deleted after merge, so stale branches pile up."));
  else checks.push(mk("auto-delete-branches", "manual", "GitHub did not report this setting to this account. Check it by hand.", { reason: "not-reported" }));
  // The read-only GitHub token (lib/github-admin-read.js), when stored: it reads the settings GitHub hides from
  // this account; whatever it cannot read conclusively stays "needs you".
  if (!ctx.admin) return result(checks, meta);
  const rulesetIds = rulesRes.ok ? [...new Set((Array.isArray(rulesRes.data) ? rulesRes.data : []).map((r) => r && r.ruleset_id).filter((i) => Number.isInteger(i) && i > 0))] : [];
  return result(await adminReadChecks({ admin: ctx.admin, mk, repo, repoId: meta.repoId, checks, rulesetIds }), meta);
}

// Checks every repository. Once GitHub reports a rate limit, remaining calls are skipped and show as warnings.
export async function checkAll(repos, { gh, rules, catalogue, harness, loadPins, concurrency = 4, floor = RATE_FLOOR, now = () => new Date(), confirmations = [], admin = null }) {
  let tripped = false;
  const limitedGh = limited(gh, concurrency);
  const guarded = async (path, opts) => {
    if (tripped) return err("ratelimit", 0, "skipped after a rate limit");
    const r = await limitedGh(path, opts);
    if (r.kind === "ratelimit") tripped = true;
    return r;
  };
  const rl = await gh("rate_limit");
  const remaining = rl.ok && rl.data && rl.data.resources && rl.data.resources.core ? Number(rl.data.resources.core.remaining) : NaN;
  if (Number.isFinite(remaining) && remaining < floor) tripped = true;
  const results = await Promise.all(repos.map((r) => checkRepo(r, { gh: guarded, rules, catalogue, harness, loadPins, confirmations, admin, now: () => now().getTime() })));
  const report = { at: now().toISOString(), repos: results };
  if (admin) report.adminToken = slimToken(admin.state());
  return report;
}

function err(kind, status = 0, message = "") {
  return { ok: false, status, kind, data: null, message };
}

export function overall(report) {
  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 };
  for (const r of report.repos) counts[r.status === "pass" ? "pass" : r.status]++;
  return counts;
}

// ---------- text output and cache ----------

const day = (iso) => String(iso).slice(0, 10);
const expiresNote = (iso, now) => {
  const n = daysLeft(iso, now);
  return n <= EXPIRY_NOTICE_DAYS ? `; confirmation expires in ${n} day${n === 1 ? "" : "s"}` : "";
};

// renderText: "need you" counts only what is not confirmed; confirmed checks are counted and shown apart.
export function renderText(report) {
  const lines = [];
  const now = Date.parse(report.at) || Date.now();
  for (const r of report.repos) {
    const confirmed = r.counts.confirmed || 0;
    lines.push(`${r.repo} (${r.kind}): ${r.status.toUpperCase()}  ${r.counts.pass} pass, ${r.counts.warn} warn, ${r.counts.fail} fail, ${r.counts.manual - confirmed} need you, ${confirmed ? `${confirmed} confirmed by you, ` : ""}${r.counts.info} info`);
    for (const c of r.checks) {
      const label = c.status === "manual" ? (c.confirmation ? "CONFIRMED" : "NEEDS YOU") : c.status.toUpperCase();
      lines.push(`  ${label.padEnd(9)} ${c.title}: ${c.detail}`);
      if (c.confirmation) lines.push(`            confirmed by you until ${day(c.confirmation.expiresAt)}${expiresNote(c.confirmation.expiresAt, now)}`);
      if (c.status !== "pass" && c.status !== "info") {
        if (c.fix.command) lines.push(`            run: ${c.fix.command}`);
        if (c.fix.copy) lines.push(`            exact names: ${c.fix.copy.join(" | ")}`);
        if (c.fix.url) lines.push(`            settings: ${c.fix.url}`);
      }
      if (c.confirmable && !c.confirmation) lines.push(`            the Director can record a check by hand: studio confirm repo ${r.repo} ${c.id}`);
    }
  }
  return lines.join("\n");
}

// slimRepo: what the cache keeps of one repository. With confirmed checks it also keeps each one's check id
// and expiry (and the repository id), so doctor expires each confirmation on its own date and studio confirm
// --clear/--prune can drop one at once.
function slimRepo(r) {
  const out = { repo: r.repo, kind: r.kind, status: r.status, counts: r.counts };
  if (Number.isSafeInteger(r.repoId)) out.repoId = r.repoId;
  const confirmed = (Array.isArray(r.checks) ? r.checks : []).filter((c) => c && c.status === "manual" && c.confirmation);
  if (confirmed.length) out.confirmations = confirmed.map((c) => ({ checkId: c.id, expiresAt: c.confirmation.expiresAt }));
  return out;
}

// atLeastManual: the status once a confirmed check needs you again.
const atLeastManual = (s) => (RANK[s] < RANK.manual ? "manual" : s);

// The cache keeps only what doctor shows; written with exclusive create, then renamed into place.
export function writeCache(file, report) {
  if (!file) return;
  const slim = { at: report.at, repos: report.repos.map(slimRepo) };
  const token = slimToken(report.adminToken && { ...report.adminToken, present: true });
  if (token) slim.adminToken = token;
  writeSlim(file, slim);
}

function writeSlim(file, slim) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(slim), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch {
    try { unlinkSync(tmp); } catch { /* nothing to remove */ }
  }
}

// readCacheText: the cache file's text, or null. Only a regular file of at most MAX_CACHE_BYTES is read:
// a symbolic link is refused (lstat, then O_NOFOLLOW), and the open never blocks (O_NONBLOCK), so a FIFO
// planted at the path cannot hang the Console or `studio doctor`; anything that is not a regular file is
// refused before any read.
export const MAX_CACHE_BYTES = 1024 * 1024;
function readCacheText(file) {
  let fd;
  try {
    const first = lstatSync(file);
    if (!first.isFile() || first.size > MAX_CACHE_BYTES) return null;
    fd = openSync(file, FS.O_RDONLY | FS.O_NONBLOCK | FS.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_CACHE_BYTES || st.ino !== first.ino || st.dev !== first.dev) return null;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// readCache: validated and coerced; anything unexpected is dropped.
export function readCache(file) {
  try {
    if (!file) return null;
    const raw = readCacheText(file);
    if (raw === null) return null;
    const d = JSON.parse(raw);
    if (!d || !Array.isArray(d.repos)) return null;
    const at = Date.parse(d.at);
    const repos = [];
    for (const r of d.repos) {
      if (!r || !isValidRepo(r.repo) || !STATUSES.includes(r.status)) continue;
      const counts = {};
      for (const k of [...STATUSES, "confirmed"]) counts[k] = Math.max(0, Math.trunc(Number(r.counts && r.counts[k])) || 0);
      counts.confirmed = Math.min(counts.confirmed, counts.manual);
      const out = { repo: r.repo, kind: r.kind === "harness" ? "harness" : "product", status: r.status, counts };
      if (Number.isSafeInteger(r.repoId) && r.repoId > 0) out.repoId = r.repoId;
      if (counts.confirmed) {
        // each confirmed check needs its id and expiry; one without them counts as needing you
        const list = (Array.isArray(r.confirmations) ? r.confirmations : [])
          .filter((x) => x && typeof x.checkId === "string" && /^[a-z0-9-]{1,40}$/.test(x.checkId) && !Number.isNaN(Date.parse(x.expiresAt)))
          .slice(0, counts.confirmed)
          .map((x) => ({ checkId: x.checkId, expiresAt: new Date(Date.parse(x.expiresAt)).toISOString() }));
        if (list.length < counts.confirmed) out.status = atLeastManual(out.status);
        counts.confirmed = list.length;
        if (list.length) out.confirmations = list;
      }
      repos.push(out);
    }
    const out = { at: Number.isNaN(at) ? "" : new Date(at).toISOString(), repos };
    const token = d.adminToken && typeof d.adminToken === "object" ? slimToken({ ...d.adminToken, present: true }) : undefined;
    if (token) out.adminToken = token;
    return out;
  } catch {
    return null;
  }
}

// dropCachedConfirmations FILE REMOVED: after studio confirm --clear or --prune, the cached summary stops
// counting the removed confirmations ([{repoId, checkId, repo?}]) at once: each one needs you again. An entry
// written without repoId (an older version) that matches a removed one by repository name cannot tell which
// check it was, so it counts nothing as confirmed and needs you. Best effort; the next studio repo check writes
// the whole summary anyway. Returns how many entries changed.
export function dropCachedConfirmations(file, removed) {
  const cache = readCache(file);
  if (!cache || !Array.isArray(removed) || !removed.length) return 0;
  let dropped = 0;
  for (const r of cache.repos) {
    if (r.repoId === undefined) {
      if (!r.counts.confirmed && !r.confirmations) continue;
      if (!removed.some((g) => typeof g.repo === "string" && g.repo === r.repo)) continue;
      dropped++;
      r.counts.confirmed = 0;
      r.status = atLeastManual(r.status);
      delete r.confirmations;
      continue;
    }
    if (!r.confirmations) continue;
    const keep = r.confirmations.filter((x) => !removed.some((g) => g.repoId === r.repoId && g.checkId === x.checkId));
    const n = r.confirmations.length - keep.length;
    if (!n) continue;
    dropped += n;
    r.counts.confirmed -= n;
    r.status = atLeastManual(r.status);
    if (keep.length) r.confirmations = keep;
    else delete r.confirmations;
  }
  if (dropped) writeSlim(file, cache);
  return dropped;
}

// doctorLines: one tab-separated line per managed repository for `studio doctor`:
//   status, repo, summary, age, checked-at (ISO, empty when unknown)
// These are pointers to the repository's own results (studio repo check, the Console's repository
// page), not checks with a fix of their own.
export function doctorLines(repos, cache, now = Date.now()) {
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  return repos.map((repo) => {
    const r = cache && cache.repos.find((x) => x.repo === repo);
    if (!r) return `info\t${repo}\tnot checked yet\t\t`;
    const t = Date.parse(cache.at);
    const age = Number.isNaN(t) ? "at an unknown time" : `${Math.max(0, Math.round((now - t) / 3_600_000))}h ago`;
    const c = r.counts;
    // Each confirmation counts only until its own expiry; one that has expired needs you again.
    const held = (r.confirmations || []).filter((x) => Date.parse(x.expiresAt) > now).map((x) => x.expiresAt).sort();
    const confirmed = Math.min(held.length, c.confirmed || 0);
    const status = confirmed < (c.confirmed || 0) ? atLeastManual(r.status) : r.status;
    const soon = confirmed ? expiresNote(held[0], now) : "";
    const needYou = c.manual - confirmed;
    const parts = [];
    if (c.fail) parts.push(n(c.fail, "failing", "failing"));
    if (c.warn) parts.push(n(c.warn, "warning", "warnings"));
    if (needYou) parts.push(n(needYou, "needs you", "need you"));
    let summary = parts.length ? parts.join(", ") : `all ${c.pass} pass`;
    if (confirmed) summary += `, ${confirmed} confirmed by you${soon ? ` (${soon.slice(2)})` : ""}`;
    const map = { pass: "pass", info: "pass", warn: "warn", fail: "warn", manual: "manual" };
    return `${map[status]}\t${repo}\t${summary}\t${age}\t${Number.isNaN(t) ? "" : new Date(t).toISOString()}`;
  });
}

// ---------- CLI ----------

// NOW (ms) is injectable so tests never depend on the real clock.
export async function main(argv, env = process.env, { gh, out = (s) => process.stdout.write(s), err: errOut = (s) => process.stderr.write(s), now = Date.now, loadPins, autofix, readToken, fetchImpl } = {}) {
  const [cmd, ...rest] = argv;
  const cacheFile = env.STUDIO_REPO_CACHE || "";
  const { repos: configured, invalid } = parseRepoList(env.STUDIO_REPOS);
  if (cmd === "doctor-lines") {
    out(`${doctorLines(configured, readCache(cacheFile), now()).join("\n")}${configured.length ? "\n" : ""}`);
    return 0;
  }
  if (cmd === "doctor-token") {
    // One tab-separated line for studio doctor: status, title, detail, fix (from the last check's summary).
    const cache = readCache(cacheFile);
    const h = tokenHealth(cache && cache.adminToken, now());
    const age = cache && cache.adminToken && cache.at ? ` (checked ${Math.max(0, Math.round((now() - Date.parse(cache.at)) / 3_600_000))}h ago)` : "";
    out(`${[h.status, `${h.title}${age}`, h.detail, h.fix].map((s) => String(s).replace(/[\t\n]/g, " ")).join("\t")}\n`);
    return 0;
  }
  if (cmd !== "check") {
    errOut("usage: studio repo check [owner/name] [--json]\n");
    return 2;
  }
  const json = rest.includes("--json");
  // --autofix (the Console's periodic check): self-fixing checks open or merge their pull requests, when
  // STUDIO_REPO_AUTOFIX is not off (lib/repo-fix.js).
  const fixing = rest.includes("--autofix") && env.STUDIO_REPO_AUTOFIX !== "off";
  // --admin-token-stdin: lib/repos.sh pipes the read-only GitHub token (or nothing) on stdin.
  const tokenStdin = rest.includes("--admin-token-stdin");
  const names = rest.filter((a) => a !== "--json" && a !== "--autofix" && a !== "--admin-token-stdin");
  if (names.length > 1 || names.some((n) => n.startsWith("-"))) {
    errOut("usage: studio repo check [owner/name] [--json] [--autofix]\n");
    return 2;
  }
  let repos = configured;
  if (names.length) {
    if (!isValidRepo(names[0])) {
      errOut("not a valid repository name; use owner/name (letters, digits, _ . -)\n");
      return 2;
    }
    repos = [names[0]];
  }
  if (repos.length > MAX_REPOS) {
    errOut(`too many managed repositories (${repos.length}); the limit is ${MAX_REPOS}\n`);
    return 2;
  }
  if (invalid.length && !names.length) errOut(`ignoring invalid STUDIO_REPOS entries: ${invalid.map((s) => clean(s, 40)).join(", ")}\n`);
  if (!repos.length) {
    errOut("no managed repositories. Add one with: studio repo add owner/name\n");
    if (json) out(`${JSON.stringify({ at: new Date(now()).toISOString(), repos: [] })}\n`);
    return 0;
  }
  const harness = await detectHarness(env);
  const ghRun = gh || makeGh({ timeoutMs: Number(env.STUDIO_REPO_TIMEOUT_MS) || 20_000 });
  // The token is used only for managed repositories (STUDIO_REPOS), never for a name given on the command line alone.
  const token = tokenStdin ? await (readToken || (() => readTokenStream(process.stdin)))() : "";
  const admin = makeAdminReader({ token, managed: configured, env, ...(fetchImpl ? { fetchImpl } : {}) });
  const report = await checkAll(repos, {
    gh: ghRun,
    rules: loadJson("repo-rules.json"),
    catalogue: loadJson("repo-checks.json"),
    harness,
    loadPins, // the workflow scanner loader; undefined means the real one (lib/workflow-pins-loader.js)
    // Director confirmations (studio confirm), read strictly; none when the state dir is not given.
    confirmations: loadValid(env.STUDIO_STATE_DIR, now()),
    now: () => new Date(now()),
    admin,
  });
  if (fixing && harness) {
    try {
      const run = autofix || (await import("./repo-fix.js")).autofixFromEnv;
      await run(report, { env, gh: ghRun });
    } catch (e) {
      errOut(`self-fix did not run: ${clean(e && e.message, 200)}\n`);
    }
  }
  if (!names.length) writeCache(cacheFile, report);
  out(json ? `${JSON.stringify(report, null, 2)}\n` : `${renderText(report)}\n`);
  return report.repos.some((r) => r.status === "fail") ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Set the exit code and let stdout drain; an immediate exit could cut a large JSON report short in a pipe.
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

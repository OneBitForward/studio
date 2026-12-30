// The read-only GitHub token (secret `github-admin-read`): reads the six repository settings GitHub shows to
// admins only, so `studio repo check` can verify them instead of asking the Director to confirm them by hand.
//
// Rules this module enforces (docs/repo-health.md, "The read-only GitHub token"):
// - The token arrives on stdin from `studio secrets` (lib/repos.sh) and lives only in a closure here. It is
//   never put in the environment, argv, a result, a message, the cache or a thrown error.
// - Only a fine-grained personal access token (github_pat_...) is used. A classic token, or any answer that
//   reports OAuth scopes (classic tokens only), stops its use: a classic token with the repo scope can write.
// - Requests are GET only, to https://api.github.com only, for a fixed list of endpoint shapes of managed
//   repositories only (ADMIN_PATHS). Redirects are never followed. Anything else is refused before sending.
// - A read that fails or is refused never passes: the check falls back to the hand confirmation, and one
//   `admin-read-token` row says what could not be read and why.
// Node built-ins only. Nothing here writes to GitHub.
import { clean } from "./text.js";

export const ADMIN_TOKEN_SECRET = "github-admin-read";
export const API_ORIGIN = "https://api.github.com";
export const TOKEN_EXPIRY_NOTICE_DAYS = 14;
export const MAX_TOKEN_BYTES = 4096;
const MAX_ANSWER_BYTES = 1024 * 1024;
const DAY_MS = 86_400_000;

// Mirrors isValidRepo in lib/repos.js (a test asserts they agree); kept here so this module has no cycle.
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const validRepo = (s) => {
  const p = String(s).split("/");
  return p.length === 2 && OWNER_RE.test(p[0]) && NAME_RE.test(p[1]);
};

// The only requests the token may make. Each captures owner and name; the repository must be managed.
export const ADMIN_PATHS = Object.freeze([
  /^repos\/([^/?#%]+)\/([^/?#%]+)$/, // security_and_analysis
  /^repos\/([^/?#%]+)\/([^/?#%]+)\/rulesets\/([1-9][0-9]{0,15})$/, // bypass_actors
  /^repos\/([^/?#%]+)\/([^/?#%]+)\/actions\/permissions\/workflow$/,
  /^repos\/([^/?#%]+)\/([^/?#%]+)\/vulnerability-alerts$/,
  /^repos\/([^/?#%]+)\/([^/?#%]+)\/automated-security-fixes$/,
]);

// allowedAdminRequest METHOD PATH MANAGED: true only for GET of an ADMIN_PATHS shape of a managed repository.
export function allowedAdminRequest(method, path, managed) {
  if (method !== "GET" || typeof path !== "string" || !Array.isArray(managed)) return false;
  for (const re of ADMIN_PATHS) {
    const m = re.exec(path);
    if (!m) continue;
    const repo = `${m[1]}/${m[2]}`;
    return validRepo(repo) && managed.includes(repo);
  }
  return false;
}

// tokenShape TOKEN: absent | fine-grained | classic | invalid. Only fine-grained is ever sent.
export function tokenShape(token) {
  if (typeof token !== "string" || token === "") return "absent";
  if (/^github_pat_[A-Za-z0-9_]{20,250}$/.test(token)) return "fine-grained";
  if (/^gh[pousr]_[A-Za-z0-9_]{20,250}$/.test(token)) return "classic";
  return "invalid";
}

// parseExpiry HEADER: GitHub's github-authentication-token-expiration value ("2027-01-31 10:00:00 UTC", or with a
// numeric offset) as an ISO string, or "" when absent or not understood.
export function parseExpiry(value) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/.exec(String(value ?? "").trim());
  if (!m) return "";
  let zone = m[3] && m[3] !== "UTC" ? m[3] : "Z";
  if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const t = Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${zone}`);
  return Number.isNaN(t) ? "" : new Date(t).toISOString();
}

const result = (ok, status, kind, data = null, message = "") => ({ ok, status, kind, data, message });

// readBody RES MAX: the answer text, or null when it is larger than MAX bytes.
async function readBody(res, max) {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    try { await res.body?.cancel(); } catch { /* nothing to cancel */ }
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      try { await reader.cancel(); } catch { /* already closed */ }
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// makeAdminReader {token, managed, fetchImpl, timeoutMs, concurrency, env}: null without a token. Otherwise
// {read(path), request(method, path), state()}. read() answers like makeGh in lib/repos.js:
// {ok, status, kind, data, message} with kind ok | notfound | forbidden | noauth | ratelimit | timeout |
// toolarge | redirect | error | refused (not allowed, never sent) | disabled (the token is not used).
export function makeAdminReader({ token, managed = [], fetchImpl = globalThis.fetch, timeoutMs = 20_000, concurrency = 4, env = process.env } = {}) {
  const shape = tokenShape(token);
  if (shape === "absent") return null;
  const list = [...managed];
  const st = { present: true, shape, used: false, rejected: false, scopes: false, insecure: false, expiresAt: "", ok: 0, refused: 0 };
  // TLS verification switched off would let anyone on the path read the token: never send it then.
  if (env && env.NODE_TLS_REJECT_UNAUTHORIZED === "0") st.insecure = true;
  const disabled = () => shape !== "fine-grained" || st.rejected || st.scopes || st.insecure;
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "studio-repo-check" };
  let active = 0;
  const queue = [];
  const slot = () => new Promise((go) => { if (active < concurrency) { active++; go(); } else queue.push(go); });
  const free = () => { const next = queue.shift(); if (next) next(); else active--; };

  async function send(path) {
    let res;
    // Counted as used once a request goes out, so a run where every request fails says so.
    st.used = true;
    try {
      res = await fetchImpl(`${API_ORIGIN}/${path}`, {
        method: "GET",
        headers: { ...headers, Authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
      return timedOut ? result(false, 0, "timeout", null, "GitHub did not answer in time") : result(false, 0, "error", null, "GitHub could not be reached");
    }
    const status = Number(res.status) || 0;
    const exp = parseExpiry(res.headers.get("github-authentication-token-expiration"));
    if (exp) st.expiresAt = exp;
    // Classic tokens (and OAuth tokens) report their scopes; a fine-grained token reports none.
    const scopes = res.headers.get("x-oauth-scopes");
    if (typeof scopes === "string" && scopes.trim() !== "") {
      st.scopes = true;
      try { await res.body?.cancel(); } catch { /* nothing to cancel */ }
      return result(false, status, "disabled", null, "GitHub reported OAuth scopes for the token, so it is a classic token");
    }
    if (status >= 300 && status < 400) {
      try { await res.body?.cancel(); } catch { /* nothing to cancel */ }
      return result(false, status, "redirect", null, "GitHub answered with a redirect (the repository may have moved)");
    }
    let text;
    try {
      text = await readBody(res, MAX_ANSWER_BYTES);
    } catch {
      return result(false, status, "error", null, "the answer could not be read");
    }
    if (text === null) return result(false, status, "toolarge", null, "the answer was larger than allowed");
    if (status === 200 || status === 204) {
      let data = null;
      if (text.trim()) {
        try { data = JSON.parse(text); } catch { return result(false, status, "error", null, "the answer was not JSON"); }
      }
      return result(true, status, "ok", data);
    }
    if (status === 401) {
      st.rejected = true;
      return result(false, 401, "noauth", null, "GitHub rejected the token (expired, revoked or mistyped)");
    }
    if (status === 429 || (status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) return result(false, status, "ratelimit", null, "the token's rate limit was reached");
    if (status === 403) return result(false, 403, "forbidden", null, "GitHub refused the read (HTTP 403)");
    if (status === 404) return result(false, 404, "notfound", null, "GitHub answered 404");
    return result(false, status, "error", null, `GitHub answered HTTP ${status}`);
  }

  async function request(method, path) {
    if (!allowedAdminRequest(method, path, list)) return result(false, 0, "refused", null, "this request is not allowed for the read-only token");
    if (disabled()) return result(false, 0, "disabled", null, "the token is not used");
    await slot();
    try {
      if (disabled()) return result(false, 0, "disabled", null, "the token is not used");
      const r = await send(path);
      if (r.ok) st.ok++;
      else st.refused++;
      return r;
    } finally {
      free();
    }
  }

  return {
    read: (path) => request("GET", path),
    request,
    state: () => ({ ...st }),
  };
}

// ---------- the six checks ----------

export const ADMIN_CHECKS = Object.freeze(["ruleset-bypass", "workflows-token-permissions", "secret-scanning", "push-protection", "dependabot-alerts", "dependabot-updates"]);
const HIDDEN = new Set(["admin-only", "admin-only-404"]);
const LABELS = {
  "ruleset-bypass": "the ruleset bypass list",
  "workflows-token-permissions": "the workflow token settings",
  "secret-scanning": "secret scanning",
  "push-protection": "push protection",
  "dependabot-alerts": "Dependabot alerts",
  "dependabot-updates": "Dependabot security updates",
};
const VIA = " Read with the read-only GitHub token.";

// plainReason RES: why a read did not give an answer, in words for the Director. Never the token.
function plainReason(res) {
  switch (res.kind) {
    case "noauth": return "GitHub rejected the token (expired, revoked or mistyped)";
    case "forbidden": return "GitHub refused it (HTTP 403: the token lacks the Administration read permission, does not include this repository, or the organisation has not approved it or blocks fine-grained tokens)";
    case "notfound": return "GitHub answered 404 (the token does not include this repository, or lacks the Administration read permission)";
    case "ratelimit": return "the token's rate limit was reached; it resets within the hour";
    case "timeout": return "GitHub did not answer in time";
    case "redirect": return "GitHub answered with a redirect (the repository may have been renamed or moved)";
    case "toolarge": return "the answer was larger than allowed";
    case "disabled": return "the token is not used (see studio doctor: github-admin-read)";
    case "refused": return "the request is not on the token's allowlist";
    default: return clean(res.message, 120) || "the read failed";
  }
}

// adminReadChecks {admin, mk, repo, repoId, checks, rulesetIds}: CHECKS with each of the six that is "needs you"
// because GitHub hides it from the automation account replaced by the token's reading, when that reading is
// conclusive. An inconclusive one keeps the hand-confirmation item (and any confirmation of it), and one
// `admin-read-token` row (warn, or info when GitHub merely left a value out) says why. Never throws.
export async function adminReadChecks({ admin, mk, repo, repoId, checks, rulesetIds = [] }) {
  const want = new Set(checks.filter((c) => c && ADMIN_CHECKS.includes(c.id) && c.status === "manual" && HIDDEN.has(c.reason)).map((c) => c.id));
  if (!admin || !want.size) return checks;
  try {
    const replace = new Map();
    const problems = []; // {id, reason, soft}
    const miss = (id, reason, soft = false) => problems.push({ id, reason, soft });
    const skip = Promise.resolve(null);
    // One probe first (the repository read, also the source of security_and_analysis): after a 401 the reader
    // is disabled, so the other reads are never sent with a rejected token.
    const repoRes = await admin.read(`repos/${repo}`);
    const [wfRes, alertsRes, fixesRes, rulesetRes] = await Promise.all([
      want.has("workflows-token-permissions") || want.has("dependabot-alerts") ? admin.read(`repos/${repo}/actions/permissions/workflow`) : skip,
      want.has("dependabot-alerts") ? admin.read(`repos/${repo}/vulnerability-alerts`) : skip,
      want.has("dependabot-updates") ? admin.read(`repos/${repo}/automated-security-fixes`) : skip,
      want.has("ruleset-bypass") ? Promise.all(rulesetIds.map((id) => admin.read(`repos/${repo}/rulesets/${id}`))) : skip,
    ]);

    // The repository answer must be the same repository (by numeric id) the automation account read.
    let sa = null;
    let saProblem = null;
    if (repoRes) {
      const d = repoRes.ok && repoRes.data && typeof repoRes.data === "object" ? repoRes.data : null;
      if (!repoRes.ok) saProblem = { reason: plainReason(repoRes), soft: false };
      else if (!d || (repoId !== undefined && d.id !== repoId)) saProblem = { reason: "GitHub's answer to the token was not about this repository", soft: false };
      else if (d.security_and_analysis && typeof d.security_and_analysis === "object") sa = d.security_and_analysis;
      else saProblem = { reason: "GitHub did not include the security settings in its answer to the token (they need the Administration read permission on this repository)", soft: true };
    }
    const saValue = (key) => (sa && sa[key] && typeof sa[key] === "object" ? sa[key].status : undefined);
    // The token demonstrably holds Administration read for this repository: only then does a 404 from the
    // vulnerability-alerts endpoint mean "off" rather than "not allowed to see".
    const proven = Boolean((wfRes && wfRes.ok) || sa);

    if (want.has("workflows-token-permissions")) {
      const id = "workflows-token-permissions";
      const d = wfRes.ok && wfRes.data && typeof wfRes.data === "object" ? wfRes.data : null;
      const perm = d && d.default_workflow_permissions;
      const approve = d && d.can_approve_pull_request_reviews;
      if (!wfRes.ok) miss(id, plainReason(wfRes));
      else if ((perm !== "read" && perm !== "write") || typeof approve !== "boolean") miss(id, "GitHub's answer did not include both workflow token settings", true);
      else {
        const bad = [];
        if (perm === "write") bad.push("the default workflow token can read and write");
        if (approve) bad.push("GitHub Actions may create and approve pull requests");
        replace.set(id, bad.length
          ? mk(id, "fail", `${bad.join("; ")}. Set the default to read-only and turn approval off (a repository admin).${VIA}`)
          : mk(id, "pass", `The default workflow token is read-only, and GitHub Actions cannot create or approve pull requests.${VIA}`));
      }
    }

    const setting = (id, key, label) => {
      if (!want.has(id)) return;
      const v = saValue(key);
      if (v === "enabled") replace.set(id, mk(id, "pass", `${label} is enabled.${VIA}`));
      else if (v === "disabled") replace.set(id, mk(id, "fail", `${label} is disabled. A repository admin turns it on.${VIA}`));
      else if (saProblem) miss(id, saProblem.reason, saProblem.soft);
      else miss(id, `GitHub did not report ${LABELS[id]} to the token, although it reported other security settings`, true);
    };
    setting("secret-scanning", "secret_scanning", "Secret scanning");
    setting("push-protection", "secret_scanning_push_protection", "Push protection");

    if (want.has("dependabot-alerts")) {
      const id = "dependabot-alerts";
      // GitHub documents 204 for "enabled"; any other success status is not conclusive.
      if (alertsRes.ok && alertsRes.status === 204) replace.set(id, mk(id, "pass", `Dependabot alerts are enabled.${VIA}`));
      else if (alertsRes.ok) miss(id, `GitHub answered HTTP ${alertsRes.status} instead of 204, so it is not known whether they are on`, true);
      else if (alertsRes.kind === "notfound" && proven) replace.set(id, mk(id, "fail", `Dependabot alerts are not enabled. A repository admin turns them on.${VIA}`));
      else if (alertsRes.kind === "notfound") miss(id, "GitHub answered 404, which means off or not allowed to see; the token did not show that it may read this repository's settings, so this is not treated as off");
      else miss(id, plainReason(alertsRes));
    }

    if (want.has("dependabot-updates")) {
      const id = "dependabot-updates";
      const v = saValue("dependabot_security_updates");
      const f = fixesRes.ok && fixesRes.data && typeof fixesRes.data === "object" ? fixesRes.data : null;
      if (v === "enabled" && !(f && f.paused === true)) replace.set(id, mk(id, "pass", `Dependabot security updates are enabled.${VIA}`));
      else if (v === "disabled") replace.set(id, mk(id, "fail", `Dependabot security updates are disabled. A repository admin turns them on.${VIA}`));
      else if (f && f.enabled === true && f.paused !== true) replace.set(id, mk(id, "pass", `Dependabot security updates are enabled.${VIA}`));
      else if (f && f.enabled === true) replace.set(id, mk(id, "warn", `Dependabot security updates are enabled but paused.${VIA}`));
      else if (f && f.enabled === false) replace.set(id, mk(id, "fail", `Dependabot security updates are not enabled. A repository admin turns them on.${VIA}`));
      else if (fixesRes.ok) miss(id, "GitHub's answer had no enabled value", true);
      else miss(id, plainReason(fixesRes));
    }

    if (want.has("ruleset-bypass")) {
      const id = "ruleset-bypass";
      const list = Array.isArray(rulesetRes) ? rulesetRes : [];
      const failed = list.find((r) => !r.ok);
      const wrong = list.some((r, i) => r.ok && (!r.data || r.data.id !== rulesetIds[i]));
      if (!rulesetIds.length) miss(id, "no ruleset to read");
      else if (failed) miss(id, plainReason(failed));
      else if (wrong) miss(id, "GitHub's answer to the token was not about the expected ruleset");
      else if (list.some((r) => !Array.isArray(r.data.bypass_actors))) miss(id, "GitHub did not show the token the bypass list (GitHub documents it only for callers who can edit the ruleset, which a read-only token cannot)", true);
      // An empty list passes only when the same answer agrees that nobody, not even this caller, can bypass:
      // current_user_can_bypass must be present and "never". Anything else is inconclusive (never a pass).
      else if (list.every((r) => r.data.bypass_actors.length === 0) && list.some((r) => r.data.current_user_can_bypass !== "never")) {
        miss(id, "GitHub showed the token an empty bypass list without confirming (current_user_can_bypass: never) that nobody can bypass, so an empty list is not trusted", true);
      } else {
        const bypass = [];
        list.forEach((r, i) => {
          const name = clean(r.data.name || `ruleset ${rulesetIds[i]}`, 60);
          for (const a of r.data.bypass_actors) bypass.push(`${name}: ${clean(a && a.actor_type, 30)} (${clean(a && a.bypass_mode, 30)})`);
        });
        replace.set(id, bypass.length
          ? mk(id, "warn", `Some actors can bypass the rules: ${bypass.join("; ")}.${VIA}`)
          : mk(id, "pass", `No actor can bypass the rules.${VIA}`));
      }
    }

    const out = checks.map((c) => (c && replace.has(c.id) ? { ...replace.get(c.id), via: "admin-token" } : c));
    if (problems.length) out.push(noteRow(mk, problems));
    return out;
  } catch {
    return [...checks, mk("admin-read-token", "warn", "The read-only GitHub token could not be used for this repository (an unexpected error). Fix the token or confirm the settings by hand.", { links: TOKEN_LINKS })];
  }
}

const TOKEN_LINKS = [{ label: "Fine-grained tokens on GitHub", url: "https://github.com/settings/personal-access-tokens" }];

// noteRow: one row naming each setting the token could not read and why, grouped by reason.
function noteRow(mk, problems) {
  const byReason = new Map();
  for (const p of problems) {
    if (!byReason.has(p.reason)) byReason.set(p.reason, []);
    byReason.get(p.reason).push(LABELS[p.id]);
  }
  const parts = [...byReason].map(([reason, labels]) => `${labels.join(", ")}: ${reason}`);
  const status = problems.every((p) => p.soft) ? "info" : "warn";
  return mk("admin-read-token", status, `The read-only GitHub token could not read ${parts.join("; ")}. Fix the token or confirm by hand; these items stay "needs you" until then.`, { links: TOKEN_LINKS, max: 1500 });
}

// ---------- token health (studio doctor, from the last repo check) ----------

// slimToken STATE: what the cache keeps about the token (no value, only facts).
export function slimToken(s) {
  if (!s || s.present !== true) return undefined;
  const out = { shape: ["fine-grained", "classic", "invalid"].includes(s.shape) ? s.shape : "invalid", used: s.used === true, rejected: s.rejected === true, scopes: s.scopes === true, insecure: s.insecure === true, ok: Math.max(0, Math.trunc(Number(s.ok)) || 0), refused: Math.max(0, Math.trunc(Number(s.refused)) || 0) };
  const t = Date.parse(s.expiresAt);
  if (!Number.isNaN(t)) out.expiresAt = new Date(t).toISOString();
  return out;
}

// tokenHealth SLIM NOW: {status, title, detail, fix} for the doctor row github-admin-read.
export function tokenHealth(s, now = Date.now()) {
  const fix = "create a new fine-grained token with Administration: Read-only (docs/repo-health.md, The read-only GitHub token) and store it as github-admin-read";
  const caveat = "GitHub does not let a fine-grained token's own permissions be read, so the harness cannot prove it has no write access: check on GitHub that every permission of the token says Read-only.";
  if (!s) return { status: "info", title: "github-admin-read is stored; it is checked by the next studio repo check", detail: caveat, fix: "" };
  if (s.shape === "classic" || s.scopes) return { status: "fail", title: "github-admin-read is a classic token, which can write; it is not used", detail: `Classic tokens carry scopes such as repo, which can write to every repository of the account. Delete it on GitHub and in the secrets backend. ${caveat}`, fix };
  if (s.shape !== "fine-grained") return { status: "warn", title: "github-admin-read is not a GitHub fine-grained token (github_pat_...); it is not used", detail: caveat, fix };
  if (s.insecure) return { status: "fail", title: "TLS verification is off (NODE_TLS_REJECT_UNAUTHORIZED=0); github-admin-read was not sent", detail: "Remove NODE_TLS_REJECT_UNAUTHORIZED from the environment.", fix: "unset NODE_TLS_REJECT_UNAUTHORIZED" };
  if (s.rejected) return { status: "warn", title: "GitHub rejected github-admin-read (expired, revoked or mistyped)", detail: `The six admin-only settings need hand confirmation until a working token is stored. ${caveat}`, fix };
  const left = s.expiresAt ? Math.ceil((Date.parse(s.expiresAt) - now) / DAY_MS) : null;
  if (left !== null && left <= 0) return { status: "warn", title: `github-admin-read expired on ${s.expiresAt.slice(0, 10)}`, detail: caveat, fix };
  if (s.used && !s.ok && s.refused) return { status: "warn", title: "github-admin-read could not read any setting", detail: `See the "Read-only GitHub token" row of studio repo check for the reason. ${caveat}`, fix };
  if (left !== null && left <= TOKEN_EXPIRY_NOTICE_DAYS) return { status: "warn", title: `github-admin-read expires soon (in ${left} day${left === 1 ? "" : "s"}, ${s.expiresAt.slice(0, 10)})`, detail: caveat, fix };
  const when = s.expiresAt ? `expires ${s.expiresAt.slice(0, 10)}` : "GitHub reported no expiry";
  const some = s.refused ? `; ${s.refused} read${s.refused === 1 ? "" : "s"} refused, see studio repo check` : "";
  if (!s.used) return { status: "info", title: "github-admin-read is stored but was not needed by the last repo check", detail: caveat, fix: "" };
  return { status: "pass", title: `github-admin-read reads the admin-only settings (${when}${some})`, detail: caveat, fix: "" };
}

// readTokenStream STREAM: the token piped by lib/repos.sh, trimmed; "" when none (empty, a terminal, too
// long, an error or no end within the time limit). The value is returned, never printed.
export function readTokenStream(stream, { max = MAX_TOKEN_BYTES, timeoutMs = 60_000 } = {}) {
  if (!stream || stream.isTTY) return Promise.resolve("");
  return new Promise((done) => {
    const chunks = [];
    let n = 0;
    let finished = false;
    const finish = (v) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      if (typeof stream.destroy === "function") stream.destroy();
      done(v);
    };
    const onData = (c) => {
      n += c.length;
      if (n > max) return finish("");
      chunks.push(Buffer.from(c));
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8").trim());
    const onError = () => finish("");
    const timer = setTimeout(() => finish(""), timeoutMs);
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

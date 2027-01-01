// studio product start | attach | stop | sessions: the Product Lead session of a product, in a tmux server of its own,
// with a permission allowlist the harness owns. Node built-ins only. Every program runs with an argument list,
// never a shell string of ours.
//
//   start <name> [--detach] [--json] [--remote | --no-remote]
//                                      start the Product Lead in the product's kickoff worktree, then attach (default);
//                                      --remote/--no-remote override STUDIO_PRODUCT_LEAD_REMOTE_CONTROL for this start
//   attach <name>                      attach this terminal to it (detach again with Ctrl-b d; it keeps running)
//   stop <name>                        end that session only
//   sessions [--json]                  the Product Lead sessions: name, started, running | waiting for input | ended
//
// tmux: always the socket "studio-products" (-L), with TMUX, TMUX_PANE and TMUX_TMPDIR removed, and every target
// exact (=studio-product-<name>). The channel's socket "studio" is never named here. The pane command is
// lib/clean-exec.sh Product Lead, which starts claude under `env -i` with an allowlist, because a pane inherits the
// tmux server's environment, not ours.
//
// Claude Code (verified against 2.1.352, see docs/product-kickoff.md "Product Lead sessions"):
//   --permission-mode default   the Director's own defaultMode never applies
//   --setting-sources user      the Director's user settings (harness deny rules, hooks, MCP allow rules) load;
//                               the worktree's own .claude/settings*.json do not
//   --settings <file>           the generated allowlist below (0600, in the state dir, rewritten every start)
//   --strict-mcp-config --mcp-config <file>
//                               the session's only MCP servers: the harness's hash-locked web search and page reader
//                               (lib/product-lead-web.js), or none; never the Director's own or a worktree's .mcp.json
// The file sets permissions.defaultMode "default", disableBypassPermissionsMode "disable" and disableAutoMode
// "disable", so neither a flag nor a setting can switch to bypass or auto mode; a Notification hook
// (lib/product-lead-hook.js) that records only {event, ts}; and the checks guard (lib/product-lead-guard.js), a PreToolUse
// hook that makes the check commands ask once the Product Lead changed a file that decides what they run; and the
// sandbox block (productLeadSandbox below): every Bash command runs in Claude Code's OS sandbox, without network,
// writing only the worktree (never the checkout's .git), except the harness's own studio commands; commits and
// installs go through two of them (studio product commit and install, lib/product.js).
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentMarkers } from "./agent-markers.js";
import { CONFIRM_SPELLINGS, loadManaged, readSettings } from "./claude-permissions.js";
import { LIMITS as CHECK_LIMITS, NAME_RE, safeDir, shown } from "./product-check.js";
import { leadRoot, readWait, skillLinkProblem, WAIT_FILE } from "./product-lead-hook.js";
export { leadRoot };
import { leadMcpConfig, loadWebConfig, mcpConfigProblem, permissionGroup, POST_MATCHER as WEB_POST_MATCHER, PRE_MATCHER as WEB_PRE_MATCHER, stageWebSession, SEARCH_SERVER, FETCH_SERVER, WEB_DENY, WEB_DIR, WEB_HOOK_TIMEOUT_S, webSettings, webUse, WebConfigError } from "./product-lead-web.js";
export { WebConfigError };
import { acceptBaseline, AUDIT_FILE, auditEvent, sourceFields, changedText as guardChangedText, forgetPending, GUARD_FILE, keepBaseline, labelText, LIST_BUDGET, listPending, pendingChanges, pendingView, readGuardAsk, validLabel, writeAsk } from "./product-lead-guard.js";
export { ACCEPT_SOURCES, changedText, DEVICE_NAME_RE, DIGEST_RE, GuardError, OLD_TEXT, validLabel } from "./product-lead-guard.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
export const SOCKET = "studio-products";
export const SESSION_PREFIX = "studio-product-";
export const SESSION_RE = /^studio-product-([a-z0-9-]+)$/;
const TEST_SOCKET_RE = /^studio-products-test-[a-z0-9]{4,40}$/;
export const PLAIN_PATH_RE = /^\/[A-Za-z0-9_.\/+@:-]+$/;
export const MAX_SESSIONS_DEFAULT = 1;
export const MAX_SESSIONS_LIMIT = 4;
const LOCK_WAIT_MS = 15_000;
const TMUX_TIMEOUT_MS = 10_000;

// ---------- the allowlist catalogue (config/product-lead-permissions.json) ----------

// The allow families: a closed list in code. A catalogue rule must match one, so a config edit alone can never
// add a broad rule (Bash(*), Bash(git *), Bash(npm *), Bash(studio *)): widening needs a reviewed code change.
// Every rule is exact or ends in " *" (a space before the wildcard): Bash(git diff*) would also match
// `git difftool -x <cmd>`, and Bash(git show*) `git show-branch`. git diff is allowed in exact forms only, because
// `git diff <a> <b>` outside a repository compares any two files (an implicit --no-index).
export const ALLOW_FAMILIES = Object.freeze({
  "studio-questions": /^Bash\(studio (?:ask|answer get|answer from-conversation|notify) \*\)$|^Bash\(studio questions --(?:open|json)(?: \*)?\)$/,
  "studio-product-read": /^Bash\(studio product (?:status|check|preview|approval status) \*\)$|^Bash\(studio product list(?: \*)?\)$/,
  "npm-checks": /^Bash\(npm (?:test|run test|run boundaries|run lint)(?: \*)?\)$/,
  "git-read": /^Bash\(git (?:status|log)(?: \*)?\)$|^Bash\(git show \*\)$|^Bash\(git diff(?: --cached| --stat)?\)$|^Bash\(git branch --show-current\)$/,
  // Commits and installs: harness commands for this session's product only (<name> becomes its name), outside
  // the sandbox, which lets nothing write the checkout's .git or fetch from the registry.
  // A gate approval request asks the Director (it writes the question store, as studio ask does), for this product only.
  "studio-product-write": /^Bash\(studio product commit <name> -m \*\)$|^Bash\(studio product install <name>\)$|^Bash\(studio product approval request <name> \*\)$/,
  // The Validation research of this session's product only (<name> becomes its name): start it, follow it, read
  // the stored document. Outside the sandbox; lib/research.js checks again that the caller is this product's
  // Product Lead (STUDIO_PRODUCT_LEAD_PRODUCT) and that its Brief stage is done.
  "studio-product-research": /^Bash\(studio product research <name>\)$|^Bash\(studio product research (?:status|show) <name>\)$/,
  // Pull requests of this session's product only (<name> becomes its name): ship a slice, follow it, read its
  // findings, move on after the merge. Outside the sandbox (it pushes and fetches); lib/product-pr.js checks again
  // that the caller is this product's Product Lead. No form merges, resolves a thread or answers a review.
  "studio-product-pr": /^Bash\(studio product pr ship <name> \*\)$|^Bash\(studio product pr status <name>(?: --json)?\)$|^Bash\(studio product pr (?:findings|next) <name>\)$/,
  "list-folder": /^Bash\(ls\)$/,
  // Modern Web Guidance from the cache, inside the sandbox (it reads the cache; fetching is the Director's).
  "web-guidance": /^Bash\(studio web-guidance (?:search|retrieve) \*\)$/,
  // Record a lesson (lib/lessons.js): it appends to the state folder, so it runs outside the sandbox like studio ask.
  "studio-lessons": /^Bash\(studio lesson add \*\)$/,
  // Read the cost ledger (lib/costs.js list): outside the sandbox, which takes no read of the state folder.
  "studio-costs-read": /^Bash\(studio costs list(?: \*)?\)$/,
});
// A wildcard right after a word character (`<word>*`) is never an allow rule, whatever the families say.
const SPACE_STAR = (rule) => !/[^ (]\*/.test(rule) && (rule.match(/\*/g) ?? []).length <= 1 && (!rule.includes("*") || rule.endsWith(" *)"));
export const allowFamilyOf = (rule) => (typeof rule === "string" && SPACE_STAR(rule) ? Object.keys(ALLOW_FAMILIES).find((f) => ALLOW_FAMILIES[f].test(rule)) ?? null : null);
// A deny rule can only narrow, so its grammar is about shape: Bash(...) with a literal start of 3+ characters.
const DENY_RE = /^Bash\([a-z][A-Za-z0-9 ._\/=-]{2,}(?:\*[A-Za-z0-9 ._\/=-]*)*\)$/;
// A studio deny rule with spellings: "studio <words>*", or "studio <words> *--<option>*" (an option anywhere after).
const STUDIO_DENY_RE = /^Bash\(studio [a-z][a-z -]*\*(?:--[a-z][a-z-]*\*)?\)$/;

export class CatalogueError extends Error {}

/** sessionRules(catalogue, name): the allow rules of one session, <name> replaced by the product's name. */
export function sessionRules(catalogue, name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new ProductLeadRefusal("refusing to launch: not a product name");
  return catalogue.allow.map((r) => r.replace("<name>", name));
}

/** loadCatalogue(repo) -> { allow: [rule], deny: [rule] }; anything unexpected refuses the whole file. */
export function loadCatalogue(repo = ROOT) {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(join(repo, "config", "product-lead-permissions.json"), "utf8"));
  } catch {
    throw new CatalogueError("config/product-lead-permissions.json is missing or not valid JSON");
  }
  return parseCatalogue(cfg);
}

export function parseCatalogue(cfg) {
  const where = "config/product-lead-permissions.json";
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new CatalogueError(`${where} is not an object`);
  for (const k of Object.keys(cfg)) if (!["description", "approved", "allow", "deny"].includes(k)) throw new CatalogueError(`${where} has an unknown key ${JSON.stringify(k)}`);
  const entries = (list, name) => {
    if (!Array.isArray(list) || list.length === 0 || list.length > 64) throw new CatalogueError(`${where} ${name} must be a list of 1 to 64 entries`);
    for (const e of list) {
      if (!e || typeof e !== "object" || Array.isArray(e)) throw new CatalogueError(`${where} ${name}: every entry is {rule, reason}`);
      for (const k of Object.keys(e)) if (!["rule", "reason", "spellings"].includes(k)) throw new CatalogueError(`${where} ${name}: unknown key ${JSON.stringify(k)}`);
      if (typeof e.reason !== "string" || e.reason.trim().length < 3 || e.reason.length > 200) throw new CatalogueError(`${where} ${name}: ${JSON.stringify(String(e.rule).slice(0, 60))} needs a short reason`);
    }
    return list;
  };
  const allow = entries(cfg.allow, "allow").map((e) => {
    if (e.spellings !== undefined) throw new CatalogueError(`${where} allow: spellings is for deny rules only`);
    if (!allowFamilyOf(e.rule)) throw new CatalogueError(`${where} allow has a rule outside the Product Lead's allow families (${Object.keys(ALLOW_FAMILIES).join(", ")}): ${JSON.stringify(String(e.rule).slice(0, 80))}; nothing was started`);
    return e.rule;
  });
  const deny = [];
  for (const e of entries(cfg.deny, "deny")) {
    if (typeof e.rule !== "string" || !DENY_RE.test(e.rule)) throw new CatalogueError(`${where} deny: ${JSON.stringify(String(e.rule).slice(0, 80))} is not a Bash(...) rule with a literal start`);
    if (e.spellings === undefined || e.spellings === false) deny.push(e.rule);
    else if (e.spellings === true && STUDIO_DENY_RE.test(e.rule)) for (const sp of CONFIRM_SPELLINGS) deny.push(e.rule.replace(/^Bash\(/, `Bash(${sp}`));
    else throw new CatalogueError(`${where} deny: spellings applies to Bash(studio ...*) rules only`);
  }
  for (const [name, l] of [["allow", allow], ["deny", deny]]) if (new Set(l).size !== l.length) throw new CatalogueError(`${where} ${name} lists a rule twice`);
  return { allow, deny };
}

// ---------- paths, names, programs ----------

export class ProductLeadRefusal extends Error {
  constructor(message, code = null) {
    super(message);
    this.code = code;
  }
}

export const sessionName = (name) => `${SESSION_PREFIX}${name}`;
export const plainPath = (p) => typeof p === "string" && PLAIN_PATH_RE.test(p) && !p.split("/").some((s) => s === "." || s === "..");

/** socketName(env): "studio-products"; a test may pick its own studio-products-test-* socket, never another. */
export function socketName(env = process.env) {
  const test = env.STUDIO_TEST === "1" || Boolean(env.NODE_TEST_CONTEXT);
  const s = env.STUDIO_TEST_PRODUCT_LEAD_SOCKET;
  return test && typeof s === "string" && TEST_SOCKET_RE.test(s) ? s : SOCKET;
}

/** findBin(name, env): the first executable NAME on PATH (absolute entries only) that is not a terminal app's
 * cmux shim, then the usual install folders (STUDIO_BIN_DIRS replaces them; tests set it empty). */
export function findBin(name, env = process.env) {
  const dirs = String(env.PATH ?? "").split(":").filter((d) => isAbsolute(d));
  const extra = env.STUDIO_BIN_DIRS !== undefined ? env.STUDIO_BIN_DIRS.split(" ").filter(Boolean) : ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", ...(env.HOME ? [join(env.HOME, ".local", "bin")] : []), "/usr/bin"];
  for (const d of [...dirs, ...extra]) {
    const p = join(d, name);
    if (p.includes("cmux")) continue;
    try {
      if (realpathSync(dirname(p)).includes("cmux")) continue;
      if (!statSync(p).isFile()) continue;
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return null;
}

/** stateDirOf(env): the absolute, plain state folder (it appears in permission rules and the hook command). */
export function stateDirOf(env) {
  const d = env.STUDIO_STATE_DIR;
  if (!plainPath(d)) throw new ProductLeadRefusal("STUDIO_STATE_DIR must be an absolute path of letters, digits and _ . / + @ : -");
  return d;
}

/** maxSessions(env): STUDIO_PRODUCT_LEAD_MAX_SESSIONS, 1 to 4 (default 1). */
export function maxSessions(env) {
  const v = env.STUDIO_PRODUCT_LEAD_MAX_SESSIONS;
  if (v === undefined || v === "") return MAX_SESSIONS_DEFAULT;
  if (!/^[1-9]$/.test(v) || Number(v) > MAX_SESSIONS_LIMIT) throw new ProductLeadRefusal(`STUDIO_PRODUCT_LEAD_MAX_SESSIONS must be 1 to ${MAX_SESSIONS_LIMIT} (studio config set STUDIO_PRODUCT_LEAD_MAX_SESSIONS 1)`);
  return Number(v);
}

// ensurePrivateDir: a folder of this user, mode 0700, never a symbolic link.
function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ProductLeadRefusal(`${dir} is not a plain folder`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new ProductLeadRefusal(`${dir} belongs to another user`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  return dir;
}

/** sessionDir(stateDir, name): <state>/product-lead/<name> (lib/product-lead-hook.js leadRoot), both 0700. */
export function sessionDir(stateDir, name) {
  ensurePrivateDir(stateDir);
  const root = ensurePrivateDir(leadRoot(stateDir));
  return ensurePrivateDir(join(root, name));
}

function writePrivate(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

// ---------- environments ----------

// The pane's variables. Keep in step with the Product Lead mode of lib/clean-exec.sh (a test compares them).
export const PANE_BASE = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR"];
export const PANE_LOCALE = ["LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"];
export const PANE_STUDIO = ["STUDIO_CONFIG_FILE", "STUDIO_STATE_DIR", "STUDIO_CHECKOUTS_DIR", "STUDIO_SECRETS_MAP", "STUDIO_CLAUDE_HOME", "STUDIO_OS", "STUDIO_TEST_MODE"];
export const PANE_KEYRING = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
const okValue = (v) => typeof v === "string" && v.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(v) && !v.endsWith(";");
const okWord = (v) => typeof v === "string" && /^[A-Za-z0-9_.@+-]{1,64}$/.test(v);

/** within(child, parent): child is parent or below it (real paths when they exist). */
function within(child, parent) {
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const c = real(child);
  const p = real(parent);
  return c === p || c.startsWith(`${p}/`);
}

/**
 * paneEnv(env, stateDir) -> the variables the pane gets (tmux -e), before clean-exec.sh filters them again.
 * Only allowlisted names; STUDIO_STATE_DIR is the checked state folder; STUDIO_AGENT=1 marks the session as an
 * agent's. CLAUDE_CONFIG_DIR passes only when it is not inside the state folder (the concierge's login).
 * STUDIO_PRODUCT_LEAD_REMOTE is "1" for a session started with Remote Control, else "0" (set either way, so a value
 * in the tmux server's global environment never reaches the pane; clean-exec.sh passes only "1").
 * STUDIO_PRODUCT_LEAD_PRODUCT is the session's product name (clean-exec.sh passes it only in that shape).
 */
export function paneEnv(env, stateDir, { remote = false, product } = {}) {
  const out = {};
  for (const k of [...PANE_BASE, ...PANE_STUDIO, ...PANE_KEYRING]) if (okValue(env[k])) out[k] = env[k];
  for (const k of PANE_LOCALE) if (okWord(env[k])) out[k] = env[k];
  out.STUDIO_STATE_DIR = stateDir;
  if (env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR !== "") {
    if (!plainPath(env.CLAUDE_CONFIG_DIR)) throw new ProductLeadRefusal("CLAUDE_CONFIG_DIR must be an absolute plain path; unset it or fix it");
    if (within(env.CLAUDE_CONFIG_DIR, stateDir)) throw new ProductLeadRefusal("CLAUDE_CONFIG_DIR points into the studio state folder (the concierge's own Claude login); a Product Lead never uses it. Unset CLAUDE_CONFIG_DIR and run again");
    out.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
  }
  out.STUDIO_AGENT = "1";
  out.STUDIO_PRODUCT_LEAD_REMOTE = remote === true ? "1" : "0";
  // The product this session plans: studio product research lets a Product Lead start research for this one only.
  if (product !== undefined) {
    if (typeof product !== "string" || !NAME_RE.test(product)) throw new ProductLeadRefusal("refusing to launch: not a product name");
    out.STUDIO_PRODUCT_LEAD_PRODUCT = product;
  }
  return out;
}

/** tmuxClientEnv(env): what the tmux client (and a server it starts) sees: no TMUX, TMUX_PANE or TMUX_TMPDIR. */
export function tmuxClientEnv(env) {
  const out = {};
  for (const k of PANE_BASE) if (okValue(env[k])) out[k] = env[k];
  for (const k of [...PANE_LOCALE, "TERM"]) if (okWord(env[k])) out[k] = env[k];
  return out;
}

// ---------- tmux ----------

/** checkSocketDir(uid, tmp): tmux's socket folder (TMUX_TMPDIR unset: /tmp/tmux-<uid>) is this user's, 0700. */
export function checkSocketDir(uid = process.getuid?.() ?? 0, tmp = "/tmp") {
  const dir = join(tmp, `tmux-${uid}`);
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return dir;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ProductLeadRefusal(`${dir} (tmux's socket folder) is not a plain folder; refusing to use it`);
  if (st.uid !== uid) throw new ProductLeadRefusal(`${dir} (tmux's socket folder) belongs to another user; refusing to use it`);
  if ((st.mode & 0o777) !== 0o700) throw new ProductLeadRefusal(`${dir} (tmux's socket folder) is not private (mode ${(st.mode & 0o777).toString(8)}, needs 700); refusing to use it`);
  return dir;
}

function tmuxRun(t, args, { allowNoServer = false } = {}) {
  for (const a of args) if (a !== ";" && (typeof a !== "string" || a.endsWith(";"))) throw new ProductLeadRefusal("refusing a tmux argument that ends in ;");
  try {
    return { ok: true, out: execFileSync(t.tmux, ["-L", t.socket, ...args], { env: t.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: TMUX_TIMEOUT_MS }) };
  } catch (e) {
    const err = String(e.stderr ?? "");
    if (allowNoServer && /no server running|error connecting to|can't find session/.test(err)) return { ok: false, out: "" };
    throw new ProductLeadRefusal(`tmux failed: ${shown(err.trim() || e.message, 200)}`);
  }
}

/** tmuxOf(env): { tmux, socket, env } for the Product Lead socket. */
export function tmuxOf(env) {
  const tmux = findBin("tmux", env);
  if (!tmux) throw new ProductLeadRefusal("tmux is not installed: brew install tmux");
  checkSocketDir();
  return { tmux, socket: socketName(env), env: tmuxClientEnv(env) };
}

/** listSessions(t) -> [{ name, session, created (ms), dead }] for studio-product-<name> sessions on this socket only. */
// The field separator of tmux's list output: "|", never a tab. Without a UTF-8 locale (the Console service under
// launchd has no LANG) tmux prints a tab in a format as "_", so no session matched, a running Product Lead showed
// as not running, and a start after a dead session never replaced it ("duplicate session"). "|" is printed as it is
// and is in no session name (SESSION_RE) or number.
export const LIST_SEP = "|";
export const LIST_FORMAT = ["#{session_name}", "#{session_created}", "#{pane_dead}", "#{pane_dead_status}"].join(LIST_SEP);
export function listSessions(t) {
  const r = tmuxRun(t, ["list-sessions", "-F", LIST_FORMAT], { allowNoServer: true });
  const out = [];
  for (const line of r.out.split("\n")) {
    const [session, created, dead, status] = line.split(LIST_SEP);
    const m = SESSION_RE.exec(session ?? "");
    if (!m || !NAME_RE.test(m[1]) || m[1].includes("--")) continue;
    out.push({ name: m[1], session, created: Number(created) * 1000 || 0, dead: dead === "1", ...(dead === "1" && /^\d{1,3}$/.test(status ?? "") ? { status: Number(status) } : {}) });
  }
  return out;
}

// ---------- a session that ends at once ----------

// How long start watches a new session before it reports success: Claude Code refuses bad arguments, a missing
// file or a broken setting within a second or two, and tmux then marks the pane dead (remain-on-exit).
export const START_WATCH_MS = 3000;
const START_POLL_MS = 100;

/**
 * paneLastLine(text, home) -> the last line of a pane's text worth showing: not empty, not tmux's own "Pane is dead"
 * line; one line of at most 200 characters, control and invisible characters removed, the home folder (and any
 * user's folder under the system's Users or home folder) shown as ~. Empty when there is none.
 */
export function paneLastLine(text, home) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !/^Pane is dead\b/.test(l));
  let line = lines.at(-1) ?? "";
  if (typeof home === "string" && home.length > 1 && isAbsolute(home)) line = line.split(home.replace(/\/+$/, "")).join("~");
  line = line.replace(/(?:\/private)?\/(?:Users|home)\/[^/\s'"]+/g, "~");
  return shown(line, 200).replace(/\s+/g, " ").trim();
}

/**
 * watchStart(t, name, { ms, home, sleep }): resolves when the new session's pane is still alive after ms; throws a
 * refusal coded "died" with the pane's last line when it ended before that (or tmux closed the session at once).
 */
export async function watchStart(t, name, { ms = START_WATCH_MS, home, sleep = (d) => new Promise((r) => setTimeout(r, d)) } = {}) {
  const until = Date.now() + ms;
  for (;;) {
    const s = listSessions(t).find((x) => x.name === name);
    if (!s || s.dead) {
      let line = "";
      if (s) line = paneLastLine(tmuxRun(t, ["capture-pane", "-p", "-J", "-t", `=${sessionName(name)}:`, "-S", "-200"], { allowNoServer: true }).out, home);
      const why = line || (s?.status !== undefined ? `it exited with status ${s.status} and printed nothing` : "tmux closed it before its output could be kept");
      throw new ProductLeadRefusal(`The Product Lead session ended at once: ${why}`, "died");
    }
    if (Date.now() >= until) return;
    await sleep(Math.min(START_POLL_MS, Math.max(0, until - Date.now())));
  }
}

const hasSession = (t, name) => tmuxRun(t, ["has-session", "-t", `=${sessionName(name)}`], { allowNoServer: true }).ok;

// ---------- the start lock ----------

export const STALE_LOCK_MS = 2 * 60 * 1000;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** lockHolder(text) -> { pid, at } from "<pid> <start ms> <token>", else null. */
export function lockHolder(text) {
  const m = /^(\d{1,10}) (\d{1,15}) [0-9a-f]{32}\n$/.exec(String(text ?? ""));
  return m ? { pid: Number(m[1]), at: Number(m[2]) } : null;
}

// reclaim(file, seen): remove a stale lock, but only the one that was read: it is renamed away first and, when the
// renamed file is not what was read (another start took the lock meanwhile), linked back.
function reclaim(file, seen) {
  const aside = `${file}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(file, aside);
  } catch {
    return;
  }
  try {
    if (readFileSync(aside, "utf8") !== seen) linkSync(aside, file);
  } catch {
    // someone holds it again: their lock stays theirs
  } finally {
    try {
      unlinkSync(aside);
    } catch {
      // gone
    }
  }
}

/**
 * withLock(file, fn): fn under an O_EXCL lock file holding "<pid> <start ms> <token>". A lock whose process is gone,
 * or that is older than STALE_LOCK_MS (a start takes seconds), is reclaimed; an unreadable one is waited for.
 */
export async function withLock(file, fn, { waitMs = LOCK_WAIT_MS, now = Date.now } = {}) {
  const mine = `${process.pid} ${now()} ${randomBytes(16).toString("hex")}\n`;
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeSync(fd, mine);
      closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw new ProductLeadRefusal(`cannot write the lock ${file}: ${e.code ?? e.message}`);
      let seen = null;
      try {
        seen = readFileSync(file, "utf8");
      } catch {
        continue; // released meanwhile
      }
      const h = lockHolder(seen);
      if (h && (!alive(h.pid) || now() - h.at > STALE_LOCK_MS)) {
        reclaim(file, seen);
        continue;
      }
      if (Date.now() > until) throw new ProductLeadRefusal(`another studio product start holds ${file}; wait for it, or, if none is running, delete that file and run again`, "locked");
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (readFileSync(file, "utf8") === mine) unlinkSync(file);
    } catch {
      // gone
    }
  }
}

// ---------- settings and arguments ----------

// Credential files in the home folder a Product Lead never reads (Claude Code's ~/ rule form).
// Credential files and shell history. Read rules, so Claude Code's Read tool and (as sandbox read denies) every
// sandboxed command are kept out. Claude Code itself reads ~/.claude.json outside both (checked end to end).
export const HOME_SECRETS = Object.freeze([
  "~/.ssh/**", "~/.config/gh/**", "~/.npmrc", "~/.netrc", "~/.aws/**", "~/.claude/.credentials.json", "~/.claude.json",
  "~/.codex/**", "~/.config/op/**", "~/.gnupg/**", "~/.docker/config.json", "~/.kube/**", "~/.config/gcloud/**", "~/.azure/**",
  "~/.zsh_history", "~/.bash_history", "~/.zsh_sessions/**",
]);

/** hookCommand(node, dir, name, event): the hook's command line; every part is a plain path or a fixed word. */
export function hookCommand(node, dir, name, event) {
  const script = join(ROOT, "lib", "product-lead-hook.js");
  for (const p of [node, script, dir]) if (!plainPath(p)) throw new ProductLeadRefusal(`${p} has characters a hook command cannot carry; move it to a plain path`);
  return `'${node}' '${script}' '${dir}' '${name}' ${event} || true`;
}

/**
 * guardCommand(node, dir, name): the checks guard's command line. It ends in `|| exit 2`, never `|| true`: a
 * PreToolUse hook that fails (exit 1, no JSON) lets the allowed command run, and exit 2 makes Claude Code refuse
 * the tool call instead (verified against 2.1.352).
 */
export function guardCommand(node, dir, name) {
  const script = join(ROOT, "lib", "product-lead-guard.js");
  for (const p of [node, script, dir]) if (!plainPath(p)) throw new ProductLeadRefusal(`${p} has characters a hook command cannot carry; move it to a plain path`);
  return `'${node}' '${script}' '${dir}' '${name}' || exit 2`;
}
// The guard runs well inside this (its own bound is LIMITS.ms): a hook that times out fails open.
export const GUARD_TIMEOUT_S = 30;

// ---------- the sandbox (Claude Code's own, around every Bash command of the session) ----------
//
// Verified against Claude Code 2.1.352 with a local stand-in for the API (test/product-lead-sandbox-e2e.test.js, no
// model called); keep the version in this one constant, studio doctor compares it with the installed one.
// What was seen there: settings from --settings apply under --setting-sources user; Read(...) deny rules become
// the sandbox's read denies and Edit(...) allow and deny rules its writable and write-denied paths, and a write
// deny always wins over a write allow; with allowUnsandboxedCommands false, dangerouslyDisableSandbox is ignored;
// hooks, MCP servers and Claude Code itself run outside it. An excludedCommands entry uses the Bash rule syntax:
// "x *" takes any arguments, an exact entry none, and a call leaves the sandbox only when every part of it matches
// an entry (an environment prefix, a redirect or a command substitution keeps the whole call inside).
/** GIT_SPELLINGS: ".git" in every mix of upper and lower case (eight names). */
export const GIT_SPELLINGS = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7].map((n) => `.${"git".split("").map((c, i) => (n & (4 >> i) ? c.toUpperCase() : c)).join("")}`));
export const SANDBOX_VERIFIED_WITH = "2.1.352";

// The commands that run outside the sandbox: the harness's own studio commands from the catalogue (they read and
// write the state folder, read other checkouts, and ask/notify send to Telegram; lesson add appends a lesson; costs list reads the
// cost ledger, the session's own product only (and writes the entry of an approved spend question that has none yet); preview runs a local server and
// Chrome; commit writes the checkout's .git and install fetches from the registry, each after its own checks).
// Derived from the allow rules of the session, so they are never wider than what runs without asking, and never
// anything a Product Lead wrote.
const EXCLUDED_FAMILIES = ["studio-questions", "studio-product-read", "studio-product-write", "studio-product-research", "studio-product-pr", "studio-lessons", "studio-costs-read"];
export function excludedCommands(catalogue, name) {
  const rules = sessionRules(catalogue, name);
  return catalogue.allow.flatMap((r, i) => (EXCLUDED_FAMILIES.includes(allowFamilyOf(r)) ? [rules[i].slice("Bash(".length, -1)] : []));
}

/** localPorts(env): STUDIO_PRODUCT_LEAD_LOCAL_PORTS, "off" (default) or "on". */
export function localPorts(env) {
  const v = env.STUDIO_PRODUCT_LEAD_LOCAL_PORTS;
  if (v === undefined || v === "" || v === "off") return false;
  if (v === "on") return true;
  throw new ProductLeadRefusal("STUDIO_PRODUCT_LEAD_LOCAL_PORTS must be off or on (studio config set STUDIO_PRODUCT_LEAD_LOCAL_PORTS off)");
}

// ---------- Remote Control (Claude Code's, from the Director's Claude apps) ----------
//
// Claude Code 2.1.352: `--remote-control [name]` starts an interactive session reachable from claude.ai/code and
// the Claude app under that name, for a claude.ai subscription login (assertSubscription already requires one).
// It only connects outward; the conversation is stored on Anthropic's servers while connected. Claude Code
// leaves it off when CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC or CLAUDE_CODE_DISABLE_FEATURE_FLAGS is set, when
// ANTHROPIC_BASE_URL points elsewhere, and under the disableRemoteControl setting; the user setting
// remoteControlAtStartup turns it on for every session.

/**
 * remoteControl(env): STUDIO_PRODUCT_LEAD_REMOTE_CONTROL, "on" (default: unset or empty) or "off" (a cli-only setting).
 * The Product Director's decision of 2026-12-31: on by default.
 */
export function remoteControl(env) {
  const v = env.STUDIO_PRODUCT_LEAD_REMOTE_CONTROL;
  if (v === undefined || v === "" || v === "on") return true;
  if (v === "off") return false;
  throw new ProductLeadRefusal("STUDIO_PRODUCT_LEAD_REMOTE_CONTROL must be off or on (studio config set STUDIO_PRODUCT_LEAD_REMOTE_CONTROL off)");
}

/** remoteIsDefault(env): true when the setting is not set (so Remote Control is on only by default, not by choice). */
export const remoteIsDefault = (env) => env.STUDIO_PRODUCT_LEAD_REMOTE_CONTROL === undefined || env.STUDIO_PRODUCT_LEAD_REMOTE_CONTROL === "";

/** remoteName(name): the session's name in the Claude apps, built only from the validated product name. */
export function remoteName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new ProductLeadRefusal("refusing to launch: not a product name");
  return `${name} Product Lead`;
}

export const REMOTE_OFF_VARS = Object.freeze(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_FEATURE_FLAGS"]);
const ANTHROPIC_API = /^https:\/\/api\.anthropic\.com\/?$/;

// remoteOffBy(vars) -> the first variable in vars that would switch Remote Control off, else null.
function remoteOffBy(vars) {
  if (!vars || typeof vars !== "object" || Array.isArray(vars)) return null;
  for (const k of REMOTE_OFF_VARS) if (vars[k] !== undefined && vars[k] !== null && String(vars[k]) !== "") return k;
  const base = vars.ANTHROPIC_BASE_URL;
  if (base !== undefined && base !== null && String(base) !== "" && !ANTHROPIC_API.test(String(base))) return "ANTHROPIC_BASE_URL";
  return null;
}

// unavailable(why, fix): the refusal for a requested Remote Control that something switches off; why is kept so a
// start that only had it by default can say it ran without.
function unavailable(why, fix) {
  const e = new ProductLeadRefusal(`Remote Control was requested, but ${why}. ${fix}`, "remote-unavailable");
  e.why = why;
  return e;
}

/**
 * remoteCheck({ remote, pane, env, platform }): the settings and variables that decide whether Remote Control
 * is what start says. Remote requested: refused when the pane's environment, the env block of the Director's
 * user settings or of managed settings sets a variable that switches it off, or a settings file sets
 * disableRemoteControl. Remote not requested: refused when the user settings, a managed settings file or
 * Claude Code's global config (~/.claude.json) set remoteControlAtStartup (the session would be reachable all the
 * same, and the harness would show it as off). Returns notes (a global config it could not read).
 */
export function remoteCheck({ remote, pane, env, platform = process.platform }) {
  const u = readUserSettings(env);
  const user = u?.obj && typeof u.obj === "object" && !Array.isArray(u.obj) ? u.obj : {};
  const flip = "start with --no-remote, or turn it off: studio config set STUDIO_PRODUCT_LEAD_REMOTE_CONTROL off";
  if (!remote) {
    const at = (file) => {
      throw new ProductLeadRefusal(`${file} sets remoteControlAtStartup, so this Product Lead session would be reachable from your Claude apps although Remote Control for Product Leads is off (set to off, or --no-remote). Remove that setting, or start with --remote (studio config set STUDIO_PRODUCT_LEAD_REMOTE_CONTROL on for every start)`, "remote-at-startup");
    };
    if (user.remoteControlAtStartup === true) at(u.file);
    for (const m of managedSettings(env, { platform })) if (m.obj?.remoteControlAtStartup === true) at(`the managed settings file ${m.file}`);
    // /config's "Enable Remote Control for all sessions" may also be kept in Claude Code's global config
    // (~/.claude.json; its strings name a legacy_global_config source next to remoteControlAtStartup).
    const g = readGlobalConfig(env);
    if (g.obj?.remoteControlAtStartup === true) at(g.file);
    return g.unreadable ? [`could not read ${g.file} to check remoteControlAtStartup there; if /config's "Enable Remote Control for all sessions" is on, this session is reachable from your Claude apps anyway`] : [];
  }
  const where = [["the Product Lead's environment", pane], [u ? `the env block of ${u.file}` : null, user.env]];
  for (const m of managedSettings(env, { platform })) where.push([`the env block of the managed settings file ${m.file}`, m.obj?.env]);
  for (const [w, vars] of where) {
    const k = w ? remoteOffBy(vars) : null;
    if (k) throw unavailable(`${w} sets ${k}, which switches it off in Claude Code`, `Remove it, or ${flip}`);
  }
  if (user.disableRemoteControl === true) throw unavailable(`${u.file} sets disableRemoteControl`, `Remove it, or ${flip}`);
  for (const m of managedSettings(env, { platform })) {
    if (m.obj?.disableRemoteControl === true) throw unavailable(`the managed settings file ${m.file} sets disableRemoteControl`, `${flip[0].toUpperCase()}${flip.slice(1)}`);
  }
  return [];
}

const GLOBAL_CONFIG_MAX = 32 * 1024 * 1024;
/**
 * readGlobalConfig(env) -> { file, obj } | { file, unreadable: true } | {}: Claude Code's global config
 * (CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json), parsed, only to read one key; never printed or copied.
 * Missing: {}. Too large, not a plain file or not JSON: unreadable (a note, not a refusal: Claude Code rewrites
 * this file while sessions run).
 */
export function readGlobalConfig(env) {
  const dir = env.CLAUDE_CONFIG_DIR || env.HOME;
  if (!dir || !isAbsolute(dir)) return {};
  const file = join(dir, ".claude.json");
  try {
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st) return {};
    if (!st.isFile() || st.size > GLOBAL_CONFIG_MAX) return { file, unreadable: true };
    const obj = JSON.parse(readFileSync(file, "utf8"));
    return obj && typeof obj === "object" && !Array.isArray(obj) ? { file, obj } : { file, unreadable: true };
  } catch {
    return { file, unreadable: true };
  }
}

export const REMOTE_NOTE = (name) => `Remote Control requested: this session will be reachable from your Claude apps (claude.ai/code and the Claude app) as "${remoteName(name)}", and its conversation is stored on Anthropic's servers while it is connected. Claude Code may ask "Enable Remote Control?" once at its terminal. Turn it off with: studio config set STUDIO_PRODUCT_LEAD_REMOTE_CONTROL off (or start with --no-remote)`;

/** claudeTmpRoot(platform, uid): the temporary folder Claude Code shares between all of this user's sessions. */
export const claudeTmpRoot = (platform, uid) => `${platform === "darwin" ? "/private/tmp" : "/tmp"}/claude-${uid}`;
// Claude Code names a session's folder there after its working folder, every other character a "-".
export const tmpSlug = (p) => p.replace(/[^A-Za-z0-9]/g, "-");

/**
 * gitPaths(wt, checkout, name) -> { common, admin, ref }: the kickoff worktree's git folders. Its .git is a file
 * naming the worktree's folder in the checkout's .git (read as data; git is not run), and that folder must point
 * back at it. Anything else refuses. The sandbox denies writes to all of `common`; studio product commit
 * (lib/product.js) checks these again, and more, before it commits outside the sandbox.
 */
export function gitPaths(wt, checkout, name) {
  const refuse = (why) => {
    throw new ProductLeadRefusal(`${wt}/.git ${why}; it must be the git worktree of ${checkout} that studio product new made`, "worktree-git");
  };
  const st = lstatSync(join(wt, ".git"), { throwIfNoEntry: false });
  if (!st || !st.isFile()) refuse("is not a plain file");
  const m = /^gitdir: (\/[^\n]+)\n?$/.exec(readFileSync(join(wt, ".git"), "utf8"));
  if (!m || !plainPath(m[1])) refuse("does not name a plain git folder");
  let common;
  let admin;
  try {
    common = realpathSync(join(checkout, ".git"));
    admin = realpathSync(m[1]);
  } catch {
    refuse("names a git folder that does not exist");
  }
  if (dirname(admin) !== join(common, "worktrees") || !plainPath(admin) || !plainPath(common)) refuse("does not name a folder in the checkout's .git/worktrees");
  const gd = lstatSync(join(admin, "gitdir"), { throwIfNoEntry: false });
  let back = "";
  try {
    back = gd?.isFile() ? realpathSync(readFileSync(join(admin, "gitdir"), "utf8").trim()) : "";
  } catch {
    back = "";
  }
  if (back !== realpathSync(join(wt, ".git"))) refuse("names a git folder that belongs to another worktree");
  return { common, admin, ref: `refs/heads/product/${name}-kickoff` };
}

// Read denies besides HOME_SECRETS (which are permission rules too), relative to the home folder: browser
// profiles and cookies, and 1Password's folders (its agent socket is there; sockets are closed anyway). A
// path that does not exist is harmless (checked end to end).
export const HOME_READ_DENY = Object.freeze([
  "Library/Keychains", "Library/Cookies", "Library/Safari", "Library/Containers/com.apple.Safari",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
  "Library/Group Containers/2BUA8C4S2C.com.1password", ".1password",
  ".config/google-chrome", ".config/chromium", ".mozilla",
]);

/**
 * tmpDenies({ tmp, own, home, stateDir, others, entries }) -> paths. Claude Code's temporary folder is shared by
 * all of this user's sessions and names a session's folder after its working folder, every other character "-",
 * so names are ambiguous (`/a/pan` and `/a/pan/try` are both prefixes of `-a-pantry`). Denied: the agents'
 * scratch folders (s), the home folder's, and those of the state folder, the harness checkout and the other
 * worktrees with everything below them, by wildcard; where a wildcard would also match this session's own
 * folder, by exact name instead, plus every folder already there that the wildcard would have matched (one made
 * later is not covered: a residual in docs/product-kickoff.md).
 */
export function tmpDenies({ tmp, own, home, stateDir, others = [], entries = [] }) {
  const out = [`${tmp}/s`];
  if (own !== tmpSlug(home)) out.push(`${tmp}/${tmpSlug(home)}`);
  for (const p of [stateDir, ROOT, ...others]) {
    const slug = tmpSlug(p);
    if (!own.startsWith(slug)) out.push(`${tmp}/${slug}*`);
    else for (const e of new Set([slug, ...entries.filter((e) => e.startsWith(slug) && e !== own)])) if (e !== own) out.push(`${tmp}/${e}`);
  }
  return [...new Set(out)];
}

function tmpEntries(tmp) {
  try {
    return readdirSync(tmp).filter((e) => /^[A-Za-z0-9-]+$/.test(e));
  } catch {
    return [];
  }
}

/**
 * productLeadSandbox({ wt, stateDir, others, name, git, home, uid, platform, localPorts, catalogue, entries }) -> the
 * sandbox block. Writable besides the worktree (from its Edit allow rule): vitest's token folder (vitest refuses
 * to start without it). Never writable: the checkout's whole .git (objects, refs, logs, the worktree's own git
 * folder); commits go through studio product commit. Never readable: the keychain files, browser profiles, the
 * HOME_SECRETS (from their Read rules) and, in Claude Code's shared temporary folder, other sessions' folders.
 */
export function productLeadSandbox({ wt, stateDir, others = [], name, git, home, uid, platform, localPorts: ports = false, catalogue, entries }) {
  for (const p of [wt, stateDir, home, git.common, ...others]) if (!plainPath(p)) throw new ProductLeadRefusal(`${p} has characters a sandbox rule cannot carry; move it to a plain path`);
  const tmp = claudeTmpRoot(platform, uid);
  const tmpDeny = tmpDenies({ tmp, own: tmpSlug(wt), home, stateDir, others, entries: entries ?? tmpEntries(tmp) });
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    excludedCommands: excludedCommands(catalogue, name),
    credentials: { preset: "standard" },
    filesystem: {
      allowWrite: [platform === "darwin" ? `${home}/Library/Application Support/vitest` : `${home}/.local/share/vitest`],
      // Writes are denied outside the allowed paths anyway; naming the checkout's .git makes sure no allow rule
      // (the worktree's, or one Claude Code adds) reaches into it.
      denyWrite: [git.common, ...tmpDeny],
      denyRead: [...HOME_READ_DENY.map((p) => `${home}/${p}`), ...tmpDeny],
      // studio web-guidance reads its verified package there (the rest of the state folder stays unreadable).
      allowRead: [`${stateDir}/cache/modern-web-guidance`],
    },
    network: { allowedDomains: [], allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: ports },
  };
}

// assertSandbox(sb, catalogue, name): the sandbox block cannot run anything outside it but the session's harness
// commands, reach the network or a socket, or write anything but vitest's token folder (none of it under a .git);
// refused otherwise.
function assertSandbox(sb, catalogue, name) {
  const refuse = (why) => {
    throw new ProductLeadRefusal(`refusing to launch: the sandbox settings ${why}`);
  };
  const keys = (o, allowed, where) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) refuse(`have no ${where}`);
    for (const k of Object.keys(o)) if (!allowed.includes(k)) refuse(`set ${where}.${shown(k, 40)}, which the Product Lead never sets`);
  };
  keys(sb, ["enabled", "failIfUnavailable", "allowUnsandboxedCommands", "autoAllowBashIfSandboxed", "excludedCommands", "credentials", "filesystem", "network"], "sandbox");
  if (sb.enabled !== true || sb.failIfUnavailable !== true || sb.allowUnsandboxedCommands !== false || sb.autoAllowBashIfSandboxed !== false) refuse("would let a command run unsandboxed or without asking");
  const ex = new Set(excludedCommands(catalogue, name));
  if (!Array.isArray(sb.excludedCommands) || sb.excludedCommands.some((c) => !ex.has(c))) refuse("exclude a command that is not the harness's own");
  keys(sb.credentials, ["preset"], "credentials");
  if (sb.credentials.preset !== "standard") refuse("would let commands read the known credential files");
  keys(sb.network, ["allowedDomains", "allowUnixSockets", "allowAllUnixSockets", "allowLocalBinding"], "network");
  const n = sb.network;
  if (!Array.isArray(n.allowedDomains) || n.allowedDomains.length || !Array.isArray(n.allowUnixSockets) || n.allowUnixSockets.length || n.allowAllUnixSockets !== false || typeof n.allowLocalBinding !== "boolean") refuse("would open the network or a socket");
  keys(sb.filesystem, ["allowWrite", "denyWrite", "denyRead", "allowRead"], "filesystem");
  const f = sb.filesystem;
  if (!Array.isArray(f.allowRead) || f.allowRead.some((p) => typeof p !== "string" || !plainPath(p) || !p.endsWith("/cache/modern-web-guidance"))) refuse("would let commands read more than the web guidance cache in the state folder");
  for (const l of [f.allowWrite, f.denyWrite, f.denyRead]) if (!Array.isArray(l) || l.some((p) => typeof p !== "string" || !p.startsWith("/"))) refuse("have a path list that is not absolute paths");
  // Exactly vitest's token folder below a home folder: no .git anywhere in it, no wildcard, no "..".
  const VITEST = /^\/(?:[A-Za-z0-9_.+@:-]+\/)*(?:Library\/Application Support|\.local\/share)\/vitest$/;
  if (!f.allowWrite.every((p) => VITEST.test(p) && !p.split("/").some((s) => s === ".." || s === "." || s.toLowerCase() === ".git"))) refuse("would let commands write outside the worktree");
  if (!f.denyWrite.some((p) => /\/\.git$/.test(p))) refuse("do not deny writes to the checkout's .git");
}

/**
 * sandboxCheck({ platform, env, run }) -> null when Claude Code's sandbox can start here, else { why, fix }. It is
 * checked here and not only by failIfUnavailable, so a start fails closed on its own. macOS: sandbox-exec runs a
 * trivial profile. Linux and WSL2: bubblewrap and socat are installed and bubblewrap runs. Anything else: no.
 */
export function sandboxCheck({ platform = process.platform, env = process.env, run = execFileSync } = {}) {
  const tryRun = (bin, args) => {
    try {
      run(bin, args, { stdio: "ignore", timeout: 5000, env: { PATH: "/usr/bin:/bin" } });
      return true;
    } catch {
      return false;
    }
  };
  if (platform === "darwin") {
    if (tryRun("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])) return null;
    return { why: "macOS's sandbox-exec (/usr/bin/sandbox-exec) does not run", fix: "check that /usr/bin/sandbox-exec exists; this is not run from inside another sandbox" };
  }
  if (platform === "linux") {
    const bwrap = findBin("bwrap", env);
    const socat = findBin("socat", env);
    if (!bwrap || !socat) return { why: `${[!bwrap && "bubblewrap (bwrap)", !socat && "socat"].filter(Boolean).join(" and ")} not installed`, fix: "sudo apt install bubblewrap socat" };
    if (tryRun(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-net", "--die-with-parent", "/usr/bin/true"])) return null;
    return { why: "bubblewrap is installed but cannot start a sandbox (WSL1, or unprivileged user namespaces are switched off)", fix: "use WSL2, or allow unprivileged user namespaces for bwrap" };
  }
  return { why: `Claude Code has no sandbox on ${platform}`, fix: "run Product Leads on macOS, Linux or WSL2" };
}

/** sandboxDoctor({ platform, env, run, version }) -> { status, title, detail, fix } for studio doctor. */
export function sandboxDoctor({ platform = process.platform, env = process.env, run = execFileSync, version } = {}) {
  const p = sandboxCheck({ platform, env, run });
  if (p) return { status: "warn", title: `Product Lead sandbox unavailable: ${p.why}`, detail: "studio product start refuses until it is available", fix: p.fix };
  let v = version;
  if (v === undefined) {
    const claude = findBin("claude", env);
    try {
      v = claude ? /^(\d+\.\d+\.\d+)/.exec(run(claude, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }))?.[1] ?? null : null;
    } catch {
      v = null;
    }
  }
  if (v === SANDBOX_VERIFIED_WITH) return { status: "pass", title: `Product Lead sandbox available (verified with Claude Code ${SANDBOX_VERIFIED_WITH})`, detail: "", fix: "" };
  return {
    status: "info",
    title: `Product Lead sandbox available; last verified with Claude Code ${SANDBOX_VERIFIED_WITH}, this machine has ${v ?? "an unknown version"}`,
    detail: "Its settings are Claude Code's; after an update, run the sandbox end-to-end test once",
    fix: "STUDIO_SANDBOX_E2E=1 node --test test/product-lead-sandbox-e2e.test.js",
  };
}

/**
 * productLeadSettings({ wt, stateDir, dir, name, node, catalogue, harnessDeny }) -> the --settings object.
 * Path rules use Claude Code's "//absolute" form. Write is checked against Edit rules.
 */
export function productLeadSettings({ wt, stateDir, dir, name, node, catalogue, harnessDeny = [], others = [], sandbox, web = false }) {
  if (!sandbox) throw new ProductLeadRefusal("refusing to launch: no sandbox settings");
  for (const p of [wt, stateDir, dir, ROOT, ...others]) if (!plainPath(p)) throw new ProductLeadRefusal(`${p} has characters a permission rule cannot carry; move it to a plain path`);
  const a = (p) => `/${p}`;
  const allow = [`Read(${a(wt)}/**)`, `Edit(${a(wt)}/**)`, ...sessionRules(catalogue, name)];
  const deny = [
    ...new Set([
      ...harnessDeny,
      ...catalogue.deny,
      // Claude Code's own web tools, and the search server's tools that read pages past the web hook.
      ...WEB_DENY,
      `Edit(${a(wt)}/.claude/**)`,
      `Edit(${a(wt)}/.mcp.json)`,
      // The worktree's .git and nested repositories (git run inside one reads its config: core.fsmonitor and hooks
      // run programs), in every spelling: on a case-insensitive file system .Git is a repository to git, and the
      // rules match names as written (no character classes are relied on), so all eight spellings are listed.
      ...GIT_SPELLINGS.flatMap((g) => [`Edit(${a(wt)}/${g})`, `Edit(${a(wt)}/${g}/**)`, `Edit(${a(wt)}/**/${g})`, `Edit(${a(wt)}/**/${g}/**)`]),
      // On a case-insensitive file system these name the same files. Not every mix of cases can be listed;
      // the checks guard compares names without case and asks for any of them.
      `Edit(${a(wt)}/.NPMRC)`,
      `Edit(${a(wt)}/.HUSKY/**)`,
      // Claude Code settings in any folder of the worktree (a nested .claude/ could carry hooks or rules).
      `Edit(${a(wt)}/**/.claude/**)`,
      `Edit(${a(wt)}/.github/**)`,
      `Edit(${a(wt)}/.husky/**)`,
      `Edit(${a(wt)}/.npmrc)`,
      // Dependencies run when the checks run, and the checks guard does not hash them: studio product install
      // restores them from the lockfile, which it does guard.
      `Edit(${a(wt)}/node_modules/**)`,
      `Edit(${a(wt)}/**/node_modules/**)`,
      `Edit(${a(stateDir)}/**)`,
      `Edit(${a(ROOT)}/**)`,
      // The whole state folder (the Console's session key, the concierge's login and files, the question store),
      // the usual credential files, and every other product's kickoff worktree.
      `Read(${a(stateDir)}/**)`,
      ...HOME_SECRETS.map((p) => `Read(${p})`),
      ...others.flatMap((o) => [`Read(${a(o)}/**)`, `Edit(${a(o)}/**)`]),
    ]),
  ];
  const hook = (event) => [{ type: "command", command: hookCommand(node, dir, name, event), timeout: 10 }];
  // web: the web hook (lib/product-lead-web-hook.js) for every MCP tool call; its folder is <dir>/web.
  const w = web ? webSettings({ node, webDir: join(dir, WEB_DIR) }) : null;
  return {
    permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable", disableAutoMode: "disable", allow, deny },
    // No claude.ai connectors (MCP servers from the Director's claude.ai account).
    disableClaudeAiConnectors: true,
    sandbox: productLeadSandbox({ wt, stateDir, others, name, catalogue, ...sandbox }),
    hooks: {
      // matcher "*": the Monitor tool runs shell commands under the Bash rules too.
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: guardCommand(node, dir, name), timeout: GUARD_TIMEOUT_S }] }, ...(w ? [w.pre] : [])],
      Notification: [{ hooks: hook("notify") }],
      UserPromptSubmit: [{ hooks: hook("working") }],
      PostToolUse: [{ matcher: "*", hooks: hook("working") }, ...(w ? [w.post] : [])],
      // An MCP call that would show a permission prompt (the web hook did not answer) is denied instead.
      ...(w ? { PostToolUseFailure: [w.failure], PermissionRequest: [w.permission] } : {}),
    },
  };
}

/** mcpFileOf(settingsFile): the session's --mcp-config file, next to its settings file. */
export const mcpFileOf = (settingsFile) => join(dirname(settingsFile), "mcp.json");

/**
 * claudeArgs(name, settingsFile, { remote }): the Product Lead's claude arguments (remote: --remote-control "<name>
 * Product Lead"). Always --strict-mcp-config with the session's own MCP config (mcpFileOf), so no MCP server of
 * the Director's user settings, a project or the worktree loads. The prompt comes last, after "--": --mcp-config
 * takes several values, so without "--" Claude Code reads the prompt as a second MCP config file and the session
 * ends at once (checked with Claude Code 2.1.352).
 */
export const claudeArgs = (name, settingsFile, { remote = false } = {}) => ["--permission-mode", "default", "--setting-sources", "user", "--settings", settingsFile, "--name", sessionName(name), ...(remote ? ["--remote-control", remoteName(name)] : []), "--strict-mcp-config", "--mcp-config", mcpFileOf(settingsFile), "--", `/product-lead ${name}`];

/**
 * assertSafeLaunch({ args, settings, name, settingsFile, wt, catalogue }): an independent check of what is about
 * to start. Arguments are parsed against an allowlist (any other flag, such as --dangerously-skip-permissions,
 * --allow-dangerously-skip-permissions, --add-dir or another --permission-mode, refuses), and the settings must
 * pin default mode with bypass and auto mode disabled, allow nothing beyond the catalogue and the worktree, and
 * keep the sandbox on, closed to the network and to unsandboxed commands. remote: --remote-control must be
 * there with exactly "<name> Product Lead" (never without its name, which would take the prompt as one); otherwise
 * it must not be there.
 */
export function assertSafeLaunch({ args, settings, name, settingsFile, wt, catalogue, remote = false, mcp = { mcpServers: {} }, stateDir = null }) {
  const fixed = { "--permission-mode": "default", "--setting-sources": "user", "--settings": settingsFile, "--strict-mcp-config": null, "--mcp-config": mcpFileOf(settingsFile), "--name": sessionName(name), ...(remote === true ? { "--remote-control": remoteName(name) } : {}) };
  const seen = new Set();
  let prompt = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== "string" || a.endsWith(";")) throw new ProductLeadRefusal("refusing to launch: an argument is not plain text");
    if (a === "--") {
      // The end of the options: only the prompt follows, as the last argument.
      if (i !== args.length - 2 || args[i + 1] !== `/product-lead ${name}`) throw new ProductLeadRefusal("refusing to launch: -- must come just before the prompt, at the end");
      prompt++;
      break;
    } else if (a === "--strict-mcp-config") {
      // A flag without a value.
      if (seen.has(a)) throw new ProductLeadRefusal("refusing to launch: --strict-mcp-config is given twice");
      seen.add(a);
    } else if (a.startsWith("-")) {
      if (!Object.hasOwn(fixed, a) || seen.has(a) || args[i + 1] !== fixed[a]) throw new ProductLeadRefusal(`refusing to launch: the claude argument ${shown(a, 40)} is not part of the pinned Product Lead launch`);
      seen.add(a);
      i++;
    } else throw new ProductLeadRefusal(a === `/product-lead ${name}` ? "refusing to launch: the prompt must follow -- (a variadic option before it would take it as a value)" : "refusing to launch: an unexpected claude argument");
  }
  if (seen.size !== Object.keys(fixed).length || prompt !== 1) throw new ProductLeadRefusal("refusing to launch: the pinned Product Lead arguments are incomplete");
  const keys = (o, allowed, where) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new ProductLeadRefusal(`refusing to launch: ${where} is not an object`);
    for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new ProductLeadRefusal(`refusing to launch: ${where} has ${shown(k, 40)}, which the Product Lead settings never set`);
  };
  keys(settings, ["permissions", "disableClaudeAiConnectors", "sandbox", "hooks"], "the settings");
  if (settings.disableClaudeAiConnectors !== true) throw new ProductLeadRefusal("refusing to launch: the settings would load the claude.ai connectors");
  const mcpWhy = mcpConfigProblem(mcp, stateDir ?? "/");
  if (mcpWhy) throw new ProductLeadRefusal(`refusing to launch: ${mcpWhy}`);
  assertSandbox(settings.sandbox, catalogue, name);
  const p = settings.permissions;
  keys(p, ["defaultMode", "disableBypassPermissionsMode", "disableAutoMode", "allow", "deny"], "permissions");
  if (p.defaultMode !== "default" || p.disableBypassPermissionsMode !== "disable" || p.disableAutoMode !== "disable") throw new ProductLeadRefusal("refusing to launch: the settings would allow an auto-accept or bypass mode");
  const allowed = new Set([`Read(/${wt}/**)`, `Edit(/${wt}/**)`, ...sessionRules(catalogue, name)]);
  if (!Array.isArray(p.allow) || p.allow.some((r) => !allowed.has(r))) throw new ProductLeadRefusal("refusing to launch: an allow rule outside the harness allowlist");
  if (!Array.isArray(p.deny) || catalogue.deny.some((r) => !p.deny.includes(r))) throw new ProductLeadRefusal("refusing to launch: a harness deny rule is missing");
  if (WEB_DENY.some((r) => !p.deny.includes(r))) throw new ProductLeadRefusal("refusing to launch: a web deny rule is missing");
  // No rule may allow an MCP tool: the web hook alone allows the two web tools, so a hook that cannot answer
  // leaves the call to a prompt, never to a rule.
  if (p.allow.some((r) => /^mcp__/i.test(r))) throw new ProductLeadRefusal("refusing to launch: an allow rule names an MCP tool");
  keys(settings.hooks, ["PreToolUse", "Notification", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "PermissionRequest"], "hooks");
  const script = `'${join(ROOT, "lib", "product-lead-hook.js")}'`;
  // The web hook: one PreToolUse group for every MCP tool and one PostToolUse group for the two web tools, each
  // exactly the harness's hook on this session's web folder, failing closed (|| exit 2). Required whenever the
  // MCP config has servers.
  const webScript = `'${join(ROOT, "lib", "product-lead-web-hook.js")}'`;
  const webTail = ` ${webScript} '${join(dirname(settingsFile), WEB_DIR)}' || exit 2`;
  const webCmd = (c) => typeof c === "string" && c.endsWith(webTail) && c.startsWith("'") && c[c.length - webTail.length - 1] === "'" && plainPath(c.slice(1, c.length - webTail.length - 1));
  const isWeb = (g, matcher) => g && g.matcher === matcher && Array.isArray(g.hooks) && g.hooks.length === 1 && g.hooks[0].type === "command" && webCmd(g.hooks[0].command) && g.hooks[0].timeout === WEB_HOOK_TIMEOUT_S && Object.keys(g).length === 2;
  const webGroups = { PreToolUse: 0, PostToolUse: 0, PostToolUseFailure: 0 };
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) throw new ProductLeadRefusal("refusing to launch: a hook list is not a list");
    if (event === "PermissionRequest") {
      if (JSON.stringify(groups) !== JSON.stringify([permissionGroup()])) throw new ProductLeadRefusal("refusing to launch: the PermissionRequest hook is not the harness's deny for MCP calls");
      continue;
    }
    for (const [i, g] of groups.entries()) {
      if (event === "PreToolUse" && i === 0) continue;
      if (event === "PreToolUse" || event === "PostToolUseFailure" || (event === "PostToolUse" && g?.matcher === WEB_POST_MATCHER)) {
        if (!isWeb(g, event === "PreToolUse" ? WEB_PRE_MATCHER : WEB_POST_MATCHER) || webGroups[event]++) throw new ProductLeadRefusal("refusing to launch: a hook that is not the harness's Product Lead hook or web hook");
        continue;
      }
      for (const h of g.hooks) if (h.type !== "command" || !String(h.command).includes(` ${script} `)) throw new ProductLeadRefusal("refusing to launch: a hook that is not the harness's Product Lead hook");
    }
  }
  if (webGroups.PreToolUse !== webGroups.PostToolUse || webGroups.PreToolUse !== webGroups.PostToolUseFailure) throw new ProductLeadRefusal("refusing to launch: the web hook is not there for all of PreToolUse, PostToolUse and PostToolUseFailure");
  if (Object.keys(mcp.mcpServers).length && !webGroups.PreToolUse) throw new ProductLeadRefusal("refusing to launch: web tools without the web hook");
  if (Boolean(webGroups.PreToolUse) !== Object.hasOwn(settings.hooks, "PermissionRequest")) throw new ProductLeadRefusal("refusing to launch: the web hook comes with the PermissionRequest deny, and only with it");
  // The checks guard: exactly one, first, for every tool, failing closed (|| exit 2), within its timeout.
  const pre = settings.hooks.PreToolUse;
  const guard = `'${join(ROOT, "lib", "product-lead-guard.js")}'`;
  const one = Array.isArray(pre) && pre.length === 1 + webGroups.PreToolUse && pre[0].matcher === "*" && Array.isArray(pre[0].hooks) && pre[0].hooks.length === 1 ? pre[0].hooks[0] : null;
  if (!one || one.type !== "command" || !String(one.command).includes(` ${guard} `) || !String(one.command).endsWith(" || exit 2") || one.timeout !== GUARD_TIMEOUT_S) throw new ProductLeadRefusal("refusing to launch: the checks guard hook is missing or not the harness's");
}

// ---------- checks before a start ----------

/** assertBrief(wt, name, templates, cli): the brief exists, is not too large and is not the template. */
export function assertBrief(wt, name, briefState, templates, cli = "studio") {
  const rel = `docs/products/${name}/brief.md`;
  const file = join(wt, rel);
  const form = "the New product form in Studio Console";
  const st = safeDir(wt, `docs/products/${name}`) ? lstatSync(file, { throwIfNoEntry: false }) : null;
  if (!st || !st.isFile()) throw new ProductLeadRefusal(`${file} is missing. Restore it with ${cli} product new ${name}, fill it in (or use ${form}), then start again`, "brief-missing");
  if (st.size > CHECK_LIMITS.fileBytes) throw new ProductLeadRefusal(`${file} is too large; shorten it, then start again`, "brief-too-large");
  if (briefState(readFileSync(file, "utf8"), readFileSync(join(templates, "brief.md"), "utf8")) !== "filled") {
    throw new ProductLeadRefusal(`the brief is still the template: fill in ${file} (or use ${form}), then run ${cli} product start ${name} again`, "brief-template");
  }
}

/** assertSubscription(claude, env, cwd): `claude auth status --json` shows a claude.ai login, first party, never an API key. */
export function assertSubscription(claude, env, cwd, run = execFileSync) {
  let out = "";
  try {
    out = run(claude, ["auth", "status", "--json"], { env, cwd, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 });
  } catch (e) {
    out = String(e.stdout ?? "");
  }
  let a = null;
  try {
    a = JSON.parse(out);
  } catch {
    a = null;
  }
  const ok = a && a.loggedIn === true && a.authMethod === "claude.ai" && (a.apiProvider ?? "firstParty") === "firstParty";
  if (!ok) throw new ProductLeadRefusal("Claude Code is not signed in with a Claude subscription for this user (claude auth status). Sign in with: claude auth login. A Product Lead never runs on an API key", "no-subscription");
}

/**
 * userSettingsCheck(env) -> notes. The Director's user settings load in a Product Lead session (--setting-sources user,
 * for the harness deny rules of studio link), and Claude Code merges their permissions.allow with the harness allowlist.
 * So start refuses when that list holds anything but MCP tool rules (mcp__...): a Bash, Edit, Write, Read,
 * NotebookEdit, WebFetch or bare wildcard rule would widen the allowlist. A settings file that cannot be read
 * refuses too. MCP rules are accepted and listed (with --strict-mcp-config none of the Director's servers load, so
 * they match nothing), except one naming the harness's own web servers for Product Leads, which refuses; a
 * defaultMode other than default is noted (it does not apply).
 */
// readUserSettings(env) -> { file, obj } | null: the user settings file Claude Code loads for the Product Lead
// (CLAUDE_CONFIG_DIR, else ~/.claude), parsed; null when there is none. Unreadable or not JSON: a refusal.
function readUserSettings(env) {
  const dir = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : null);
  if (!dir || !isAbsolute(dir)) return null;
  const file = join(dir, "settings.json");
  try {
    const cur = readSettings(file, { follow: true });
    return cur.missing ? null : { file, obj: JSON.parse(cur.text) };
  } catch {
    throw new ProductLeadRefusal(`cannot read ${file} (it must be plain JSON); a Product Lead loads your user settings, so fix it first`, "user-settings");
  }
}

// webRuleMatch(rule) -> true when an allow rule could allow a tool of the harness's own web servers. Claude Code
// 2.1.352 matches MCP rules as mcp__<server> or mcp__<server>__<tool | *>, server names exactly and case-sensitively,
// and skips rules with a wildcard in the server part (checked against the CLI). This is stricter on purpose: a
// "*" anywhere before the tool part (a bare "*", "mcp__*", "mcp__studio-*", "mcp__*__fetch") counts as matching
// every server, a "*" in the tool part matches every tool of its server, and names compare in lower case, with
// "-" and "_" alike. A rule naming another server exactly (mcp__duckduckgo__*) does not match.
const WEB_SERVERS = [SEARCH_SERVER, FETCH_SERVER];
export function webRuleMatch(rule) {
  if (typeof rule !== "string") return false;
  const r = rule.trim().toLowerCase();
  if (!r.includes("(") && r.includes("*") && !/^mcp__[^*]+__/.test(r)) return true;
  if (!r.startsWith("mcp__")) return false;
  const fold = (x) => x.replace(/_/g, "-");
  const server = fold(r.slice(5).split("__")[0]);
  return WEB_SERVERS.some((w) => server === fold(w) || fold(r.slice(5)).startsWith(`${fold(w)}--`));
}

// webRuleRefusal(file, rules): the refusal naming each rule and the file to change.
function webRuleRefusal(file, rules, where = "permissions.allow") {
  const list = rules.slice(0, 6).map((r) => JSON.stringify(shown(String(r), 80))).join(", ");
  return new ProductLeadRefusal(`${file} allows ${list} in ${where}, which could match the harness's own web tools for Product Leads (mcp__${SEARCH_SERVER}__..., mcp__${FETCH_SERVER}__...); only the Product Lead's web hook may allow them. Remove ${rules.length === 1 ? "that rule" : "those rules"} from ${where} in ${file}, or narrow ${rules.length === 1 ? "it" : "them"} to name another server exactly (mcp__<server>__<tool>), then start again`, "user-allow");
}

export function userSettingsCheck(env) {
  const u = readUserSettings(env);
  if (!u) return [];
  const { file, obj } = u;
  const notes = [];
  // Claude Code merges sandbox lists across settings files (excludedCommands among them), so any sandbox setting
  // of the Director's own could widen the Product Lead's.
  if (obj && typeof obj === "object" && !Array.isArray(obj) && obj.sandbox !== undefined) {
    throw new ProductLeadRefusal(`${file} has sandbox settings. A Product Lead session loads your user settings and Claude Code would merge them with the Product Lead's sandbox (an excludedCommands entry there would run outside it). Remove the sandbox key from that file, then start again`, "user-sandbox");
  }
  const p = obj && typeof obj === "object" && !Array.isArray(obj) ? obj.permissions : null;
  const allow = p && Array.isArray(p.allow) ? p.allow : [];
  const beyond = (bad) => {
    if (!bad.length) return;
    const list = bad.slice(0, 8).map((r) => shown(String(r), 60)).join(", ");
    throw new ProductLeadRefusal(`${file} allows ${bad.length} rule${bad.length === 1 ? "" : "s"} beyond MCP tools (${list}${bad.length > 8 ? ", ..." : ""}). A Product Lead session loads your user settings and Claude Code would merge them with the harness allowlist. Remove them from permissions.allow, or start claude in the worktree by hand from a terminal`, "user-allow");
  };
  // Rules for other tools first (a bare "*" among them), then any MCP rule that could allow the harness's own
  // web servers (it would let a call run when the web hook cannot answer), then malformed MCP rules.
  beyond(allow.filter((r) => typeof r !== "string" || !r.trim().toLowerCase().startsWith("mcp")));
  const web = allow.filter(webRuleMatch);
  if (web.length) throw webRuleRefusal(file, web);
  beyond(allow.filter((r) => !/^mcp__[A-Za-z0-9_-]+(?:__[A-Za-z0-9_*-]+)?$/.test(r)));
  if (allow.length) notes.push(`MCP allow rules from ${file} have no effect here (a Product Lead loads only the harness's own MCP servers): ${allow.slice(0, 8).join(", ")}${allow.length > 8 ? ", ..." : ""}`);
  if (p && typeof p.defaultMode === "string" && p.defaultMode !== "default") notes.push(`your own defaultMode (${shown(p.defaultMode, 30)}) does not apply here: the Product Lead runs in default mode with bypass and auto mode disabled`);
  return notes;
}

/**
 * hooksCheck(env, { platform }): the checks guard is a Claude Code hook, so start refuses where hooks would not
 * run: disableAllHooks in the Director's user settings, or allowManagedHooksOnly / disableAllHooks in managed
 * settings (managed-settings.json and managed-settings.d/*.json in the system folder). An unreadable managed
 * settings file refuses too. Remote managed settings cannot be read here; that stays an assumption.
 */
export function hooksCheck(env, { platform = process.platform } = {}) {
  const refuse = (why) => {
    throw new ProductLeadRefusal(`${why}. The Product Lead's checks guard is a Claude Code hook, so it would not run; a Product Lead never starts without it. Remove that setting, then start again`, "hooks-off");
  };
  const u = readUserSettings(env);
  if (u?.obj?.disableAllHooks) refuse(`${u.file} sets disableAllHooks`);
  for (const { file: f, obj } of managedSettings(env, { platform, refuse })) {
    if (obj?.allowManagedHooksOnly) refuse(`the managed settings file ${f} sets allowManagedHooksOnly`);
    if (obj?.disableAllHooks) refuse(`the managed settings file ${f} sets disableAllHooks`);
    // Managed settings always load: an allow rule there that could match the web servers refuses as well.
    const allow = Array.isArray(obj?.permissions?.allow) ? obj.permissions.allow : [];
    const web = allow.filter(webRuleMatch);
    if (web.length) throw webRuleRefusal(`the managed settings file ${f}`, web);
    const weak = managedSandboxProblem(obj?.sandbox);
    if (weak) throw new ProductLeadRefusal(`the managed settings file ${f} sets sandbox.${weak}, which would weaken or replace the Product Lead's sandbox (managed settings win over the Product Lead's). Remove it, then start again`, "sandbox-managed");
  }
}

/**
 * managedSettings(env, { platform, refuse }) -> [{ file, obj }]: Claude Code's managed settings files that exist
 * (managed-settings.json, then managed-settings.d/*.json in name order, at most 64), parsed. An unreadable or
 * malformed one calls refuse (default: a refusal coded "managed-settings").
 */
export function managedSettings(env, { platform = process.platform, refuse } = {}) {
  const fail = refuse ?? ((why) => {
    throw new ProductLeadRefusal(`${why}; fix it, then start again`, "managed-settings");
  });
  const test = env.STUDIO_TEST === "1" || Boolean(env.NODE_TEST_CONTEXT);
  const sys = test && typeof env.STUDIO_TEST_MANAGED_SETTINGS_DIR === "string" ? env.STUDIO_TEST_MANAGED_SETTINGS_DIR : platform === "darwin" ? "/Library/Application Support/ClaudeCode" : platform === "linux" ? "/etc/claude-code" : null;
  if (!sys) return [];
  const files = [join(sys, "managed-settings.json")];
  try {
    for (const f of readdirSync(join(sys, "managed-settings.d")).filter((f) => f.endsWith(".json")).sort().slice(0, 64)) files.push(join(sys, "managed-settings.d", f));
  } catch {
    // no drop-in folder
  }
  const out = [];
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") continue;
      fail(`the managed settings file ${f} cannot be read`);
    }
    try {
      out.push({ file: f, obj: JSON.parse(text) });
    } catch {
      fail(`the managed settings file ${f} is not valid JSON`);
    }
  }
  return out;
}

// managedSandboxProblem(sb) -> the first managed sandbox setting that is not one of the few that only tighten
// (enabled, failIfUnavailable true; allowUnsandboxedCommands, autoAllowBashIfSandboxed false), else null.
const TIGHT = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false };
export function managedSandboxProblem(sb) {
  if (sb === undefined) return null;
  if (!sb || typeof sb !== "object" || Array.isArray(sb)) return "(not an object)";
  for (const [k, v] of Object.entries(sb)) if (!Object.hasOwn(TIGHT, k) || TIGHT[k] !== v) return shown(k, 40);
  return null;
}

// ---------- commands ----------

function refuseAgent(env, what) {
  const m = agentMarkers(env);
  if (m.length) throw new ProductLeadRefusal(`${what} refused: this looks like an agent or CI session (${m.join(", ")} set). Product Leads never start, attach to or stop Product Lead sessions; the Director runs this in a terminal or from Studio Console`, "agent");
}

/**
 * start(o, ctx, deps) -> { session, worktree, notes }. deps (from lib/product.js): locateCheckout, kickoffWorktrees,
 * worktreePath, briefState, templates, cli, realDir.
 */
// kickoffRoot: the product's kickoff worktree (real path), or a refusal.
function kickoffRoot({ name, repo, checkout }, env, deps) {
  const co = deps.locateCheckout({ repos: env.STUDIO_REPOS, repo, checkout, env });
  const wt = deps.kickoffWorktrees(co.dir).get(name);
  const want = deps.worktreePath(co.dir, name);
  if (!wt || !deps.realDir(wt.path) || !deps.realDir(want) || realpathSync(wt.path) !== realpathSync(want)) {
    throw new ProductLeadRefusal(`${name} has no kickoff worktree at ${want}. Start the product first: ${deps.cli} product new ${name}`, "no-worktree");
  }
  return { co, root: realpathSync(want) };
}

// The checkout a Product Lead session was started for, recorded at start in its state folder (which the Product Lead can
// neither read nor write), so studio product commit and install act on that checkout and no other, also where
// several product monorepos hold a product of the same name.
export const TARGET_FILE = "target.json";

/** writeTarget(dir, { repo, checkout, worktree, remote }): the session's checkout and whether Remote Control was requested, 0600. */
export function writeTarget(dir, { repo, checkout, worktree, remote = false, remoteNote }) {
  // remoteNote: why a start that had Remote Control only by default went ahead without it (one line, for the card).
  const note = typeof remoteNote === "string" && remoteNote ? { remoteNote: remoteNote.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300) } : {};
  writePrivate(join(dir, TARGET_FILE), `${JSON.stringify({ repo, checkout, worktree, remote: remote === true, ...(remote === true ? {} : note), ts: new Date().toISOString() })}\n`);
}

/**
 * remoteRequested(stateDir, name, created) -> true | false | null: whether the session that tmux created at
 * `created` (ms) was started with Remote Control requested, from its record; null when the record is missing,
 * not of the expected shape, or older than the session. It says what was asked for, never that it connected.
 */
export function remoteRequested(stateDir, name, created) {
  return remoteRecord(stateDir, name, created)?.remote ?? null;
}

/** remoteRecord(stateDir, name, created) -> { remote, note? } | null: remoteRequested's record, with the fallback note a start without Remote Control left. */
export function remoteRecord(stateDir, name, created) {
  if (!NAME_RE.test(String(name))) return null;
  const file = join(leadRoot(stateDir), name, TARGET_FILE);
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 4096) return null;
    const t = JSON.parse(readFileSync(file, "utf8"));
    const ts = typeof t?.ts === "string" ? Date.parse(t.ts) : NaN;
    // tmux's session_created has whole seconds, so the record is never older than it.
    if (typeof t.remote !== "boolean" || !Number.isFinite(ts) || ts < created) return null;
    return { remote: t.remote, ...(t.remote === false && typeof t.remoteNote === "string" && t.remoteNote ? { note: t.remoteNote.slice(0, 300) } : {}) };
  } catch {
    return null;
  }
}

/**
 * readTarget(stateDir, name) -> { repo, checkout, worktree } | null (none recorded). A record that is not a plain
 * file of the expected shape, or whose worktree is not the product's kickoff worktree of its checkout, refuses.
 */
export function readTarget(stateDir, name) {
  if (!NAME_RE.test(String(name))) throw new ProductLeadRefusal("not a product name");
  const file = join(leadRoot(stateDir), name, TARGET_FILE);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  const bad = () => {
    throw new ProductLeadRefusal(`${file} is not a Product Lead session record; start the Product Lead again (studio product start ${name})`, "target");
  };
  if (!st.isFile() || st.size > 4096) bad();
  let t;
  try {
    t = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    bad();
  }
  if (!t || typeof t !== "object" || typeof t.repo !== "string" || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(t.repo) || !plainPath(t.checkout) || t.worktree !== join(t.checkout, ".claude", "worktrees", `product-${name}`)) bad();
  return { repo: t.repo, checkout: t.checkout, worktree: t.worktree };
}

const acceptHint = (name, cli) => `accept them with ${cli} product accept-check-files ${name} (or Accept these changes on the Product Lead's card in Studio Console)`;

/**
 * acceptCheckFiles({ name, repo, checkout, via }, ctx, deps) -> { changed }: the Director accepts the check files
 * as they are now, so the Product Lead's check commands run without asking again until they change. Restarts
 * nothing. Refused in an agent session; recorded in <state>/product-lead/<name>/guard-audit.jsonl.
 */
export async function acceptCheckFiles({ name, repo, checkout, via = "cli", device, expect }, ctx, deps) {
  const env = ctx.env;
  refuseAgent(env, "studio product accept-check-files");
  const stateDir = stateDirOf(env);
  const { root } = kickoffRoot({ name, repo, checkout }, env, deps);
  const dir = sessionDir(stateDir, name);
  return withLock(join(leadRoot(stateDir), "start.lock"), async () => acceptBaseline(dir, root, { via, device, expect, opts: { env } }));
}

/**
 * pendingCheckFiles({ name, repo, checkout }, ctx, deps) -> { files, more, digest, old }: what accepting would
 * accept now, and the digest to pass as --expect. Reads only; refused in an agent session.
 */
export function pendingCheckFiles({ name, repo, checkout }, ctx, deps) {
  refuseAgent(ctx.env, "studio product accept-check-files");
  const stateDir = stateDirOf(ctx.env);
  const { root } = kickoffRoot({ name, repo, checkout }, ctx.env, deps);
  const p = pendingChanges(sessionDir(stateDir, name), root, { env: ctx.env });
  if (!p.ok) throw new ProductLeadRefusal(`the checks guard ${p.error}, so there is nothing it can show to accept`, "guard-error");
  // labels: every changed label, made safe to print, none dropped (the digest covers all of them).
  return { ...pendingView(p), labels: p.changed.map(labelText) };
}

// remote: true (--remote) or false (--no-remote) for this start; undefined follows STUDIO_PRODUCT_LEAD_REMOTE_CONTROL (on by default).
export async function start({ name, repo, checkout, via = "cli", device, remote: override }, ctx, deps) {
  const env = ctx.env;
  refuseAgent(env, "studio product start");
  sourceFields(via, device);
  if (override !== undefined && typeof override !== "boolean") throw new ProductLeadRefusal("refusing to launch: remote is on or off");
  const setting = remoteControl(env);
  let remote = override ?? setting;
  // On only by default (no setting, no --remote): a start does not fail because Remote Control cannot be used.
  const byDefault = remote && override === undefined && remoteIsDefault(env);
  let remoteNote = null;
  const t = tmuxOf(env);
  const claude = findBin("claude", env);
  if (!claude || !plainPath(claude)) throw new ProductLeadRefusal("claude is not installed (or is at a path with unusual characters): brew install --cask claude-code");
  const node = findBin("node", env) ?? process.execPath;
  const cleanExec = join(ROOT, "lib", "clean-exec.sh");
  if (!plainPath(cleanExec)) throw new ProductLeadRefusal(`${ROOT} has characters a pane command cannot carry; move the studio checkout to a plain path`);
  const stateDir = stateDirOf(env);
  const { co, root } = kickoffRoot({ name, repo, checkout }, env, deps);
  assertBrief(root, name, deps.briefState, deps.templates, deps.cli);
  const max = maxSessions(env);
  let pane = paneEnv(env, stateDir, { remote, product: name });
  const notes = userSettingsCheck(env);
  hooksCheck(env);
  // The session runs /product-lead: the skill Claude Code loads must be this checkout's, or it would follow other rules.
  const skill = skillLinkProblem(env);
  if (skill) throw new ProductLeadRefusal(`the product-lead skill is not linked from this checkout: ${skill}. Run ${deps.cli ?? "studio"} link (it links the skill and removes links from before the rename), then start again`, "skill-link");
  try {
    notes.push(...remoteCheck({ remote, pane, env }));
  } catch (e) {
    if (!(byDefault && e instanceof ProductLeadRefusal && e.code === "remote-unavailable")) throw e;
    remote = false;
    remoteNote = e.why;
    pane = paneEnv(env, stateDir, { remote, product: name });
    notes.push(`Remote Control is on by default but this session starts without it: ${remoteNote}. Remove that to get it, or silence this with: studio config set STUDIO_PRODUCT_LEAD_REMOTE_CONTROL off`, ...remoteCheck({ remote, pane, env }));
  }
  const ports = localPorts(env);
  // Fail closed: no Product Lead without Claude Code's sandbox around its commands.
  const nosb = (ctx.sandboxCheck ?? sandboxCheck)({ env });
  if (nosb) throw new ProductLeadRefusal(`Claude Code's sandbox cannot start on this machine: ${nosb.why}. A Product Lead never runs its commands without it. Fix: ${nosb.fix}`, "no-sandbox");
  const git = gitPaths(root, realpathSync(co.dir), name);
  const home = env.HOME;
  if (!plainPath(home)) throw new ProductLeadRefusal("HOME must be an absolute plain path");
  const others = [...deps.kickoffWorktrees(co.dir).entries()].filter(([n, w]) => n !== name && plainPath(w.path)).map(([, w]) => w.path);
  assertSubscription(claude, pane, root, ctx.run);
  const catalogue = loadCatalogue();
  const harnessDeny = loadManaged();
  let webConfig;
  try {
    webConfig = loadWebConfig();
  } catch (e) {
    throw new ProductLeadRefusal(`${e.message}; nothing was started`, "web-config");
  }
  // The web search and page reader: the harness's locked install, or none (never the Director's own servers).
  const mcp = leadMcpConfig(stateDir, ctx.mcpCheck ? { check: ctx.mcpCheck } : {});
  const dir = sessionDir(stateDir, name);
  const session = sessionName(name);
  await withLock(join(leadRoot(stateDir), "start.lock"), async () => {
    const all = listSessions(t);
    const mine = all.find((s) => s.name === name);
    if (mine && !mine.dead) throw new ProductLeadRefusal(`the Product Lead for ${name} is already running. Attach: ${deps.cli} product attach ${name}`, "running");
    if (mine) tmuxRun(t, ["kill-session", "-t", `=${session}`], { allowNoServer: true });
    const live = all.filter((s) => !s.dead && s.name !== name).length;
    if (live >= max) throw new ProductLeadRefusal(`${live} Product Lead session${live === 1 ? " is" : "s are"} running and at most ${max} may run at once (STUDIO_PRODUCT_LEAD_MAX_SESSIONS). Stop one first: ${deps.cli} product sessions`, "cap");
    const settingsFile = join(dir, "settings.json");
    // Signs that this product had a Product Lead before (for a baseline that went missing since).
    const known = [settingsFile, join(dir, AUDIT_FILE)].some((f) => lstatSync(f, { throwIfNoEntry: false }));
    const settings = productLeadSettings({ wt: root, stateDir, dir, name, node, catalogue, harnessDeny, others, web: true, sandbox: { git, home, uid: process.getuid?.() ?? 0, platform: process.platform, localPorts: ports } });
    if (ports) notes.push("local ports are open to the Product Lead's commands (STUDIO_PRODUCT_LEAD_LOCAL_PORTS on): its tests can start a local server, but code the Product Lead writes can also reach every other local service, such as Studio Console, and Ollama, which can fetch from the internet and so send data out. Turn it off again with: studio config set STUDIO_PRODUCT_LEAD_LOCAL_PORTS off");
    if (remote) notes.push(REMOTE_NOTE(name));
    const args = claudeArgs(name, settingsFile, { remote });
    assertSafeLaunch({ args, settings, name, settingsFile, wt: root, catalogue, remote, mcp: mcp.config, stateDir });
    // A new web session: its own caps, seen addresses and record, beside the previous one until tmux has started
    // the session (then the previous one is removed; a failed start puts everything back as it was).
    const web = stageWebSession(dir, { name, wt: root, config: webConfig });
    let pending = [];
    try {
      writePrivate(mcpFileOf(settingsFile), `${JSON.stringify(mcp.config, null, 2)}\n`);
      writePrivate(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
      notes.push(mcp.installed
        ? `web: the harness's own search and page reader only (its search results and the documentation hosts in config/product-lead-web.json); what it searched and read: ${deps.cli ?? "studio"} product web-log ${name}`
        : `web: none in this session, because the harness's web search and page reader are not installed (${mcp.problem}); your own MCP servers are never used here. Install them with: ${deps.cli ?? "studio"} update, then start again`);
      for (const f of [WAIT_FILE, GUARD_FILE]) {
        try {
          unlinkSync(join(dir, f));
        } catch {
          // none yet
        }
      }
      forgetPending(dir);
      // The checks guard's baseline: one per worktree for the product's life, taken at the first start. A restart
      // keeps it, so it never accepts the Product Lead's changes; only the Director's --accept-check-files (or Accept
      // these changes in Studio Console) takes a new one.
      const k = keepBaseline(dir, root, { env });
      if (k.replaced) notes.push("the checks guard's baseline was for another worktree path, so it took a new one");
      else if (k.taken && known) {
        notes.push("the checks guard took a new baseline: the previous one is missing");
        auditEvent(dir, "baseline-missing");
      }
      if (k.error) notes.push(`the checks guard ${k.taken ? "could not take its baseline" : "cannot compare the check files"} (${k.error}); every check command will ask at the Product Lead's terminal${k.taken ? "" : ` until you ${acceptHint(name, deps.cli)}`}`);
      if (k.changed.length) {
        pending = k.changed.filter(validLabel);
        notes.push(`the check files changed since the checks guard's baseline: ${guardChangedText(pending, k.changed.length - pending.length)}. The Product Lead's check commands ask at its terminal until you ${acceptHint(name, deps.cli)}`);
      }
      const flags = Object.entries(pane).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      tmuxRun(t, ["new-session", "-d", "-s", session, "-x", "200", "-y", "50", "-c", root, ...flags, cleanExec, "product-lead", claude, ...args, ";", "set-option", "-w", "-t", `=${session}:`, "remain-on-exit", "on"]);
    } catch (e) {
      web.abort();
      throw e;
    }
    web.commit();
    // Written after the session exists, so studio product sessions and the card show it for this session.
    if (pending.length) writeAsk(dir, pending, Date.now());
    writeTarget(dir, { repo: co.repo, checkout: realpathSync(co.dir), worktree: root, remote, remoteNote });
    // Who started it, and from where (the terminal, the Console, or the Console from an allowlisted device).
    auditEvent(dir, "product-lead-start", Date.now(), { via, device });
  });
  // A session that ends at once (a refused argument, a broken setting) is an error, not a start.
  await watchStart(t, name, { ms: ctx.startWatchMs ?? START_WATCH_MS, home: env.HOME });
  checkSocketDir();
  return { session, worktree: root, notes, remote, ...(remoteNote ? { remoteNote } : {}) };
}

/** attach(name, ctx): attach this terminal (stdio inherited). Returns tmux's exit code. */
export function attach(name, ctx) {
  refuseAgent(ctx.env, "studio product attach");
  const t = tmuxOf(ctx.env);
  if (!hasSession(t, name)) throw new ProductLeadRefusal(`no Product Lead session for ${name}. Start it: studio product start ${name}`, "none");
  const r = (ctx.spawnSync ?? spawnSync)(t.tmux, ["-L", t.socket, "attach-session", "-t", `=${sessionName(name)}`], { stdio: "inherit", env: t.env });
  return typeof r.status === "number" ? r.status : 1;
}

/** stop(name, ctx, {via, device}): end exactly that session; recorded in the guard audit with where it came from. */
export function stop(name, ctx, { via = "cli", device } = {}) {
  refuseAgent(ctx.env, "studio product stop");
  sourceFields(via, device);
  const t = tmuxOf(ctx.env);
  if (!hasSession(t, name)) throw new ProductLeadRefusal(`no Product Lead session for ${name}`, "none");
  tmuxRun(t, ["kill-session", "-t", `=${sessionName(name)}`]);
  try {
    unlinkSync(join(leadRoot(stateDirOf(ctx.env)), name, WAIT_FILE));
  } catch {
    // none
  }
  try {
    forgetPending(join(leadRoot(stateDirOf(ctx.env)), name));
  } catch {
    // no state folder
  }
  try {
    auditEvent(sessionDir(stateDirOf(ctx.env), name), "product-lead-stop", Date.now(), { via, device });
  } catch {
    // an unusable state folder: the session was stopped all the same
  }
}

// Claude Code's permission_prompt notification follows the PreToolUse hook that asked by a few seconds (about 6 s
// measured on 2.1.352); an idle notification comes only after a minute without input. So a wait that began within
// GUARD_WAIT_MS after the guard asked is the guard's prompt.
export const GUARD_WAIT_MS = 30_000;
export const guardCausedWait = (guardTs, since) => since >= guardTs - 1000 && since - guardTs <= GUARD_WAIT_MS;

/**
 * sessions(ctx) -> [{ name, started (ISO), state: "running" | "waiting for input" | "ended", since? (ISO, while
 * waiting), guard? }]. guard: { files, at (ISO), waiting } when the checks guard asked in this session; files are
 * labels from the guarded list; waiting: the current wait began right after it asked (its prompt).
 * remoteControl? "requested" | "off": what the start asked for (remoteRequested); left out when unknown.
 * quiet? true: no hook of the session fired since it started (the folder-trust question, or it exited before work).
 */
export function sessions(ctx, { pending: withPending = false } = {}) {
  const t = tmuxOf(ctx.env);
  // With pending (Studio Console): the live compare of each listed session's check files, inside the listing's
  // own budget (ctx.guardBudget only in tests), cached per session; it never makes the listing fail.
  const now = ctx.now ?? Date.now;
  const budget = ctx.guardBudget ?? LIST_BUDGET;
  const deadline = now() + budget.totalMs;
  let stateDir = null;
  try {
    stateDir = stateDirOf(ctx.env);
  } catch {
    stateDir = null;
  }
  return listSessions(t)
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((s) => {
      let state = "running";
      let since = null;
      let guard = null;
      if (stateDir) {
        const g = readGuardAsk(join(leadRoot(stateDir), s.name));
        if (g && g.ts >= s.created && Number.isFinite(new Date(g.ts).getTime())) guard = g;
      }
      // quiet: no hook of this session has fired since it started. Claude Code runs no hooks before its folder-trust
      // question is answered, so a running quiet session is most likely showing that question (or just starting),
      // and an ended quiet one exited before it began work.
      let quiet = false;
      const w = stateDir ? readWait(join(leadRoot(stateDir), s.name)) : null;
      if (stateDir) quiet = !(w && w.ts >= s.created);
      if (s.dead) state = "ended";
      else if (stateDir) {
        if (w && w.event === "waiting" && w.ts >= s.created) {
          state = "waiting for input";
          if (Number.isFinite(new Date(w.ts).getTime())) since = w.ts;
        }
      }
      const g = guard ? { guard: { files: guard.files, at: new Date(guard.ts).toISOString(), waiting: since !== null && guardCausedWait(guard.ts, since) } } : {};
      let pending = null;
      if (withPending && stateDir) {
        const left = deadline - now();
        pending = listPending(join(leadRoot(stateDir), s.name), { budgetMs: Math.min(budget.perMs, left), opts: { env: ctx.env, ...(ctx.guardOpts ?? {}) }, now });
      }
      const rr = stateDir ? remoteRecord(stateDir, s.name, s.created) : null;
      const r = rr ? rr.remote : null;
      let web = null;
      try {
        web = stateDir ? webUse(join(leadRoot(stateDir), s.name)) : null;
      } catch {
        web = null;
      }
      return { name: s.name, started: new Date(s.created).toISOString(), state, ...(since !== null ? { since: new Date(since).toISOString() } : {}), ...(quiet ? { quiet: true } : {}), ...g, ...(pending ? { pending } : {}), ...(r !== null ? { remoteControl: r ? "requested" : "off" } : {}), ...(rr?.note ? { remoteNote: rr.note } : {}), ...(web ? { web } : {}) };
    });
}

// `node lib/product-lead.js sandbox-doctor`: studio doctor's Product Lead sandbox line (status, title, detail, fix, one per
// line). Read-only: it runs sandbox-exec or bwrap on /usr/bin/true and claude --version, nothing else.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "sandbox-doctor" || process.argv.length !== 3) {
    process.stderr.write("usage: node lib/product-lead.js sandbox-doctor\n");
    process.exit(2);
  }
  const d = sandboxDoctor();
  process.stdout.write(`status ${d.status}\ntitle ${d.title}\ndetail ${d.detail}\nfix ${d.fix}\n`);
}

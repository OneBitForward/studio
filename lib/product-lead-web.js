// The Product Lead session's web tools: a web search and a page reader, the harness's own hash-locked MCP servers
// (lib/research-mcp.js), behind the shared web policy (lib/web-policy.js) and the hook lib/product-lead-web-hook.js.
// Node built-ins only. What lib/product-lead.js takes from here when it starts a session:
//
//   leadMcpConfig(stateDir)   the --mcp-config object: exactly the two locked servers, as "studio-search" and
//                             "studio-fetch", or no server at all when they are not installed (the session then
//                             starts without web tools and the start notes say: studio update). Claude Code runs
//                             with --strict-mcp-config, so no other MCP server loads: not the Director's own (user
//                             or project scope), not a worktree's .mcp.json.
//   webSettings({ node, webDir })  the deny rules and hook groups added to the session's settings.
//   prepareWebSession(dir, ...)    a new session folder and hook.json (caps, hosts, the product's documents).
//
// Why the servers have names of their own: the Director's user settings (which a Product Lead loads) may allow
// mcp__duckduckgo__* and mcp__fetch__*. An allow rule that matches makes a call run when the hook times out (a
// hook that times out leaves the call to the permission rules; checked with Claude Code 2.1.352). No rule allows
// mcp__studio-search__* or mcp__studio-fetch__*, so a call runs only when the hook answers allow; when it cannot
// answer, Claude Code asks the Director at the terminal, and an error of the hook blocks the call (|| exit 2).
//
//   studio product web-log <name> [--json] [--limit N]   what the session searched and read, and what was refused
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check as mcpCheck, serverCommand } from "./research-mcp.js";
import { validDocsHost } from "./web-policy.js";
import { countLines, readFileCapped, readRecords } from "./web-hook-io.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
export const CONFIG = join(ROOT, "config", "product-lead-web.json");
export const SEARCH_SERVER = "studio-search";
export const FETCH_SERVER = "studio-fetch";
export const SEARCH_TOOL = `mcp__${SEARCH_SERVER}__search`;
export const FETCH_TOOL = `mcp__${FETCH_SERVER}__fetch`;
export const WEB_TOOLS = Object.freeze([SEARCH_TOOL, FETCH_TOOL]);
// The locked servers' keys in lib/research-mcp.js SERVERS, by the name the Product Lead sees them under.
const SERVER_KEYS = Object.freeze({ [SEARCH_SERVER]: "duckduckgo", [FETCH_SERVER]: "fetch" });
// Denied by rule (a denied tool is not offered to the model at all): Claude Code's own web tools, and the search
// server's two other tools, which read pages without the hook's address check.
export const WEB_DENY = Object.freeze(["WebSearch", "WebFetch", `mcp__${SEARCH_SERVER}__fetch_content`, `mcp__${SEARCH_SERVER}__expand_link`]);
// The hook sees every MCP tool call and refuses all but the two (a server that loaded some other way, such as a
// claude.ai connector, gets no call through); after a call, only the two are recorded.
export const PRE_MATCHER = "mcp__.*";
export const POST_MATCHER = `${SEARCH_TOOL}|${FETCH_TOOL}`;
export const WEB_HOOK_TIMEOUT_S = 15;
// The hook answers deny on its own well before the timeout above (lib/web-hook-io.js runHook).
export const WEB_HOOK_DEADLINE_MS = 5000;
// The documents a search never quotes six words in a row from (docs/products/<name>/...).
export const DOCS = Object.freeze(["brief.md", "spec.md", "architecture.md"]);
// Upper bounds a config edit cannot go past (each cap must be 1 to this).
export const CAP_LIMITS = Object.freeze({ searchesPerSession: 50, searchesPerDay: 100, fetchesPerSession: 60, fetchesPerDay: 150, pageChars: 20000, sessionChars: 1_500_000, searchLinks: 600 });
export const HOSTS_MAX = 40;
export const WEB_DIR = "web";
export const LOG_FILE = "log.jsonl";
export const LOG_ROTATE_BYTES = 2 * 1024 * 1024;
export const LOG_KEEP = 3;
export const SESSION_RE = /^[0-9a-z]{6,12}-[0-9a-f]{8}$/;
const PLAIN = /^\/[A-Za-z0-9_.\/+@:-]+$/;
const plainPath = (p) => typeof p === "string" && PLAIN.test(p) && !p.split("/").some((s) => s === "." || s === "..");

export class WebConfigError extends Error {}

/** parseWebConfig(cfg) -> { hosts: [host], caps }; anything unexpected refuses the whole file. */
export function parseWebConfig(cfg) {
  const where = "config/product-lead-web.json";
  const fail = (why) => {
    throw new WebConfigError(`${where} ${why}`);
  };
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) fail("is not an object");
  for (const k of Object.keys(cfg)) if (!["description", "approved", "hosts", "caps"].includes(k)) fail(`has an unknown key ${JSON.stringify(k).slice(0, 40)}`);
  if (!Array.isArray(cfg.hosts) || cfg.hosts.length > HOSTS_MAX) fail(`hosts must be a list of at most ${HOSTS_MAX} entries`);
  const hosts = [];
  for (const e of cfg.hosts) {
    if (!e || typeof e !== "object" || Array.isArray(e) || Object.keys(e).some((k) => !["host", "reason"].includes(k))) fail("hosts: every entry is {host, reason}");
    if (!validDocsHost(e.host)) fail(`hosts: ${JSON.stringify(String(e.host)).slice(0, 80)} is not an exact host name (lowercase, with a dot, no wildcard, IP, port or path)`);
    if (typeof e.reason !== "string" || e.reason.trim().length < 3 || e.reason.length > 200) fail(`hosts: ${e.host} needs a short reason`);
    if (hosts.includes(e.host)) fail(`hosts lists ${e.host} twice`);
    hosts.push(e.host);
  }
  const c = cfg.caps;
  if (!c || typeof c !== "object" || Array.isArray(c)) fail("has no caps");
  for (const k of Object.keys(c)) if (!Object.hasOwn(CAP_LIMITS, k)) fail(`caps has an unknown key ${JSON.stringify(k).slice(0, 40)}`);
  const caps = {};
  for (const [k, max] of Object.entries(CAP_LIMITS)) {
    if (!Number.isSafeInteger(c[k]) || c[k] < 1 || c[k] > max) fail(`caps.${k} must be 1 to ${max}`);
    caps[k] = c[k];
  }
  if (caps.searchesPerDay < caps.searchesPerSession || caps.fetchesPerDay < caps.fetchesPerSession) fail("caps: a day's cap is never below a session's");
  return { hosts, caps };
}

/** loadWebConfig(file) -> parseWebConfig of the harness's config file. */
export function loadWebConfig(file = CONFIG) {
  let cfg;
  try {
    cfg = JSON.parse(readFileCapped(file, 64 * 1024));
  } catch {
    throw new WebConfigError("config/product-lead-web.json is missing or not valid JSON");
  }
  return parseWebConfig(cfg);
}

/**
 * leadMcpConfig(stateDir, { check }) -> { config, installed, problem }: the --mcp-config object for a Product Lead.
 * installed false: { mcpServers: {} } (no web tools), and problem says why.
 */
export function leadMcpConfig(stateDir, { check = mcpCheck } = {}) {
  const c = check(stateDir);
  if (!c.ok) return { config: { mcpServers: {} }, installed: false, problem: String(c.problems?.[0] ?? "not installed").slice(0, 200) };
  const mcpServers = {};
  for (const [name, key] of Object.entries(SERVER_KEYS)) mcpServers[name] = { type: "stdio", ...serverCommand(stateDir, key), env: {} };
  return { config: { mcpServers }, installed: true, problem: null };
}

/**
 * mcpConfigProblem(mcp, stateDir) -> null when mcp is exactly what leadMcpConfig gives (no server, or the two
 * locked servers by absolute path, empty environment, no private-address or proxy option), else why not.
 */
export function mcpConfigProblem(mcp, stateDir) {
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp) || Object.keys(mcp).length !== 1 || !mcp.mcpServers || typeof mcp.mcpServers !== "object" || Array.isArray(mcp.mcpServers)) return "the MCP config is not { mcpServers }";
  const names = Object.keys(mcp.mcpServers).sort();
  if (names.length === 0) return null;
  if (JSON.stringify(names) !== JSON.stringify([FETCH_SERVER, SEARCH_SERVER])) return "the MCP config names servers other than the harness's search and page reader";
  for (const name of names) {
    const s = mcp.mcpServers[name];
    const w = serverCommand(stateDir, SERVER_KEYS[name]);
    if (!s || typeof s !== "object" || JSON.stringify(Object.keys(s).sort()) !== JSON.stringify(["args", "command", "env", "type"])) return `the ${name} server has settings the harness never sets`;
    if (s.type !== "stdio" || s.command !== w.command || JSON.stringify(s.args) !== JSON.stringify(w.args) || JSON.stringify(s.env) !== "{}") return `the ${name} server is not the harness's own install`;
    if (s.args.some((a) => /^--(?:allow-private|proxy|ignore-robots)/.test(a))) return `the ${name} server would reach private addresses or a proxy`;
  }
  return null;
}

/** webHookCommand(node, webDir): the hook's command line; every part a plain path; a failure blocks (|| exit 2). */
export function webHookCommand(node, webDir) {
  const script = join(ROOT, "lib", "product-lead-web-hook.js");
  for (const p of [node, script, webDir]) if (!plainPath(p)) throw new WebConfigError(`${p} has characters a hook command cannot carry; move it to a plain path`);
  return `'${node}' '${script}' '${webDir}' || exit 2`;
}

// The PermissionRequest hook: Claude Code runs it when an MCP call would show a permission prompt, which for the
// Product Lead happens only when the web hook did not answer (no rule allows an MCP tool). It is a fixed printf,
// with no file, no node and nothing that can wait, and it denies (checked with Claude Code 2.1.352, interactive
// and print mode: "Denied by PermissionRequest hook", no prompt).
export const PERMISSION_DENY_MESSAGE = "the web hook did not answer, so this MCP call of the Product Lead is refused; tell the Director";
export const PERMISSION_DENY_COMMAND = `printf '%s' '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: PERMISSION_DENY_MESSAGE } } })}'`;
if (PERMISSION_DENY_MESSAGE.includes("'")) throw new Error("the PermissionRequest message must not hold a single quote");
export const PERMISSION_TIMEOUT_S = 5;

/** webSettings({ node, webDir }) -> { deny, pre, post, failure, permission }: the session settings' web parts. */
export function webSettings({ node, webDir }) {
  const hook = { type: "command", command: webHookCommand(node, webDir), timeout: WEB_HOOK_TIMEOUT_S };
  // failure: PostToolUseFailure (a call whose server answered an error or went away; checked with Claude Code
  // 2.1.352), so its reservation is settled too.
  return { deny: [...WEB_DENY], pre: { matcher: PRE_MATCHER, hooks: [hook] }, post: { matcher: POST_MATCHER, hooks: [{ ...hook }] }, failure: { matcher: POST_MATCHER, hooks: [{ ...hook }] }, permission: permissionGroup() };
}

/** permissionGroup() -> the PermissionRequest hook group (every MCP tool, denied). */
export const permissionGroup = () => ({ matcher: PRE_MATCHER, hooks: [{ type: "command", command: PERMISSION_DENY_COMMAND, timeout: PERMISSION_TIMEOUT_S }] });

function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new WebConfigError(`${dir} is not a plain folder`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  return dir;
}

function writePrivate(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

export const DAYS_KEPT = 7;

/**
 * stageWebSession(dir, { name, wt, config, now }) -> { webDir, session, commit(), abort() }: <dir>/web with a new
 * session folder beside the previous ones, and hook.json (0600) naming it: the session's id, the worktree, the
 * product's documents, the hosts and caps. commit(), once the session has started, removes the previous
 * sessions' folders (their caps and seen addresses) and day folders older than DAYS_KEPT days; abort(), when the
 * start failed, removes the new folder and puts the previous hook.json back, so everything is as it was. The day
 * folders are shared by every session of the product, so the day caps hold across the switch.
 */
export function stageWebSession(dir, { name, wt, config, now = Date.now() }) {
  if (!plainPath(dir) || !plainPath(wt)) throw new WebConfigError("the session folders must be plain paths");
  const webDir = privateDir(join(dir, WEB_DIR));
  const sessions = privateDir(join(webDir, "sessions"));
  const days = privateDir(join(webDir, "days"));
  const session = `${Math.floor(now / 1000).toString(36)}-${randomBytes(4).toString("hex")}`;
  const hookFile = join(webDir, "hook.json");
  let previous = null;
  try {
    previous = readFileCapped(hookFile, 64 * 1024);
  } catch {
    // no previous session (or an unreadable record, which abort removes)
  }
  privateDir(join(sessions, session));
  const hook = { v: 1, session, name, worktree: wt, docs: DOCS.map((d) => `docs/products/${name}/${d}`), hosts: config.hosts, caps: config.caps, started: new Date(now).toISOString() };
  writePrivate(hookFile, `${JSON.stringify(hook, null, 2)}\n`);
  const commit = () => {
    for (const e of readdirSync(sessions)) if (e !== session) rmSync(join(sessions, e), { recursive: true, force: true });
    const oldest = new Date(now - DAYS_KEPT * 86_400_000).toISOString().slice(0, 10);
    for (const e of readdirSync(days)) if (!/^\d{4}-\d{2}-\d{2}$/.test(e) || e < oldest) rmSync(join(days, e), { recursive: true, force: true });
  };
  const abort = () => {
    rmSync(join(sessions, session), { recursive: true, force: true });
    if (previous !== null) writePrivate(hookFile, previous);
    else rmSync(hookFile, { force: true });
  };
  return { webDir, session, commit, abort };
}

/** prepareWebSession(dir, opts) -> { webDir, session }: stageWebSession, committed at once. */
export function prepareWebSession(dir, opts) {
  const { webDir, session, commit } = stageWebSession(dir, opts);
  commit();
  return { webDir, session };
}

/** currentSession(webDir) -> the session id hook.json names, or null. */
export function currentSession(webDir) {
  try {
    const h = JSON.parse(readFileCapped(join(webDir, "hook.json"), 64 * 1024));
    return typeof h?.session === "string" && SESSION_RE.test(h.session) ? h.session : null;
  } catch {
    return null;
  }
}

// The text of a log entry as shown: no control, invisible or direction characters, bounded.
const shown = (s, max = 300) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u206f\ufeff]/g, "?").slice(0, max);
const DECISIONS = ["allowed", "refused", "read", "failed"];

/** readWebLog(dir) -> [{ ts, session, tool, query?, url?, decision, why?, chars? }]: the log as recorded (older file first). */
export function readWebLog(dir) {
  const webDir = join(dir, WEB_DIR);
  const out = [];
  for (const f of [...Array.from({ length: LOG_KEEP }, (_, i) => `${LOG_FILE}.${LOG_KEEP - i}`), LOG_FILE]) {
    let recs = [];
    try {
      recs = readRecords(join(webDir, f));
    } catch {
      recs = [];
    }
    for (const r of recs) {
      if (!r || typeof r.ts !== "string" || !DECISIONS.includes(r.decision)) continue;
      out.push({ ts: shown(r.ts, 30), session: shown(r.session, 30), tool: shown(r.tool, 80), ...(r.query !== undefined ? { query: shown(r.query) } : {}), ...(r.url !== undefined ? { url: shown(r.url, 2100) } : {}), decision: r.decision, ...(r.why !== undefined ? { why: shown(r.why, 200) } : {}), ...(Number.isSafeInteger(r.chars) ? { chars: r.chars } : {}) });
    }
  }
  return out;
}

/**
 * webUse(dir) -> { searches, reads, refused, refusedCap, chars } of the current session, or null when it has no
 * web record. From the session's quota records the hook writes under its lock (never from the log, which rotates):
 * searches and pages allowed, refusals counted (up to the hook's cap; refusedCap once it is reached), and the
 * characters read or reserved for calls still running.
 */
export function webUse(dir) {
  const webDir = join(dir, WEB_DIR);
  const session = currentSession(webDir);
  if (!session) return null;
  const sdir = join(webDir, "sessions", session);
  const lines = (f) => {
    try {
      return countLines(join(sdir, f));
    } catch {
      return 0;
    }
  };
  let refused = [];
  let ledger = [];
  try {
    refused = readRecords(join(sdir, "refused.jsonl"));
    ledger = readRecords(join(sdir, "chars.jsonl"));
  } catch {
    // an unreadable record counts as none
  }
  return {
    searches: lines("searches.jsonl"),
    reads: lines("fetches.jsonl"),
    refused: refused.filter((r) => r?.cap !== true).length,
    refusedCap: refused.some((r) => r?.cap === true),
    chars: Math.max(0, ledger.reduce((n, r) => n + (Number.isSafeInteger(r?.chars) ? r.chars : 0), 0)),
  };
}

/** formatWebLog(entries) -> lines for the terminal, newest last. */
export function formatWebLog(entries) {
  return entries.map((e) => {
    const what = e.query !== undefined ? `"${e.query}"` : e.url ?? "";
    return `${e.ts.slice(0, 19).replace("T", " ")}  ${e.tool.padEnd(6)} ${e.decision.padEnd(8)} ${what}${e.why ? `  (${e.why})` : ""}${e.chars !== undefined ? `  ${e.chars} chars` : ""}`;
  });
}

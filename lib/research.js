// studio product research: the desk research behind the Validation stage (is the product worth building?), in a
// restricted Claude Code session of its own. Node built-ins only; every program runs with an argument list.
//
//   studio product research <name> [--note TEXT | --note-file PATH|-] [--json]
//                                                    start a run (detached), with the Director's guidance for it
//   studio product research notes <name> [--json]    the Director's guidance of every run, newest first
//   studio product research status <name> [--json]   the last run: running, done or failed, and why
//   studio product research show <name>              print the stored document (untrusted research)
//   studio product research stop <name> [--json]     the Director ends a running run (no document is written)
//   studio product research login                    the Director's one-time sign-in for the research session
//
// Who may start a run: the Director (terminal, Studio Console), and the Product Lead session of THIS product (its pane
// carries STUDIO_PRODUCT_LEAD_PRODUCT=<name>, set by the harness; its allow rule names only this product) once the
// Brief stage is done. Any other agent or CI session is refused. One run at a time per product, at most
// DAILY_RUNS starts per product in 24 hours; the Director is told (studio notify) when a run starts and ends.
//
// The session (verified against Claude Code 2.1.352 with a local stand-in for the API, test/research-e2e.test.js):
//   -p --restricted --tools "WebSearch,WebFetch" --setting-sources "" --disable-slash-commands
//      exactly Claude Code's built-in web search and page reader (lib/research-backend.js), no other built-in tool
//      (no Bash, Read, Write, Edit, Task), no user, project or local settings, no skills or slash commands
//   --strict-mcp-config --mcp-config <file>
//      an MCP config with no servers, so none loads from anywhere
//   --settings <file> --permission-mode dontAsk --permission-prompts none
//      nothing in permissions.allow: a tool call runs only when the hook (lib/research-hook.js) answers allow
//   --no-session-persistence --output-format stream-json --verbose --model <STUDIO_RESEARCH_MODEL> --system-prompt
//   CLAUDE_CONFIG_DIR=<state>/research/claude: its own login, none of the Director's settings, hooks, plugins,
//      CLAUDE.md or memory; the environment is an allowlist (no tokens, keys or proxies)
// The harness reads the session's init event and stops the run unless it shows exactly the two tools, only Claude
// Code's built-in plugins, dontAsk mode and no MCP server; and it stops the run at once on any tool call outside
// the two tools. The confinement rests on the tool list being exactly the two web tools, not on the agents,
// skills or slash commands the event lists: those are recorded as notes (see checkInit).
//
// No volume limit (the Director's decision of 2026-12-31 for the Validation stage): no cap on searches, pages read
// or the run's length; the Market Analyst researches until it judges the validation complete. The one stop besides
// the checks above is a stall stop: a run that writes nothing for STALL_MINUTES (no event at all on its output: no
// tool call, no tool result, no model message) is stopped, so a hung session cannot hold the product's run forever.
//
// Input: the brief as committed on the product's kickoff branch, read by the harness; the Director's guidance for
// this run (the Director's only: --note, or the Console's Start research page) and the stored guidance of earlier
// runs; and, for a repeat run, the previous document from the state folder as fenced, untrusted earlier findings
// (lib/research-guidance.js). None of these reaches the session other than as quoted text in its one user message:
// the tools, hook, limits, settings, output and document contract are fixed code whatever the text says. Output: the session's final answer, turned into the validation document by lib/research-doc.js and
// stored in the state folder only. It is never written into a working copy or committed to any repository (it
// holds the idea and every search query, and a worktree is the Product Lead's to change under the harness's feet).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants as FS, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentMarkers } from "./agent-markers.js";
import { buildCost, buildDocument, DocumentError, analystInput, analystPrompt, sha256 } from "./research-doc.js";
import { CLI_TOOLS, emptyMcpConfig, SEARCH_PROVIDER, TOOLS } from "./research-backend.js";
import { HOOK_VERSION } from "./research-hook.js";
import { seenHas } from "./research-seen.js";
import { doctorLine as mcpDoctorLine } from "./research-mcp.js";
import { clearAttempt, cleanLine, cleanText, configDir, DAILY_RUNS, STALL_MINUTES, ensureProductDir, NAME_RE, privateDir, productDir, readAttempt, readDocument, readSmall, readStatus, recordStart, takeBackStart, researchRoot, ResearchError, runDir, runsToday, statusLine, unrecordStart, writeAttempt, writePrivate, writeStatus, updateStatus, writeStopRequest, stopRequested, clearStopRequest } from "./research-state.js";
import { normaliseUrl } from "./web-policy.js";
import { appendGuidance, archiveDocument, checkGuidance, earlierFindings, firstLine, guidanceFor, keepUnpublished, markNotRun, promptNotes, pruneVersions, readGuidance, SOURCES } from "./research-guidance.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
export { ResearchError, STALL_MINUTES, statusLine };

export const MODELS = Object.freeze(["opus", "sonnet"]);
export const DEFAULT_MODEL = "opus";
export const HOOK_TIMEOUT_S = 30;
const PLAIN = /^\/[A-Za-z0-9_.\/+@:-]+$/;
const plainPath = (p) => typeof p === "string" && PLAIN.test(p) && !p.split("/").some((s) => s === "." || s === "..");
// Claude Code's own agents (2.1.352): listed in the init event of every session, built into the program. Agents
// beyond these are noted, never a reason to stop (see checkInit).
export const BUILTIN_AGENTS = Object.freeze(["claude", "Explore", "general-purpose", "Plan", "statusline-setup"]);
// The slash commands the session is known to list: none (Claude Code 2.1.352 with no MCP server and
// --disable-slash-commands lists an empty list; checked with the real binary). Entries are noted, never a reason
// to stop (see checkInit).
export const ALLOWED_SLASH_COMMANDS = Object.freeze([]);
// An entry from the init event as it may appear in a refusal reason or a note (shown by research status): plain characters.
const shown = (v) => String(typeof v === "string" ? v : JSON.stringify(v) ?? typeof v).replace(/[^A-Za-z0-9_.:@\/ -]/g, "?").slice(0, 60);
const named = (what, items) => `${what}: ${items.map(shown).join(", ")}`.slice(0, 200);
// Denied by name besides the two-tool built-in set: a second line. (A deny rule removes a tool from the session,
// so the two web tools are never in it: the hook alone allows their calls.)
export const DENY = Object.freeze(["Bash", "Read", "Edit", "Write", "NotebookEdit", "Task", "Agent", "Skill"]);
// The research session's environment: names only from this list, values plain.
const ENV_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
// For `studio notify` (it reads the Director settings from the settings file itself).
const NOTIFY_NAMES = ["STUDIO_CONFIG_FILE", "STUDIO_STATE_DIR", "STUDIO_SECRETS_MAP", "STUDIO_OS", "STUDIO_CLAUDE_HOME", "STUDIO_TEST_MODE"];
const okValue = (v) => typeof v === "string" && v.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(v);

/** researchModel(env): STUDIO_RESEARCH_MODEL, opus (default) or sonnet: an alias Claude Code resolves, never an ID. */
export function researchModel(env) {
  const v = env.STUDIO_RESEARCH_MODEL;
  if (v === undefined || v === "") return DEFAULT_MODEL;
  if (!MODELS.includes(v)) throw new ResearchError(`STUDIO_RESEARCH_MODEL must be ${MODELS.join(" or ")} (studio config set STUDIO_RESEARCH_MODEL ${DEFAULT_MODEL})`, "usage");
  return v;
}

/** hookCommand(node, dir): the hook's command line; every part a plain path; a failure blocks (|| exit 2). */
export function hookCommand(node, dir) {
  const script = join(ROOT, "lib", "research-hook.js");
  for (const p of [node, script, dir]) if (!plainPath(p)) throw new ResearchError(`${p} has characters a hook command cannot carry; move it to a plain path`, "path");
  return `'${node}' '${script}' '${dir}' || exit 2`;
}

/** researchSettings({ node, dir }) -> the --settings object. Nothing is allowed by rule: the hook decides. */
export function researchSettings({ node, dir }) {
  const hook = [{ matcher: "*", hooks: [{ type: "command", command: hookCommand(node, dir), timeout: HOOK_TIMEOUT_S }] }];
  return {
    disableBypassPermissionsMode: "disable",
    disableAutoMode: "disable",
    disableClaudeAiConnectors: true,
    env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    permissions: { defaultMode: "dontAsk", allow: [], deny: [...DENY] },
    hooks: { PreToolUse: hook, PostToolUse: hook, PostToolUseFailure: hook },
  };
}

/** researchArgs({ settingsFile, mcpFile, model, prompt }) -> the claude arguments, in this exact order. */
export const researchArgs = ({ settingsFile, mcpFile, model, prompt }) => [
  "-p", "--restricted", "--tools", CLI_TOOLS, "--setting-sources", "", "--disable-slash-commands",
  "--strict-mcp-config", "--mcp-config", mcpFile, "--settings", settingsFile,
  "--permission-mode", "dontAsk", "--permission-prompts", "none", "--no-session-persistence",
  "--output-format", "stream-json", "--verbose", "--model", model, "--system-prompt", prompt,
];

/**
 * assertSafeResearchLaunch({ args, settings, mcp, ... }): an independent check of what is about to start. The
 * arguments must be exactly researchArgs (so no other flag, such as --dangerously-skip-permissions, --add-dir,
 * --tools Bash or another permission mode, can be there); the settings must allow nothing, deny DENY, pin
 * dontAsk with bypass and auto mode off, and hold only the research hook, failing closed; the MCP config must
 * name no server.
 */
export function assertSafeResearchLaunch({ args, settings, mcp, node, dir, settingsFile, mcpFile, model, prompt }) {
  const refuse = (why) => {
    throw new ResearchError(`refusing to start the research session: ${why}`, "launch");
  };
  const want = researchArgs({ settingsFile, mcpFile, model, prompt });
  if (!Array.isArray(args) || args.length !== want.length || args.some((a, i) => a !== want[i])) refuse("its arguments are not the pinned research launch");
  if (!MODELS.includes(model)) refuse("the model is not opus or sonnet");
  const keys = (o, allowed, where) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) refuse(`${where} is not an object`);
    for (const k of Object.keys(o)) if (!allowed.includes(k)) refuse(`${where} has ${String(k).slice(0, 40)}, which the research settings never set`);
  };
  keys(settings, ["disableBypassPermissionsMode", "disableAutoMode", "disableClaudeAiConnectors", "env", "permissions", "hooks"], "the settings");
  if (settings.disableBypassPermissionsMode !== "disable" || settings.disableAutoMode !== "disable" || settings.disableClaudeAiConnectors !== true) refuse("bypass or auto mode, or the claude.ai connectors, would be available");
  keys(settings.env, ["CLAUDE_CODE_DISABLE_AUTO_MEMORY", "ENABLE_CLAUDEAI_MCP_SERVERS"], "the settings env");
  const p = settings.permissions;
  keys(p, ["defaultMode", "allow", "deny"], "permissions");
  if (p.defaultMode !== "dontAsk") refuse("the permission mode is not dontAsk");
  if (!Array.isArray(p.allow) || p.allow.length !== 0) refuse("an allow rule is set (the hook alone allows a tool call)");
  if (!Array.isArray(p.deny) || DENY.some((r) => !p.deny.includes(r))) refuse("a deny rule is missing");
  if (p.deny.some((r) => TOOLS.includes(r))) refuse("a deny rule would remove a web tool");
  const HOOKS = ["PreToolUse", "PostToolUse", "PostToolUseFailure"];
  keys(settings.hooks, HOOKS, "hooks");
  const cmd = hookCommand(node, dir);
  for (const ev of HOOKS) {
    const g = settings.hooks[ev];
    const one = Array.isArray(g) && g.length === 1 && g[0].matcher === "*" && Array.isArray(g[0].hooks) && g[0].hooks.length === 1 ? g[0].hooks[0] : null;
    if (!one || one.type !== "command" || one.command !== cmd || one.timeout !== HOOK_TIMEOUT_S) refuse(`the ${ev} hook is not the research hook`);
  }
  keys(mcp, ["mcpServers"], "the MCP config");
  keys(mcp.mcpServers, [], "the MCP servers");
}

/**
 * checkInit(ev, { allowApiKey }) -> null when the session has no more reach than the harness launched, else the
 * reason. ev is the stream-json system/init event. It stops a run only for what gives the session more reach: a
 * tool beyond the two web tools, any MCP server, a mode other than dontAsk, a plugin that is not built in, or an
 * API key.
 *
 * The invariant: the tools are exactly the two web tools. With that, the agents, skills and slash commands the
 * event lists cannot run: there is no Agent or Task tool (agents), no Skill or SlashCommand tool (skills,
 * commands, MCP prompts), print mode takes no input after the one user message, and that message is the harness's
 * own analystInput, which never starts with "/" (tested). So those lists are not checked here; initNotes records
 * what is unexpected in them for the Director to see.
 */
export function checkInit(ev, { allowApiKey = false } = {}) {
  const list = (v) => (Array.isArray(v) ? v : null);
  const tools = list(ev?.tools);
  if (!tools || tools.length !== TOOLS.length || TOOLS.some((t) => !tools.includes(t))) return named(`the session's tools are not exactly ${TOOLS.join(" and ")}; it has`, tools ?? ["(no list)"]);
  const plugins = list(ev.plugins);
  if (!plugins) return "the session's start-up event has no plugins list";
  const foreign = plugins.filter((pl) => !pl || pl.path !== "builtin" || typeof pl.source !== "string" || !pl.source.endsWith("@builtin"));
  if (foreign.length) return named("the session loaded a plugin that is not built into Claude Code", foreign.map((pl) => pl?.source ?? pl?.name ?? pl));
  if (ev.permissionMode !== "dontAsk") return `the session runs in ${shown(ev.permissionMode).slice(0, 30)} mode, not dontAsk`;
  const servers = list(ev.mcp_servers);
  if (!servers) return "the session's start-up event has no MCP server list";
  if (servers.length) return named("the session has MCP servers, and it must have none; it has", servers.map((s) => s?.name ?? s));
  if (!allowApiKey && typeof ev.apiKeySource === "string" && /^(?:ANTHROPIC_|apiKeyHelper)/.test(ev.apiKeySource)) return "the session would use an API key, not the Claude subscription";
  return null;
}

/**
 * initNotes(ev) -> [string]: what the init event lists beyond the known built-ins (agents, skills, slash commands),
 * or a list it lacks. Observations for the Director, never a reason to stop (see checkInit). Sanitised, at most
 * three lines of 200 characters.
 */
export function initNotes(ev) {
  const out = [];
  for (const [key, label, known] of [["agents", "agents", BUILTIN_AGENTS], ["skills", "skills", []], ["slash_commands", "slash commands", ALLOWED_SLASH_COMMANDS]]) {
    const v = ev?.[key];
    if (!Array.isArray(v)) out.push(`the start-up event has no ${label} list`);
    else {
      const extra = v.filter((x) => !known.includes(x));
      if (extra.length) out.push(named(`the session lists ${label} beyond the known ones`, extra.slice(0, 20)));
    }
  }
  return out;
}

// ---------- the brief, from the kickoff branch ----------

const GIT_ENV = (env) => ({ PATH: env.PATH ?? "/usr/bin:/bin", HOME: env.HOME ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });

/**
 * committedBrief(checkout, name, env) -> { text, commit }: docs/products/<name>/brief.md as committed on
 * product/<name>-kickoff (cat-file reads the object: no filters, no hooks), at most 1 MiB.
 */
export function committedBrief(checkout, name, env, max = 1024 * 1024) {
  const ref = `refs/heads/product/${name}-kickoff`;
  const g = (args) => execFileSync("git", ["-C", checkout, ...args], { env: GIT_ENV(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000, maxBuffer: max + 4096 });
  let commit;
  try {
    commit = g(["rev-parse", "--verify", "-q", `${ref}^{commit}`]).trim();
  } catch {
    throw new ResearchError(`${name} has no kickoff branch product/${name}-kickoff. Start the product first: studio product new ${name}`, "no-branch");
  }
  const spec = `${commit}:docs/products/${name}/brief.md`;
  let size;
  try {
    size = Number(g(["cat-file", "-s", spec]).trim());
  } catch {
    throw new ResearchError(`the brief is not committed on product/${name}-kickoff yet. The research reads the committed brief only: commit it (the Product Lead does: studio product commit ${name} -m '<message>')`, "brief-uncommitted");
  }
  if (!Number.isSafeInteger(size) || size > max) throw new ResearchError(`the committed brief is larger than ${max} bytes; shorten it`, "brief-too-large");
  return { text: g(["cat-file", "blob", spec]), commit };
}

/** committedStatus(checkout, name, commit, env) -> STATUS.md at that commit, or null. */
function committedStatus(checkout, name, commit, env) {
  try {
    return execFileSync("git", ["-C", checkout, "cat-file", "blob", `${commit}:docs/products/${name}/STATUS.md`], { env: GIT_ENV(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000, maxBuffer: 80 * 1024 });
  } catch {
    return null;
  }
}

// ---------- who is asking ----------

/**
 * caller(env, name) -> "director" | "product-lead". An agent or CI session is refused unless it is the Product Lead session
 * of this very product (STUDIO_PRODUCT_LEAD_PRODUCT, set by the harness in the Product Lead's pane, equals name).
 */
export function caller(env, name) {
  const m = agentMarkers(env);
  if (!m.length) return "director";
  const lead = env.STUDIO_PRODUCT_LEAD_PRODUCT;
  if (env.STUDIO_AGENT === "1" && lead === name) return "product-lead";
  const own = lead && NAME_RE.test(lead) ? ` (this is the Product Lead of ${lead}; a Product Lead researches its own product only)` : "";
  throw new ResearchError(`refused in an agent or CI session (${m.join(", ")} set)${own}. The Director starts research from Studio Console or a terminal, or the product's own Product Lead does`, "agent");
}

// ---------- start ----------

const lockFile = (stateDir, name) => join(productDir(stateDir, name), "start.lock");

function takeLock(file) {
  try {
    const fd = openSync(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    // A lock of a process that is gone, or older than a minute (a start takes a second), is stale.
    try {
      const st = lstatSync(file);
      const pid = Number(readFileSync(file, "utf8").trim());
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (err) {
        alive = err.code === "EPERM";
      }
      if (!alive || Date.now() - st.mtimeMs > 60_000) {
        unlinkSync(file);
        return takeLock(file);
      }
    } catch {
      // gone meanwhile
    }
    return false;
  }
}

/** assertLoggedIn(claude, env, stateDir, run): the research session's own Claude Code login is a subscription one. */
export function assertLoggedIn(claude, env, stateDir, run = execFileSync) {
  const cfg = configDir(stateDir);
  const st = lstatSync(cfg, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) throw new ResearchError("the Market Analyst session is not signed in yet (it has a Claude Code login of its own, kept apart from yours). Sign it in once: studio product research login", "not-logged-in");
  let out = "";
  try {
    out = run(claude, ["auth", "status", "--json"], { env: { ...sessionEnv(env), CLAUDE_CONFIG_DIR: cfg }, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 });
  } catch (e) {
    out = String(e.stdout ?? "");
  }
  let a = null;
  try {
    a = JSON.parse(out);
  } catch {
    a = null;
  }
  if (!(a && a.loggedIn === true && a.authMethod === "claude.ai" && (a.apiProvider ?? "firstParty") === "firstParty")) throw new ResearchError("the Market Analyst session is not signed in with a Claude subscription. Sign it in once: studio product research login", "not-logged-in");
}

/** researchSessionEnv(env, cfgDir) -> the research session's whole environment: the allowlist and its own login. */
export const researchSessionEnv = (env, cfgDir) => ({ ...sessionEnv(env), CLAUDE_CONFIG_DIR: cfgDir, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" });

/** sessionEnv(env) -> the allowlisted environment of the research session. */
export function sessionEnv(env) {
  const out = {};
  for (const k of ENV_NAMES) if (okValue(env[k])) out[k] = env[k];
  return out;
}

export function findClaude(env) {
  for (const d of [...String(env.PATH ?? "").split(":").filter((p) => p.startsWith("/")), "/opt/homebrew/bin", "/usr/local/bin", ...(env.HOME ? [join(env.HOME, ".local", "bin")] : [])]) {
    const p = join(d, "claude");
    if (p.includes("cmux")) continue;
    try {
      if (realpathSync(dirname(p)).includes("cmux")) continue;
      if (lstatSync(p, { throwIfNoEntry: false })) return p;
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * start({ name }, ctx, deps) -> { started, by, status }. deps: locateCheckout, kickoffWorktrees, worktreePath,
 * briefState, templates, parseStatus, cli. ctx: env, and in tests spawnWorker, notify, run, claude.
 */
export function start({ name, repo, checkout, note, source = "cli" }, ctx, deps) {
  const env = ctx.env;
  if (typeof name !== "string" || !NAME_RE.test(name) || name.includes("--")) throw new ResearchError("not a product name", "usage");
  const by = caller(env, name);
  // Guidance is the Director's alone: a Product Lead start carries the stored history but never adds to it.
  if (note !== undefined && by !== "director") throw new ResearchError(GUIDANCE_REFUSAL, "agent");
  if (!SOURCES.includes(source)) throw new ResearchError("the guidance's source is console or cli", "usage");
  const guidance = note === undefined ? null : checkGuidance(note);
  const stateDir = env.STUDIO_STATE_DIR;
  if (!plainPath(stateDir)) throw new ResearchError("STUDIO_STATE_DIR must be an absolute plain path", "state");
  const model = researchModel(env);
  const claude = ctx.claude ?? findClaude(env);
  if (!claude || !plainPath(claude)) throw new ResearchError("claude is not installed: brew install --cask claude-code", "no-claude");
  assertLoggedIn(claude, env, stateDir, ctx.run);
  const co = deps.locateCheckout({ repos: env.STUDIO_REPOS, repo, checkout, env });
  // The research state is keyed by the product name, so a name another managed repository holds is refused: two
  // products of one name never share a document, status, daily limit or lock (lib/product.js nameHolders).
  const holders = deps.nameHolders(name, co.repo, env);
  if (holders.length) throw new ResearchError(deps.nameTaken(name, holders), "name-taken");
  const brief = committedBrief(co.dir, name, env);
  if (deps.briefState(brief.text, readFileSync(join(deps.templates, "brief.md"), "utf8")) !== "filled") throw new ResearchError(`the committed brief of ${name} is still the template; fill it in and commit it first`, "brief-template");
  if (by === "product-lead") {
    // The Product Lead starts research once the Brief stage is done (its questions answered), as committed.
    const st = deps.parseStatus(committedStatus(co.dir, name, brief.commit, env), name);
    const b = st.stages.find((s) => s.stage === "Brief");
    if (!b || b.state !== "done") throw new ResearchError("the Brief stage is not done in the committed STATUS.md; finish the brief questions, record the answers, commit, then start the research", "brief-open");
  }
  ensureProductDir(stateDir, name);
  if (!takeLock(lockFile(stateDir, name))) throw new ResearchError("another research start for this product is under way; try again in a minute", "locked");
  try {
    // A worker that died while its session runs: end that session first; a new run never starts beside it.
    const orphan = reapOrphan(stateDir, name, ctx.reap ?? {});
    if (orphan?.left.length) throw new ResearchError(`the previous research session for ${name} is still running and could not be ended; try again in a minute`, "orphan-session");
    const cur = readStatus(stateDir, name);
    if (cur?.state === "running") throw new ResearchError(`research for ${name} is already running (since ${cur.startedAt}). Follow it: studio product research status ${name}`, "running");
    // An agent never undoes the Director's stop, and stalls cannot loop: after a stop, or two stalled runs in a row,
    // only the Director starts the research again.
    const stalls = cur?.state === "failed" && cur.reason === "stalled" ? (Number.isSafeInteger(cur.stalledInARow) && cur.stalledInARow > 0 ? cur.stalledInARow : 1) : 0;
    if (by === "product-lead" && cur?.state === "stopped") throw new ResearchError(`the Director stopped the research for ${name}; only the Director starts it again`, "stopped-by-director");
    if (by === "product-lead" && stalls >= 2) throw new ResearchError(`the last ${stalls} research runs for ${name} stalled (no activity for ${STALL_MINUTES} minutes); only the Director starts it again`, "stalled-twice");
    const n = runsToday(stateDir, name);
    if (n >= DAILY_RUNS) throw new ResearchError(`research for ${name} already ran ${n} times in the last 24 hours (at most ${DAILY_RUNS}); try again later`, "daily-cap");
    const token = randomBytes(8).toString("hex");
    // runId names this run where others may see it (a Validation approval binds it); the token stays private.
    const runId = randomBytes(8).toString("hex");
    const guidanceSha = guidance ? sha256(guidance) : null;
    const job = { token, runId, name, by, repo: co.repo, checkout: co.dir, briefCommit: brief.commit, briefSha: sha256(brief.text), model, buildCost: buildCost(env.STUDIO_BUILD_COST), claude, node: ctx.node ?? process.execPath, startedAt: new Date().toISOString(), stallsBefore: stalls, guidanceSha };
    // Only a run that actually starts may replace status.json: until the worker is launched, the last run's status
    // (a done run, and the Validation approval bound to it) is kept exactly as it was, byte for byte, and a start
    // that fails is reported to the caller and in last-attempt.json. Order: the run is counted against the daily
    // limit first (if that cannot be written nothing else is), then the worker's job and its running status (the
    // worker reads its token there), then the launch. A launch that fails takes back both, so it uses up no run.
    const statusPath = join(productDir(stateDir, name), "status.json");
    const before = readSmall(statusPath, 16 * 1024);
    const failed = (reason) => {
      const message = FAILURES[reason];
      try {
        writeAttempt(stateDir, name, { state: "failed", reason, message, by, at: new Date().toISOString() });
      } catch {
        // the record could not be written either; the refusal below still says why
      }
      return new ResearchError(message, reason);
    };
    const restore = () => {
      try {
        if (before === null) rmSync(statusPath, { force: true });
        else writePrivate(statusPath, before);
      } catch {
        // the state folder refuses writes; the refusal still says nothing was started
      }
      try {
        unrecordStart(stateDir, name, runId);
      } catch {
        // runs.jsonl went bad between the two writes; the run stays counted, which errs on the safe side
      }
    };
    // The run's guidance joins the history before the worker is launched (the worker reads it there, the one
    // source of every note); a launch that then fails marks it as not run (append-only, under the same lock).
    let noted = false;
    const unnote = () => {
      if (!noted) return;
      try {
        markNotRun(stateDir, name, runId);
      } catch {
        // the note stays listed as given; its run never started (no status or document names it)
      }
    };
    try {
      (ctx.recordStart ?? recordStart)(stateDir, name, by, Date.now(), runId);
    } catch {
      throw failed("record-failed");
    }
    const running = { state: "running", token, runId, by, pid: process.pid, startedAt: job.startedAt, model, briefSha: job.briefSha, briefCommit: brief.commit, repo: co.repo, guided: Boolean(guidance), ...(guidanceSha ? { guidanceSha } : {}) };
    let pid = null;
    try {
      writePrivate(join(productDir(stateDir, name), "job.json"), `${JSON.stringify(job)}\n`);
      writePrivate(join(productDir(stateDir, name), "brief.txt"), brief.text);
      clearStopRequest(stateDir, name);
      // The previous run's records go before this run can be stopped, so a stop never counts them for this one.
      rmSync(runDir(stateDir, name), { recursive: true, force: true });
      writeStatus(stateDir, name, running);
      if (guidance) {
        appendGuidance(stateDir, name, { runId, at: job.startedAt, source, text: guidance });
        noted = true;
      }
    } catch {
      unnote();
      restore();
      throw failed("record-failed");
    }
    try {
      pid = (ctx.spawnWorker ?? spawnWorker)(stateDir, name, env);
    } catch {
      pid = null;
    }
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      unnote();
      restore();
      throw failed("launch-failed");
    }
    try {
      clearAttempt(stateDir, name);
    } catch {
      // an old failed attempt stays listed; the run itself started
    }
    try {
      updateStatus(stateDir, name, (now) => (now?.state === "running" && now.token === token ? { ...now, pid } : null));
    } catch {
      // the worker writes its own pid when it starts
    }
    (ctx.notify ?? notify)(env, name, `Research for ${name} started (${by === "product-lead" ? "by its Product Lead" : "by you"}; ${model}; guidance: ${guidance ? "yes" : "no"}; no limit on searches, pages or time: it runs until the Market Analyst judges the validation complete). Search queries about the market go to ${SEARCH_PROVIDER}; pages are read from this machine.`);
    return { started: true, by, model, status: readStatus(stateDir, name) };
  } finally {
    try {
      unlinkSync(lockFile(stateDir, name));
    } catch {
      // gone
    }
  }
}

/** spawnWorker(stateDir, name, env) -> pid: `node lib/research-worker.js <name>`, detached, environment allowlisted. */
function spawnWorker(stateDir, name, env) {
  const log = join(productDir(stateDir, name), "worker.log");
  const fd = openSync(log, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | FS.O_NOFOLLOW, 0o600);
  const wenv = { ...sessionEnv(env) };
  for (const k of NOTIFY_NAMES) if (okValue(env[k])) wenv[k] = env[k];
  wenv.STUDIO_STATE_DIR = stateDir;
  if (okValue(env.STUDIO_REPOS)) wenv.STUDIO_REPOS = env.STUDIO_REPOS;
  let child;
  try {
    child = spawn(process.execPath, [join(ROOT, "lib", "research-worker.js"), name], { detached: true, stdio: ["ignore", fd, fd], env: wenv, cwd: productDir(stateDir, name) });
  } finally {
    closeSync(fd);
  }
  // A launch that fails reports it here (no pid) and again as an error event, which must not end this process.
  child.on("error", () => {});
  child.unref();
  return child.pid;
}

/** notify(env, name, text): `studio notify --project <name> --kind info` (best effort; never fails the run). */
export function notify(env, name, text) {
  const nenv = { ...sessionEnv(env) };
  for (const k of NOTIFY_NAMES) if (okValue(env[k])) nenv[k] = env[k];
  try {
    spawnSync(join(ROOT, "bin", "studio"), ["notify", "--project", name, "--kind", "info", text.slice(0, 900)], { env: nenv, stdio: "ignore", timeout: 30_000 });
  } catch {
    // the Console and studio product research status still show it
  }
}

// ---------- the worker (detached) ----------

/**
 * eachRecord(file, fn): fn(record) for every JSON line of one of the hook's record files, read in 1 MB pieces with
 * no size limit (a run has no volume limit, so neither do its records). A missing file, a link or anything but a
 * plain file holds no records; a line that is not JSON (a torn last line) is skipped.
 */
export function eachRecord(file, fn) {
  let fd;
  try {
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return;
  }
  try {
    if (!fstatSync(fd).isFile()) return;
    const buf = Buffer.alloc(1024 * 1024);
    const dec = new StringDecoder("utf8");
    const take = (line) => {
      if (!line.trim()) return;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        return;
      }
      if (o && typeof o === "object") fn(o);
    };
    let rest = "";
    let pos = 0;
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, pos)) > 0) {
      pos += n;
      const lines = (rest + dec.write(buf.subarray(0, n))).split("\n");
      rest = lines.pop();
      for (const l of lines) take(l);
    }
    take(rest + dec.end());
  } finally {
    closeSync(fd);
  }
}

/** readLines(file) -> the records of a hook record file, in order. */
export function readLines(file) {
  const out = [];
  eachRecord(file, (o) => out.push(o));
  return out;
}

/** countRecords(file) -> how many records a hook record file holds (nothing kept in memory but the count). */
export function countRecords(file) {
  let n = 0;
  eachRecord(file, () => n++);
  return n;
}

// The reasons a run fails, in the Director's words (status.json "message").
export const FAILURES = Object.freeze({
  stopped: "the Director stopped the research run; no document was written",
  "no-sources": "the Market Analyst read no pages (its searches gave nothing it could read), so no document was stored and the previous one, if any, stays; run it again later",
  interrupted: "the research run was interrupted (the machine shut down or restarted, or you logged out); run it again",
  timeout: "the run reached its own time limit (a self-test's) and was stopped",
  stalled: `the Market Analyst session showed no activity for ${STALL_MINUTES} minutes (no search, no page read, no model output), so it was stopped; run it again`,
  "not-logged-in": "the Market Analyst session is not signed in (or its sign-in expired): studio product research login",
  "usage-limit": "the Claude subscription's usage limit was reached; run it again later",
  "init-unexpected": "the Market Analyst session did not start the way the harness launched it, so it was stopped",
  "tool-outside": "the Market Analyst session tried a tool it does not have, so it was stopped",
  "empty-result": "the Market Analyst returned nothing",
  "output-shape": "the Market Analyst's answer did not follow the template",
  "output-too-large": "the Market Analyst's answer was too large",
  "output-rejected": "the Market Analyst's answer was refused",
  "claude-failed": "the Market Analyst session ended with an error",
  launch: "the harness refused to start the Market Analyst session (its launch check failed)",
  "worker-error": "the research run failed unexpectedly",
  "archive-failed": "the previous document could not be kept as an earlier version, so it was not replaced; check the state folder (studio doctor) and run again",
  "launch-failed": "the research worker could not be started; this attempt does not count against today's runs. Run it again (studio doctor checks the setup)",
  "record-failed": "the research run could not be recorded in the state folder, so nothing was started and this attempt does not count against today's runs. Check the state folder (studio doctor), then run it again",
});

/**
 * runSession({ claude, args, env, cwd, input, stallMs, timeoutMs, allowApiKey, timers, control }) -> Promise<{ reason, result, detail, notes, atInit }>.
 * reason null: result holds the final answer. Stops the session (its whole process group) on a bad init event,
 * on a tool call outside the two tools, and when its output stays silent for stallMs ("stalled"): every piece of
 * output starts the quiet period again, so a long, active run is never stopped. There is no total time limit.
 * timers: { setTimeout, clearTimeout } (tests inject their own; no real waiting). control: the worker's handle on
 * the run; runSession calls control.onSpawn(pid) once the session started and sets control.stop(), which ends the
 * session ("stopped", the Director's studio product research stop); a stop asked before that (control.stopRequested)
 * ends it at once. notes: initNotes of the init event. atInit: it was stopped at its init event (before any tool
 * call or answer), so the run did no research.
 */
export function runSession({ claude, args, env, cwd, input, stallMs = STALL_MINUTES * 60_000, timeoutMs = null, allowApiKey = false, spawnFn = spawn, timers = globalThis, control = null }) {
  return new Promise((resolveRun) => {
    const child = spawnFn(claude, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let reason = null;
    let detail = "";
    let result = null;
    let resultError = false;
    let sawInit = false;
    let atInit = false;
    let pastInit = false; // an event other than a system one came: the session may have reached the model
    let notes = [];
    let buf = "";
    let errText = "";
    const kill = (why, more = "") => {
      if (!reason) {
        reason = why;
        detail = more;
      }
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // gone
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // gone
        }
      }, 5000).unref();
    };
    // The stall stop: armed now, armed again on every piece of output, cleared when the session ends.
    let timer = null;
    let ended = false;
    const arm = () => {
      if (ended || reason) return;
      if (timer !== null) timers.clearTimeout(timer);
      timer = timers.setTimeout(() => {
        timer = null;
        if (!ended) kill("stalled");
      }, stallMs);
    };
    arm();
    // timeoutMs: a total time limit, only for a run with hard limits of its own (the live self-test); a real
    // research run has none ("timeout").
    const cap = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timers.setTimeout(() => {
      if (!ended) kill("timeout");
    }, timeoutMs) : null;
    if (control) {
      try {
        control.onSpawn?.(child.pid);
      } catch {
        // the session pid is a fallback for the stop command only
      }
      control.stop = () => kill("stopped");
      if (control.stopRequested) kill("stopped");
    }
    const onEvent = (ev) => {
      if (ev?.type === "system" && ev.subtype === "init") {
        if (!sawInit) notes = initNotes(ev);
        sawInit = true;
        const why = checkInit(ev, { allowApiKey });
        if (why && !reason) {
          atInit = !pastInit;
          kill("init-unexpected", why);
        }
        return;
      }
      if (ev?.type !== "system") pastInit = true;
      if (!sawInit && ev?.type !== "system") return kill("init-unexpected", "no init event before the first message");
      if (ev?.type === "assistant") {
        for (const c of Array.isArray(ev.message?.content) ? ev.message.content : []) {
          if (c?.type === "tool_use" && !TOOLS.includes(c.name)) return kill("tool-outside", String(c.name).slice(0, 80));
        }
      }
      if (ev?.type === "result") {
        result = typeof ev.result === "string" ? ev.result : null;
        resultError = ev.is_error === true || ev.subtype !== "success";
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      arm();
      buf += d;
      if (buf.length > 32 * 1024 * 1024) return kill("output-too-large");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          onEvent(JSON.parse(line));
        } catch {
          // not an event line
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      if (errText.length < 8192) errText += d;
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", (code) => {
      ended = true;
      if (timer !== null) timers.clearTimeout(timer);
      if (cap !== null) timers.clearTimeout(cap);
      const done = (r) => resolveRun({ ...r, notes, atInit });
      if (reason) return done({ reason, result: null, detail });
      const text = `${result ?? ""}\n${errText}`;
      if (resultError || code !== 0) {
        if (/not logged in|please run \/login|invalid api key|authentication|oauth token (?:has )?expired|401/i.test(text)) return done({ reason: "not-logged-in", result: null, detail: "" });
        if (/usage limit|rate limit|429|limit reached/i.test(text)) return done({ reason: "usage-limit", result: null, detail: "" });
        return done({ reason: "claude-failed", result: null, detail: errText.trim().split("\n").slice(-1)[0]?.slice(0, 200) ?? "" });
      }
      if (!sawInit) return done({ reason: "init-unexpected", result: null, detail: "no init event" });
      if (!result || !result.trim()) return done({ reason: "empty-result", result: null, detail: "" });
      done({ reason: null, result, detail: "" });
    });
  });
}

/**
 * worker(name, ctx): the detached run. Reads its job from the state folder (never from arguments), runs the
 * session, writes the document (to the state folder only) and the final status, tells the Director.
 */
export async function worker(name, ctx) {
  const env = ctx.env;
  const stateDir = env.STUDIO_STATE_DIR;
  if (!plainPath(stateDir) || typeof name !== "string" || !NAME_RE.test(name)) throw new ResearchError("worker: bad arguments", "usage");
  const pdir = productDir(stateDir, name);
  const job = JSON.parse(readSmall(join(pdir, "job.json"), 64 * 1024) ?? "null");
  const brief = readSmall(join(pdir, "brief.txt"), 1024 * 1024);
  const cur = readStatus(stateDir, name, { isAlive: () => true });
  if (!job || brief === null || cur?.token !== job.token) throw new ResearchError("worker: no job for this run", "state");
  const base = { token: job.token, runId: job.runId, by: job.by, pid: process.pid, startedAt: job.startedAt, model: job.model, briefSha: job.briefSha, briefCommit: job.briefCommit, repo: job.repo, guided: typeof job.guidanceSha === "string", ...(typeof job.guidanceSha === "string" ? { guidanceSha: job.guidanceSha } : {}) };
  const mine = (now) => now?.state === "running" && now.token === job.token;
  // finish: written only while the status is still this run's running one (under the status lock), so a stop the
  // Director's command already recorded is never overwritten; the notice goes out only for what was written.
  // publish (a done run only): writes the document, in the same locked step as the status, and only when no stop
  // was asked for this run; a stop that arrived while the document was being built wins and nothing is published.
  const finish = (rec, { publish } = {}) => {
    let wrote = null;
    updateStatus(stateDir, name, (now) => {
      if (!mine(now)) return null;
      let r = rec;
      if (publish && asked()) r = { state: "stopped", reason: "stopped", message: FAILURES.stopped, searches: rec.searches, fetches: rec.fetches };
      else if (publish) publish();
      // The stored message may hold stderr or model text: one clean line. The notice is fixed text per reason only.
      wrote = { ...base, ...r, ...(r.message ? { message: cleanLine(r.message).slice(0, 400) } : {}), finishedAt: new Date().toISOString() };
      return wrote;
    });
    if (wrote) (ctx.notify ?? notify)(env, name, finishNotice(name, wrote));
  };
  // A run stopped before the session could do anything (the launch check, its files, or its init event) did no
  // research, so it is taken back from the daily limit, at most TAKEBACKS_MAX times a day. true when it was.
  const takeBack = () => {
    try {
      return takeBackStart(stateDir, name, job.runId);
    } catch {
      return false; // runs.jsonl could not be rewritten; the run stays counted, which errs on the safe side
    }
  };
  const asked = () => stopRequested(stateDir, name, job.token);
  // studio product research stop leaves a stop request for this run and sends this worker SIGTERM: the session is
  // never launched once a request is there, is ended when one arrives, and the run is recorded as stopped. Right
  // after the session is launched the request is checked again, so a stop that lands during the launch still ends it.
  const control = {
    stopRequested: false,
    stop: null,
    onSpawn: (pid) => {
      recordSessionPid(stateDir, name, job.token, pid);
      if (asked()) control.stopRequested = true;
    },
  };
  const signals = ctx.signals ?? process;
  const onStop = () => {
    control.stopRequested = true;
    control.stop?.();
  };
  signals.on("SIGTERM", onStop);
  try {
    return await runWorker({ ctx, env, stateDir, name, pdir, job, brief, base, finish, control, takeBack });
  } finally {
    signals.removeListener("SIGTERM", onStop);
  }
}

/** finishNotice(name, rec): the Director's notice for a finished run; fixed text per outcome, nothing model-derived. */
const finishNotice = (name, rec) =>
  rec.state === "done" ? `Research for ${name} is done: recommendation ${rec.recommendation} (${rec.searches} search calls${Number.isSafeInteger(rec.searchesRun) ? `, ${rec.searchesRun} searches run by the service` : ""}, ${rec.fetches} pages). Read it on the product card in Studio Console, or: studio product research show ${name}`
    : rec.state === "stopped" ? `Research for ${name} was stopped by you (${rec.searches} search calls, ${rec.fetches} pages so far); no document was written. Details: studio product research status ${name}`
      : `Research for ${name} failed: ${FAILURES[rec.reason] ?? "the research run failed"}. Details: studio product research status ${name}`;

// recordSessionPid: the session's process (group) on the running status, so a stop can end it if the worker cannot.
function recordSessionPid(stateDir, name, token, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  updateStatus(stateDir, name, (now) => (now?.state === "running" && now.token === token ? { ...now, sessionPid: pid } : null));
}

async function runWorker({ ctx, env, stateDir, name, pdir, job, brief, base, finish, control, takeBack }) {
  // A run ended by a signal is "stopped by the Director" only when the Director's stop request for this run is
  // there; a SIGTERM from a logout or a shutdown is an interrupted run (worker-gone), which never locks the Product
  // Lead out of starting it again.
  const endedBy = (counts) => (stopRequested(stateDir, name, job.token) ? { state: "stopped", reason: "stopped", message: FAILURES.stopped, ...counts } : { state: "failed", reason: "worker-gone", message: FAILURES.interrupted, ...counts });
  // The run goes on only while its status is still running for this token and no stop was asked for it.
  const stopped = () => finish(endedBy({ searches: 0, fetches: 0 }));
  if (control.stopRequested || stopRequested(stateDir, name, job.token)) return stopped();
  const go = updateStatus(stateDir, name, (now) => (now?.state === "running" && now.token === job.token && !stopRequested(stateDir, name, job.token) ? { ...base, state: "running" } : null));
  if (!go) return stopped();
  // The run folder: new and empty for every run; the session's working folder and the hook's records.
  const dir = runDir(stateDir, name);
  rmSync(dir, { recursive: true, force: true });
  privateDir(dir);
  writePrivate(join(dir, "hook.json"), `${JSON.stringify({ v: HOOK_VERSION })}\n`);
  writePrivate(join(dir, "brief.txt"), brief);
  const cfgDir = privateDir(configDir(stateDir));
  const settingsFile = join(pdir, "settings.json");
  const mcpFile = join(pdir, "mcp.json");
  const node = job.node;
  let settings, mcp, args, input, direction;
  try {
    // What the run builds on, all from the state folder: this run's guidance and the earlier notes (one read of the
    // history: this run's own note must be there, with the digest its start recorded), and the previous document.
    const history = readGuidance(stateDir, name);
    const own = typeof job.guidanceSha === "string" ? history.find((e) => e.runId === job.runId) : null;
    if (typeof job.guidanceSha === "string" && own?.sha !== job.guidanceSha) throw new ResearchError("this run's guidance is not in the guidance history as its start recorded it", "launch");
    const current = own ? own.text : null;
    const earlier = promptNotes(history, { runId: job.runId, current });
    const previousDoc = readDocument(stateDir, name);
    const previous = previousDoc === null ? null : earlierFindings(previousDoc);
    direction = { guidanceSha: current ? sha256(current) : null, earlierNotes: earlier.length, previousSha: previous ? sha256(previousDoc) : null };
    input = analystInput(brief, { guidance: current, earlier, previous, fence: randomBytes(16).toString("hex") });
    // The hook refuses a search query or page prompt that quotes six words in a row of the brief; the same for the
    // guidance that went into the message (lib/research-hook.js loadRun).
    const given = [...(current ? [current] : []), ...earlier.map((e) => e.text)];
    if (given.length) writePrivate(join(dir, "guidance.json"), `${JSON.stringify({ notes: given })}\n`);
    settings = researchSettings({ node, dir });
    mcp = emptyMcpConfig();
    const prompt = analystPrompt({ buildCost: buildCost(job.buildCost), guidance: Boolean(current || earlier.length), repeat: Boolean(previous) });
    args = researchArgs({ settingsFile, mcpFile, model: job.model, prompt });
    assertSafeResearchLaunch({ args, settings, mcp, node, dir, settingsFile, mcpFile, model: job.model, prompt });
    // The session's two files: a write that fails is a launch that failed (nothing started), taken back too.
    writePrivate(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
    writePrivate(mcpFile, `${JSON.stringify(mcp, null, 2)}\n`);
  } catch (e) {
    const taken = takeBack();
    return finish({ state: "failed", reason: "launch", message: `${cleanLine(String(e.message)).slice(0, 300)}${taken ? NOT_COUNTED : ""}` });
  }
  const senv = { ...researchSessionEnv(env, cfgDir), ...(ctx.sessionEnvExtra ?? {}) };
  if (control.stopRequested || stopRequested(stateDir, name, job.token)) return stopped();
  const r = await runSession({ claude: job.claude, args, env: senv, cwd: dir, input, ...(ctx.stallMs ? { stallMs: ctx.stallMs } : {}), ...(ctx.timers ? { timers: ctx.timers } : {}), allowApiKey: ctx.allowApiKey === true, control, ...(ctx.spawnFn ? { spawnFn: ctx.spawnFn } : {}) });
  // Every line the hook wrote is one call it allowed (a refused query or address is never recorded).
  const searches = countRecords(join(dir, "searches.jsonl"));
  const fetches = countRecords(join(dir, "fetches.jsonl"));
  // How many searches Claude Code reports its web search ran for those calls (it may run several for one query),
  // and how many calls came back with results.
  let ran = 0;
  let answered = 0;
  eachRecord(join(dir, "searched.jsonl"), (l) => {
    if (Number.isSafeInteger(l.count) && l.count >= 0 && l.count <= 100) ran += l.count;
    if (Number.isSafeInteger(l.results) && l.results > 0) answered++;
  });
  const notes = Array.isArray(r.notes) && r.notes.length ? { notes: r.notes.slice(0, 3).map((n) => cleanLine(n).slice(0, 200)) } : {};
  // The calls the hook refused, for the status and the Console: how many, and the distinct reasons (harness text).
  const refusedLines = readLines(join(dir, "refused.jsonl"));
  if (refusedLines.length) notes.refused = { count: refusedLines.length, reasons: [...new Set(refusedLines.map((l) => cleanLine(String(l.reason ?? "")).slice(0, 160)).filter(Boolean))].slice(0, 3) };
  if (r.reason === "stopped") return finish({ ...endedBy({ searches, fetches }), searchesRun: ran, ...notes });
  if (r.reason) {
    const taken = r.atInit === true && takeBack();
    return finish({ state: "failed", reason: r.reason, ...(r.reason === "stalled" ? { stalledInARow: (Number.isSafeInteger(job.stallsBefore) ? job.stallsBefore : 0) + 1 } : {}), message: `${FAILURES[r.reason] ?? r.reason}${r.detail ? ` (${String(r.detail).slice(0, 200)})` : ""}${taken ? NOT_COUNTED : ""}`, searches, fetches , ...notes });
  }
  // A run with no search answered with results, or no page read, has nothing to stand on (every search failed,
  // was refused or gave nothing it could read): it is never done, so no document replaces the last good one and
  // there is no recommendation to approve.
  if (answered === 0 || countRecords(join(dir, "opened.jsonl")) === 0) return finish({ state: "failed", reason: "no-sources", message: FAILURES["no-sources"], searches, fetches, searchesRun: ran, ...notes });
  let doc;
  try {
    const queries = readLines(join(dir, "searches.jsonl")).map((q) => String(q.query ?? ""));
    const opened = new Set(readLines(join(dir, "opened.jsonl")).map((o) => normaliseUrl(o.url)).filter(Boolean));
    const unread = new Set(readLines(join(dir, "failed.jsonl")).map((o) => normaliseUrl(o.url)).filter((u) => u && !opened.has(u)));
    doc = buildDocument({ raw: r.result, name, model: job.model, briefSha: job.briefSha, briefCommit: job.briefCommit, searches, fetches, queries, opened, unread, seen: { has: (u) => seenHas(dir, u) }, ran, runId: job.runId, ...direction });
  } catch (e) {
    const code = e instanceof DocumentError ? e.code : "output-rejected";
    return finish({ state: "failed", reason: code, message: `${FAILURES[code] ?? code}: ${String(e.message).slice(0, 200)}`, searches, fetches, ...notes });
  }
  // The document this run replaces is kept as an earlier version first. It is replaced only once that copy is made
  // and checked: if it cannot be, the last good document stays, this run's document is kept in unpublished/ (which a
  // new start does not clear), and the run fails with that reason, so no document is lost in any order of failures.
  const before = readDocument(stateDir, name);
  if (before !== null) {
    try {
      archiveDocument(stateDir, name, before);
    } catch (e) {
      let unpublished = null;
      try {
        unpublished = keepUnpublished(stateDir, name, job.runId, doc.text);
      } catch {
        // that folder refuses too; the last good document still stands
      }
      const where = unpublished ? `. This run's document is kept at ${unpublished} (a new run does not clear it)` : ". This run's document could not be kept either";
      return finish({ state: "failed", reason: "archive-failed", message: `${FAILURES["archive-failed"]}${where} (${cleanLine(String(e.message)).slice(0, 80)})`, searches, fetches, searchesRun: ran, ...(unpublished ? { unpublished } : {}), ...notes });
    }
  }
  finish({ state: "done", recommendation: doc.recommendation, docSha: doc.sha, searches, fetches, searchesRun: ran, earlierNotes: direction.earlierNotes, ...(direction.previousSha ? { previousSha: direction.previousSha } : {}), ...notes }, {
    publish: () => {
      writePrivate(join(pdir, "validation.md"), doc.text);
      // Only now, in the same locked step, the oldest kept version goes (a stopped run deletes none).
      try {
        pruneVersions(stateDir, name);
      } catch {
        // an extra old version stays; the next publish prunes it
      }
    },
  });
}

const NOT_COUNTED = "; not counted against the daily limit";

// ---------- read commands ----------

/** show(name, ctx) -> the stored document, for the Director or this product's Product Lead. */
export function show(name, ctx) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new ResearchError("not a product name", "usage");
  caller(ctx.env, name);
  const doc = readDocument(ctx.env.STUDIO_STATE_DIR, name);
  const s = readStatus(ctx.env.STUDIO_STATE_DIR, name);
  if (doc === null) throw new ResearchError(`no research for ${name} yet. ${statusLine(s)}`, "none");
  // The stored document is the last good one; when the latest run did not write it, say so first (harness text).
  if (s && s.state !== "done") return `NOTE FROM THE HARNESS: this is the previous research, not from the latest run (${statusLine(s)}). Check its date and brief sha256 in the header.\n\n${cleanText(doc)}`;
  return cleanText(doc);
}

/** status(name, ctx, { briefSha }) -> { status, line }. briefSha: the committed brief now, to say it changed since. */
export function status(name, ctx, { briefSha } = {}) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new ResearchError("not a product name", "usage");
  if (plainPath(ctx.env.STUDIO_STATE_DIR)) reapOrphan(ctx.env.STUDIO_STATE_DIR, name, ctx.reap ?? {});
  const s = readStatus(ctx.env.STUDIO_STATE_DIR, name);
  const out = s && s.state === "done" && briefSha && s.briefSha && briefSha !== s.briefSha ? { ...s, briefChanged: true } : s;
  // A start that failed after the last run began (it never became a run) is shown beside that run, never instead of it.
  const a = readAttempt(ctx.env.STUDIO_STATE_DIR, name);
  const lastAttempt = a && (!s?.startedAt || Date.parse(a.at) > Date.parse(s.startedAt)) ? { state: a.state, reason: a.reason, message: a.message, at: a.at } : undefined;
  // The guidance the last run was given: whether it had any, and its first line (the full text: research notes).
  let guidance;
  if (s?.runId) {
    const g = s.guided ? guidanceFor(ctx.env.STUDIO_STATE_DIR, name, s.runId) : null;
    guidance = { given: Boolean(s.guided), ...(g ? { firstLine: firstLine(g.text, 120), at: g.at } : {}), ...(Number.isSafeInteger(s.earlierNotes) ? { earlierNotes: s.earlierNotes } : {}) };
  }
  return { status: out, line: statusLine(out), ...(lastAttempt ? { lastAttempt } : {}), ...(guidance ? { guidance } : {}), runsToday: runsToday(ctx.env.STUDIO_STATE_DIR, name), dailyRuns: DAILY_RUNS };
}

/** notes(name, ctx) -> every stored guidance note, newest first, for the Director or this product's Product Lead. */
export function notes(name, ctx) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new ResearchError("not a product name", "usage");
  caller(ctx.env, name);
  if (!plainPath(ctx.env.STUDIO_STATE_DIR)) throw new ResearchError("STUDIO_STATE_DIR must be an absolute plain path", "state");
  return readGuidance(ctx.env.STUDIO_STATE_DIR, name).reverse();
}

export const GUIDANCE_REFUSAL = "guidance for the research is the Director's: refused in an agent or Product Lead session. A Product Lead starts the research without --note, and the run carries the Director's earlier guidance; the Director adds guidance from Studio Console or a terminal";

// ---------- stop ----------

// How long stop waits for the worker to record the stop itself before it ends the session and the worker.
export const STOP_WAIT_MS = 20_000;
const isPid = (p) => Number.isSafeInteger(p) && p > 1;

/** processCommand(pid) -> the process's command line (ps), or null when there is no such process. */
export function processCommand(pid, run = execFileSync) {
  if (!isPid(pid)) return null;
  try {
    return String(run("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 })).trim() || null;
  } catch {
    return null;
  }
}

// What a recorded pid must still be before stop signals it: this product's research worker, or a research session
// (pid reuse never makes stop signal an unrelated process).
export const isWorkerCommand = (cmd, name) => typeof cmd === "string" && /(?:^|\/)research-worker\.js /.test(cmd) && cmd.endsWith(` ${name}`);
export const isSessionCommand = (cmd) => typeof cmd === "string" && cmd.includes(" --restricted ") && cmd.includes(" --strict-mcp-config ");
// isRunSession(cmd, stateDir, name): a research session launched for this product: researchArgs name its own
// settings file (<state>/research/products/<name>/settings.json), which no other process's command line carries.
export const isRunSession = (cmd, stateDir, name) => isSessionCommand(cmd) && cmd.includes(` --settings ${join(productDir(stateDir, name), "settings.json")} `);

/** listProcesses() -> [{ pid, cmd }] of every process (ps), or [] when ps cannot be run. */
export function listProcesses(run = execFileSync) {
  try {
    return String(run("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, maxBuffer: 64 * 1024 * 1024 }))
      .split("\n")
      .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
      .filter(Boolean)
      .map((m) => ({ pid: Number(m[1]), cmd: m[2] }));
  } catch {
    return [];
  }
}

/**
 * runSessions(stateDir, name, { list, command, sessionPid }) -> the pids of this product's research sessions that
 * are alive: the recorded session pid when ps still shows it as this product's session, and any other process ps
 * lists with this product's session command line (a session whose pid was never recorded). Never any other pid.
 */
export function runSessions(stateDir, name, { list = listProcesses, command = processCommand, sessionPid } = {}) {
  const out = new Set();
  if (isPid(sessionPid) && isRunSession(command(sessionPid), stateDir, name)) out.add(sessionPid);
  for (const p of list()) if (isPid(p.pid) && p.pid !== process.pid && isRunSession(p.cmd, stateDir, name)) out.add(p.pid);
  return [...out];
}

/**
 * reapOrphan(stateDir, name, ctx) -> { ended: [pids], left: [pids] } or null: a run whose worker is gone while its
 * Claude session still runs (nothing would stop that session: the stall stop lived in the worker) is ended here,
 * its session's process group killed, and the run recorded as failed (worker-gone; the session ended), under the
 * status lock and only while the stored record is still that run's running one. Called by status, start, stop and
 * the Console's read, so a session never outlives its worker for longer than the next look at the product. null:
 * nothing to do (not running, or the worker is alive). left: sessions still alive after the kill (start refuses).
 * ctx: { list, command, kill, alive, waitMs } (tests inject them).
 */
export function reapOrphan(stateDir, name, ctx = {}) {
  const s = readStatus(stateDir, name, ctx.isAlive ? { isAlive: ctx.isAlive } : {});
  if (s?.state !== "failed" || s.reason !== "worker-gone" || typeof s.token !== "string") return null;
  const kill = ctx.kill ?? ((pid, sig) => process.kill(pid, sig));
  const alive = ctx.alive ?? ((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM";
    }
  });
  const pids = runSessions(stateDir, name, { list: ctx.list, command: ctx.command, sessionPid: s.sessionPid });
  for (const pid of pids) {
    for (const target of [-pid, pid]) {
      try {
        kill(target, "SIGKILL");
      } catch {
        // gone already, or not a group leader
      }
    }
  }
  const until = Date.now() + (ctx.waitMs ?? 2000);
  let left = pids.filter(alive);
  while (left.length && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    left = left.filter(alive);
  }
  updateStatus(stateDir, name, (now) => {
    if (now?.state !== "running" || now.token !== s.token) return null;
    const { sessionPid, ...keep } = now;
    return { ...keep, state: "failed", reason: "worker-gone", message: `${s.message}${pids.length ? "; its Market Analyst session was ended with it" : ""}`, ...(pids.length ? { sessionEnded: true } : {}), finishedAt: new Date().toISOString() };
  });
  return { ended: pids.filter((p) => !left.includes(p)), left };
}

/**
 * stop(name, ctx) -> { status, signalled, requested }: the Director ends a running research run. A stop request
 * bound to the run is left first; the worker gets SIGTERM once it is the recorded process, ends its session and
 * records the run as stopped with the counts so far (no document is written; the last good one stays). When the
 * run is not recorded as stopped within STOP_WAIT_MS, stop ends the session's process group (and the worker, if it
 * signalled it) and records it, never over a run that has finished meanwhile. The Director's only: refused in any agent, Product Lead or CI session.
 * ctx: { env, notify, command(pid), kill(pid, signal), wait(ms), waitMs } (tests inject them).
 */
export async function stop(name, ctx) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new ResearchError("not a product name", "usage");
  const env = ctx.env;
  const m = agentMarkers(env);
  if (m.length) throw new ResearchError(`studio product research stop is the Director's, from a terminal (${m.join(", ")} set)`, "agent");
  const stateDir = env.STUDIO_STATE_DIR;
  if (!plainPath(stateDir)) throw new ResearchError("STUDIO_STATE_DIR must be an absolute plain path", "state");
  const raw = () => readStatus(stateDir, name, { isAlive: () => true });
  const s = readStatus(stateDir, name);
  const command = ctx.command ?? processCommand;
  // The worker is gone but the stored record is still running: its session may be alive with nothing to stop it.
  // End it (only a process ps shows as this product's research session) and record the run as stopped.
  if (s?.state === "failed" && s.reason === "worker-gone" && typeof s.token === "string" && raw()?.state === "running") {
    writeStopRequest(stateDir, name, { token: s.token, runId: s.runId });
    const orphan = reapOrphan(stateDir, name, { list: ctx.list, command, kill: ctx.kill, alive: ctx.alive, waitMs: ctx.waitMs });
    const rec = { state: "stopped", reason: "stopped", message: FAILURES.stopped };
    const dir = runDir(stateDir, name);
    const counts = { searches: countRecords(join(dir, "searches.jsonl")), fetches: countRecords(join(dir, "fetches.jsonl")) };
    // Under the status lock, and only over this run's record as the reaper left it.
    const wrote = updateStatus(stateDir, name, (now) => (now?.token === s.token && now.state === "failed" && now.reason === "worker-gone" ? { ...now, ...rec, ...counts, finishedAt: now.finishedAt ?? new Date().toISOString() } : null));
    if (wrote) (ctx.notify ?? notify)(env, name, finishNotice(name, { ...rec, ...counts }));
    return { status: readStatus(stateDir, name), signalled: (orphan?.ended.length ?? 0) > 0, requested: true, orphan: orphan ?? undefined };
  }
  if (!s || s.state !== "running") throw new ResearchError(`research for ${name} is not running (${statusLine(s)})`, "not-running");
  const kill = ctx.kill ?? ((pid, sig) => process.kill(pid, sig));
  const wait = ctx.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const signal = (pid, sig) => {
    try {
      kill(pid, sig);
    } catch {
      // gone already
    }
  };
  const same = (rec) => rec?.state === "running" && rec.token === s.token;
  // First the request, bound to this run: a worker that is still launching never starts the session, and checks
  // again right after launching it. Then SIGTERM to the worker once it is the recorded process (verified by ps).
  writeStopRequest(stateDir, name, { token: s.token, runId: s.runId });
  let signalled = false;
  const until = ctx.waitMs ?? STOP_WAIT_MS;
  for (let t = 0; ; t += 250) {
    const now = raw();
    if (!same(now)) break;
    if (!signalled && isWorkerCommand(command(now.pid), name)) {
      signal(now.pid, "SIGTERM");
      signalled = true;
    }
    if (t >= until) break;
    await wait(250);
  }
  const left = raw();
  if (same(left)) {
    // The worker did not record the stop (it is gone, hung, or never started): end what is left, then record it.
    // A worker this command never signalled is not killed (the request stops it, and its session, if it starts).
    if (isPid(left.sessionPid) && isSessionCommand(command(left.sessionPid))) signal(-left.sessionPid, "SIGKILL");
    if (signalled && isWorkerCommand(command(left.pid), name)) signal(left.pid, "SIGKILL");
    const dir = runDir(stateDir, name);
    const rec = { state: "stopped", reason: "stopped", message: FAILURES.stopped, searches: countRecords(join(dir, "searches.jsonl")), fetches: countRecords(join(dir, "fetches.jsonl")) };
    // Under the status lock, and only while it is still this run's running status: never over a finished run.
    const wrote = updateStatus(stateDir, name, (now) => {
      if (!same(now)) return null;
      const { sessionPid, ...keep } = now;
      return { ...keep, ...rec, finishedAt: new Date().toISOString() };
    });
    if (wrote) (ctx.notify ?? notify)(env, name, finishNotice(name, rec));
  }
  return { status: readStatus(stateDir, name), signalled, requested: true };
}

/** login(ctx): the Director's one-time sign-in of the research session's own Claude Code config folder. */
export function login(ctx) {
  const env = ctx.env;
  const m = agentMarkers(env);
  if (m.length) throw new ResearchError(`studio product research login is the Director's, at a terminal (${m.join(", ")} set)`, "agent");
  const stateDir = env.STUDIO_STATE_DIR;
  if (!plainPath(stateDir)) throw new ResearchError("STUDIO_STATE_DIR must be an absolute plain path", "state");
  privateDir(stateDir);
  privateDir(researchRoot(stateDir));
  const cfg = privateDir(configDir(stateDir));
  const claude = findClaude(env);
  if (!claude) throw new ResearchError("claude is not installed: brew install --cask claude-code", "no-claude");
  // The system folders first, so the browser opens with the system's opener, not a terminal app's shim.
  const path = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", dirname(realpathSync(claude))].join(":");
  const r = spawnSync(claude, ["auth", "login", "--claudeai"], { stdio: "inherit", env: { ...sessionEnv(env), PATH: path, CLAUDE_CONFIG_DIR: cfg } });
  return typeof r.status === "number" ? r.status : 1;
}

/**
 * doctor(env, { run, claude }) -> { status, title, detail, fix } for studio doctor: the research session's own
 * login, then the locked MCP servers (the Product Lead's web tools). Read-only: claude auth status, nothing else.
 */
export function doctor(env, { run = execFileSync, claude, mcp = {} } = {}) {
  const stateDir = env.STUDIO_STATE_DIR;
  if (!plainPath(stateDir)) return { status: "warn", title: "Market Analyst session not checked: the state folder is not set", detail: "", fix: "bin/studio doctor" };
  const bin = claude ?? findClaude(env);
  if (!bin) return { status: "warn", title: "Market Analyst session: claude is not installed", detail: "", fix: "brew install --cask claude-code" };
  try {
    assertLoggedIn(bin, env, stateDir, run);
  } catch (e) {
    return { status: "warn", title: "Market Analyst session not signed in (one-time; it has a Claude Code login of its own)", detail: "studio product research refuses until it is; none of your own Claude Code settings load into it", fix: "studio product research login" };
  }
  // The locked MCP servers are the Product Lead's web tools now, not the research's: a missing install is a warning
  // about those, never about the research.
  const md = mcpDoctorLine(stateDir, env, mcp);
  if (md.status !== "pass") return md;
  return { status: "pass", title: "Market Analyst session ready: signed in with a Claude subscription (Claude Code's own web search and page reader)", detail: `model ${(() => {
    try {
      return researchModel(env);
    } catch {
      return "invalid STUDIO_RESEARCH_MODEL";
    }
  })()}`, fix: "" };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "doctor" && process.argv.length === 3) {
  const d = doctor(process.env);
  process.stdout.write(`status ${d.status}\ntitle ${d.title}\ndetail ${d.detail}\nfix ${d.fix}\n`);
}

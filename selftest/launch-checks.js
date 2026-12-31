// "The real binary accepts these arguments": each agent launch the harness builds, run with the installed Claude
// Code against the local stand-in API (selftest/stand-in-api.js), in a throwaway home folder, with the stand-in key.
// No sign-in, no network, no subscription use. Unit tests with a stub claude cannot see how Claude Code parses an
// argument list (a variadic --mcp-config once swallowed the Product Lead's opening prompt), so these run the
// real one. Used by `studio selftest product-flow` and by test/claude-argv-real.test.js. Node built-ins only.
//
//   productLeadLaunch   claudeArgs (lib/product-lead.js) with -p in front, the harness's real settings file
//   researchLaunch      researchArgs (lib/research.js) through runSession, the real settings, stand-in MCP servers
//   reviewerLaunch      the confined reviewer's arguments (lib/review.sh review_confined_argv) under its real
//                       sandbox-exec profile (review_profile); macOS only
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "../lib/product-lead.js";
import { assertSafeResearchLaunch, researchArgs, researchSettings, runSession } from "../lib/research.js";
import { HOOK_VERSION } from "../lib/research-hook.js";
import { analystInput, analystPrompt } from "../lib/research-doc.js";
import { mcpConfig } from "../lib/research-mcp.js";
import { standInEnv, startStandIn, STAND_IN_REPLY } from "./stand-in-api.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Claude Code makes a temporary folder named after each working folder it runs in: this check's own, removed.
const forgetTmp = (cwd) => rmSync(join(P.claudeTmpRoot(process.platform, process.getuid?.() ?? 0), P.tmpSlug(cwd)), { recursive: true, force: true });
const LAUNCH_TIMEOUT_MS = 120_000;

// A stand-in MCP server: answers initialize and tools/list with the names it is given; never called here.
export const STAND_IN_MCP = `import { createInterface } from "node:readline";
const names = process.argv[2].split(",");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: names.map((n) => ({ name: n, description: n, inputSchema: { type: "object", properties: { query: { type: "string" }, url: { type: "string" } } } })) } });
  else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "nothing" }] } });
});
`;

/** baseEnv(home) -> the small environment every check runs claude with (never the caller's own variables). */
export const baseEnv = (home, extra = {}) => ({ PATH: `/usr/bin:/bin:${dirname(process.execPath)}`, HOME: home, USER: process.env.USER ?? "selftest", TMPDIR: join(home, "tmp"), LANG: "en_US.UTF-8", TERM: "xterm-256color", ...extra });

function tempRoot(prefix) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(base, "home");
  mkdirSync(join(home, ".claude"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "tmp"), { recursive: true, mode: 0o700 });
  return { base, home };
}

/** run(claude, args, { env, cwd, input }) -> Promise<{ code, stdout, stderr }>; killed (code null) after the timeout. */
export function runClaude(claude, args, { env, cwd, input = "", timeoutMs = LAUNCH_TIMEOUT_MS, wrap = null }) {
  return new Promise((done) => {
    const [cmd, argv] = wrap ? [wrap[0], [...wrap.slice(1), claude, ...args]] : [claude, args];
    const c = spawn(cmd, argv, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    c.stdout.setEncoding("utf8").on("data", (d) => (stdout = (stdout + d).slice(-64 * 1024)));
    c.stderr.setEncoding("utf8").on("data", (d) => (stderr = (stderr + d).slice(-64 * 1024)));
    c.stdin.on("error", () => {});
    c.stdin.end(input);
    const to = setTimeout(() => {
      try {
        process.kill(-c.pid, "SIGKILL");
      } catch {
        // gone
      }
    }, timeoutMs);
    c.on("close", (code) => {
      clearTimeout(to);
      done({ code, stdout, stderr });
    });
  });
}

const lastLine = (s) => P.paneLastLine(s, process.env.HOME);
// verdict(r, api): accepted when claude exited 0 and reached the stand-in at least once, only with the stand-in key.
function verdict(what, r, api, more = "") {
  const calls = api.requests.length;
  if (api.requests.some((q) => q.oauth || !q.apiKey)) return { ok: false, detail: `${what}: a request reached the stand-in without the stand-in key (a real login would have been used)` };
  if (r.code !== 0) return { ok: false, detail: `${what}: claude exited with ${r.code ?? "a timeout"}: ${lastLine(r.stderr) || lastLine(r.stdout) || "no output"}` };
  if (!calls) return { ok: false, detail: `${what}: claude exited 0 without calling the API` };
  return { ok: true, detail: `${what}: the real claude accepted the arguments (exit 0, ${calls} stand-in API call${calls === 1 ? "" : "s"})${more}` };
}

/**
 * productLeadLaunch({ claude, order }) -> { ok, detail, argv }. order "pinned" runs claudeArgs as start builds it;
 * "without --" drops the "--" before the prompt (the order before the fix), the control that must fail.
 */
export async function productLeadLaunch({ claude, order = "pinned", name = "selftest" } = {}) {
  const { base, home } = tempRoot("studio-selftest-lead-");
  const api = await startStandIn();
  try {
    const state = join(base, "state");
    const wt = join(base, "co", ".claude", "worktrees", `product-${name}`);
    const dir = join(state, "product-lead", name);
    for (const d of [wt, dir]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const git = { common: join(base, "co", ".git"), admin: join(base, "co", ".git", "worktrees", `product-${name}`), ref: `refs/heads/product/${name}-kickoff` };
    const catalogue = P.loadCatalogue();
    const settings = P.productLeadSettings({ wt, stateDir: state, dir, name, node: process.execPath, catalogue, web: true, sandbox: { git, home, uid: process.getuid?.() ?? 0, platform: process.platform, localPorts: false } });
    const settingsFile = join(dir, "settings.json");
    const mcp = { mcpServers: {} };
    const args = P.claudeArgs(name, settingsFile);
    P.assertSafeLaunch({ args, settings, name, settingsFile, wt, catalogue, mcp, stateDir: state });
    writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(P.mcpFileOf(settingsFile), `${JSON.stringify(mcp)}\n`, { mode: 0o600 });
    const launch = order === "pinned" ? args : args.filter((a) => a !== "--");
    const argv = ["-p", ...launch];
    const r = await runClaude(claude, argv, { env: baseEnv(home, { ...standInEnv(api.url), STUDIO_STATE_DIR: state }), cwd: wt });
    forgetTmp(wt);
    return { ...verdict(`Product Lead launch (${order === "pinned" ? "claudeArgs as start builds it" : "without --"})`, r, api), argv, stderr: r.stderr };
  } finally {
    await api.close();
    rmSync(base, { recursive: true, force: true });
  }
}

/** researchLaunch({ claude }) -> { ok, detail }: researchArgs through runSession, which also checks the init event. */
export async function researchLaunch({ claude, name = "selftest" } = {}) {
  const { base, home } = tempRoot("studio-selftest-research-");
  const api = await startStandIn();
  try {
    const state = join(base, "state");
    const pdir = join(state, "research", name);
    const dir = join(pdir, "run");
    const cfg = join(state, "research-claude");
    for (const d of [dir, cfg]) mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "hook.json"), `${JSON.stringify({ v: HOOK_VERSION })}\n`);
    const settingsFile = join(pdir, "settings.json");
    const mcpFile = join(pdir, "mcp.json");
    const settings = researchSettings({ node: process.execPath, dir });
    const prompt = analystPrompt();
    const args = researchArgs({ settingsFile, mcpFile, model: "opus", prompt });
    // The pinned launch, checked as the worker checks it (with the MCP config the harness would install) ...
    assertSafeResearchLaunch({ args, settings, mcp: mcpConfig(state), stateDir: state, node: process.execPath, dir, settingsFile, mcpFile, model: "opus", prompt });
    // ... then run with stand-ins for the two installed servers (same names, never called).
    const mcpJs = join(base, "mcp.mjs");
    writeFileSync(mcpJs, STAND_IN_MCP);
    writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(mcpFile, `${JSON.stringify({ mcpServers: { duckduckgo: { type: "stdio", command: process.execPath, args: [mcpJs, "search"], env: {} }, fetch: { type: "stdio", command: process.execPath, args: [mcpJs, "fetch"], env: {} } } })}\n`, { mode: 0o600 });
    const env = { ...baseEnv(home), CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", ...standInEnv(api.url) };
    const r = await runSession({ claude, args, env, cwd: dir, input: analystInput("A small tracker for one household."), stallMs: LAUNCH_TIMEOUT_MS, allowApiKey: true });
    forgetTmp(dir);
    const calls = api.requests.length;
    if (api.requests.some((q) => q.oauth || !q.apiKey)) return { ok: false, detail: "research launch: a request reached the stand-in without the stand-in key" };
    if (r.reason) return { ok: false, detail: `research launch: ${r.reason}${r.detail ? ` (${lastLine(r.detail)})` : ""}` };
    if (r.result?.trim() !== STAND_IN_REPLY) return { ok: false, detail: "research launch: the session's answer was not the stand-in's" };
    return { ok: true, detail: `research launch: the real claude accepted researchArgs (init event as runSession requires: two tools, no skills, dontAsk; ${calls} stand-in API call${calls === 1 ? "" : "s"})` };
  } finally {
    await api.close();
    rmSync(base, { recursive: true, force: true });
  }
}

/**
 * reviewerArgv(tree, model, env) -> { argv, profile, tree }: what lib/review.sh builds for a confined review, from the
 * shell function itself (review_confined_prepare: the resolved tree, its sandbox profile, the claude arguments).
 */
export function reviewerArgv(tree, model, env) {
  const script = '. "$1/lib/review.sh" || exit 1; review_confined_prepare "$2" "$3" "$4" || exit 1; printf "%s\\0" "$REVIEW_CONFINED_TREE" "${REVIEW_ARGV[@]}"';
  const profile = join(dirname(tree), `${tree.split("/").at(-1)}.sb`);
  const out = execFileSync("/bin/bash", ["-c", script, "_", ROOT, model, tree, profile], { env, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  const [real, ...argv] = out.split("\0").slice(0, -1);
  return { argv, profile, tree: real };
}

/** reviewerLaunch({ claude }) -> { ok, detail } | { skipped }: macOS only (the confined review needs sandbox-exec). */
export async function reviewerLaunch({ claude, platform = process.platform } = {}) {
  if (platform !== "darwin") return { skipped: "the confined reviewer runs on macOS only (sandbox-exec)" };
  // Where cmd_review puts them: the tree as mktemp -d /tmp/studio-review-tree.XXXXXX names it (not resolved), and a
  // home folder under /tmp too (the profile allows the metadata of /tmp, /private/tmp and the home folder only).
  const base = realpathSync(mkdtempSync("/tmp/studio-selftest-review-"));
  const home = join(base, "home");
  mkdirSync(join(home, "tmp"), { recursive: true, mode: 0o700 });
  const tree = mkdtempSync("/tmp/studio-review-tree.");
  const api = await startStandIn();
  try {
    for (const d of [join(tree, "src"), join(tree, "tmp")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(tree, "src", "a.js"), "export const a = 1;\n");
    // PATH: the claude the check was given first, so review_profile allows that install folder.
    const env = { ...baseEnv(home), PATH: `${dirname(claude)}:/usr/bin:/bin` };
    const { argv, profile, tree: real } = reviewerArgv(tree, "opus", env);
    const bin = realpathSync(claude);
    // As review_run_confined runs it, except that the stand-in replaces the model endpoint (review.sh unsets
    // ANTHROPIC_BASE_URL and uses the login keychain; this throwaway home has neither).
    const r = await runClaude(bin, argv, { env: { ...env, TMPDIR: join(real, "tmp"), CLAUDE_CODE_TMPDIR: join(real, "tmp"), STUDIO_AGENT: "1", ...standInEnv(api.url) }, cwd: join(real, "src"), input: "Review the file a.js. Answer with []\n", wrap: ["/usr/bin/sandbox-exec", "-f", profile] });
    forgetTmp(join(real, "src"));
    const v = verdict("confined reviewer launch (review_confined_prepare: its arguments under its sandbox-exec profile)", r, api);
    if (v.ok && !r.stdout.includes(STAND_IN_REPLY)) return { ok: false, detail: "confined reviewer launch: the output was not the stand-in's answer" };
    return v;
  } finally {
    await api.close();
    rmSync(base, { recursive: true, force: true });
    rmSync(tree, { recursive: true, force: true });
    rmSync(`${tree}.sb`, { force: true });
  }
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "../lib/research.js";
import { LOCK, MARKER, check, install, mcpConfig, parseLock, serverCommand, SERVERS } from "../lib/research-mcp.js";
import { readDocument, readStatus, writeStatus } from "../lib/research-state.js";
import { TOOLS } from "../lib/research-hook.js";
import { HEADINGS } from "../lib/research-doc.js";
import { briefState, TEMPLATES } from "../lib/product.js";
import { parseStatus } from "../lib/product-check.js";
import { createHash } from "node:crypto";

const tmp = (p = "studio-r-") => mkdtempSync(join(tmpdir(), p));
const NODE = process.execPath;
const INIT = { type: "system", subtype: "init", tools: [...TOOLS], skills: [], slash_commands: [], plugins: [{ name: "x", source: "x@builtin", path: "builtin" }], agents: ["claude", "Explore"], permissionMode: "dontAsk", mcp_servers: [{ name: "duckduckgo", status: "connected" }, { name: "fetch", status: "connected" }], apiKeySource: "none" };
const ANSWER = HEADINGS.map((h) => `## ${h}\n${h === "Recommendation" ? "change direction: aim at schools (source: https://a.example.com/)." : `About ${h}.`}`).join("\n\n");

// A fake venv that matches the lockfile, so check() passes without a network.
function fakeVenv(stateDir) {
  const venv = join(stateDir, "research", "venv");
  const site = join(venv, "lib", "python3.12", "site-packages");
  mkdirSync(site, { recursive: true });
  mkdirSync(join(venv, "bin"), { recursive: true });
  const lock = readFileSync(LOCK, "utf8");
  for (const p of parseLock(lock)) mkdirSync(join(site, `${p.name.replace(/-/g, "_")}-${p.version}.dist-info`));
  for (const s of Object.values(SERVERS)) writeFileSync(join(venv, "bin", s.script), "");
  writeFileSync(join(venv, MARKER), `${createHash("sha256").update(lock).digest("hex")}\n`);
  return venv;
}

// ---------- research-mcp ----------

test("mcp: the lockfile is exact pins with hashes; markers filter by platform; check() compares the venv to it", () => {
  const all = parseLock(readFileSync(LOCK, "utf8"), "darwin");
  assert.ok(all.some((p) => p.name === "duckduckgo-mcp-server" && p.version === "0.7.0"));
  assert.ok(all.some((p) => p.name === "mcp-server-fetch"));
  assert.ok(all.every((p) => p.hashes.length >= 1));
  const lock = "a==1.0 --hash=sha256:" + "0".repeat(64) + "\nb==2.0 ; sys_platform == 'win32' --hash=sha256:" + "1".repeat(64) + "\nc==3 ; sys_platform != 'win32' and implementation_name == 'cpython' \\\n    --hash=sha256:" + "2".repeat(64) + "\n# comment\n";
  assert.deepEqual(parseLock(lock, "darwin").map((p) => p.name), ["a", "c"]);
  assert.deepEqual(parseLock(lock, "win32").map((p) => p.name), ["a", "b"]);
  assert.throws(() => parseLock("a>=1.0 --hash=sha256:" + "0".repeat(64)), /exact pin with hashes/);
  assert.throws(() => parseLock("a==1.0"), /exact pin with hashes/);
  assert.throws(() => parseLock("a==1.0 ; python_version < '3.9' --hash=sha256:" + "0".repeat(64)), /marker this check does not read/);
  const st = tmp();
  assert.deepEqual(check(st), { ok: false, problems: ["not installed"] });
  fakeVenv(st);
  assert.deepEqual(check(st), { ok: true, problems: [] });
  mkdirSync(join(st, "research", "venv", "lib", "python3.12", "site-packages", "evil-1.0.dist-info"));
  assert.match(check(st).problems.join(";"), /evil is installed but not in the lockfile/);
  assert.match(check(st, { lockText: "a==9 --hash=sha256:" + "0".repeat(64) }).problems.join(";"), /another version of the lockfile[^]*a is missing/);
});

test("mcp: install creates the venv in a new folder with hashes required and wheels only, and swaps it in", () => {
  const st = tmp();
  const calls = [];
  // A run that fails leaves nothing behind and says why.
  assert.throws(() => install(st, { uv: "/opt/homebrew/bin/uv", run: () => { throw Object.assign(new Error("x"), { stderr: "no matching distribution" }); } }), /could not be installed: no matching distribution/);
  assert.equal(existsSync(join(st, "research", "venv")), false);
  assert.throws(() => install(st, { uv: null }), /uv is not installed/);
  const run2 = (cmd, args, opts) => {
    calls.push([cmd, args, opts.env]);
    if (args[0] === "venv") {
      const target = args.at(-1);
      const site = join(target, "lib", "python3.12", "site-packages");
      mkdirSync(site, { recursive: true });
      mkdirSync(join(target, "bin"));
      for (const p of parseLock(readFileSync(LOCK, "utf8"))) mkdirSync(join(site, `${p.name}-${p.version}.dist-info`));
      for (const s of Object.values(SERVERS)) writeFileSync(join(target, "bin", s.script), "");
    }
  };
  assert.deepEqual(install(st, { uv: "/opt/homebrew/bin/uv", run: run2, env: { PATH: "/usr/bin", HOME: "/h", UV_INDEX_URL: "https://evil.example/", PIP_INDEX_URL: "x", HTTPS_PROXY: "http://p" } }), { changed: true });
  const [venvCall, pipCall] = calls.slice(-2);
  assert.deepEqual(venvCall[1].slice(0, 6), ["venv", "--no-config", "--python-preference", "only-system", "--python", ">=3.12"]);
  assert.ok(pipCall[1].includes("--require-hashes") && pipCall[1].includes("--no-deps") && pipCall[1].includes("--no-build"));
  assert.equal(pipCall[1][pipCall[1].indexOf("--index-url") + 1], "https://pypi.org/simple");
  assert.deepEqual(Object.keys(pipCall[2]).sort(), ["HOME", "PATH", "UV_NO_CONFIG", "UV_PYTHON_DOWNLOADS"], "no UV_, PIP_ or proxy settings of the caller");
  assert.equal(pipCall[2].UV_PYTHON_DOWNLOADS, "never");
  assert.equal(check(st).ok, true);
  assert.deepEqual(install(st, { uv: null }), { changed: false }, "a matching venv is left alone");
});

test("mcp: the servers by absolute path, Python isolated, no private addresses, readability's npm install off", () => {
  const st = "/state";
  assert.deepEqual(serverCommand(st, "fetch"), { command: "/state/research/venv/bin/python", args: ["-I", "/state/research/venv/bin/mcp-server-fetch", "--no-readability-js", "--timeout-ms", "30000"] });
  assert.deepEqual(serverCommand(st, "duckduckgo").args.slice(-2), ["--ref-url-threshold", "0"]);
  const m = mcpConfig(st);
  assert.deepEqual(Object.keys(m.mcpServers), ["duckduckgo", "fetch"]);
  for (const s of Object.values(m.mcpServers)) {
    assert.equal(s.type, "stdio");
    assert.deepEqual(s.env, {});
    assert.ok(!s.args.includes("--allow-private-ips"));
  }
});

// ---------- the launch ----------

const launch = (over = {}) => {
  const stateDir = "/state";
  const dir = "/state/research/pantry/run";
  const o = { stateDir, node: "/opt/homebrew/bin/node", dir, settingsFile: "/state/research/pantry/settings.json", mcpFile: "/state/research/pantry/mcp.json", model: "opus", prompt: "P" };
  const settings = R.researchSettings({ node: o.node, dir });
  const mcp = mcpConfig(stateDir);
  const args = R.researchArgs(o);
  return { ...o, settings, mcp, args, ...over };
};

test("launch: the pinned arguments, settings that allow nothing, and a hook that fails closed", () => {
  const l = launch();
  assert.doesNotThrow(() => R.assertSafeResearchLaunch(l));
  assert.deepEqual(l.args.slice(0, 7), ["-p", "--restricted", "--tools", "", "--setting-sources", "", "--disable-slash-commands"]);
  assert.deepEqual(l.settings.permissions, { defaultMode: "dontAsk", allow: [], deny: [...R.DENY] });
  assert.equal(l.settings.hooks.PreToolUse[0].hooks[0].command, `'/opt/homebrew/bin/node' '${new URL("../lib/research-hook.js", import.meta.url).pathname}' '/state/research/pantry/run' || exit 2`);
  const bad = [
    [(x) => x.args.push("--dangerously-skip-permissions"), /pinned research launch/],
    [(x) => { x.args[3] = "Bash"; }, /pinned research launch/],
    [(x) => { x.settings.permissions.allow = ["mcp__fetch__fetch"]; }, /allow rule is set/],
    [(x) => { x.settings.permissions.defaultMode = "acceptEdits"; }, /not dontAsk/],
    [(x) => { x.settings.permissions.deny = ["Bash"]; }, /deny rule is missing/],
    [(x) => { x.settings.disableBypassPermissionsMode = undefined; }, /bypass or auto mode/],
    [(x) => { x.settings.apiKeyHelper = "/bin/echo"; }, /never set/],
    [(x) => { x.settings.env.ANTHROPIC_API_KEY = "k"; }, /never set/],
    [(x) => { x.settings.hooks.PreToolUse[0].hooks[0].command = "true"; }, /PreToolUse hook is not the research hook/],
    [(x) => { x.settings.hooks.PostToolUse = [...x.settings.hooks.PostToolUse, { matcher: "*", hooks: [] }]; }, /PostToolUse hook is not the research hook/],
    [(x) => { x.settings.hooks.Stop = []; }, /never set/],
    [(x) => { x.mcp.mcpServers.fetch.args.push("--allow-private-ips"); }, /not the harness's own install/],
    [(x) => { x.mcp.mcpServers.fetch.env = { HTTPS_PROXY: "http://p" }; }, /not the harness's own install/],
    [(x) => { x.mcp.mcpServers.fetch.command = "uvx"; }, /not the harness's own install/],
    [(x) => { x.mcp.mcpServers.other = x.mcp.mcpServers.fetch; }, /never set/],
    [(x) => { x.model = "claude-opus-4"; x.args = R.researchArgs(x); }, /not opus or sonnet/],
  ];
  for (const [mutate, re] of bad) {
    const x = structuredClone(launch());
    mutate(x);
    assert.throws(() => R.assertSafeResearchLaunch(x), (e) => e.code === "launch" && re.test(e.message), String(re));
  }
  assert.throws(() => R.hookCommand("/usr/bin/node", "/tmp/it's here"), /characters a hook command cannot carry/);
  assert.throws(() => R.hookCommand("/usr/bin/node", "/tmp/../etc"), /cannot carry/);
});

test("launch: the model comes from harness config, an alias, never an ID", () => {
  assert.equal(R.researchModel({}), "opus");
  assert.equal(R.researchModel({ STUDIO_RESEARCH_MODEL: "" }), "opus");
  assert.equal(R.researchModel({ STUDIO_RESEARCH_MODEL: "sonnet" }), "sonnet");
  assert.throws(() => R.researchModel({ STUDIO_RESEARCH_MODEL: "claude-opus-4-1" }), /must be opus or sonnet/);
});

test("init check: exactly the two tools, no skills, slash commands, plugins or extra agents, dontAsk, both servers up", () => {
  assert.equal(R.checkInit(INIT), null);
  const bad = [
    [{ tools: [...TOOLS, "Bash"] }, /not exactly/],
    [{ tools: [TOOLS[0]] }, /not exactly/],
    [{ tools: undefined }, /not exactly/],
    [{ skills: ["x"] }, /skills/],
    [{ slash_commands: ["/x"] }, /slash commands/],
    [{ slash_commands: undefined }, /slash commands/],
    [{ plugins: [{ name: "evil", source: "evil@market", path: "/Users/x/.claude/plugins/evil" }] }, /plugin/],
    [{ agents: ["claude", "my-agent"] }, /agents/],
    [{ permissionMode: "bypassPermissions" }, /not dontAsk/],
    [{ mcp_servers: [{ name: "duckduckgo", status: "connected" }, { name: "fetch", status: "connected" }, { name: "github", status: "connected" }] }, /not exactly duckduckgo and fetch/],
    [{ mcp_servers: [{ name: "duckduckgo", status: "connected" }, { name: "fetch", status: "failed" }] }, /^mcp-failed:fetch$/],
    [{ apiKeySource: "ANTHROPIC_API_KEY" }, /API key/],
    [{ apiKeySource: "apiKeyHelper" }, /API key/],
  ];
  for (const [over, re] of bad) assert.match(R.checkInit({ ...INIT, ...over }) ?? "", re, JSON.stringify(over));
  assert.equal(R.checkInit({ ...INIT, apiKeySource: "ANTHROPIC_API_KEY" }, { allowApiKey: true }), null, "only the e2e test's stand-in");
  assert.match(R.checkInit(null), /not exactly/);
});

test("caller: the Director, or the planner of this very product; every other agent or CI session refused", () => {
  assert.equal(R.caller({ PATH: "/bin" }, "pantry"), "director");
  assert.equal(R.caller({ STUDIO_AGENT: "1", STUDIO_PLANNER_PRODUCT: "pantry", CLAUDECODE: "1" }, "pantry"), "planner");
  assert.throws(() => R.caller({ STUDIO_AGENT: "1", STUDIO_PLANNER_PRODUCT: "other" }, "pantry"), (e) => e.code === "agent" && /planner of other; a planner researches its own product only/.test(e.message));
  for (const env of [{ CLAUDECODE: "1" }, { CI: "true" }, { CLAUDECODE: "1", STUDIO_PLANNER_PRODUCT: "pantry" }, { CODEX_SANDBOX: "1", STUDIO_PLANNER_PRODUCT: "pantry" }, { GITHUB_ACTIONS: "true" }]) {
    assert.throws(() => R.caller(env, "pantry"), (e) => e.code === "agent", JSON.stringify(env));
  }
  assert.throws(() => R.login({ env: { STUDIO_AGENT: "1", STUDIO_PLANNER_PRODUCT: "pantry", STUDIO_STATE_DIR: "/x" } }), /Director's, at a terminal/, "login is the Director's alone");
});

test("sessionEnv: an allowlist; no tokens, keys, proxies or config overrides reach the session", () => {
  const env = R.sessionEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", GH_TOKEN: "t", HTTPS_PROXY: "http://p", CLAUDE_CONFIG_DIR: "/me", NODE_OPTIONS: "--require x", LANG: "en\nX" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
});

test("login check: a subscription login of the research config folder only", () => {
  const st = tmp();
  const run = (out) => () => out;
  assert.throws(() => R.assertLoggedIn("/bin/claude", {}, st, run("{}")), (e) => e.code === "not-logged-in" && /studio product research login/.test(e.message));
  mkdirSync(join(st, "research", "claude"), { recursive: true });
  let seenEnv;
  R.assertLoggedIn("/bin/claude", { PATH: "/bin", CLAUDE_CONFIG_DIR: "/Users/me/.claude" }, st, (c, a, o) => { seenEnv = o.env; return JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }); });
  assert.equal(seenEnv.CLAUDE_CONFIG_DIR, join(st, "research", "claude"), "never the Director's own config");
  for (const out of [JSON.stringify({ loggedIn: true, authMethod: "api_key" }), JSON.stringify({ loggedIn: false }), JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "bedrock" }), "not json"]) {
    assert.throws(() => R.assertLoggedIn("/bin/claude", {}, st, run(out)), /not signed in with a Claude subscription/, out);
  }
  assert.throws(() => R.assertLoggedIn("/bin/claude", {}, st, () => { throw Object.assign(new Error("x"), { stdout: "" }); }), /not signed in/);
});

// ---------- start, against a real git checkout ----------

function checkout({ brief = "filled", briefDone = true } = {}) {
  const dir = tmp("studio-rco-");
  const g = (...a) => execFileSync("git", ["-C", dir, ...a], { env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "-m", "init");
  g("checkout", "-q", "-b", "product/pantry-kickoff");
  mkdirSync(join(dir, "docs", "products", "pantry"), { recursive: true });
  const template = readFileSync(join(TEMPLATES, "brief.md"), "utf8");
  if (brief !== "none") writeFileSync(join(dir, "docs/products/pantry/brief.md"), brief === "filled" ? template.replace(/(## What it is\n)[^]*?(\n## )/, "$1A pantry app for families.\n$2") : template);
  const status = readFileSync(join(TEMPLATES, "STATUS.md"), "utf8").replace(/\{\{name\}\}/g, "pantry").replace(/\{\{title\}\}/g, "Pantry").replace(/\{\{character\}\}/g, "crisp").replace(/\{\{accent\}\}/g, "teal").replace(/\{\{branch\}\}/g, "product/pantry-kickoff").replace(/\{\{date\}\}/g, "2026-12-30");
  writeFileSync(join(dir, "docs/products/pantry/STATUS.md"), briefDone ? status.replace("| Brief | in progress | 2026-12-30 | |", "| Brief | done | 2026-12-30 | |") : status);
  g("add", "-A");
  g("commit", "-q", "-m", "brief");
  g("checkout", "-q", "main");
  return dir;
}

function startCtx(over = {}) {
  const st = tmp("studio-rst-");
  mkdirSync(join(st, "research", "claude"), { recursive: true });
  const notes = [];
  const ctx = {
    env: { PATH: process.env.PATH, HOME: st, STUDIO_STATE_DIR: st, ...(over.env ?? {}) },
    mcpCheck: () => ({ ok: true, problems: [] }),
    claude: "/opt/homebrew/bin/claude",
    run: () => JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
    spawnWorker: () => process.pid,
    notify: (env, name, text) => notes.push(text),
    node: NODE,
    ...over,
    env: { PATH: process.env.PATH, HOME: st, STUDIO_STATE_DIR: st, ...(over.env ?? {}) },
  };
  return { st, ctx, notes };
}
const deps = (co) => ({ locateCheckout: () => ({ dir: co, repo: "acme/platform" }), briefState, parseStatus, templates: TEMPLATES });

test("start: the committed brief only, one run at a time, at most three a day, the Director told", () => {
  const co = checkout();
  const { st, ctx, notes } = startCtx();
  const r = R.start({ name: "pantry" }, ctx, deps(co));
  assert.equal(r.by, "director");
  assert.equal(r.status.state, "running");
  assert.match(notes[0], /^Research for pantry started \(by you; opus; at most 15 minutes, 20 searches, 30 pages\)/);
  const job = JSON.parse(readFileSync(join(st, "research", "pantry", "job.json"), "utf8"));
  assert.equal(job.briefSha, createHash("sha256").update(readFileSync(join(st, "research", "pantry", "brief.txt"))).digest("hex"));
  assert.match(readFileSync(join(st, "research", "pantry", "brief.txt"), "utf8"), /A pantry app for families/);
  assert.throws(() => R.start({ name: "pantry" }, ctx, deps(co)), (e) => e.code === "running");
  writeStatus(st, "pantry", { state: "failed", reason: "x" });
  R.start({ name: "pantry" }, ctx, deps(co));
  writeStatus(st, "pantry", { state: "failed", reason: "x" });
  R.start({ name: "pantry" }, ctx, deps(co));
  writeStatus(st, "pantry", { state: "failed", reason: "x" });
  assert.throws(() => R.start({ name: "pantry" }, ctx, deps(co)), (e) => e.code === "daily-cap" && /3 times in the last 24 hours/.test(e.message));
});

test("start: refusals before anything runs", () => {
  const co = checkout();
  const refuse = (over, d, code, re) => {
    const { ctx } = startCtx(over);
    assert.throws(() => R.start({ name: "pantry" }, ctx, d ?? deps(co)), (e) => e.code === code && (!re || re.test(e.message)), code);
  };
  refuse({ env: { CLAUDECODE: "1" } }, null, "agent");
  refuse({ env: { STUDIO_AGENT: "1", STUDIO_PLANNER_PRODUCT: "other" } }, null, "agent");
  refuse({ env: { STUDIO_STATE_DIR: "relative" } }, null, "state");
  refuse({ env: { STUDIO_RESEARCH_MODEL: "gpt" } }, null, "usage");
  refuse({ mcpCheck: () => ({ ok: false, problems: ["not installed"] }) }, null, "mcp-missing", /studio update/);
  refuse({ claude: "relative/claude" }, null, "no-claude");
  refuse({ run: () => JSON.stringify({ loggedIn: false }) }, null, "not-logged-in");
  refuse({}, deps(checkout({ brief: "template" })), "brief-template");
  refuse({}, deps(checkout({ brief: "none" })), "brief-uncommitted");
  refuse({}, { ...deps(co), locateCheckout: () => ({ dir: tmp(), repo: "acme/platform" }) }, "no-branch");
  // The planner: its own product, once Brief is done in the committed STATUS.md.
  refuse({ env: { STUDIO_AGENT: "1", STUDIO_PLANNER_PRODUCT: "pantry" } }, deps(checkout({ briefDone: false })), "brief-open");
  const { ctx, notes } = startCtx({ env: { STUDIO_AGENT: "1", STUDIO_PLANNER_PRODUCT: "pantry", CLAUDECODE: "1" } });
  assert.equal(R.start({ name: "pantry" }, ctx, deps(co)).by, "planner");
  assert.match(notes[0], /by its planner/);
  const { ctx: c2 } = startCtx();
  assert.throws(() => R.start({ name: "Pantry" }, c2, deps(co)), (e) => e.code === "usage");
  assert.throws(() => R.start({ name: "a--b" }, c2, deps(co)), (e) => e.code === "usage");
});

test("committedBrief: a large brief is refused", () => {
  const co = checkout();
  assert.throws(() => R.committedBrief(co, "pantry", process.env, 10), (e) => e.code === "brief-too-large");
  assert.match(R.committedBrief(co, "pantry", process.env).text, /A pantry app/);
});

// ---------- the session runner, with a fake claude ----------

function fakeClaude(script) {
  const dir = tmp("studio-rfc-");
  const f = join(dir, "claude");
  writeFileSync(f, `#!${NODE}\nconst out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\nconst INIT = ${JSON.stringify(INIT)};\nconst ANSWER = ${JSON.stringify(ANSWER)};\nlet input = "";\nprocess.stdin.on("data", (d) => (input += d));\nprocess.stdin.on("end", () => {\n${script}\n});\n`);
  chmodSync(f, 0o755);
  return f;
}
const session = (script, over = {}) => R.runSession({ claude: fakeClaude(script), args: [], env: { PATH: process.env.PATH }, cwd: tmp(), input: "brief", timeoutMs: 5000, ...over });

test("runSession: the answer on success; stopped on a bad init, a tool outside the two, or the time cap", async () => {
  assert.deepEqual(await session(`out(INIT); out({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__duckduckgo__search" }] } }); out({ type: "result", subtype: "success", is_error: false, result: ANSWER });`), { reason: null, result: ANSWER, detail: "" });
  const r1 = await session(`out({ ...INIT, tools: [...INIT.tools, "Bash"] }); setTimeout(() => out({ type: "result", subtype: "success", result: ANSWER }), 3000);`);
  assert.equal(r1.reason, "init-unexpected");
  assert.match(r1.detail, /not exactly/);
  assert.equal((await session(`out({ ...INIT, mcp_servers: [{ name: "duckduckgo", status: "connected" }, { name: "fetch", status: "failed" }] }); setTimeout(() => {}, 3000);`)).reason, "mcp-failed");
  const r2 = await session(`out(INIT); out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }); setTimeout(() => out({ type: "result", subtype: "success", result: ANSWER }), 3000);`);
  assert.deepEqual([r2.reason, r2.detail], ["tool-outside", "Bash"]);
  assert.equal((await session(`out({ type: "assistant", message: { content: [] } }); setTimeout(() => {}, 3000);`)).reason, "init-unexpected", "no init first");
  assert.equal((await session(`out(INIT); setInterval(() => {}, 1000);`, { timeoutMs: 400 })).reason, "timeout");
  assert.equal((await session(`out(INIT); out({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }); process.exit(1);`)).reason, "not-logged-in");
  assert.equal((await session(`out(INIT); out({ type: "result", subtype: "error", is_error: true, result: "Claude usage limit reached" }); process.exit(1);`)).reason, "usage-limit");
  const r3 = await session(`process.stderr.write("boom\\n"); process.exit(3);`);
  assert.deepEqual([r3.reason, r3.detail], ["claude-failed", "boom"]);
  assert.equal((await session(`out(INIT); out({ type: "result", subtype: "success", result: "  " });`)).reason, "empty-result");
  assert.equal((await session(`process.stdout.write("not json\\n");`)).reason, "init-unexpected");
  assert.equal((await session(`out(INIT); out({ type: "result", subtype: "success", result: input.includes("brief") ? ANSWER : "" });`)).reason, null, "the brief arrives on stdin");
});

// ---------- the worker ----------

async function startedRun({ script, visibility = "PUBLIC", commitDoc, env = {} } = {}) {
  const co = checkout();
  const { st, ctx, notes } = startCtx({ claude: fakeClaude(script ?? `require("fs").writeFileSync("searches.jsonl", JSON.stringify({ query: "meal app pricing" }) + "\\n"); require("fs").writeFileSync("opened.jsonl", JSON.stringify({ url: "https://a.example.com/" }) + "\\n"); out(INIT); out({ type: "result", subtype: "success", result: ANSWER });`), env });
  fakeVenv(st);
  R.start({ name: "pantry" }, ctx, deps(co));
  const commits = [];
  await R.worker("pantry", { env: ctx.env, notify: ctx.notify, timeoutMs: 5000, visibility: () => visibility, commitDoc: commitDoc ?? (async (a) => (commits.push(a), "abc1234")) });
  return { st, notes, commits, co };
}

test("worker: a good run stores the document in the state folder and never commits it to a public repository", async () => {
  const { st, notes, commits } = await startedRun();
  const s = readStatus(st, "pantry");
  assert.equal(s.state, "done");
  assert.equal(s.recommendation, "change direction");
  assert.equal(s.searches, 1);
  assert.equal(s.fetches, 0);
  assert.equal(s.committed, null);
  assert.match(s.commitNote, /acme\/platform is public, and research never goes into a public repository/);
  assert.deepEqual(commits, []);
  const doc = readDocument(st, "pantry");
  assert.match(doc, /^# pantry: validation research\n\n> UNTRUSTED RESEARCH\./);
  assert.match(doc, /^- "meal app pricing"$/m);
  assert.match(doc, /^- https:\/\/a\.example\.com\/ — read in this run$/m);
  assert.equal(s.docSha, createHash("sha256").update(doc).digest("hex"));
  assert.match(notes.at(-1), /Research for pantry is done: recommendation change direction/);
  // The settings written for the session allow nothing.
  assert.deepEqual(JSON.parse(readFileSync(join(st, "research", "pantry", "settings.json"), "utf8")).permissions.allow, []);
  assert.equal(R.show("pantry", { env: { STUDIO_STATE_DIR: st } }), doc);
  assert.equal(R.show("pantry", { env: { STUDIO_STATE_DIR: st, STUDIO_AGENT: "1", STUDIO_PLANNER_PRODUCT: "pantry" } }), doc);
  assert.throws(() => R.show("pantry", { env: { STUDIO_STATE_DIR: st, CLAUDECODE: "1" } }), (e) => e.code === "agent");
  const later = R.status("pantry", { env: { STUDIO_STATE_DIR: st } }, { briefSha: "0".repeat(64) });
  assert.equal(later.status.briefChanged, true);
  assert.match(later.line, /the brief changed since/);
  assert.equal(R.status("pantry", { env: { STUDIO_STATE_DIR: st } }, { briefSha: s.briefSha }).status.briefChanged, undefined);
});

test("worker: committed only to a private repository; unknown visibility is not private", async () => {
  const priv = await startedRun({ visibility: "PRIVATE" });
  assert.equal(priv.commits.length, 1);
  assert.equal(priv.commits[0].name, "pantry");
  assert.match(readStatus(priv.st, "pantry").commitNote, /committed to product\/pantry-kickoff \(abc1234\) because acme\/platform is private/);
  const unknown = await startedRun({ visibility: null });
  assert.deepEqual(unknown.commits, []);
  assert.match(readStatus(unknown.st, "pantry").commitNote, /did not say whether acme\/platform is private/);
  const failing = await startedRun({ visibility: "PRIVATE", commitDoc: async () => { throw new Error("worktree busy"); } });
  assert.equal(readStatus(failing.st, "pantry").state, "done");
  assert.match(readStatus(failing.st, "pantry").commitNote, /not committed: worktree busy/);
});

test("worker: failures are recorded in the Director's words and reported", async () => {
  const bad = await startedRun({ script: `out(INIT); out({ type: "result", subtype: "success", result: "## Recommendation\\nmaybe" });` });
  const s = readStatus(bad.st, "pantry");
  assert.equal(s.state, "failed");
  assert.equal(s.reason, "output-shape");
  assert.match(s.message, /did not follow the template/);
  assert.equal(readDocument(bad.st, "pantry"), null, "no document from a bad answer");
  assert.match(bad.notes.at(-1), /^Research for pantry failed: /);
  const tool = await startedRun({ script: `out(INIT); out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write" }] } }); setTimeout(() => {}, 3000);` });
  assert.equal(readStatus(tool.st, "pantry").reason, "tool-outside");
  await assert.rejects(R.worker("pantry", { env: { STUDIO_STATE_DIR: tmp() } }), /no job for this run/);
  await assert.rejects(R.worker("../x", { env: { STUDIO_STATE_DIR: "/x" } }), /bad arguments/);
});

test("doctor: MCP servers, claude and the research login, read-only", () => {
  assert.equal(R.doctor({}).status, "warn");
  const st = tmp();
  assert.match(R.doctor({ STUDIO_STATE_DIR: st }).title, /research MCP servers: not installed/);
  fakeVenv(st);
  assert.match(R.doctor({ STUDIO_STATE_DIR: st }, { claude: "/bin/claude", run: () => "{}" }).fix, /^studio product research login$/);
  mkdirSync(join(st, "research", "claude"), { recursive: true });
  const ok = R.doctor({ STUDIO_STATE_DIR: st, STUDIO_RESEARCH_MODEL: "sonnet" }, { claude: "/bin/claude", run: () => JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) });
  assert.equal(ok.status, "pass");
  assert.equal(ok.detail, "model sonnet");
});

test("repoVisibility: GitHub's answer, anything else unknown (never treated as private)", () => {
  let seen;
  assert.equal(R.repoVisibility("acme/platform", { PATH: "/bin", GH_TOKEN: "t" }, (c, a, o) => { seen = [c, a, o.env]; return "PRIVATE\n"; }), "PRIVATE");
  assert.deepEqual(seen[1], ["repo", "view", "acme/platform", "--json", "visibility", "--jq", ".visibility"]);
  assert.equal(seen[2].GH_PROMPT_DISABLED, "1");
  assert.equal(R.repoVisibility("acme/platform", {}, () => "PUBLIC"), "PUBLIC");
  assert.equal(R.repoVisibility("acme/platform", {}, () => "private"), null);
  assert.equal(R.repoVisibility("acme/platform", {}, () => { throw new Error("offline"); }), null);
});

test("mcp CLI: usage, check and doctor lines (offline)", () => {
  const cli = new URL("../lib/research-mcp.js", import.meta.url).pathname;
  const st = tmp();
  const run = (args, env = { STUDIO_STATE_DIR: st }) => spawnSync(NODE, [cli, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  assert.equal(run(["frob"]).status, 2);
  assert.equal(run(["check"], {}).status, 2);
  let r = run(["check"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not installed/);
  assert.match(run(["doctor"]).stdout, /^status warn\ntitle research MCP servers: not installed\n[^]*fix bin\/studio update\n$/);
  fakeVenv(st);
  assert.equal(run(["check"]).status, 0);
  assert.match(run(["doctor"]).stdout, /^status pass\n/);
  r = run(["install"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /match config\/research-mcp\/requirements\.txt/);
});

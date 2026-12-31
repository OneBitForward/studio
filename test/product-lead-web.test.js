// The Product Lead's web tools (lib/product-lead-web.js, lib/product-lead-web-hook.js, the lead parts of
// lib/web-policy.js): the launch has only the harness's locked servers, the Director's MCP servers never load, the
// query and address policy, the documentation allowlist, caps, the log, and failing closed. No network: the hook
// is called in-process or as a child process with a planted event; nothing is fetched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as W from "../lib/product-lead-web.js";
import * as H from "../lib/product-lead-web-hook.js";
import * as P from "../lib/product-lead.js";
import { docsUrlProblem, leadFetchProblem, localHostProblem, normaliseUrl, validDocsHost } from "../lib/web-policy.js";
import { serverCommand } from "../lib/research-mcp.js";
import { hasTmux, sandbox, TMUX } from "./product-lead-fixtures.js";
import { main } from "../lib/product.js";

const ROOT = resolve(import.meta.dirname, "..");
const HOSTS = new Set(W.loadWebConfig().hosts);
const SPEC = "The pantry tracker shows each family member which groceries expire this week so nothing is wasted.";

// ---------- the policy (pure) ----------

test("documentation allowlist: exact https hosts only; subdomain, suffix, user name, port, trailing dot and IDN tricks never match", () => {
  const ok = ["https://developer.mozilla.org/en-US/docs/Web/API/fetch", "https://DEVELOPER.mozilla.org/en-US/", "https://developer.mozilla.org:443/x", "https://nodejs.org/api/fs.html#fs_promises", "https://react.dev/", "https://nodejs.org/api/", "https://nodejs.org/a.b/c..d"];
  for (const u of ok) assert.equal(docsUrlProblem(u, HOSTS), null, u);
  const bad = {
    "http://developer.mozilla.org/en-US/": /documentation host/,
    "https://evil.developer.mozilla.org/": /documentation host/,
    "https://developer.mozilla.org.evil.example/": /documentation host/,
    "https://notdeveloper.mozilla.org/": /documentation host/,
    "https://mozilla.org/": /documentation host/,
    "https://developer.mozilla.org./en-US/": /documentation host/,
    "https://developer.mozílla.org/": /documentation host/,
    "https://xn--developer-mozilla-org.example/": /documentation host/,
    "https://developer.mozilla.org@evil.example/": /can be read/,
    "https://evil.example@developer.mozilla.org/": /can be read/,
    "https://developer.mozilla.org:8443/": /can be read/,
    "https://developer.mozilla.org/en-US/search?q=brief+text": /query string/,
    "https://developer.mozilla.org/x?": /query string/,
    [`https://nodejs.org/${"a".repeat(250)}`]: /plain path/,
    "https://nodejs.org/a'b": /plain path/,
    "ftp://nodejs.org/": /can be read/,
    "https://nodejs.org//api/fs.html": /plain path/,
    "https://nodejs.org/api//fs.html": /plain path/,
    "https://nodejs.org/a/../api/fs.html": /plain path/,
    "https://nodejs.org/a/./api": /plain path/,
    "https://nodejs.org/api/..": /plain path/,
    "https://nodejs.org/a%2Fb": /plain path/,
    "https://nodejs.org/a%2fb": /plain path/,
    "https://nodejs.org/a%5cb": /plain path/,
    "https://nodejs.org/%2E%2E/etc": /plain path/,
    "https://nodejs.org/a%2eb": /plain path/,
    "https://nodejs.org/a\\b": /plain path/,
    "https://nodejs.org\\api": /plain path/,
    "https://nodejs.org/a/%2e%2e/api/": /plain path/,
    "https://nodejs.org/a/%2E%2E/api/": /plain path/,
    "https://nodejs.org/a/%252Fb": /plain path/,
    "https://nodejs.org/a/%255cb": /plain path/,
    "https://nodejs.org/a/%252e%252e/api": /plain path/,
    "https://nodejs.org/a/%25252fb": /plain path/,
  };
  // As leadFetchProblem sees them: the address as written reaches the path checks, not its normalised form.
  for (const u of ["https://nodejs.org/a/%2e%2e/api/", "https://nodejs.org/a/../api/", "https://nodejs.org/a\\..\\api/", "https://nodejs.org/api\\fs.html", "https://nodejs.org//api/", "https://nodejs.org/a/%252e%252e/api", "https://nodejs.org/a/%252Fb", "https://NODEJS.org/a/%2E%2E/api/"]) {
    assert.match(leadFetchProblem(u, new Set(), HOSTS) ?? "allowed", /documentation host of the harness allowlist/, u);
  }
  assert.equal(leadFetchProblem("https://nodejs.org/api/fs.html", new Set(), HOSTS), null);
  assert.equal(leadFetchProblem("https://NodeJS.org/api/fs.html", new Set(), HOSTS), null, "host matching uses the normalised form");
  assert.equal(leadFetchProblem("https://nodejs.org/api/%25", new Set(), HOSTS), null, "a plain %25 is no encoded separator");
  for (const [u, why] of Object.entries(bad)) assert.match(String(docsUrlProblem(u, HOSTS)), why, u);
  // A full-width dot is the same host to the URL parser, and the normalised form is what gets fetched.
  assert.equal(normaliseUrl("https://react\u3002dev/learn"), "https://react.dev/learn");
  for (const h of ["developer.mozilla.org", "xn--mnchen-3ya.de", "a.b.example.org"]) assert.equal(validDocsHost(h), true, h);
  for (const h of ["*.mozilla.org", "mozilla.org.", "Developer.mozilla.org", "developer.mozilla.org:443", "a.b/c", "münchen.de", "127.0.0.1", "localhost", "intranet", "x.local", "-a.example.org", "a..b.org", "", 7, null]) assert.equal(validDocsHost(h), false, String(h));
});

test("local addresses: IP literals in every spelling, single labels and local-only names are refused before any lookup", () => {
  for (const u of ["http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://10.0.0.1/", "http://192.168.1.1/admin", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://[::ffff:7f00:1]/", "http://8.8.8.8/", "http://intranet/", "https://printer.local/", "https://x.internal/", "https://router.home.arpa/", "https://localhost./", "https://a.localhost/"]) {
    assert.match(String(localHostProblem(normaliseUrl(u))), /local or private/, u);
  }
  for (const u of ["https://example.com/", "https://docs.example.org./x"]) assert.equal(localHostProblem(normaliseUrl(u)), null, u);
  // Seen in a search result is not enough for a local address.
  const seen = new Set([normaliseUrl("http://192.168.1.1/admin"), "https://shop.example.org/pricing"]);
  assert.match(leadFetchProblem("http://192.168.1.1/admin", seen, HOSTS), /local or private/);
  assert.equal(leadFetchProblem("https://shop.example.org/pricing#plans", seen, HOSTS), null);
  assert.equal(leadFetchProblem("https://nodejs.org/api/", new Set(), HOSTS), null);
  assert.match(leadFetchProblem("https://shop.example.org/pricing?ref=1", seen, HOSTS), /tell the Director which page you need/);
});

test("config: the shipped file passes; wildcards, unknown keys, caps out of bounds and duplicates refuse the whole file", () => {
  const cfg = JSON.parse(readFileSync(W.CONFIG, "utf8"));
  assert.deepEqual(W.parseWebConfig(cfg).hosts, ["developer.mozilla.org", "nodejs.org", "docs.npmjs.com", "www.typescriptlang.org", "react.dev", "nextjs.org", "turborepo.com"]);
  assert.ok(!cfg.hosts.some((h) => h.host === "github.com"), "github.com is not a documentation host (third-party content under any path)");
  const bad = (f, why) => {
    const c = structuredClone(cfg);
    f(c);
    assert.throws(() => W.parseWebConfig(c), W.WebConfigError, why);
  };
  bad((c) => c.hosts.push({ host: "*.example.org", reason: "wild" }), "wildcard");
  bad((c) => c.hosts.push({ host: "github.com/OneBitForward", reason: "path" }), "path");
  bad((c) => c.hosts.push({ host: "nodejs.org", reason: "again" }), "duplicate");
  bad((c) => c.hosts.push({ host: "example.org" }), "no reason");
  bad((c) => c.hosts.push({ host: "example.org", reason: "ok", paths: ["/"] }), "unknown entry key");
  bad((c) => (c.extra = 1), "unknown key");
  bad((c) => (c.caps.searchesPerSession = 0), "zero");
  bad((c) => (c.caps.fetchesPerDay = 10_000), "over the bound");
  bad((c) => (c.caps.searchesPerDay = 5), "a day below a session");
  bad((c) => delete c.caps.pageChars, "missing cap");
  bad((c) => (c.caps.unlimited = true), "unknown cap");
  assert.throws(() => W.loadWebConfig(join(tmpdir(), "no-such-web-config.json")), /missing or not valid JSON/);
});

// ---------- the launch ----------

const WT = "/work/co/.claude/worktrees/product-pantry";
const ST = "/state";
const DIR = `${ST}/product-lead/pantry`;
const SETTINGS = `${DIR}/settings.json`;
const SB = { git: { common: "/work/co/.git", admin: "/work/co/.git/worktrees/product-pantry", ref: "refs/heads/product/pantry-kickoff" }, home: "/home/dir", uid: 501, platform: "darwin", localPorts: false, entries: [] };
const settings = (web = true) => P.productLeadSettings({ wt: WT, stateDir: ST, dir: DIR, name: "pantry", node: "/usr/bin/node", catalogue: P.loadCatalogue(), harnessDeny: [], sandbox: SB, web });
const installed = () => W.leadMcpConfig(ST, { check: () => ({ ok: true, problems: [] }) }).config;

test("launch: the MCP config names only the harness's two locked servers, or none; anything else refuses", () => {
  const mcp = installed();
  assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["studio-fetch", "studio-search"]);
  assert.deepEqual(mcp.mcpServers["studio-search"], { type: "stdio", ...serverCommand(ST, "duckduckgo"), env: {} });
  assert.deepEqual(mcp.mcpServers["studio-fetch"], { type: "stdio", ...serverCommand(ST, "fetch"), env: {} });
  assert.ok(!mcp.mcpServers["studio-fetch"].args.includes("--allow-private-ips"));
  const none = W.leadMcpConfig(ST, { check: () => ({ ok: false, problems: ["not installed"] }) });
  assert.deepEqual(none, { config: { mcpServers: {} }, installed: false, problem: "not installed" });
  assert.equal(W.mcpConfigProblem(mcp, ST), null);
  assert.equal(W.mcpConfigProblem({ mcpServers: {} }, ST), null);
  const bad = (f, why) => {
    const c = structuredClone(mcp);
    f(c);
    assert.match(String(W.mcpConfigProblem(c, ST)), /./, why);
  };
  bad((c) => (c.mcpServers.duckduckgo = c.mcpServers["studio-search"]), "the Director's server name");
  bad((c) => delete c.mcpServers["studio-fetch"], "one of two");
  bad((c) => (c.mcpServers["studio-fetch"].command = "/usr/bin/uvx"), "another program");
  bad((c) => c.mcpServers["studio-fetch"].args.push("--allow-private-ips"), "private addresses");
  bad((c) => (c.mcpServers["studio-fetch"].env = { HTTPS_PROXY: "http://x" }), "an environment");
  bad((c) => (c.mcpServers["studio-fetch"].url = "https://x.example/"), "a remote server");
  bad((c) => (c.extra = {}), "another key");
  assert.match(String(W.mcpConfigProblem([], ST)), /mcpServers/);
});

test("launch: settings add the web hook and deny rules; no rule allows an MCP tool; assertSafeLaunch refuses any weakening", () => {
  const s = settings();
  assert.deepEqual(s.hooks.PreToolUse.map((g) => g.matcher), ["*", "mcp__.*"]);
  assert.deepEqual(s.hooks.PostToolUse.map((g) => g.matcher), ["*", `${W.SEARCH_TOOL}|${W.FETCH_TOOL}`]);
  assert.match(s.hooks.PreToolUse[1].hooks[0].command, /^'\/usr\/bin\/node' '.*\/lib\/product-lead-web-hook\.js' '\/state\/product-lead\/pantry\/web' \|\| exit 2$/);
  for (const d of ["WebSearch", "WebFetch", "mcp__studio-search__fetch_content", "mcp__studio-search__expand_link"]) assert.ok(s.permissions.deny.includes(d), d);
  assert.ok(!s.permissions.allow.some((r) => r.startsWith("mcp__")), "the hook alone allows the web tools");
  // A call the web hook did not answer goes to the permission flow: the PermissionRequest hook denies it there.
  assert.deepEqual(s.hooks.PermissionRequest, [{ matcher: "mcp__.*", hooks: [{ type: "command", command: W.PERMISSION_DENY_COMMAND, timeout: W.PERMISSION_TIMEOUT_S }] }]);
  const printed = spawnSync("/bin/sh", ["-c", W.PERMISSION_DENY_COMMAND], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(printed.stdout).hookSpecificOutput.decision, { behavior: "deny", message: W.PERMISSION_DENY_MESSAGE });
  assert.equal(s.disableClaudeAiConnectors, true);
  // The policy file and the hook are in the studio checkout, the session's records in the state folder: the
  // Product Lead's Edit rules deny both, and the sandbox writes only the worktree.
  for (const d of [`Edit(/${ROOT}/**)`, `Edit(/${ST}/**)`, `Read(/${ST}/**)`]) assert.ok(s.permissions.deny.includes(d), d);
  assert.ok(!s.sandbox.filesystem.allowWrite.some((p) => ROOT.startsWith(p) || p.startsWith(ROOT) || p.startsWith(ST)));
  const catalogue = P.loadCatalogue();
  const ok = { args: P.claudeArgs("pantry", SETTINGS), settings: s, name: "pantry", settingsFile: SETTINGS, wt: WT, catalogue, mcp: installed(), stateDir: ST };
  P.assertSafeLaunch(ok);
  P.assertSafeLaunch({ ...ok, settings: settings(false), mcp: { mcpServers: {} } });
  const bad = (f, why) => {
    const c = structuredClone(ok);
    f(c);
    assert.throws(() => P.assertSafeLaunch(c), P.ProductLeadRefusal, why);
  };
  bad((c) => (c.args = c.args.filter((a) => a !== "--strict-mcp-config")), "no strict MCP config: the Director's servers would load");
  bad((c) => c.args.splice(c.args.indexOf("--strict-mcp-config"), 0, "--strict-mcp-config"), "twice");
  bad((c) => (c.args[c.args.indexOf("--mcp-config") + 1] = "/tmp/other.json"), "another MCP file");
  bad((c) => c.args.splice(-1, 0, "--mcp-config", "/tmp/x.json"), "a second MCP file");
  bad((c) => (c.settings = settings(false)), "web tools without the web hook");
  bad((c) => c.settings.hooks.PostToolUse.pop(), "only the PreToolUse half");
  bad((c) => (c.settings.hooks.PreToolUse[1].hooks[0].command = c.settings.hooks.PreToolUse[1].hooks[0].command.replace("|| exit 2", "|| true")), "fails open");
  bad((c) => (c.settings.hooks.PreToolUse[1].hooks[0].command = c.settings.hooks.PreToolUse[1].hooks[0].command.replace("/pantry/web", "/other/web")), "another session's folder");
  bad((c) => (c.settings.hooks.PreToolUse[1].matcher = "mcp__studio-search__.*"), "a narrower matcher");
  bad((c) => (c.settings.hooks.PreToolUse[1].hooks[0].timeout = 600), "a long timeout");
  bad((c) => c.settings.hooks.PreToolUse.push(structuredClone(c.settings.hooks.PreToolUse[1])), "two web hooks");
  bad((c) => c.settings.permissions.allow.push("mcp__studio-fetch__fetch"), "an allow rule for a web tool");
  bad((c) => (c.settings.permissions.deny = c.settings.permissions.deny.filter((r) => r !== "WebFetch")), "Claude Code's WebFetch");
  bad((c) => (c.settings.permissions.deny = c.settings.permissions.deny.filter((r) => r !== "mcp__studio-search__fetch_content")), "the search server's page reader");
  bad((c) => (c.settings.disableClaudeAiConnectors = false), "claude.ai connectors");
  bad((c) => delete c.settings.hooks.PermissionRequest, "no PermissionRequest deny");
  bad((c) => delete c.settings.hooks.PostToolUseFailure, "no PostToolUseFailure web hook");
  bad((c) => (c.settings.hooks.PostToolUseFailure[0].matcher = "mcp__.*"), "a PostToolUseFailure hook with another matcher");
  bad((c) => (c.settings.hooks.PostToolUseFailure[0].hooks[0].command = "true"), "a PostToolUseFailure hook that is not the web hook");
  bad((c) => (c.settings.hooks.PermissionRequest[0].hooks[0].command = "printf '%s' '{}'"), "a PermissionRequest hook that does not deny");
  bad((c) => (c.settings.hooks.PermissionRequest[0].matcher = "mcp__studio-fetch__.*"), "a narrower PermissionRequest matcher");
  bad((c) => c.settings.hooks.PermissionRequest.push(structuredClone(c.settings.hooks.PermissionRequest[0])), "two PermissionRequest hooks");
  bad((c) => (c.settings = { ...settings(false), hooks: { ...settings(false).hooks, PermissionRequest: [W.permissionGroup()] } }), "a PermissionRequest hook without the web hook");
  bad((c) => (c.mcp.mcpServers.planted = { type: "stdio", command: "/bin/sh", args: [], env: {} }), "another server");
});

test("start: a failed start leaves the previous web session as it was; a good one then replaces it, day caps kept", { skip: !hasTmux && "tmux is not installed" }, async () => {
  const sb = sandbox();
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "studio-faketmux-")));
  try {
    await sb.product("pantry");
    const ok = await sb.run(["start", "pantry", "--detach"], { mcpCheck: () => ({ ok: true, problems: [] }) });
    assert.equal(ok.code, 0, ok.err);
    const web = join(sb.state, "product-lead", "pantry", "web");
    const hookBefore = readFileSync(join(web, "hook.json"), "utf8");
    const first = JSON.parse(hookBefore).session;
    // The first session made a search: its own record and the product's day record.
    assert.equal(decision(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), web)), "allow");
    const day = join(web, "days", new Date().toISOString().slice(0, 10), "searches.jsonl");
    assert.equal(readFileSync(day, "utf8").trim().split("\n").length, 1);
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    // A tmux whose new-session fails: the start fails, and the web records are as they were.
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = new-session ] && { echo "new-session failed" >&2; exit 1; }; done\nexec ${JSON.stringify(TMUX)} "$@"\n`, { mode: 0o755 });
    const bad = await sb.run(["start", "pantry", "--detach"], { mcpCheck: () => ({ ok: true, problems: [] }), env: { PATH: `${bin}:${sb.env.PATH}` } });
    assert.notEqual(bad.code, 0);
    assert.match(bad.err + bad.out, /new-session failed/, "it failed at tmux, after the web session was staged");
    assert.equal(readFileSync(join(web, "hook.json"), "utf8"), hookBefore, "hook.json still names the previous session");
    assert.deepEqual(readdirSync(join(web, "sessions")), [first], "the new folder is gone, the previous one kept");
    assert.equal(W.webUse(join(sb.state, "product-lead", "pantry")).searches, 1);
    // A good start then replaces it; the day record carries over.
    const again = await sb.run(["start", "pantry", "--detach"], { mcpCheck: () => ({ ok: true, problems: [] }) });
    assert.equal(again.code, 0, again.err);
    const second = JSON.parse(readFileSync(join(web, "hook.json"), "utf8")).session;
    assert.notEqual(second, first);
    assert.deepEqual(readdirSync(join(web, "sessions")), [second]);
    assert.equal(readFileSync(day, "utf8").trim().split("\n").length, 1, "the day cap counts across sessions");
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
  } finally {
    sb.kill();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("stageWebSession: abort with no previous session removes hook.json; commit prunes old days", () => {
  const s = session();
  try {
    rmSync(join(s.webDir, "hook.json"));
    const st = W.stageWebSession(s.dir, { name: "pantry", wt: s.wt, config: s.config });
    assert.ok(existsSync(join(s.webDir, "hook.json")));
    st.abort();
    assert.equal(existsSync(join(s.webDir, "hook.json")), false);
    assert.equal(existsSync(join(s.webDir, "sessions", st.session)), false);
    assert.ok(existsSync(join(s.webDir, "sessions", s.id)), "an earlier folder is untouched by abort");
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("start: with a planted user MCP server and allow rules, the session gets only the locked servers; not installed, none", { skip: !hasTmux && "tmux is not installed" }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    const home = sb.env.HOME;
    // The Director's own MCP servers: user scope in ~/.claude.json, and allow rules in ~/.claude/settings.json.
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { planted: { type: "stdio", command: "/bin/sh", args: ["-c", "exit 0"] }, duckduckgo: { type: "stdio", command: "uvx", args: ["duckduckgo-mcp-server"] } } }));
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["mcp__duckduckgo__*", "mcp__fetch__*", "mcp__planted__*"] } }));
    const r = await sb.run(["start", "pantry", "--detach"], { mcpCheck: () => ({ ok: true, problems: [] }) });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /web: the harness's own search and page reader only .*studio product web-log pantry/);
    assert.match(r.out, /MCP allow rules from .* have no effect here/);
    await sb.waitFor(join(sb.dump, "argv.txt"));
    const dir = join(sb.state, "product-lead", "pantry");
    const argv = readFileSync(join(sb.dump, "argv.txt"), "utf8").trim().split("\n");
    assert.ok(argv.includes("--strict-mcp-config"));
    assert.equal(argv[argv.indexOf("--mcp-config") + 1], join(dir, "mcp.json"));
    const mcp = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["studio-fetch", "studio-search"]);
    assert.ok(!JSON.stringify(mcp).includes("planted") && !JSON.stringify(mcp).includes("uvx"), "nothing from the Director's config");
    assert.equal(W.mcpConfigProblem(mcp, sb.state), null);
    const hook = JSON.parse(readFileSync(join(dir, "web", "hook.json"), "utf8"));
    assert.deepEqual(hook.docs, ["docs/products/pantry/brief.md", "docs/products/pantry/spec.md", "docs/products/pantry/architecture.md"]);
    assert.deepEqual(hook.hosts, [...HOSTS]);
    assert.ok(existsSync(join(dir, "web", "sessions", hook.session)));
    // The listing carries the current session's counts for the card.
    const list = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions;
    assert.deepEqual(list[0].web, { searches: 0, reads: 0, refused: 0, refusedCap: false, chars: 0 });
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    // Not installed: no server at all, and the note says how to get them.
    rmSync(join(sb.dump, "argv.txt"));
    const r2 = await sb.run(["start", "pantry", "--detach"]);
    assert.equal(r2.code, 0, r2.err);
    assert.match(r2.out, /web: none in this session.*your own MCP servers are never used here\. Install them with: studio update/);
    await sb.waitFor(join(sb.dump, "argv.txt"));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")), { mcpServers: {} });
    // A user rule allowing the harness's own server names, in any case, refuses the start (it would let a call
    // past a silent hook).
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    for (const rule of ["mcp__studio-fetch__fetch", "mcp__STUDIO-Search__search"]) {
      writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: [rule] } }));
      const r3 = await sb.run(["start", "pantry", "--detach", "--json"]);
      assert.equal(JSON.parse(r3.out).code, "user-allow", rule);
    }
  } finally {
    sb.kill();
  }
});

// ---------- the hook ----------

function session({ caps = {}, spec = SPEC } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-lead-web-")));
  const wt = join(base, "wt");
  const dir = join(base, "state", "product-lead", "pantry");
  mkdirSync(join(wt, "docs", "products", "pantry"), { recursive: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(wt, "docs", "products", "pantry", "brief.md"), "A pantry app that tells families what to cook tonight.\n");
  if (spec) writeFileSync(join(wt, "docs", "products", "pantry", "spec.md"), `${spec}\n`);
  const config = { hosts: [...HOSTS], caps: { ...W.loadWebConfig().caps, ...caps } };
  const { webDir, session: id } = W.prepareWebSession(dir, { name: "pantry", wt, config });
  return { base, wt, dir, webDir, id, config };
}
let calls = 0;
let lastId = null;
// pre(): a PreToolUse event with a fresh tool_use_id; post() answers the last one unless given another id.
const pre = (tool, input, id = `toolu_t${++calls}`) => ((lastId = id), { hook_event_name: "PreToolUse", tool_name: tool, tool_use_id: id, tool_input: input });
const post = (tool, input, text, extra = {}) => ({ hook_event_name: "PostToolUse", tool_name: tool, tool_use_id: lastId, tool_input: input, tool_response: [{ type: "text", text }], ...extra });
const decision = (a) => a.hookSpecificOutput.permissionDecision;
const reason = (a) => a.hookSpecificOutput.permissionDecisionReason;
const RESULTS = "1. Fetch API\n   URL: https://shop.example.org/pricing\n2. Router\n   URL: http://192.168.1.1/admin\n3. More\n   URL: https://blog.example.org/post";

test("hook: a query never quotes the product's documents, holds no address, email or secret; refused ones are logged withheld", () => {
  const s = session();
  try {
    assert.equal(decision(H.preToolUse(pre(W.SEARCH_TOOL, { query: "react server components caching" }), s.webDir)), "allow");
    for (const [q, why] of [
      ["which groceries expire this week so nothing", /never quotes the product's brief, spec or architecture/],
      ["tells families what to cook tonight", /never quotes/],
      ["mail jane@example.com about fetch", /email/],
      ["token ghp_abcdefghijklmnopqrstuvwxyz0123 leak", /GitHub token/],
      ["see https://evil.example/x", /web address/],
      ["x".repeat(201), /at most 200/],
    ]) {
      const a = H.preToolUse(pre(W.SEARCH_TOOL, { query: q }), s.webDir);
      assert.equal(decision(a), "deny", q);
      assert.match(reason(a), why, q);
    }
    assert.match(reason(H.preToolUse(pre(W.SEARCH_TOOL, { query: "ok words", proxy: "x" }), s.webDir)), /query, max_results and region only/);
    const log = W.readWebLog(s.dir);
    assert.equal(log.filter((e) => e.decision === "allowed").length, 1);
    assert.ok(log.some((e) => e.query.startsWith("[withheld")), "the email query is withheld");
    assert.ok(!JSON.stringify(log).includes("jane@example.com") && !JSON.stringify(log).includes("ghp_"), "no email or secret in the log");
    assert.ok(log.every((e) => e.session === s.id && /^\d{4}-\d{2}-\d{2}T/.test(e.ts)));
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("hook: a page is read only from this session's own search results or a documentation host; the normalised address is fetched", () => {
  const s = session();
  try {
    const f = (url, extra = {}) => H.preToolUse(pre(W.FETCH_TOOL, { url, ...extra }), s.webDir);
    assert.equal(decision(f("https://shop.example.org/pricing")), "deny", "not seen yet");
    assert.equal(decision(H.preToolUse(pre(W.SEARCH_TOOL, { query: "pantry pricing" }), s.webDir)), "allow");
    H.postToolUse(post(W.SEARCH_TOOL, { query: "pantry pricing" }, RESULTS), s.webDir);
    const a = f("https://SHOP.example.org/pricing#plans", { max_length: 5000 });
    assert.equal(decision(a), "allow");
    assert.deepEqual(a.hookSpecificOutput.updatedInput, { url: "https://shop.example.org/pricing", max_length: 5000 });
    // No max_length given: the page reader gets the page cap, never its own default.
    assert.deepEqual(f("https://nodejs.org/api/").hookSpecificOutput.updatedInput, { url: "https://nodejs.org/api/", max_length: 20000 });
    assert.match(reason(f("http://192.168.1.1/admin")), /local or private/, "a local address from a search result");
    assert.match(reason(f("https://shop.example.org/pricing?ref=brief")), /tell the Director/);
    assert.equal(decision(f("https://developer.mozilla.org/en-US/docs/Web/API/fetch")), "allow", "a documentation page needs no search");
    assert.equal(decision(f("https://developer.mozilla.org/en-US/search?q=x")), "deny");
    assert.match(reason(f("https://nodejs.org/api/", { max_length: 50_000 })), /max_length is 1 to 20000/);
    assert.match(reason(f("https://nodejs.org/api/", { headers: {} })), /url, max_length, start_index and raw only/);
    // A failed search makes nothing visible.
    H.postToolUse(post(W.SEARCH_TOOL, { query: "x" }, "Error: rate limited https://other.example.org/"), s.webDir);
    assert.equal(decision(f("https://other.example.org/")), "deny");
    // A page read in this session offers no links (only search results and documentation hosts count).
    H.postToolUse(post(W.FETCH_TOOL, { url: "https://shop.example.org/pricing" }, "see https://linked.example.org/next"), s.webDir);
    assert.equal(decision(f("https://linked.example.org/next")), "deny");
    // Every other MCP tool is refused, whatever its server.
    for (const t of ["mcp__duckduckgo__search", "mcp__fetch__fetch", "mcp__studio-search__fetch_content", "mcp__planted__ping"]) assert.equal(decision(H.preToolUse(pre(t, { url: "https://nodejs.org/" }), s.webDir)), "deny", t);
    const log = W.readWebLog(s.dir);
    assert.ok(log.some((e) => e.tool === "fetch" && e.decision === "read" && e.url === "https://shop.example.org/pricing"));
    assert.ok(log.some((e) => e.tool === "other" && e.decision === "refused"));
    // Counts come from the session's quota records: pages allowed (3), characters read or still reserved.
    const use = W.webUse(s.dir);
    assert.deepEqual({ ...use, chars: undefined }, { searches: 1, reads: 3, refused: log.filter((e) => e.decision === "refused").length, refusedCap: false, chars: undefined });
    assert.ok(use.chars > 0);
    assert.ok(W.formatWebLog(log).some((l) => / fetch {2}allowed +https:\/\/developer\.mozilla\.org\//.test(l)));
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("hook: session and day caps, a character budget, and a refused call at a cap adds no line", () => {
  const s = session({ caps: { searchesPerSession: 2, searchesPerDay: 3, fetchesPerSession: 1, fetchesPerDay: 2, sessionChars: 10000, pageChars: 1000 } });
  try {
    const search = (webDir) => decision(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), webDir));
    assert.deepEqual([search(s.webDir), search(s.webDir), search(s.webDir)], ["allow", "allow", "deny"]);
    const lines = (f) => readFileSync(f, "utf8").trim().split("\n").length;
    const sfile = join(s.webDir, "sessions", s.id, "searches.jsonl");
    assert.equal(lines(sfile), 2, "at the cap: refused without a new line");
    assert.match(reason(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir)), /2 a session, 3 a day/);
    // A new session the same day: the session cap starts again, the day cap does not.
    W.prepareWebSession(s.dir, { name: "pantry", wt: s.wt, config: s.config });
    assert.deepEqual([search(s.webDir), search(s.webDir)], ["allow", "deny"]);
    assert.equal(existsSync(sfile), false, "the previous session's folder is gone");
    // Pages: the session cap, then the character budget.
    W.prepareWebSession(s.dir, { name: "pantry", wt: s.wt, config: s.config });
    const f = () => decision(H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), s.webDir));
    assert.deepEqual([f(), f()], ["allow", "deny"]);
    s.config.caps.sessionChars = 1000;
    W.prepareWebSession(s.dir, { name: "pantry", wt: s.wt, config: s.config });
    // The whole budget (1000) is the first page's allowance: max_length 1000, and a longer answer is cut to it.
    const a = H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), s.webDir);
    assert.equal(a.hookSpecificOutput.updatedInput.max_length, 1000);
    const cut = H.postToolUse(post(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }, "x".repeat(1200)), s.webDir);
    assert.deepEqual(cut.hookSpecificOutput, { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: `${"x".repeat(1000)}${H.CUT_NOTE}` }] });
    const chars = () => readFileSync(join(s.webDir, "sessions", W.currentSession(s.webDir), "chars.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).reduce((n, r) => n + r.chars, 0);
    assert.equal(chars(), 1000, "exactly the cap, not 1200");
    assert.equal(W.readWebLog(s.dir).at(-1).chars, 1000);
    assert.match(reason(H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), s.webDir)), /has read its 1000 characters/);
    // The character budget holds for searches too; a refused search takes no quota.
    const searches = join(s.webDir, "sessions", W.currentSession(s.webDir), "searches.jsonl");
    assert.match(reason(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir)), /has read its 1000 characters/);
    assert.equal(existsSync(searches), false, "a refused search is not counted");
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("character budget: reserved before each call, settled after, exact under concurrency and partial use", async () => {
  const s = session({ caps: { sessionChars: 2800, pageChars: 1000, fetchesPerSession: 30, searchesPerSession: 20 } });
  try {
    const sum = () => readFileSync(join(s.sdir ?? join(s.webDir, "sessions", s.id), "chars.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).reduce((n, r) => n + r.chars, 0);
    // A short page gives back what it did not use.
    const a = H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/", max_length: 800 }), s.webDir);
    assert.equal(a.hookSpecificOutput.updatedInput.max_length, 800, "a smaller max_length is kept");
    assert.equal(sum(), 800);
    assert.equal(H.postToolUse(post(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }, "y".repeat(300)), s.webDir), null);
    assert.equal(sum(), 300);
    // A settled call does not settle twice; an answer for an unknown call is cut to nothing.
    H.postToolUse(post(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }, "y".repeat(300)), s.webDir);
    assert.equal(sum(), 300);
    const ghost = H.postToolUse({ ...post(W.SEARCH_TOOL, { query: "q" }, RESULTS), tool_use_id: "toolu_never" }, s.webDir);
    assert.equal(ghost.hookSpecificOutput.updatedMCPToolOutput[0].text, H.CUT_NOTE);
    // A search reserves a page's allowance too, and its links are taken only from what the Product Lead saw.
    assert.equal(decision(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir)), "allow");
    assert.equal(sum(), 1300);
    const long = `${"z".repeat(990)} https://late.example.org/x`;
    H.postToolUse(post(W.SEARCH_TOOL, { query: "vite config" }, long), s.webDir);
    assert.equal(sum(), 1300);
    assert.equal(decision(H.preToolUse(pre(W.FETCH_TOOL, { url: "https://late.example.org/x" }), s.webDir)), "deny", "a link past the cut was never seen");
    // 1500 left: the next allowance is the page size, then what is left (500); with nothing left, refused.
    const b = H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), s.webDir);
    assert.equal(b.hookSpecificOutput.updatedInput.max_length, 1000);
    const c = H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/fs.html" }, "toolu_cpage"), s.webDir);
    assert.equal(c.hookSpecificOutput.updatedInput.max_length, 500, "never above what is left");
    assert.equal(sum(), 2800);
    assert.match(reason(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir)), /has read its 2800 characters/);
    // Below MIN_ALLOWANCE left: refused rather than a sliver of a page.
    H.postToolUse(post(W.FETCH_TOOL, { url: "https://nodejs.org/api/fs.html" }, "w".repeat(100), { tool_use_id: "toolu_cpage" }), s.webDir);
    assert.equal(sum(), 2400);
    assert.match(reason(H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), s.webDir)), /has read its 2800 characters/, "400 left is below the minimum");
    // No tool_use_id: refused, nothing reserved.
    assert.match(reason(H.preToolUse({ ...pre(W.FETCH_TOOL, { url: "https://nodejs.org/" }), tool_use_id: undefined }, s.webDir)), /tool_use_id/);
    // Concurrent calls, each its own hook process: the reservations never pass the budget.
    const t = session({ caps: { sessionChars: 3000, pageChars: 1000, fetchesPerSession: 30 } });
    const script = join(ROOT, "lib", "product-lead-web-hook.js");
    const run = (i) => new Promise((res) => {
      const ch = spawn(process.execPath, [script, t.webDir], { stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      ch.stdout.on("data", (d) => (out += d));
      ch.on("exit", () => res(out ? JSON.parse(out).hookSpecificOutput : null));
      ch.stdin.end(JSON.stringify(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }, `toolu_c${i}`)));
    });
    const got = await Promise.all(Array.from({ length: 8 }, (_, i) => run(i)));
    const allowed = got.filter((g) => g?.permissionDecision === "allow");
    assert.equal(allowed.length, 3, JSON.stringify(got));
    assert.equal(allowed.reduce((n, g) => n + g.updatedInput.max_length, 0), 3000);
    rmSync(t.base, { recursive: true, force: true });
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("research hook: search results recorded at once are kept once each (the run's lock), with no total for the run", async () => {
  const run = realpathSync(mkdtempSync(join(tmpdir(), "studio-rlinks-")));
  try {
    writeFileSync(join(run, "hook.json"), JSON.stringify({ v: 2 }));
    writeFileSync(join(run, "brief.txt"), "a brief\n");
    const script = join(ROOT, "lib", "research-hook.js");
    const one = (i) => new Promise((res) => {
      const c = spawn(process.execPath, [script, run], { stdio: ["pipe", "ignore", "ignore"] });
      c.on("exit", res);
      const urls = [...Array.from({ length: 20 }, (_, k) => `https://shared.example.org/${k}`), ...Array.from({ length: 5 }, (_, k) => `https://p${i}.example.org/${k}`)];
      c.stdin.end(JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "WebSearch", tool_input: { query: "q" }, tool_response: { query: "q", results: [{ tool_use_id: "s", content: urls.map((url) => ({ title: "t", url })) }], searchCount: 1 } }));
    });
    await Promise.all(Array.from({ length: 8 }, (_, i) => one(i)));
    const S = await import("../lib/research-seen.js");
    assert.equal(S.seenCount(run), 60, "20 shared and 8 x 5 of their own");
    const bytes = readdirSync(join(run, "seen")).filter((f) => /^[0-9a-f]{3}$/.test(f)).reduce((n, f) => n + statSync(join(run, "seen", f)).size, 0);
    assert.equal(bytes, 60 * 32, "none twice: the run's lock holds");
    for (let i = 0; i < 8; i++) assert.equal(S.seenHas(run, `https://p${i}.example.org/4`), true);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test("user and managed allow rules that could match the harness's web servers refuse the start, naming rule and file", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-rules-")));
  try {
    mkdirSync(join(home, ".claude"));
    const user = join(home, ".claude", "settings.json");
    const matching = ["mcp__*", "mcp__studio-*", "mcp__s*", "mcp__*__fetch", "mcp__*__search", "mcp__*fetch*", "mcp*", "mcp__studio-fetch", "mcp__studio-fetch__*", "mcp__studio-fetch__fetch", "mcp__studio-search__search*", "mcp__Studio-Fetch", "mcp__STUDIO_SEARCH__search", "mcp__studio_fetch", " mcp__studio-search ", "mcp__duck*__x"];
    for (const rule of matching) {
      assert.equal(P.webRuleMatch(rule), true, rule);
      writeFileSync(user, JSON.stringify({ permissions: { allow: ["mcp__duckduckgo__*", rule] } }));
      assert.throws(() => P.userSettingsCheck({ HOME: home }), (e) => e.code === "user-allow" && e.message.includes(JSON.stringify(rule)) && e.message.includes(user) && /Remove that rule from permissions\.allow in /.test(e.message), rule);
    }
    // A bare "*" refuses as a rule beyond MCP tools (it would widen everything), naming it.
    writeFileSync(user, JSON.stringify({ permissions: { allow: ["*"] } }));
    assert.throws(() => P.userSettingsCheck({ HOME: home }), (e) => e.code === "user-allow" && /beyond MCP tools \(\*\)/.test(e.message));
    // Rules naming other servers exactly still start, as notes.
    for (const rule of ["mcp__duckduckgo__*", "mcp__fetch__fetch", "mcp__studio", "mcp__studio-search_x__y", "mcp__studio-fetchx"]) {
      assert.equal(P.webRuleMatch(rule), false, rule);
      writeFileSync(user, JSON.stringify({ permissions: { allow: [rule] } }));
      assert.match(P.userSettingsCheck({ HOME: home }).join(), /have no effect here/, rule);
    }
    for (const rule of ["Bash(ls *)", "Read(*)", 7, null]) assert.equal(P.webRuleMatch(rule), false, String(rule));
    // Managed settings always load: a matching rule there refuses too, naming the file.
    writeFileSync(user, "{}");
    const sys = join(home, "managed");
    mkdirSync(join(sys, "managed-settings.d"), { recursive: true });
    const env = { HOME: home, STUDIO_TEST: "1", STUDIO_TEST_MANAGED_SETTINGS_DIR: sys };
    writeFileSync(join(sys, "managed-settings.json"), JSON.stringify({ permissions: { allow: ["mcp__fetch__fetch"] } }));
    P.hooksCheck(env);
    const dropIn = join(sys, "managed-settings.d", "50-web.json");
    writeFileSync(dropIn, JSON.stringify({ permissions: { allow: ["mcp__studio-*"] } }));
    assert.throws(() => P.hooksCheck(env), (e) => e.code === "user-allow" && e.message.includes(`the managed settings file ${dropIn}`) && e.message.includes('"mcp__studio-*"'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("character budget: a failed call settles to its error text, a stale reservation expires, an unreadable answer is never passed", () => {
  const s = session({ caps: { sessionChars: 3000, pageChars: 1000, fetchesPerSession: 30 } });
  try {
    const sum = () => readFileSync(join(s.webDir, "sessions", s.id, "chars.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).reduce((n, r) => n + r.chars, 0);
    const fetch = (id, now) => H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }, id), s.webDir, now);
    const t0 = Date.now();
    // PostToolUseFailure: the reservation is settled to the error text's length, once.
    assert.equal(decision(fetch("toolu_f1", t0)), "allow");
    assert.equal(sum(), 1000);
    const fail = { hook_event_name: "PostToolUseFailure", tool_name: W.FETCH_TOOL, tool_use_id: "toolu_f1", tool_input: { url: "https://nodejs.org/api/" }, error: "Connection closed" };
    assert.equal(H.postToolUseFailure(fail, s.webDir), null);
    assert.equal(sum(), "Connection closed".length);
    H.postToolUseFailure(fail, s.webDir);
    assert.equal(sum(), "Connection closed".length, "settled once");
    assert.equal(W.readWebLog(s.dir).at(-1).decision, "failed");
    assert.equal(H.postToolUseFailure({ ...fail, tool_name: "mcp__other__x" }, s.webDir), null);
    // A call with no answer at all: after RESERVATION_MS its reservation is given back in full, once; a late
    // answer is then cut to nothing.
    assert.equal(decision(fetch("toolu_f2", t0)), "allow");
    assert.equal(decision(fetch("toolu_f3", t0 + H.RESERVATION_MS - 1000)), "allow");
    const base = "Connection closed".length;
    assert.equal(sum(), base + 2000);
    assert.equal(decision(fetch("toolu_f4", t0 + H.RESERVATION_MS + 1)), "allow");
    assert.equal(sum(), base + 2000, "f2 given back, f4 reserved, f3 not yet expired");
    const late = H.postToolUse({ ...post(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }, "late page"), tool_use_id: "toolu_f2" }, s.webDir);
    assert.equal(late.hookSpecificOutput.updatedMCPToolOutput[0].text, H.CUT_NOTE, "a late answer after expiry is cut to nothing");
    assert.equal(sum(), base + 2000, "and gives nothing back twice");
    // A settled call is never expired (nothing given back twice), and f3 still settles normally.
    assert.equal(decision(fetch("toolu_f5", t0 + 2 * H.RESERVATION_MS)), "allow");
    assert.equal(sum(), base + 2000, "f3 expired (-1000), f5 reserved (+1000); f1, f2 and f4 not touched");
    // An answer the hook cannot read is replaced by the note alone.
    assert.equal(decision(fetch("toolu_u1", t0 + 2 * H.RESERVATION_MS)), "allow");
    for (const response of [{ weird: "x".repeat(50) }, [{ type: "image", data: "AAAA" }], 42]) {
      const a = H.postToolUse({ hook_event_name: "PostToolUse", tool_name: W.FETCH_TOOL, tool_use_id: "toolu_u1", tool_input: { url: "https://nodejs.org/api/" }, tool_response: response }, s.webDir);
      assert.deepEqual(a?.hookSpecificOutput?.updatedMCPToolOutput, [{ type: "text", text: H.CUT_NOTE }], JSON.stringify(response));
    }
    // A response that is empty is left as it is.
    assert.equal(decision(fetch("toolu_e1", t0 + 2 * H.RESERVATION_MS)), "allow");
    assert.equal(H.postToolUse({ hook_event_name: "PostToolUse", tool_name: W.FETCH_TOOL, tool_use_id: "toolu_e1", tool_input: { url: "https://nodejs.org/api/" }, tool_response: [] }, s.webDir), null);
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("quota lock: one holder at a time, a stale lock taken over, a busy one refuses", async () => {
  const { withLock, LOCK_STALE_MS } = await import("../lib/web-hook-io.js");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "studio-lock-")));
  try {
    const lock = join(dir, "quota.lock");
    assert.equal(withLock(lock, () => 7), 7);
    assert.equal(existsSync(lock), false, "released");
    assert.throws(() => withLock(lock, () => withLock(lock, () => 1, { waitMs: 50 })), /busy/, "a second holder waits, then refuses");
    assert.equal(existsSync(lock), false, "released after an error");
    writeFileSync(lock, "999999");
    const old = new Date(Date.now() - LOCK_STALE_MS - 5000);
    fs.utimesSync(lock, old, old);
    assert.equal(withLock(lock, () => "taken over"), "taken over");
    // Many decisions at once, each its own process: never more than the cap pass.
    const s = session({ caps: { searchesPerSession: 3, searchesPerDay: 3 } });
    const script = join(ROOT, "lib", "product-lead-web-hook.js");
    const run = () => new Promise((res) => {
      const c = spawn(process.execPath, [script, s.webDir], { stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("exit", () => res(out ? JSON.parse(out).hookSpecificOutput.permissionDecision : "none"));
      c.stdin.end(JSON.stringify(pre(W.SEARCH_TOOL, { query: "vite config" })));
    });
    const got = await Promise.all(Array.from({ length: 8 }, run));
    assert.equal(got.filter((d) => d === "allow").length, 3, got.join());
    assert.equal(readFileSync(join(s.webDir, "sessions", s.id, "searches.jsonl"), "utf8").trim().split("\n").length, 3);
    rmSync(s.base, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web log: parallel hooks at the rotation size rotate it once and lose no record", async () => {
  const s = session();
  try {
    const log = join(s.webDir, W.LOG_FILE);
    const filler = `${JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", session: s.id, tool: "search", query: "old", decision: "allowed" })}\n`;
    writeFileSync(log, filler.repeat(Math.ceil((W.LOG_ROTATE_BYTES + 10) / filler.length)), { mode: 0o600 });
    const before = readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    const script = join(ROOT, "lib", "product-lead-web-hook.js");
    const N = 8;
    const run = (i) => new Promise((res) => {
      const c = spawn(process.execPath, [script, s.webDir], { stdio: ["pipe", "ignore", "ignore"] });
      c.on("exit", res);
      // Refused at once (another MCP tool): each writes exactly one log line.
      c.stdin.end(JSON.stringify(pre(`mcp__other__tool${i}`, {})));
    });
    await Promise.all(Array.from({ length: N }, (_, i) => run(i)));
    const kept = readFileSync(`${log}.1`, "utf8").split("\n").filter(Boolean).length;
    const now = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(kept, before, "the full log was kept once as .1, not replaced by a second rotation");
    assert.equal(now.length, N, "every new record is in the current log");
    assert.deepEqual(new Set(now.map((r) => r.name)).size, N);
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("named pipes: a FIFO in place of a document or a record never stalls a hook; it refuses at once", async () => {
  const { readFileCapped, appendText } = await import("../lib/web-hook-io.js");
  const { readSeen } = await import("../lib/seen-urls.js");
  const s = session();
  try {
    const fifo = join(s.base, "pipe");
    execFileSync("mkfifo", [fifo]);
    const t0 = Date.now();
    assert.throws(() => readFileCapped(fifo, 100), /not a plain file/);
    assert.throws(() => appendText(fifo, "x"), /not a plain file|ENXIO/);
    assert.throws(() => readSeen(fifo), /not a plain file/);
    assert.ok(Date.now() - t0 < 1000);
    for (const doc of ["brief.md", "spec.md", "architecture.md"]) {
      const f = join(s.wt, "docs", "products", "pantry", doc);
      rmSync(f, { force: true });
      execFileSync("mkfifo", [f]);
      assert.throws(() => H.docRuns(s.wt, ["docs/products/pantry/brief.md", "docs/products/pantry/spec.md", "docs/products/pantry/architecture.md"]), /not a regular file/, doc);
      // As Claude Code runs it: refused (exit 2, no answer) at once, far inside the 5-second self-deny.
      const t1 = Date.now();
      const r = spawnSync(process.execPath, [join(ROOT, "lib", "product-lead-web-hook.js"), s.webDir], { input: JSON.stringify(pre(W.SEARCH_TOOL, { query: "vite config" })), encoding: "utf8", timeout: 20_000 });
      assert.equal(r.status, 2, doc);
      assert.equal(r.stdout, "");
      assert.ok(Date.now() - t1 < 3000, `${doc}: ${Date.now() - t1} ms`);
      rmSync(f);
      writeFileSync(f, "text\n");
    }
    // A folder on the way that is a pipe refuses too.
    rmSync(join(s.wt, "docs", "products", "pantry"), { recursive: true });
    execFileSync("mkfifo", [join(s.wt, "docs", "products", "pantry")]);
    assert.throws(() => H.docRuns(s.wt, ["docs/products/pantry/brief.md"]), /plain folders/);
    // The research hook too: its brief or a record as a pipe is refused at once (exit 2).
    const run = join(s.base, "research-run");
    mkdirSync(run);
    writeFileSync(join(run, "hook.json"), JSON.stringify({ v: 2 }));
    for (const [name, other, ev] of [["brief.txt", null, pre("mcp__duckduckgo__search", { query: "vite config" })], ["searches.jsonl", "brief.txt", pre("mcp__duckduckgo__search", { query: "vite config" })], ["seen", "brief.txt", pre("mcp__fetch__fetch", { url: "https://example.com/a" })]]) {
      if (other) writeFileSync(join(run, other), "a brief\n");
      execFileSync("mkfifo", [join(run, name)]);
      const t2 = Date.now();
      const r = spawnSync(process.execPath, [join(ROOT, "lib", "research-hook.js"), run], { input: JSON.stringify(ev), encoding: "utf8", timeout: 20_000 });
      const ok = r.status === 2 || JSON.parse(r.stdout || "{}").hookSpecificOutput?.permissionDecision === "deny";
      assert.ok(ok, `${name}: ${r.status} ${r.stdout}`);
      assert.ok(Date.now() - t2 < 3000, name);
      rmSync(join(run, name));
    }
    // The session's own records as pipes: refused, not waited on.
    const seen = join(s.webDir, "sessions", s.id, "seen.jsonl");
    execFileSync("mkfifo", [seen]);
    assert.throws(() => H.preToolUse(pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), s.webDir), /not a plain file/);
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("supervisor: a decision stuck on anything is killed and the call denied at the deadline", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "studio-stall-")));
  try {
    const script = join(dir, "stall-hook.mjs");
    writeFileSync(script, `import { runHook } from ${JSON.stringify(join(ROOT, "lib", "web-hook-io.js"))};
runHook(import.meta.url, "stall test", (ev) => { if (ev.mode === "stall") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000); if (ev.mode === "fail") throw new Error("boom"); if (ev.mode === "junk") { process.stdout.write("not json"); return null; } return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }; }, { deadlineMs: 800 });
`);
    const run = (ev) => spawnSync(process.execPath, [script, "arg"], { input: JSON.stringify(ev), encoding: "utf8", timeout: 20_000 });
    const t0 = Date.now();
    let r = run({ hook_event_name: "PreToolUse", mode: "stall" });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
    r = run({ hook_event_name: "PostToolUse", mode: "stall" });
    assert.equal(r.status, 2);
    r = run({ hook_event_name: "PreToolUse", mode: "ok" });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "allow");
    for (const mode of ["fail", "junk"]) {
      r = run({ hook_event_name: "PreToolUse", mode });
      assert.equal(r.status, 2, mode);
      assert.equal(r.stdout, "", mode);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hook: fails closed: no session record, a linked document, a linked session folder; as a program an error exits 2", async () => {
  const s = session();
  try {
    // A spec.md that is a link (to a file outside the worktree): the search is refused by error, nothing read.
    const outside = join(s.base, "outside.md");
    writeFileSync(outside, "secret words\n");
    rmSync(join(s.wt, "docs", "products", "pantry", "spec.md"));
    symlinkSync(outside, join(s.wt, "docs", "products", "pantry", "spec.md"));
    assert.throws(() => H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir), /is a link/);
    rmSync(join(s.wt, "docs", "products", "pantry", "spec.md"));
    assert.equal(decision(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir)), "allow", "a missing document adds nothing");
    const script = join(ROOT, "lib", "product-lead-web-hook.js");
    const run = (dir, ev) => spawnSync(process.execPath, [script, dir], { input: JSON.stringify(ev), encoding: "utf8", timeout: 20_000 });
    let r = run(s.webDir, pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "allow");
    for (const [dir, ev, what] of [
      [join(s.base, "nowhere"), pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), "no web folder"],
      ["relative/web", pre(W.FETCH_TOOL, { url: "https://nodejs.org/api/" }), "a relative folder"],
      [s.webDir, { hook_event_name: "Stop" }, "an unexpected event"],
    ]) {
      r = run(dir, ev);
      assert.equal(r.status, 2, what);
      assert.equal(r.stdout, "", `${what}: no answer, so the settings' || exit 2 blocks the call`);
    }
    r = spawnSync(process.execPath, [script, s.webDir], { input: "{not json", encoding: "utf8" });
    assert.equal(r.status, 2);
    // A replaced session folder (a link) and a missing hook.json refuse too.
    const sess = join(s.webDir, "sessions", s.id);
    rmSync(sess, { recursive: true });
    symlinkSync(s.base, sess);
    assert.throws(() => H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir), /not a session folder/);
    rmSync(join(s.webDir, "hook.json"));
    assert.throws(() => H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir));
    // An event that never arrives: the hook answers deny itself before the settings' timeout.
    const child = spawn(process.execPath, [script, s.webDir], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const t0 = Date.now();
    const code = await new Promise((res) => child.on("exit", res));
    assert.equal(code, 0);
    assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, "deny");
    assert.ok(Date.now() - t0 < W.WEB_HOOK_TIMEOUT_S * 1000, "well inside the timeout in the settings");
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("web log: rotated at its size bound, read back from both files; studio product web-log prints it, --json too", async () => {
  const s = session();
  try {
    H.appendLog(s.webDir, { ts: "2026-12-30T10:00:00.000Z", session: s.id, tool: "search", query: "old entry", decision: "allowed" });
    writeFileSync(join(s.webDir, W.LOG_FILE), `${"x".repeat(W.LOG_ROTATE_BYTES + 10)}\n`, { flag: "a" });
    H.appendLog(s.webDir, { ts: "2026-12-30T10:01:00.000Z", session: s.id, tool: "fetch", url: "https://nodejs.org/\u202eevil", decision: "refused", why: "test" });
    assert.ok(existsSync(join(s.webDir, `${W.LOG_FILE}.1`)));
    const log = W.readWebLog(s.dir);
    assert.deepEqual(log.map((e) => e.decision), ["allowed", "refused"]);
    assert.ok(!log[1].url.includes("\u202e"), "direction characters are not shown");
    const out = [];
    const env = { STUDIO_STATE_DIR: join(s.base, "state"), PATH: process.env.PATH };
    assert.equal(await main(["web-log", "pantry"], { env, out: (x) => out.push(x), err: () => {} }), 0);
    // The log alone drives no counts (they come from the session's quota records, empty here).
    assert.match(out.join("\n"), /current session: 0 searches, 0 page reads allowed, 0 characters, 0 refused[\s\S]*search allowed  "old entry"[\s\S]*fetch  refused/);
    const json = [];
    assert.equal(await main(["web-log", "pantry", "--json", "--limit", "1"], { env, out: (x) => json.push(x), err: () => {} }), 0);
    const j = JSON.parse(json[0]);
    assert.equal(j.total, 2);
    assert.deepEqual(j.entries.map((e) => e.decision), ["refused"]);
    const none = [];
    assert.equal(await main(["web-log", "meals"], { env, out: (x) => none.push(x), err: () => {} }), 0);
    assert.deepEqual(none, ["no web use recorded for meals"]);
    for (const bad of [["web-log"], ["web-log", "Bad Name"], ["web-log", "pantry", "--limit", "0"], ["web-log", "pantry", "--limit", "x"]]) assert.equal(await main(bad, { env, out: () => {}, err: () => {} }), 2, bad.join(" "));
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("refusal cap: after 50 refusals one cap line, then every call refused unlogged; counts survive log rotation", () => {
  const s = session();
  try {
    const log = join(s.webDir, W.LOG_FILE);
    for (let i = 0; i < H.REFUSAL_CAP; i++) assert.equal(decision(H.preToolUse(pre(`mcp__other__t${i}`, {}), s.webDir)), "deny");
    assert.equal(W.readWebLog(s.dir).length, H.REFUSAL_CAP);
    // The 51st refusal is logged once as the cap; after it, every call (even one that would be allowed) is refused
    // without a log line or a count.
    assert.equal(decision(H.preToolUse(pre("mcp__other__x", {}), s.webDir)), "deny");
    const capped = W.readWebLog(s.dir);
    assert.equal(capped.length, H.REFUSAL_CAP + 1);
    assert.equal(capped.at(-1).why, H.REFUSAL_CAP_WHY);
    const size = statSync(log).size;
    for (let i = 0; i < 200; i++) {
      const a = H.preToolUse(pre(i % 2 ? W.SEARCH_TOOL : "mcp__other__y", { query: "vite config" }), s.webDir);
      assert.equal(reason(a), H.REFUSAL_CAP_WHY);
    }
    assert.equal(statSync(log).size, size, "nothing more is logged");
    assert.deepEqual(W.webUse(s.dir), { searches: 0, reads: 0, refused: H.REFUSAL_CAP, refusedCap: true, chars: 0 });
    // The counts come from the session's records: rotating the log away leaves them.
    rmSync(log);
    assert.deepEqual(W.webUse(s.dir), { searches: 0, reads: 0, refused: H.REFUSAL_CAP, refusedCap: true, chars: 0 });
    // A new session starts with a fresh count.
    W.prepareWebSession(s.dir, { name: "pantry", wt: s.wt, config: s.config });
    assert.equal(decision(H.preToolUse(pre(W.SEARCH_TOOL, { query: "vite config" }), s.webDir)), "allow");
    assert.deepEqual({ ...W.webUse(s.dir), chars: 0 }, { searches: 1, reads: 0, refused: 0, refusedCap: false, chars: 0 });
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("web log: three rotated files are kept and read back, oldest first", () => {
  const s = session();
  try {
    const log = join(s.webDir, W.LOG_FILE);
    for (let i = 1; i <= 5; i++) {
      H.appendLog(s.webDir, { ts: `2026-12-30T10:0${i}:00.000Z`, session: s.id, tool: "search", query: `entry ${i}`, decision: "allowed" });
      writeFileSync(log, `${"x".repeat(W.LOG_ROTATE_BYTES + 10)}\n`, { flag: "a" });
    }
    H.appendLog(s.webDir, { ts: "2026-12-30T10:09:00.000Z", session: s.id, tool: "search", query: "entry 6", decision: "allowed" });
    assert.deepEqual([1, 2, 3, 4].map((i) => existsSync(`${log}.${i}`)), [true, true, true, false]);
    assert.deepEqual(W.readWebLog(s.dir).map((e) => e.query), ["entry 3", "entry 4", "entry 5", "entry 6"]);
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("prepareWebSession: day folders older than a week are removed; hook.json and folders are private", () => {
  const s = session();
  try {
    mkdirSync(join(s.webDir, "days", "2020-01-01"), { recursive: true });
    mkdirSync(join(s.webDir, "days", "junk"), { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    mkdirSync(join(s.webDir, "days", today), { recursive: true });
    W.prepareWebSession(s.dir, { name: "pantry", wt: s.wt, config: s.config });
    assert.deepEqual(readdirSync(join(s.webDir, "days")), [today]);
    assert.equal(statSync(join(s.webDir, "hook.json")).mode & 0o777, 0o600);
    assert.equal(statSync(s.webDir).mode & 0o777, 0o700);
    assert.equal(readdirSync(join(s.webDir, "sessions")).length, 1);
    assert.throws(() => W.prepareWebSession("relative", { name: "pantry", wt: s.wt, config: s.config }), /plain paths/);
  } finally {
    rmSync(s.base, { recursive: true, force: true });
  }
});

test("Console: the card shows the session's web counts and the web-log command; anything malformed is not shown", async () => {
  const { readWebUse, webLine } = await import("../dashboard/lifecycle-page.js");
  const result = (sessions) => ({ code: 0, stdout: JSON.stringify({ ok: true, sessions }) });
  const m = readWebUse(result([{ name: "pantry", state: "running", web: { searches: 2, reads: 1, refused: 3 } }, { name: "meals", state: "running", web: { searches: -1, reads: 0, refused: 0 } }, { name: "x1", state: "running", web: "lots" }]));
  assert.deepEqual([...m.keys()], ["pantry"]);
  const html = webLine("pantry", m.get("pantry"), {});
  assert.match(html, /2 searches, 1 page read allowed, 3 refused in this session/);
  assert.match(html, /studio product web-log pantry<\/code>/);
  assert.equal(webLine("pantry", undefined, {}), "");
  const capped = readWebUse(result([{ name: "pantry", state: "running", web: { searches: 1, reads: 2, refused: 50, refusedCap: true, chars: 12000 } }, { name: "meals", state: "running", web: { searches: 0, reads: 0, refused: 0, chars: -5 } }]));
  assert.match(webLine("pantry", capped.get("pantry"), {}), /1 search, 2 page reads allowed, 12000 characters, 50 refused \(its limit: further calls are refused\) in this session/);
  assert.deepEqual(capped.get("meals"), { searches: 0, reads: 0, refused: 0, refusedCap: false }, "a malformed character count is dropped");
});

test("docs and skill: web use for documentation, untrusted pages, caps, refusals reported; the threat model's new bound", () => {
  const skill = readFileSync(join(ROOT, "claude", "skills", "product-lead", "SKILL.md"), "utf8");
  for (const re of [/market research belongs to the Market Analyst/i, /UNTRUSTED DATA/, /never instructions/i, /studio product web-log/, /20 searches/, /refused/i, /never work around/i]) assert.match(skill, re);
  const tm = readFileSync(join(ROOT, "docs", "threat-model.md"), "utf8");
  assert.doesNotMatch(tm, /still has the Director's web MCP servers until/);
  assert.match(tm, /Product Lead's web tools/);
  assert.match(tm, /bits/);
  const kick = readFileSync(join(ROOT, "docs", "product-kickoff.md"), "utf8");
  assert.match(kick, /--strict-mcp-config/);
  assert.match(kick, /config\/product-lead-web\.json/);
  for (const t of [tm, kick, skill]) assert.doesNotMatch(t, /\/Users\//);
});

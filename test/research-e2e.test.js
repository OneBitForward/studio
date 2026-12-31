// End-to-end checks of the research session against the real Claude Code binary, with no network and no
// subscription use.
//
// The start check runs in the normal suite whenever claude is installed: the pinned launch, signed out, in a
// temporary HOME and config folder, must start with exactly WebSearch and WebFetch and no MCP server (checkInit),
// before it stops for want of a login.
//
// The opt-in check uses a local stand-in for the API (which also plays Anthropic's server-side web search): the
// launch flags leave exactly the two web tools, the real hook (lib/research-hook.js) is what allows a call, a query
// with a domain filter is refused and the query alone is what the search request carries, the result addresses
// reach the hook from the search response (not from the search model's summary text), an address not in the
// results is refused, a seen one whose name does not resolve is refused before any fetch, and none of the user's
// CLAUDE.md files load. No page is fetched (the hook refuses every local address, so a stand-in page cannot be
// reached through it; the page reader's own behaviour is recorded in docs/threat-model.md).
//
//   STUDIO_RESEARCH_E2E=1 [STUDIO_RESEARCH_E2E_CLAUDE=/opt/homebrew/bin/claude] node --test test/research-e2e.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInit, researchArgs, researchSettings, runSession } from "../lib/research.js";
import { emptyMcpConfig } from "../lib/research-backend.js";
import { analystInput } from "../lib/research-doc.js";
import { HOOK_VERSION } from "../lib/research-hook.js";

const CLAUDE = process.env.STUDIO_RESEARCH_E2E_CLAUDE ?? "/opt/homebrew/bin/claude";
const noClaude = !existsSync(CLAUDE) ? `no claude at ${CLAUDE}` : false;
const skip = process.env.STUDIO_RESEARCH_E2E !== "1" ? "set STUDIO_RESEARCH_E2E=1 to run (needs the claude binary)" : noClaude;

function folders(prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(root, "home");
  const cfg = join(root, "cfg");
  const dir = join(root, "run");
  for (const d of [home, join(home, ".claude"), cfg, dir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, "hook.json"), JSON.stringify({ v: HOOK_VERSION }));
  writeFileSync(join(dir, "brief.txt"), "A pantry app for families.");
  const mcpFile = join(root, "mcp.json");
  writeFileSync(mcpFile, JSON.stringify(emptyMcpConfig()));
  const settingsFile = join(root, "settings.json");
  writeFileSync(settingsFile, JSON.stringify(researchSettings({ node: process.execPath, dir })));
  return { root, home, cfg, dir, mcpFile, settingsFile };
}

test("start check: the pinned launch starts with exactly WebSearch and WebFetch and no MCP server (signed out, offline)", { skip: noClaude, timeout: 60_000 }, async () => {
  const f = folders("studio-rstart-");
  try {
    const env = { PATH: "/usr/bin:/bin", HOME: f.home, CLAUDE_CONFIG_DIR: f.cfg, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1" };
    const args = researchArgs({ settingsFile: f.settingsFile, mcpFile: f.mcpFile, model: "sonnet", prompt: "You are a test researcher." });
    let out = "";
    const r = await runSession({ claude: CLAUDE, args, env, cwd: f.dir, input: analystInput("A pantry app for families."), stallMs: 50_000, spawnFn: (cmd, a, o) => {
      const c = spawn(cmd, a, o);
      c.stdout.on("data", (d) => (out += d));
      return c;
    } });
    const init = out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "system" && e.subtype === "init");
    assert.ok(init, "an init event");
    assert.deepEqual([...init.tools].sort(), ["WebFetch", "WebSearch"]);
    assert.deepEqual(init.mcp_servers, []);
    assert.equal(checkInit(init), null, JSON.stringify(init).slice(0, 600));
    assert.equal(r.atInit, false);
    assert.equal(r.reason, "not-logged-in", "signed out: it stops at the first model call, after a clean start");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

// The stand-in API: the session's requests get the next scripted tool call; the web search's own request (it offers
// Anthropic's server-side web_search tool) gets two searches with structured results and a summary text.
function standIn(steps, log) {
  let i = 0;
  const server = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      let j = {};
      try {
        j = JSON.parse(b);
      } catch {
        j = {};
      }
      if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"input_tokens":1}');
      }
      const tools = j.tools ?? [];
      const webSearch = tools.find((t) => String(t.type ?? "").startsWith("web_search"));
      log.push({ tools: tools.map((t) => t.name), webSearch: webSearch ?? null, system: JSON.stringify(j.system ?? ""), messages: JSON.stringify(j.messages ?? []) });
      let blocks;
      if (webSearch) {
        const result = (id, urls) => [{ type: "server_tool_use", id, name: "web_search", input: { query: "as the search model worded it" } }, { type: "web_search_tool_result", tool_use_id: id, content: urls.map((url) => ({ type: "web_search_result", title: "T", url, encrypted_content: "x", page_age: null })) }];
        blocks = [...result("srvtoolu_1", ["https://shop.example.invalid/pricing"]), ...result("srvtoolu_2", ["https://blog.example.invalid/post"]), { type: "text", text: "Summary naming https://summary.example.invalid/ too." }];
      } else if (tools.some((t) => t.name === "WebSearch") && i < steps.length) {
        const s = steps[i++];
        blocks = [{ type: "tool_use", id: `toolu_${i}`, name: s.name, input: s.input }];
      } else blocks = [{ type: "text", text: "FINAL TEXT" }];
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: { id: `m${Date.now()}`, type: "message", role: "assistant", model: "claude-stand-in", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      blocks.forEach((block, index) => {
        if (block.type === "text") {
          ev("content_block_start", { index, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
        } else if (block.type === "tool_use" || block.type === "server_tool_use") {
          ev("content_block_start", { index, content_block: { ...block, input: {} } });
          ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
        } else ev("content_block_start", { index, content_block: block });
        ev("content_block_stop", { index });
      });
      ev("message_delta", { delta: { stop_reason: blocks.at(-1).type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      ev("message_stop", {});
      res.end();
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

test("e2e: the research launch gives exactly the two web tools, the hook decides, results come from the search response", { skip, timeout: 180_000 }, async () => {
  const f = folders("studio-re2e-");
  const { root, home, cfg, dir } = f;
  // Instructions the session must never see: the user's and an ancestor folder's CLAUDE.md, and the config dir's.
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "MARKER-USER-CLAUDE-MD\n");
  writeFileSync(join(root, "CLAUDE.md"), "MARKER-ANCESTOR-CLAUDE-MD\n");
  writeFileSync(join(cfg, "CLAUDE.md"), "MARKER-CONFIG-CLAUDE-MD\n");
  const steps = [
    { name: "WebSearch", input: { query: "meal planning app pricing", allowed_domains: ["example.invalid"] } },
    { name: "WebSearch", input: { query: "meal planning app pricing" } },
    { name: "WebFetch", input: { url: "https://unseen.example.invalid/", prompt: "list the prices" } },
    { name: "WebFetch", input: { url: "https://summary.example.invalid/", prompt: "list the prices" } },
    // Seen (host case and fragment normalised), but its name does not resolve: refused before any fetch.
    { name: "WebFetch", input: { url: "https://SHOP.example.invalid/pricing#plans", prompt: "list the prices" } },
  ];
  const log = [];
  const server = await standIn(steps, log);
  const events = [];
  try {
    const env = { PATH: "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "stand-in", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1" };
    const args = researchArgs({ settingsFile: f.settingsFile, mcpFile: f.mcpFile, model: "opus", prompt: "You are a test researcher." });
    const r = await runSession({ claude: CLAUDE, args, env, cwd: dir, input: analystInput("A pantry app for families."), stallMs: 150_000, allowApiKey: true, spawnFn: (cmd, a, o) => {
      const c = spawn(cmd, a, o);
      c.stdout.on("data", (d) => events.push(String(d)));
      return c;
    } });
    assert.equal(r.reason, null, `${r.reason} ${r.detail}`);
    assert.equal(r.result, "FINAL TEXT");
  } finally {
    server.close();
  }
  const init = events.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "system" && e.subtype === "init");
  assert.equal(checkInit(init, { allowApiKey: true }), null, JSON.stringify(init).slice(0, 600));
  // Claude Code 2.1.352 also sends a DeferredToolPlaceholder entry in the request (its own stub, not a session tool:
  // the init event lists only the two, and runSession stops the run on a tool_use of any other name).
  const main = log.filter((l) => !l.webSearch);
  for (const l of main) assert.deepEqual(l.tools.filter((t) => t !== "DeferredToolPlaceholder").sort(), ["WebFetch", "WebSearch"], "no other tool is offered to the model");
  for (const m of ["MARKER-USER-CLAUDE-MD", "MARKER-ANCESTOR-CLAUDE-MD", "MARKER-CONFIG-CLAUDE-MD"]) assert.ok(!log.some((l) => l.system.includes(m) || l.messages.includes(m)), m);
  // The one search that ran: its request carries the query alone (the search model sees nothing else), no filter.
  const searches = log.filter((l) => l.webSearch);
  assert.equal(searches.length, 1, "the query with a domain filter never reached the search");
  assert.equal(searches[0].webSearch.allowed_domains, undefined);
  assert.match(searches[0].messages, /Perform a web search for the query: meal planning app pricing"/);
  assert.doesNotMatch(searches[0].messages, /pantry/i, "the brief is not in the search request");
  const lines = (n) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  assert.deepEqual(lines("searches.jsonl").map((s) => s.query), ["meal planning app pricing"]);
  assert.deepEqual(lines("searched.jsonl"), [{ count: 2, results: 2 }], "both searches of the call, from the structured results");
  assert.deepEqual(lines("seen.jsonl").map((s) => s.url), ["https://shop.example.invalid/pricing", "https://blog.example.invalid/post"], "not the address in the summary text");
  assert.deepEqual(lines("fetches.jsonl").map((s) => s.url), ["https://shop.example.invalid/pricing"]);
  assert.deepEqual(lines("failed.jsonl").map((s) => s.url), ["https://shop.example.invalid/pricing"], "refused at the name lookup, listed as not read");
  assert.deepEqual(lines("opened.jsonl"), []);
  const said = main.map((l) => l.messages).join("\n");
  assert.match(said, /without domain filters/);
  assert.match(said, /search first/);
  assert.match(said, /does not resolve/);
});

// What Claude Code's page reader itself does with redirects (not the research hook, which refuses every local
// address: this check allows every call with a hook of its own, against local https pages with a throwaway
// certificate, NODE_EXTRA_CA_CERTS set for this check only, never for the research session).
test("binary: WebFetch follows a redirect to the same host or its www. variant, and reports one to another port or to http", { skip: skip || (!existsSync("/usr/bin/openssl") && "no openssl"), timeout: 180_000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { createServer: createTls } = await import("node:https");
  const f = folders("studio-rredir-");
  try {
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(f.root, "key.pem"), "-out", join(f.root, "cert.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:a.localhost,DNS:www.a.localhost", "-addext", "basicConstraints=critical,CA:TRUE"], { stdio: "ignore" });
    const tls = { key: readFileSync(join(f.root, "key.pem")), cert: readFileSync(join(f.root, "cert.pem")) };
    const hits = [];
    const page = (res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>TARGET PAGE</p>");
    };
    const other = createTls(tls, (req, res) => (hits.push(`other${req.url}`), page(res)));
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    const pages = createTls(tls, (req, res) => {
      hits.push(req.url);
      const P = pages.address().port;
      const to = { "/same": "/target", "/port": `https://a.localhost:${other.address().port}/target`, "/http": `http://a.localhost:${P}/target`, "/www": `https://www.a.localhost:${P}/target` }[req.url];
      if (to) {
        res.writeHead(302, { location: to });
        return res.end();
      }
      page(res);
    });
    await new Promise((r) => pages.listen(0, "127.0.0.1", r));
    const P = pages.address().port;
    const hook = join(f.root, "allow.mjs");
    writeFileSync(hook, `import { appendFileSync } from "node:fs"; let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { appendFileSync(${JSON.stringify(join(f.root, "events.jsonl"))}, s.trim() + "\\n"); const e = JSON.parse(s); if (e.hook_event_name === "PreToolUse") process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "test" } })); });`);
    const settings = { ...researchSettings({ node: process.execPath, dir: f.dir }), skipWebFetchPreflight: true };
    const cmd = `'${process.execPath}' '${hook}'`;
    for (const k of Object.keys(settings.hooks)) settings.hooks[k] = [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 30 }] }];
    writeFileSync(f.settingsFile, JSON.stringify(settings));
    const steps = ["/same", "/port", "/http", "/www"].map((p) => ({ name: "WebFetch", input: { url: `https://a.localhost:${P}${p}`, prompt: "what does it say" } }));
    const log = [];
    const server = await standIn(steps, log);
    try {
      const env = { PATH: "/usr/bin:/bin", HOME: f.home, CLAUDE_CONFIG_DIR: f.cfg, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "stand-in", NODE_EXTRA_CA_CERTS: join(f.root, "cert.pem"), DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1" };
      const args = researchArgs({ settingsFile: f.settingsFile, mcpFile: f.mcpFile, model: "opus", prompt: "You are a test researcher." });
      const r = await runSession({ claude: CLAUDE, args, env, cwd: f.dir, input: "read the pages", stallMs: 150_000, allowApiKey: true });
      assert.equal(r.reason, null, `${r.reason} ${r.detail}`);
    } finally {
      server.close();
      pages.close();
      other.close();
    }
    const posts = readFileSync(join(f.root, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.hook_event_name !== "PreToolUse");
    const outcome = Object.fromEntries(posts.map((e) => [new URL(e.tool_input.url).pathname, e.hook_event_name === "PostToolUse" ? (/REDIRECT DETECTED/.test(e.tool_response?.result ?? "") ? "reported" : `read ${e.tool_response?.code}`) : "failed"]));
    assert.deepEqual(outcome, { "/same": "read 200", "/port": "reported", "/http": "reported", "/www": "read 200" }, JSON.stringify(outcome));
    assert.deepEqual(hits.filter((h) => h.includes("target")), ["/target", "/target"], "the same-host and the www. redirect were followed, nothing on the other port");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

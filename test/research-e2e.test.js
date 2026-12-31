// Opt-in end-to-end check of the research session against the real Claude Code binary, with a local stand-in for
// the API and stand-in MCP servers (no network, no subscription use). It proves what lib/research.js relies on:
// the launch flags leave exactly the two MCP tools (denied ones vanish), skills and slash commands are empty, the
// mode is dontAsk, the real hook (lib/research-hook.js) is what allows a call, an address not seen in this run is
// refused, and none of the user's CLAUDE.md files load.
//
//   STUDIO_RESEARCH_E2E=1 [STUDIO_RESEARCH_E2E_CLAUDE=/opt/homebrew/bin/claude] node --test test/research-e2e.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInit, researchArgs, researchSettings, runSession } from "../lib/research.js";
import { analystInput } from "../lib/research-doc.js";
import { HOOK_VERSION } from "../lib/research-hook.js";

const CLAUDE = process.env.STUDIO_RESEARCH_E2E_CLAUDE ?? "/opt/homebrew/bin/claude";
const skip = process.env.STUDIO_RESEARCH_E2E !== "1" ? "set STUDIO_RESEARCH_E2E=1 to run (needs the claude binary)" : !existsSync(CLAUDE) ? `no claude at ${CLAUDE}` : false;

const FAKE_MCP = `import { createInterface } from "node:readline";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const names = process.argv[2].split(",");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: names.map((n) => ({ name: n, description: n, inputSchema: { type: "object", properties: { query: { type: "string" }, url: { type: "string" } } } })) } });
  else if (m.method === "tools/call") (process.env.CALLS && require("node:fs").appendFileSync(process.env.CALLS, JSON.stringify(m.params) + "\\n"), send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "1. Pricing\\n   URL: https://shop.example.org/pricing\\n2. Blog\\n   URL: https://blog.example.org/post" }] } }));
  else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

// The stand-in API: answers each request with the next scripted tool call while tools are offered, then text.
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
      log.push({ tools: (j.tools ?? []).map((t) => t.name), system: JSON.stringify(j.system ?? ""), messages: JSON.stringify(j.messages ?? []) });
      const block = (j.tools ?? []).length && i < steps.length ? { type: "tool_use", id: `toolu_${i}`, name: steps[i].name, input: steps[i++].input } : { type: "text", text: "FINAL TEXT" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: { id: `m${Date.now()}`, type: "message", role: "assistant", model: "claude-stand-in", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      ev("content_block_start", { index: 0, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } });
      ev("content_block_delta", { index: 0, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: block.type === "text" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
      ev("message_stop", {});
      res.end();
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

test("e2e: the research launch gives exactly the two tools, the hook decides, and no user instructions load", { skip, timeout: 180_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-re2e-")));
  const home = join(root, "home");
  const cfg = join(root, "cfg");
  const dir = join(root, "run");
  for (const d of [home, join(home, ".claude"), cfg, dir]) mkdirSync(d, { recursive: true });
  // Instructions the session must never see: the user's and an ancestor folder's CLAUDE.md, and the config dir's.
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "MARKER-USER-CLAUDE-MD\n");
  writeFileSync(join(root, "CLAUDE.md"), "MARKER-ANCESTOR-CLAUDE-MD\n");
  writeFileSync(join(cfg, "CLAUDE.md"), "MARKER-CONFIG-CLAUDE-MD\n");
  writeFileSync(join(dir, "hook.json"), JSON.stringify({ v: HOOK_VERSION }));
  writeFileSync(join(dir, "brief.txt"), "A pantry app for families.");
  const mcpJs = join(root, "mcp.mjs");
  writeFileSync(mcpJs, FAKE_MCP);
  const mcpFile = join(root, "mcp.json");
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { duckduckgo: { type: "stdio", command: process.execPath, args: [mcpJs, "search,fetch_content,expand_link"], env: {} }, fetch: { type: "stdio", command: process.execPath, args: [mcpJs, "fetch"], env: { CALLS: join(dir, "fetch-calls.jsonl") } } } }));
  const settingsFile = join(root, "settings.json");
  writeFileSync(settingsFile, JSON.stringify(researchSettings({ node: process.execPath, dir })));
  const steps = [
    { name: "mcp__duckduckgo__search", input: { query: "meal planning app pricing" } },
    { name: "mcp__fetch__fetch", input: { url: "https://unseen.example.net/" } },
    { name: "mcp__fetch__fetch", input: { url: "https://shop.example.org/pricing" } },
    // Allowed (the same address once normalised: host case, fragment), and the server must get the normalised form.
    { name: "mcp__fetch__fetch", input: { url: "https://SHOP.example.org/pricing#plans", max_length: 5000 } },
  ];
  const log = [];
  const server = await standIn(steps, log);
  const events = [];
  try {
    const env = { PATH: "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "stand-in", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1" };
    const args = researchArgs({ settingsFile, mcpFile, model: "opus", prompt: "You are a test researcher." });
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
  for (const l of log) assert.deepEqual(l.tools.filter((t) => t !== "DeferredToolPlaceholder").sort(), ["mcp__duckduckgo__search", "mcp__fetch__fetch"], "denied tools are not offered to the model");
  for (const m of ["MARKER-USER-CLAUDE-MD", "MARKER-ANCESTOR-CLAUDE-MD", "MARKER-CONFIG-CLAUDE-MD"]) assert.ok(!log.some((l) => l.system.includes(m) || l.messages.includes(m)), m);
  // The hook's records: the search ran, the unseen address was refused, the seen one was read.
  const lines = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  assert.deepEqual(lines("searches.jsonl").map((s) => s.query), ["meal planning app pricing"]);
  assert.deepEqual(lines("fetches.jsonl").map((s) => s.url), ["https://shop.example.org/pricing", "https://shop.example.org/pricing"]);
  assert.deepEqual(lines("opened.jsonl").map((s) => s.url), ["https://shop.example.org/pricing", "https://shop.example.org/pricing"]);
  // The hook's updatedInput reached the MCP server: the string checked is the string fetched.
  assert.deepEqual(lines("fetch-calls.jsonl").map((c) => c.arguments), [{ url: "https://shop.example.org/pricing" }, { url: "https://shop.example.org/pricing", max_length: 5000 }]);
  assert.ok(log.some((l) => /only read pages whose exact address|search first/.test(l.messages)), "the refusal reason reached the model");
});

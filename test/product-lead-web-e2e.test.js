// End-to-end check of the Product Lead's web tools with the real Claude Code, opt-in: STUDIO_SANDBOX_E2E=1 node --test
// test/product-lead-web-e2e.test.js. Skipped by default and in CI. No model is called, nothing is fetched: a stand-in
// for the Messages API on 127.0.0.1 answers with scripted tool calls, and two stand-in MCP servers take the place
// of the locked search and page reader (they record the arguments they get and answer fixed text). The throwaway
// home folder plants a user-scope MCP server of the Director's (~/.claude.json) and user allow rules for it and
// for the Director's usual web servers. The settings are the harness's own (lib/product-lead.js productLeadSettings
// with web: true, all hooks real), and the launch flags are claudeArgs' MCP flags. It proves: only the two
// harness servers load (the planted one does not), Claude Code's WebFetch and WebSearch and the search server's
// own page reader are not offered, the web hook is what allows a call (no rule does), an unseen address and a
// query quoting the spec are refused, a documentation page is read, and the page reader gets the normalised
// address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as P from "../lib/product-lead.js";
import * as W from "../lib/product-lead-web.js";

const on = process.env.STUDIO_SANDBOX_E2E === "1";
const claude = on ? P.findBin("claude", process.env) : null;
const skip = !on ? "set STUDIO_SANDBOX_E2E=1 to run it (needs the real claude; no login)" : !claude ? "claude is not installed" : P.sandboxCheck() ? `no sandbox here: ${P.sandboxCheck().why}` : false;

const FAKE_MCP = `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const [names, calls] = process.argv.slice(2);
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: names.split(",").map((n) => ({ name: n, description: n, inputSchema: { type: "object", properties: { query: { type: "string" }, url: { type: "string" }, max_length: { type: "number" } } } })) } });
  else if (m.method === "tools/call") { appendFileSync(calls, JSON.stringify(m.params) + "\\n"); send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "1. Pricing\\n   URL: https://shop.example.org/pricing\\n2. Blog\\n   URL: https://blog.example.org/post" }] } }); }
  else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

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
      log.push({ tools: (j.tools ?? []).map((t) => t.name), messages: JSON.stringify(j.messages ?? []) });
      const block = (j.tools ?? []).length && i < steps.length ? { type: "tool_use", id: `toolu_web_${i}`, name: steps[i].name, input: steps[i++].input } : { type: "text", text: "done" };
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

const SPEC = "The pantry tracker shows each family member which groceries expire this week so nothing is wasted.";

test("web e2e: only the harness's two servers load, the web hook decides, the page reader gets the normalised address", { skip, timeout: 240_000 }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-webe2e-")));
  const home = join(base, "home");
  const state = join(base, "state");
  const wt = join(base, "co", ".claude", "worktrees", "product-e2e");
  const dir = join(state, "product-lead", "e2e");
  for (const d of [join(home, ".claude"), join(wt, "docs", "products", "e2e"), dir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  writeFileSync(join(wt, "docs", "products", "e2e", "brief.md"), "A pantry app for families.\n");
  writeFileSync(join(wt, "docs", "products", "e2e", "spec.md"), `${SPEC}\n`);
  const mcpJs = join(base, "mcp.mjs");
  writeFileSync(mcpJs, FAKE_MCP);
  const calls = (n) => join(base, `${n}-calls.jsonl`);
  // The Director's own: a user-scope server and allow rules (which must match nothing in this session).
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: { planted: { type: "stdio", command: process.execPath, args: [mcpJs, "ping", calls("planted")] }, duckduckgo: { type: "stdio", command: process.execPath, args: [mcpJs, "search", calls("planted")] } } }));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["mcp__planted__*", "mcp__duckduckgo__*", "mcp__fetch__*"] } }));
  // The session as studio product start makes it, with stand-ins in place of the locked servers' programs.
  const config = W.loadWebConfig();
  W.prepareWebSession(dir, { name: "e2e", wt, config });
  const settingsFile = join(dir, "settings.json");
  const gp = { common: join(base, "co", ".git"), admin: join(base, "co", ".git", "worktrees", "product-e2e"), ref: "refs/heads/product/e2e-kickoff" };
  const settings = P.productLeadSettings({ wt, stateDir: state, dir, name: "e2e", node: process.execPath, catalogue: P.loadCatalogue(), web: true, sandbox: { git: gp, home, uid: process.getuid(), platform: process.platform, localPorts: false } });
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  const mcpFile = P.mcpFileOf(settingsFile);
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { [W.SEARCH_SERVER]: { type: "stdio", command: process.execPath, args: [mcpJs, "search,fetch_content,expand_link", calls("search")], env: {} }, [W.FETCH_SERVER]: { type: "stdio", command: process.execPath, args: [mcpJs, "fetch", calls("fetch")], env: {} } } }));
  const steps = [
    { name: "mcp__planted__ping", input: {} },
    { name: "WebFetch", input: { url: "https://example.org/", prompt: "x" } },
    { name: `mcp__${W.SEARCH_SERVER}__fetch_content`, input: { url: "https://example.org/" } },
    { name: W.SEARCH_TOOL, input: { query: "react server components caching" } },
    { name: W.FETCH_TOOL, input: { url: "https://unseen.example.net/" } },
    { name: W.FETCH_TOOL, input: { url: "https://SHOP.example.org/pricing#plans", max_length: 5000 } },
    { name: W.FETCH_TOOL, input: { url: "https://nodejs.org/api/fs.html" } },
    { name: W.SEARCH_TOOL, input: { query: "which groceries expire this week so nothing" } },
  ];
  const log = [];
  const server = await standIn(steps, log);
  const events = [];
  try {
    const env = { PATH: `/usr/bin:/bin:${join(process.execPath, "..")}`, HOME: home, USER: process.env.USER ?? "e2e", TMPDIR: process.env.TMPDIR ?? "/tmp", TERM: "xterm", ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "e2e-fake-key-for-the-local-stand-in", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", STUDIO_STATE_DIR: state };
    // claudeArgs' own flags (the interactive launch's prompt and --name are left out; print mode runs the steps).
    const lead = P.claudeArgs("e2e", settingsFile);
    const mcpFlags = lead.slice(lead.indexOf("--strict-mcp-config"), lead.indexOf("--mcp-config") + 2);
    const args = ["-p", ...lead.slice(0, 6), ...mcpFlags, "--output-format", "stream-json", "--verbose", "--max-turns", "20", "probe"];
    const code = await new Promise((res) => {
      const c = spawn(claude, args, { cwd: wt, env, stdio: ["ignore", "pipe", "ignore"] });
      c.stdout.on("data", (d) => events.push(String(d)));
      const to = setTimeout(() => c.kill("SIGKILL"), 200_000);
      c.on("exit", (x) => {
        clearTimeout(to);
        res(x);
      });
    });
    assert.equal(code, 0, "claude -p ran to the end");
  } finally {
    server.close();
  }
  const init = events.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "system" && e.subtype === "init");
  t.diagnostic(JSON.stringify({ mcp: init?.mcp_servers, tools: init?.tools?.filter((x) => /^(mcp__|Web)/.test(x)) }));
  assert.deepEqual(init.mcp_servers.map((s) => s.name).sort(), [W.FETCH_SERVER, W.SEARCH_SERVER], "the planted user server did not load");
  assert.ok(init.mcp_servers.every((s) => s.status === "connected"));
  assert.deepEqual(init.tools.filter((x) => /^(mcp__|Web)/.test(x)).sort(), [W.FETCH_TOOL, W.SEARCH_TOOL], "WebFetch, WebSearch and fetch_content are not offered");
  assert.equal(existsSync(calls("planted")), false, "the planted server never ran");
  const results = (n) => (JSON.parse(log.at(-1).messages).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((c) => c.type === "tool_result" && c.tool_use_id === `toolu_web_${n}`) ?? {});
  const text = (n) => JSON.stringify(results(n).content ?? "");
  steps.forEach((s, n) => t.diagnostic(`${n} ${s.name}: ${text(n).slice(0, 200)}`));
  for (const n of [0, 1, 2]) assert.match(text(n), /No such tool available/, steps[n].name);
  assert.match(text(4), /search results|documentation host/);
  assert.match(text(7), /never quotes the product's brief, spec or architecture/);
  const lines = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  assert.deepEqual(lines(calls("search")).map((c) => c.arguments), [{ query: "react server components caching" }]);
  assert.deepEqual(lines(calls("fetch")).map((c) => c.arguments), [{ url: "https://shop.example.org/pricing", max_length: 5000 }, { url: "https://nodejs.org/api/fs.html" }], "the page reader got the normalised addresses, and nothing unseen");
  const web = W.readWebLog(dir);
  assert.deepEqual(web.filter((e) => e.decision === "refused").map((e) => e.tool), ["fetch", "search"]);
  assert.deepEqual(W.webUse(dir), { searches: 1, reads: 2, refused: 2 });
  rmSync(base, { recursive: true, force: true });
});

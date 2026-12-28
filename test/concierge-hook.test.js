import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decide, run, TELEGRAM } from "../lib/concierge-hook.js";

const hook = resolve("lib/concierge-hook.js");

function home() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "studio-hook-")));
  const c = join(dir, "concierge");
  mkdirSync(join(c, "replies"), { recursive: true });
  writeFileSync(join(c, "open-questions.json"), "{}");
  writeFileSync(join(c, "CLAUDE.md"), "x");
  return { dir, c };
}
const call = (tool_name, tool_input) => ({ session_id: "s", hook_event_name: "PreToolUse", tool_name, tool_input });

test("reply: allowed without files, blocked with any files value", () => {
  const { c } = home();
  assert.equal(decide(call(`${TELEGRAM}reply`, { chat_id: "1", text: "Recorded Q-1" }), c), null);
  assert.equal(decide(call(`${TELEGRAM}reply`, { chat_id: "1", text: "x", files: [] }), c), null);
  for (const files of [["/etc/passwd"], [join(c, "CLAUDE.md")], "/etc/passwd", null, {}, [""], 0]) {
    assert.match(decide(call(`${TELEGRAM}reply`, { chat_id: "1", text: "x", files }), c), /never sends files/, JSON.stringify(files));
  }
  assert.equal(decide(call(`${TELEGRAM}react`, { chat_id: "1", message_id: "2", emoji: "👍" }), c), null);
});

test("every other MCP tool is blocked, telegram download and edit included", () => {
  const { c } = home();
  for (const t of [`${TELEGRAM}download_attachment`, `${TELEGRAM}edit_message`, "mcp__duckduckgo__search", "mcp__plugin_other_x__upload", "mcp__claude_ai_Drive__create", "mcp__", "mcp__plugin_telegram_telegram__replyx"]) {
    assert.match(decide(call(t, {}), c), /not available/, t);
  }
});

test("built-in tools: shell, web, agents and edits are blocked; Read and Write only on the concierge files", () => {
  const { dir, c } = home();
  for (const t of ["Bash", "PowerShell", "WebFetch", "WebSearch", "Task", "Agent", "Skill", "Edit", "MultiEdit", "NotebookEdit", "SlashCommand"]) {
    assert.match(decide(call(t, { command: "ls" }), c), /not available/, t);
  }
  assert.equal(decide(call("Read", { file_path: join(c, "open-questions.json") }), c), null);
  assert.equal(decide(call("Read", { file_path: join(c, "CLAUDE.md") }), c), null);
  for (const f of [join(dir, "secret.txt"), join(c, "replies", "Q-1.json"), join(c, "..", "concierge", "..", "x"), "relative.json", join(c, "open-questions.json.bak")]) {
    assert.ok(decide(call("Read", { file_path: f }), c), f);
  }
  assert.equal(decide(call("Write", { file_path: join(c, "replies", "Q-1-ab12.json"), content: "{}" }), c), null);
  for (const f of [join(c, "CLAUDE.md"), join(c, "replies", ".hidden.json"), join(c, "replies", "x.txt"), join(c, "replies", "sub", "x.json"), join(c, "replies", "..", "open-questions.json"), join(dir, "x.json"), "/tmp/x.json"]) {
    assert.ok(decide(call("Write", { file_path: f, content: "{}" }), c), f);
  }
  // A symlinked directory inside replies does not lead outside.
  mkdirSync(join(dir, "elsewhere"));
  symlinkSync(join(dir, "elsewhere"), join(c, "replies", "link"));
  assert.ok(decide(call("Write", { file_path: join(c, "replies", "link", "x.json"), content: "{}" }), c));
  assert.equal(decide(call("TodoWrite", { todos: [] }), c), null, "harmless built-ins are left to the permission rules");
});

test("fail closed: unreadable input, missing names, bad shapes and a broken config all block", () => {
  const { c } = home();
  for (const input of [null, [], "x", {}, { tool_name: "" }, { tool_name: 5 }, { tool_name: "Read", tool_input: null }, { tool_name: "Read", tool_input: [] }, { tool_name: "Read" }, { tool_name: "Write", tool_input: { file_path: 7 } }]) {
    assert.ok(decide(input, c), JSON.stringify(input));
  }
  assert.ok(decide(call("TodoWrite", {}), "relative/dir"));
  assert.ok(decide(call("Read", { file_path: "/x/y" }), "/does/not/exist"));
  const errs = [];
  assert.equal(run([c], "{not json", { err: (s) => errs.push(s) }), 2);
  assert.match(errs.join(""), /could not read the tool call/);
  assert.equal(run([c], JSON.stringify(call("Bash", { command: "id" })), { err: (s) => errs.push(s) }), 2);
  assert.equal(run([c], JSON.stringify(call(`${TELEGRAM}reply`, { chat_id: "1", text: "ok" })), { err: () => {} }), 0);
});

test("the script itself: exit 2 with a reason on stderr to block, 0 to allow", () => {
  const { c } = home();
  const exec = (payload, args = [c]) => spawnSync(process.execPath, [hook, ...args], { input: payload, encoding: "utf8" });
  const blocked = exec(JSON.stringify(call(`${TELEGRAM}reply`, { chat_id: "1", text: "x", files: ["/etc/hosts"] })));
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /never sends files/);
  assert.equal(blocked.stdout, "");
  const ok = exec(JSON.stringify(call(`${TELEGRAM}reply`, { chat_id: "1", text: "Recorded" })));
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout + ok.stderr, "");
  assert.equal(exec("").status, 2, "empty stdin");
  assert.equal(exec("garbage").status, 2);
  assert.equal(exec(JSON.stringify(call("Read", { file_path: join(c, "CLAUDE.md") })), []).status, 2, "no concierge dir argument");
});

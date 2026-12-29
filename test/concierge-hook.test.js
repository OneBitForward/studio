import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decide, run, TELEGRAM, ANSWER_MAX, CONTENT_MAX } from "../lib/concierge-hook.js";
import { LIMITS } from "../lib/director.js";

const hook = resolve("lib/concierge-hook.js");
const ID = "111111111";

function home() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "studio-hook-")));
  const c = join(dir, "concierge");
  mkdirSync(join(c, "replies"), { recursive: true });
  writeFileSync(join(c, "open-questions.json"), "{}");
  writeFileSync(join(c, "CLAUDE.md"), "x");
  return { dir, c };
}
const call = (tool_name, tool_input) => ({ session_id: "s", hook_event_name: "PreToolUse", tool_name, tool_input });
const GOOD = (ref, answer = "B") => JSON.stringify({ ref, answer });
const reply = (extra = {}) => call(`${TELEGRAM}reply`, { chat_id: ID, text: "Noted Q-1", ...extra });

test("reply: only chat_id, text, reply_to and format, and only to the Director", () => {
  const { c } = home();
  assert.equal(decide(reply(), c, ID), null);
  assert.equal(decide(reply({ reply_to: "12", format: "text" }), c, ID), null);
  // Strict types: chat_id a string equal to the Director, text a string, format a plugin value,
  // reply_to and message_id digit strings.
  assert.match(decide(call(`${TELEGRAM}reply`, { chat_id: Number(ID), text: "x" }), c, ID), /only go to the Director/, "numeric chat id");
  for (const bad of [{ text: 5 }, { text: "" }, { text: "x".repeat(5000) }, { format: "html" }, { format: 1 }, { reply_to: 12 }, { reply_to: "12a" }]) {
    assert.ok(decide(reply(bad), c, ID), JSON.stringify(bad));
  }
  assert.equal(decide(reply({ format: "markdownv2" }), c, ID), null);
  for (const bad of [{ message_id: 2, emoji: "👍" }, { message_id: "x", emoji: "👍" }, { message_id: "2", emoji: "" }, { message_id: "2" }]) {
    assert.ok(decide(call(`${TELEGRAM}react`, { chat_id: ID, ...bad }), c, ID), JSON.stringify(bad));
  }
  for (const files of [["/etc/passwd"], [], "/etc/passwd", null, {}, [""], 0]) {
    assert.match(decide(reply({ files }), c, ID), /never sends files/, JSON.stringify(files));
  }
  for (const k of ["attachments", "photo", "document", "parse_mode", "reply_markup", "__proto__x"]) {
    assert.match(decide(reply({ [k]: "x" }), c, ID), /is not allowed/, k);
  }
  assert.match(decide(reply({ chat_id: "222222222" }), c, ID), /only go to the Director/);
  assert.match(decide(call(`${TELEGRAM}reply`, { text: "x" }), c, ID), /only go to the Director/);
  assert.match(decide(call(`${TELEGRAM}reply`), c, ID), /needs arguments/);
  assert.equal(decide(call(`${TELEGRAM}react`, { chat_id: ID, message_id: "2", emoji: "👍" }), c, ID), null);
  assert.match(decide(call(`${TELEGRAM}react`, { chat_id: "9", message_id: "2", emoji: "👍" }), c, ID), /Director/);
  assert.match(decide(call(`${TELEGRAM}react`, { chat_id: ID, files: ["/x"] }), c, ID), /never sends files/);
});

test("deny by default: every other tool, MCP or built-in, known or not, is blocked", () => {
  const { c } = home();
  for (const t of [
    `${TELEGRAM}download_attachment`, `${TELEGRAM}edit_message`, "mcp__duckduckgo__search", "mcp__plugin_other_x__upload",
    "mcp__claude_ai_Drive__create", "mcp__", `${TELEGRAM}replyx`, "Bash", "PowerShell", "WebFetch", "WebSearch", "Task", "Agent",
    "Skill", "Edit", "MultiEdit", "NotebookEdit", "SlashCommand", "TodoWrite", "Glob", "Grep", "LS", "SomeFutureTool",
  ]) {
    assert.match(decide(call(t, { command: "ls" }), c, ID), /not available/, t);
  }
});

test("Read and Write only on the concierge files; Write only creates new files", () => {
  const { dir, c } = home();
  assert.equal(decide(call("Read", { file_path: join(c, "open-questions.json") }), c, ID), null);
  assert.equal(decide(call("Read", { file_path: join(c, "CLAUDE.md") }), c, ID), null);
  // Any ".." segment is refused, even one that resolves back to an allowed file; a symlink to an
  // allowed name that points elsewhere is refused because the full target is resolved.
  assert.match(decide(call("Read", { file_path: `${c}/../concierge/CLAUDE.md` }), c, ID), /may not contain \.\./);
  assert.match(decide(call("Write", { file_path: `${c}/replies/../replies/x.json` }), c, ID), /may not contain \.\./);
  writeFileSync(join(dir, "secret.txt"), "s");
  symlinkSync(join(dir, "secret.txt"), join(c, "replies", "open-questions.json"));
  assert.ok(decide(call("Read", { file_path: join(c, "replies", "open-questions.json") }), c, ID));
  for (const f of [join(dir, "secret.txt"), join(c, "replies", "Q-1.json"), "relative.json", join(c, "open-questions.json.bak")]) {
    assert.ok(decide(call("Read", { file_path: f }), c, ID), f);
  }
  assert.equal(decide(call("Write", { file_path: join(c, "replies", "Q-1-ab12.json"), content: GOOD("Q-1") }), c, ID), null);
  for (const f of [join(c, "CLAUDE.md"), join(c, "replies", ".hidden.json"), join(c, "replies", "x.txt"), join(c, "replies", "sub", "x.json"), join(c, "replies", "..", "open-questions.json"), join(dir, "x.json"), "/tmp/x.json"]) {
    assert.ok(decide(call("Write", { file_path: f, content: "{}" }), c, ID), f);
  }
  // Existing files and symlinks are refused: only new files may be created.
  writeFileSync(join(c, "replies", "Q-2-old.json"), "{}");
  assert.match(decide(call("Write", { file_path: join(c, "replies", "Q-2-old.json"), content: "{}" }), c, ID), /only create new/);
  symlinkSync(join(dir, "elsewhere-target.json"), join(c, "replies", "Q-4-dangling.json"));
  assert.match(decide(call("Write", { file_path: join(c, "replies", "Q-4-dangling.json"), content: "{}" }), c, ID), /only create new/, "a dangling symlink");
  assert.match(decide(call("Write", { file_path: join(c, "replies", "Q-3-a.json"), content: GOOD("Q-3") }), c, ID, { isAbsent: () => false }), /only create new/);
  // A symlinked directory inside replies does not lead outside.
  mkdirSync(join(dir, "elsewhere"));
  symlinkSync(join(dir, "elsewhere"), join(c, "replies", "link"));
  assert.ok(decide(call("Write", { file_path: join(c, "replies", "link", "x.json"), content: "{}" }), c, ID));
});

test("fail closed: unreadable input, missing names, bad shapes and a broken config all block", () => {
  const { c } = home();
  for (const input of [null, [], "x", {}, { tool_name: "" }, { tool_name: 5 }, { tool_name: "Read", tool_input: null }, { tool_name: "Read", tool_input: [] }, { tool_name: "Read" }, { tool_name: "Write", tool_input: { file_path: 7 } }]) {
    assert.ok(decide(input, c, ID), JSON.stringify(input));
  }
  assert.match(decide(reply(), "relative/dir", ID), /misconfigured/);
  assert.match(decide(reply(), c, undefined), /misconfigured/);
  assert.match(decide(reply(), c, "12ab"), /misconfigured/);
  assert.ok(decide(call("Read", { file_path: "/x/y" }), "/does/not/exist", ID));
  const errs = [];
  assert.equal(run([c, ID], "{not json", { err: (s) => errs.push(s) }), 2);
  assert.match(errs.join(""), /could not read the tool call/);
  assert.equal(run([c, ID], JSON.stringify(call("Bash", { command: "id" })), { err: (s) => errs.push(s) }), 2);
  assert.equal(run([c, ID], JSON.stringify(reply()), { err: () => {} }), 0);
  assert.equal(run([c], JSON.stringify(reply()), { err: () => {} }), 2, "no Director ID argument");
});

test("the script itself: exit 2 with a reason on stderr to block, 0 to allow", () => {
  const { c } = home();
  const exec = (payload, args = [c, ID]) => spawnSync(process.execPath, [hook, ...args], { input: payload, encoding: "utf8" });
  const blocked = exec(JSON.stringify(reply({ files: ["/etc/hosts"] })));
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /never sends files/);
  assert.equal(blocked.stdout, "");
  const ok = exec(JSON.stringify(reply()));
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout + ok.stderr, "");
  assert.equal(exec("").status, 2, "empty stdin");
  assert.equal(exec("garbage").status, 2);
  assert.equal(exec(JSON.stringify(reply()), []).status, 2, "no arguments");
});

test("the generated command blocks when node or the script is missing (|| exit 2)", () => {
  const { c } = home();
  const sh = (cmd, payload) => spawnSync("/bin/sh", ["-c", cmd], { input: payload, encoding: "utf8" });
  const good = `'${process.execPath}' '${hook}' '${c}' '${ID}' || exit 2`;
  assert.equal(sh(good, JSON.stringify(reply())).status, 0);
  assert.equal(sh(good, JSON.stringify(reply({ files: ["/etc/hosts"] }))).status, 2);
  assert.equal(sh(`'/nonexistent/node' '${hook}' '${c}' '${ID}' || exit 2`, JSON.stringify(reply())).status, 2, "missing node: 127 becomes 2");
  assert.equal(sh(`'${process.execPath}' '/nonexistent/hook.js' '${c}' '${ID}' || exit 2`, JSON.stringify(reply())).status, 2, "missing script: 1 becomes 2");
  assert.equal(sh(`'/nonexistent/node' '${hook}' '${c}' '${ID}'`, JSON.stringify(reply())).status, 127, "without the guard Claude Code would let it through");
});

test("Write: only a new replies/<ref>-<suffix>.json whose content is exactly {ref, answer} for that ref", () => {
  const { c } = home();
  const w = (name, content, extra = {}) => decide(call("Write", { file_path: join(c, "replies", name), content, ...extra }), c, ID);
  assert.equal(w("Q-12-k3v9q2.json", GOOD("Q-12")), null);
  assert.equal(w("Q-12-k3v9q2.json", '{"answer": "yes", "ref": "Q-12"}'), null, "key order does not matter");
  assert.equal(w("Q-3-x.json", GOOD("Q-3", "a".repeat(ANSWER_MAX))), null);
  // The limits are the ones the harness applies when it ingests.
  assert.equal(ANSWER_MAX, LIMITS.answer);
  assert.equal(CONTENT_MAX, LIMITS.replyFile);
  // Names: a ref, a dash, letters and digits.
  for (const name of ["Q-12.json", "x.json", "Q-0-ab.json", "Q-12-a_b.json", "Q-12-a.b.json", "Q-12-.json", "q-12-ab.json", "Q-12-ab.JSON", `Q-12-${"a".repeat(33)}.json`]) {
    assert.match(w(name, GOOD("Q-12")), /replies\/<ref>-<letters and digits>\.json/, name);
  }
  // Content: exactly the reply shape, the ref in the name, a short non-empty answer.
  const bad = [
    [GOOD("Q-13"), /match the ref in its name/],
    ['{"ref": "Q-12"}', /exactly "ref" and "answer"/],
    ['{"ref": "Q-12", "answer": "B", "source": "dashboard"}', /exactly "ref" and "answer"/],
    ['{"ref": "Q-12", "answer": "B", "confirm": {}}', /exactly "ref" and "answer"/],
    ['{"ref": "Q-12", "answer": 2}', /answer must be text/],
    ['{"ref": "Q-12", "answer": "   "}', /answer must be text/],
    [GOOD("Q-12", "a".repeat(ANSWER_MAX + 1)), /answer must be text/],
    ['["Q-12", "B"]', /one JSON object/],
    ["null", /one JSON object/],
    ["not json", /must be JSON/],
    ["", /one short JSON object/],
    [undefined, /one short JSON object/],
    [7, /one short JSON object/],
    [`${GOOD("Q-12")}${" ".repeat(CONTENT_MAX)}`, /one short JSON object/],
  ];
  for (const [content, re] of bad) assert.match(w("Q-12-ab.json", content), re, String(content).slice(0, 60));
  // Only file_path and content: no other Write argument gets through.
  assert.match(w("Q-12-ab.json", GOOD("Q-12"), { mode: "append" }), /Write argument mode is not allowed/);
  // The edit tools are never available, whatever the path, so an existing reply cannot be changed.
  for (const t of ["Edit", "MultiEdit", "NotebookEdit"]) {
    assert.match(decide(call(t, { file_path: join(c, "replies", "Q-12-ab.json"), old_string: "B", new_string: "A" }), c, ID), /not available/, t);
  }
});

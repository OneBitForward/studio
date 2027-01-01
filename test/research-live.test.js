import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHANGES_HEADING, HEADINGS } from "../lib/research-doc.js";
import { TOOLS } from "../lib/research-backend.js";
import { counterFile, liveConfig, liveRunsToday, main, MAX } from "../selftest/research-live.js";

const NODE = process.execPath;
const tmp = (p) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const INIT = { type: "system", subtype: "init", tools: [...TOOLS], skills: [], slash_commands: [], plugins: [], agents: ["claude"], permissionMode: "dontAsk", mcp_servers: [], apiKeySource: "none" };
const ANSWER = [CHANGES_HEADING, ...HEADINGS].map((h) => `## ${h}\n${h === "Recommendation" ? "go: people forget renewals (source: https://a.example.com/)." : `About ${h}.`}`).join("\n\n");

// A fake claude: `auth status` says signed in; a session writes the hook's records as told and answers.
function fakeClaude(session) {
  const f = join(tmp("studio-rl-bin-"), "claude");
  writeFileSync(f, `#!${NODE}\nconst fs = require("fs");\nconst out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\nif (process.argv.includes("auth")) { out({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }); process.exit(0); }\nfs.writeFileSync(require("path").join(process.env.CLAUDE_CONFIG_DIR, "args.json"), JSON.stringify({ argv: process.argv.slice(2), cfg: process.env.CLAUDE_CONFIG_DIR, cwd: process.cwd() }));\nlet input = ""; process.stdin.on("data", (d) => (input += d)); process.stdin.on("end", () => {\nconst INIT = ${JSON.stringify(INIT)}; const ANSWER = ${JSON.stringify(ANSWER)};\n${session}\n});\n`);
  chmodSync(f, 0o755);
  return f;
}
const GOOD = `fs.writeFileSync(require("path").join(process.env.CLAUDE_CONFIG_DIR, "input.txt"), input); fs.writeFileSync("searches.jsonl", JSON.stringify({ query: "document expiry reminder apps" }) + "\\n"); fs.writeFileSync("searched.jsonl", JSON.stringify({ count: 2, results: 3 }) + "\\n"); fs.writeFileSync("opened.jsonl", JSON.stringify({ url: "https://a.example.com/" }) + "\\n"); fs.writeFileSync("refused.jsonl", JSON.stringify({ tool: "WebSearch", reason: "the research uses mode \\"standard\\" only", keys: ["mode"] }) + "\\n"); out(INIT); out({ type: "assistant", message: { content: [{ type: "tool_use", name: "WebSearch", input: { query: "secret" } }, { type: "tool_use", name: "WebFetch" }] } }); out({ type: "result", subtype: "success", result: ANSWER });`;

function world() {
  const st = tmp("studio-rl-st-");
  mkdirSync(join(st, "research", "claude"), { recursive: true });
  return { st, argsFile: join(st, "research", "claude", "args.json") };
}
async function run(session, w = world(), argv = []) {
  const lines = [];
  const code = await main(argv, { env: { PATH: process.env.PATH, HOME: process.env.HOME, STUDIO_STATE_DIR: w.st }, out: (s) => lines.push(s), claude: fakeClaude(session) });
  return { code, lines, w };
}

test("research-live: the approved record holds the fixed brief; limits never exceed 5, 5 and 10 a day", () => {
  const c = liveConfig();
  assert.match(c.approved, /^Live research self-test, Product Director, 2026-12-31 \(approved, Q-22\): /);
  assert.deepEqual(c.limits, { searches: 5, pages: 5, runsPerDay: 10 });
  assert.match(c.approved, / Daily limit raised to 10 runs, Product Director, 2026-12-31 \(approved, Q-23\)\.$/);
  const raw = JSON.parse(readFileSync(new URL("../config/research-live.json", import.meta.url), "utf8"));
  const wide = liveConfig(JSON.stringify({ ...raw, limits: { searches: 50, pages: 99, runsPerDay: 100 } }));
  assert.deepEqual(wide.limits, MAX);
  assert.throws(() => liveConfig(JSON.stringify({ brief: c.brief })), /no recorded approval/);
  // The fixed guidance and stand-in previous document: generic, no address, no product data.
  assert.match(c.guidance, /^Self-test guidance for a repeat run: /);
  assert.doesNotMatch(`${c.guidance}\n${raw.previousDocument}`, /https?:|www\.|@/);
  assert.match(c.previous.text, /^## Who has the problem\n/);
  assert.throws(() => liveConfig(JSON.stringify({ ...raw, guidance: " " })), /no fixed guidance/);
  assert.throws(() => liveConfig(JSON.stringify({ ...raw, previousDocument: "no headings" })), /no fixed previous document/);
});

test("research-live: takes no argument at all (never a product or a brief)", async () => {
  for (const argv of [["reminders"], ["--brief", "x"], ["--product", "reminders"]]) {
    const r = await run(GOOD, world(), argv);
    assert.equal(r.code, 2);
    assert.match(r.lines[0], /takes no arguments/);
    assert.equal(existsSync(counterFile(r.w.st)), false, "nothing counted, nothing run");
  }
});

test("research-live: a good run passes every step with the real launch, the research login and a throwaway folder", async () => {
  const { code, lines, w } = await run(GOOD);
  assert.equal(code, 0, lines.join("\n"));
  assert.deepEqual(lines.map((l) => l.slice(4, 8)).slice(0, 6), ["PASS", "PASS", "PASS", "PASS", "PASS", "PASS"]);
  assert.match(lines[1], /1 call accepted by the hook, 1 answered with results, 2 searches run by the service/);
  assert.match(lines[3], /refused calls: 1 \(the research uses mode "standard" only\); tool calls the model made: WebSearch 1, WebFetch 1$/);
  assert.ok(!lines.join("\n").includes("secret"), "never a tool input");
  assert.match(lines[4], /guided repeat run, 11 of 11 headings \(with "Changes since the previous run"\), 1 source read in this run/);
  const input = readFileSync(join(w.st, "research", "claude", "input.txt"), "utf8");
  assert.match(input, /The Director's guidance for this run follows[^]*\n> Self-test guidance for a repeat run: /);
  assert.match(input, /=== BEGIN EARLIER FINDINGS [0-9a-f]{32} ===\n> ## Who has the problem\n/);
  assert.match(lines.at(-1), /^selftest research-live: PASS \(6 of 6 steps/);
  const a = JSON.parse(readFileSync(w.argsFile, "utf8"));
  assert.equal(a.cfg, join(w.st, "research", "claude"), "the research session's own login");
  assert.deepEqual([a.argv[a.argv.indexOf("--model") + 1], a.argv[a.argv.indexOf("--tools") + 1], a.argv[a.argv.indexOf("--mcp-config") + 1].length > 0], ["sonnet", "WebSearch,WebFetch", true]);
  assert.ok(a.argv.join(" ").includes("At most 5 search calls and 5 page reads"), "the hard limits reach the prompt");
  assert.equal(existsSync(a.cwd), false, "the throwaway folder is removed");
  assert.deepEqual(readdirSync(join(w.st, "research")).sort(), ["claude", "selftest-live.jsonl"], "no product's research state is written");
  assert.ok(!lines.join("\n").includes("About Who"), "no document content printed");
});

test("research-live: no search answered, no page read, a bad document or a widened session fail, and cleanup still runs", async () => {
  const none = await run(`out(INIT); out({ type: "result", subtype: "success", result: ANSWER });`);
  assert.equal(none.code, 1);
  assert.deepEqual(none.lines.slice(0, 3).map((l) => l.slice(4, 8)), ["PASS", "FAIL", "FAIL"]);
  assert.match(none.lines[5], /PASS {2}cleanup/);
  const wide = await run(GOOD.replace("out(INIT)", "out({ ...INIT, tools: [...INIT.tools, \"Bash\"] })"));
  assert.equal(wide.code, 1);
  assert.match(wide.lines[0], /FAIL/);
  const bad = await run(GOOD.replace("result: ANSWER", "result: \"## Recommendation\\nmaybe\""));
  assert.equal(bad.code, 1);
  assert.match(bad.lines[4], /FAIL {2}document: refused/);
});

test("research-live: at most 10 runs in 24 hours, counted in the real state folder before the run", async () => {
  const w = world();
  const now = Date.now();
  writeFileSync(counterFile(w.st), [now - 25 * 3600_000, ...Array.from({ length: 10 }, (_, i) => now - 3600_000 + i * 1000)].map((t) => JSON.stringify({ ts: new Date(t).toISOString() })).join("\n") + "\n");
  assert.equal(liveRunsToday(w.st, now), 10);
  const r = await run(GOOD, w);
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /10 live research self-tests ran in the last 24 hours \(at most 10\)/);
  assert.equal(existsSync(w.argsFile), false, "no session started");
});

test("research-live: a session that is not signed in fails at setup and is not counted", async () => {
  const w = world();
  const lines = [];
  const f = join(tmp("studio-rl-bin-"), "claude");
  writeFileSync(f, `#!${NODE}\nprocess.stdout.write(JSON.stringify({ loggedIn: false }));\n`);
  chmodSync(f, 0o755);
  assert.equal(await main([], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: w.st }, out: (s) => lines.push(s), claude: f }), 1);
  assert.match(lines[0], /FAIL {2}setup: .*not signed in/);
  assert.equal(existsSync(counterFile(w.st)), false);
});

test("research-live: a model-written detail is printed only as a key name; an unreadable or oversized counter is the limit", async () => {
  const outside = await run(`out(INIT); out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash\\u001b[31m<x>\\nPASS  fake" }] } }); setTimeout(() => {}, 3000);`);
  assert.equal(outside.code, 1);
  const doc = outside.lines.find((l) => l.includes("document:"));
  assert.match(doc, /FAIL {2}document: the session ended tool-outside \(Bash\?\?31m\?x\?\?PASS\?\?fake\)$/);
  assert.ok(!outside.lines.join("\n").includes("\u001b"));
  const big = world();
  writeFileSync(counterFile(big.st), "x".repeat(300 * 1024));
  assert.equal(liveRunsToday(big.st), Infinity);
  const r1 = await run(GOOD, big);
  assert.match(r1.lines[0], /FAIL {2}setup: the self-test's daily counter cannot be read, so it counts as the limit reached/);
  const odd = world();
  mkdirSync(counterFile(odd.st));
  assert.equal((await run(GOOD, odd)).code, 1);
  assert.equal(existsSync(odd.argsFile), false, "no session started");
});

test("research-live: two self-tests at once never both take the last run of the day", async () => {
  const w = world();
  const now = Date.now();
  writeFileSync(counterFile(w.st), Array.from({ length: 9 }, (_, i) => i + 1).map((i) => JSON.stringify({ ts: new Date(now - i * 1000).toISOString() })).join("\n") + "\n");
  const [a, b] = await Promise.all([run(GOOD, w), run(GOOD, w)]);
  assert.deepEqual([a.code, b.code].sort(), [0, 1]);
  assert.equal(liveRunsToday(w.st), 10);
});

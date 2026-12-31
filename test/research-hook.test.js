import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FETCH_TOOL, HOOK_VERSION, SEARCH_TOOL, appendRecord, loadRun, postToolUse, preToolUse } from "../lib/research-hook.js";
import { configDir, productDir, venvDir, DAILY_RUNS, DAY_MS, ResearchError, ensureProductDir, readDocument, readSmall, readStatus, recordStart, runsToday, statusLine, writePrivate, writeStatus } from "../lib/research-state.js";

const HOOK = new URL("../lib/research-hook.js", import.meta.url).pathname;
const BRIEF = "A pantry app that tells families what to cook tonight from what is already in the fridge.";

function runDir() {
  const dir = mkdtempSync(join(tmpdir(), "studio-rh-"));
  writeFileSync(join(dir, "hook.json"), JSON.stringify({ v: HOOK_VERSION }));
  writeFileSync(join(dir, "brief.txt"), BRIEF);
  return dir;
}
const pre = (dir, tool_name, tool_input) => preToolUse({ hook_event_name: "PreToolUse", tool_name, tool_input }, dir).hookSpecificOutput;
const results = (...urls) => [{ type: "text", text: urls.map((u, i) => `${i + 1}. Title ${i}\n   URL: ${u}\n   Summary: something`).join("\n") }];

test("hook: a search runs only when the hook allows it, for a clean query, with no limit on how many", () => {
  const dir = runDir();
  assert.deepEqual(pre(dir, SEARCH_TOOL, { query: "meal planning app pricing", max_results: 10 }), { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "a search query that passed the checks" });
  assert.equal(pre(dir, SEARCH_TOOL, { query: "family recipe app competitors", region: "us-en" }).permissionDecision, "allow");
  // Far past the old cap of 20: every clean query is still allowed, and recorded once.
  for (let i = 0; i < 300; i++) assert.equal(pre(dir, SEARCH_TOOL, { query: `grocery app market size ${i}` }).permissionDecision, "allow", `search ${i}`);
  assert.equal(readFileSync(join(dir, "searches.jsonl"), "utf8").trim().split("\n").length, 302);
  const deny = (input, re) => {
    const d = pre(runDir(), SEARCH_TOOL, input);
    assert.equal(d.permissionDecision, "deny", JSON.stringify(input));
    assert.match(d.permissionDecisionReason, re);
  };
  deny({ query: "tells families what to cook tonight from" }, /never quotes the brief/);
  deny({ query: "a", extra: 1 }, /query, max_results and region only/);
  deny({ query: "a", max_results: 21 }, /max_results is 1 to 20/);
  deny({ query: "a", max_results: "5" }, /max_results/);
  deny({ query: "a", region: "../x" }, /region is a code/);
  deny({ query: "see https://x.example.com" }, /web address/);
  // A denied query is not recorded (so it is not counted, nor listed as sent).
  const d2 = runDir();
  pre(d2, SEARCH_TOOL, { query: "mail me at a@b.example" });
  pre(d2, SEARCH_TOOL, { query: "x".repeat(201) });
  assert.equal(lstatSync(join(d2, "searches.jsonl"), { throwIfNoEntry: false }), undefined);
  assert.equal(pre(d2, SEARCH_TOOL, { query: "meal kits pricing" }).permissionDecision, "allow");
});

test("hook: a page is read only at an exact address from this run's results or pages, with no limit on how many", () => {
  const dir = runDir();
  assert.match(pre(dir, FETCH_TOOL, { url: "https://shop.example.com/pricing" }).permissionDecisionReason, /search first/, "nothing seen yet");
  postToolUse({ tool_name: SEARCH_TOOL, tool_input: { query: "x" }, tool_response: results("https://shop.example.com/pricing", "https://blog.example.com/post#top") }, dir);
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://shop.example.com/pricing", max_length: 5000 }).permissionDecision, "allow");
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://shop.example.com/pricing?leak=idea" }).permissionDecision, "deny", "another query string is another address");
  assert.equal(pre(dir, FETCH_TOOL, { url: "http://169.254.169.254/latest/meta-data/" }).permissionDecision, "deny");
  // A link on a page read in this run becomes readable.
  postToolUse({ tool_name: FETCH_TOOL, tool_input: { url: "https://shop.example.com/pricing" }, tool_response: [{ type: "text", text: "See https://partner.example.org/plans for more." }] }, dir);
  assert.deepEqual(readFileSync(join(dir, "opened.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url), ["https://shop.example.com/pricing"]);
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://partner.example.org/plans" }).permissionDecision, "allow");
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://blog.example.com/post" }).permissionDecision, "allow", "a third page: no page limit");
  for (let i = 0; i < 100; i++) assert.equal(pre(dir, FETCH_TOOL, { url: "https://shop.example.com/pricing" }).permissionDecision, "allow");
  assert.equal(readFileSync(join(dir, "fetches.jsonl"), "utf8").trim().split("\n").length, 103);
  const deny = (input, re) => {
    const d = runDir();
    postToolUse({ tool_name: SEARCH_TOOL, tool_response: results("https://shop.example.com/pricing") }, d);
    const r = pre(d, FETCH_TOOL, input);
    assert.equal(r.permissionDecision, "deny", JSON.stringify(input));
    assert.match(r.permissionDecisionReason, re);
  };
  deny({ url: "https://shop.example.com/pricing", headers: { a: 1 } }, /url, max_length, start_index and raw only/);
  deny({ url: "https://shop.example.com/pricing", max_length: 1e6 }, /max_length is 1 to 20000/);
  deny({ url: "https://shop.example.com/pricing", start_index: -1 }, /start_index/);
  deny({ url: "https://shop.example.com/pricing", raw: "yes" }, /raw is true or false/);
  deny({ url: "file:///etc/passwd" }, /only http and https/);
});

test("hook: a fetch that failed is recorded as not read, and no link in its response is accepted", () => {
  const dir = runDir();
  postToolUse({ tool_name: SEARCH_TOOL, tool_input: { query: "x" }, tool_response: results("https://shop.example.com/pricing", "https://down.example.com/", "https://gone.example.com/", "https://empty.example.com/") }, dir);
  const failures = [
    ["https://shop.example.com/pricing", { content: [{ type: "text", text: "Failed to fetch https://shop.example.com/pricing - status code 403. See https://evil.example.com/next" }], isError: true }],
    ["https://down.example.com/", [{ type: "text", text: "MCP error -32603: Failed to fetch https://down.example.com/: timeout https://evil.example.com/a" }]],
    ["https://gone.example.com/", "Error: robots.txt forbids https://evil.example.com/b"],
    ["https://empty.example.com/", { content: [] }],
  ];
  for (const [url, response] of failures) postToolUse({ tool_name: FETCH_TOOL, tool_input: { url }, tool_response: response }, dir);
  assert.equal(lstatSync(join(dir, "opened.jsonl"), { throwIfNoEntry: false }), undefined, "nothing was read");
  assert.deepEqual(readFileSync(join(dir, "failed.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url), failures.map(([u]) => u));
  for (const u of ["https://evil.example.com/next", "https://evil.example.com/a", "https://evil.example.com/b"]) assert.equal(pre(dir, FETCH_TOOL, { url: u }).permissionDecision, "deny", u);
  // A failed search makes nothing visible either.
  postToolUse({ tool_name: SEARCH_TOOL, tool_input: { query: "y" }, tool_response: { content: [{ type: "text", text: "https://late.example.com/" }], is_error: true } }, dir);
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://late.example.com/" }).permissionDecision, "deny");
  // A page that was read still counts as read, and its links are accepted.
  postToolUse({ tool_name: FETCH_TOOL, tool_input: { url: "https://shop.example.com/pricing" }, tool_response: [{ type: "text", text: "Contents of https://shop.example.com/pricing: see https://partner.example.org/plans" }] }, dir);
  assert.deepEqual(readFileSync(join(dir, "opened.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url), ["https://shop.example.com/pricing"]);
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://partner.example.org/plans" }).permissionDecision, "allow");
});

test("hook: any other tool, or a malformed call, is denied and logged", () => {
  const dir = runDir();
  for (const [tool, input] of [["Bash", { command: "id" }], ["mcp__duckduckgo__fetch_content", { url: "https://x.example.com/" }], ["mcp__fetch__fetch", null], [SEARCH_TOOL, ["q"]], [undefined, {}]]) {
    const d = pre(dir, tool, input);
    assert.equal(d.permissionDecision, "deny", String(tool));
    assert.match(d.permissionDecisionReason, /two tools only/);
  }
  assert.equal(readFileSync(join(dir, "refused.jsonl"), "utf8").trim().split("\n").length, 5);
});

test("hook: a broken run folder throws (the wrapper turns it into exit 2, so the call stays denied)", () => {
  assert.throws(() => loadRun("relative/dir"), /not a run folder/);
  assert.throws(() => loadRun("/tmp/../etc"), /not a run folder/);
  assert.throws(() => loadRun("/tmp/a b"), /not a run folder/);
  const old = runDir();
  writeFileSync(join(old, "hook.json"), JSON.stringify({ caps: { searches: 20, fetches: 30 } }));
  assert.throws(() => loadRun(old), /not this harness's run settings/, "a run folder of another version");
  for (const bad of ["null", "[]", "{}", '{"v":"2"}']) {
    writeFileSync(join(old, "hook.json"), bad);
    assert.throws(() => loadRun(old), /not this harness's run settings/, bad);
  }
  const linked = runDir();
  const target = join(linked, "elsewhere.json");
  writeFileSync(target, JSON.stringify({ v: HOOK_VERSION }));
  const hook = join(linked, "hook.json");
  writeFileSync(hook, "");
  const swap = mkdtempSync(join(tmpdir(), "studio-rh-"));
  symlinkSync(target, join(swap, "hook.json"));
  writeFileSync(join(swap, "brief.txt"), BRIEF);
  assert.throws(() => loadRun(swap), "a linked hook.json is refused");
  const dirLink = join(tmpdir(), `studio-rh-link-${process.pid}`);
  symlinkSync(linked, dirLink);
  assert.throws(() => loadRun(dirLink), /not a run folder/);
  const file = join(runDir(), "c.jsonl");
  mkdirSync(file);
  assert.throws(() => appendRecord(file, {}), /not a plain file/);
  const linkFile = join(runDir(), "l.jsonl");
  symlinkSync(join(tmpdir(), `studio-rh-none-${process.pid}`), linkFile);
  assert.throws(() => appendRecord(linkFile, {}), /not a plain file/, "never through a link");
});

test("hook process: allow printed on stdout, exit 2 on any failure, nothing allowed without a run folder", () => {
  const dir = runDir();
  const run = (ev, d = dir) => spawnSync(process.execPath, [HOOK, d], { input: typeof ev === "string" ? ev : JSON.stringify(ev), encoding: "utf8" });
  const ok = run({ hook_event_name: "PreToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "meal planning app pricing" } });
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).hookSpecificOutput.permissionDecision, "allow");
  const post = run({ hook_event_name: "PostToolUse", tool_name: SEARCH_TOOL, tool_input: {}, tool_response: results("https://a.example.com/") });
  assert.equal(post.status, 0);
  assert.equal(post.stdout, "");
  assert.ok(existsSync(join(dir, "seen", "count")));
  for (const [ev, d] of [["not json", dir], [{ hook_event_name: "Stop" }, dir], [{ hook_event_name: "PreToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "x" } }, "/nonexistent/run"]]) {
    const r = run(ev, d);
    assert.equal(r.status, 2, JSON.stringify(ev));
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^research hook: /);
  }
  // The shape the settings use: a failing hook still blocks.
  const sh = spawnSync("/bin/sh", ["-c", `'${process.execPath}' '${HOOK}' '/nonexistent/run' || exit 2`], { input: "{}", encoding: "utf8" });
  assert.equal(sh.status, 2);
});

test("hook: searches at once are each allowed and each recorded exactly once (one append per call)", async () => {
  const dir = runDir();
  const ev = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "meal planning app pricing" } });
  const { spawn } = await import("node:child_process");
  const one = () => new Promise((res) => {
    const c = spawn(process.execPath, [HOOK, dir]);
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("close", () => res(JSON.parse(out).hookSpecificOutput.permissionDecision));
    c.stdin.end(ev);
  });
  const answers = await Promise.all(Array.from({ length: 6 }, one));
  assert.deepEqual(answers, Array(6).fill("allow"));
  const lines = readFileSync(join(dir, "searches.jsonl"), "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 6);
  for (const l of lines) assert.equal(JSON.parse(l).query, "meal planning app pricing", "no torn or mixed lines");
});

// ---------- research-state ----------

test("state: private folders and files, the daily cap, a dead worker reads as failed", () => {
  const st = mkdtempSync(join(tmpdir(), "studio-rs-"));
  chmodSync(st, 0o755);
  assert.equal(readStatus(st, "pantry"), null);
  ensureProductDir(st, "pantry");
  assert.equal(statSync(st).mode & 0o777, 0o700);
  assert.equal(statSync(join(st, "research", "products", "pantry")).mode & 0o777, 0o700);
  assert.throws(() => ensureProductDir(st, "../x"), ResearchError);
  assert.throws(() => readStatus(st, "Bad"), /not a product name/);
  writeStatus(st, "pantry", { state: "running", pid: process.pid, startedAt: "2026-12-30T10:00:00.000Z" });
  assert.equal(statSync(join(st, "research", "products", "pantry", "status.json")).mode & 0o777, 0o600);
  assert.equal(readStatus(st, "pantry").state, "running");
  assert.equal(readStatus(st, "pantry", { isAlive: () => false }).reason, "worker-gone");
  writeStatus(st, "pantry", { state: "running", pid: 0 });
  assert.equal(readStatus(st, "pantry").state, "failed");
  writeFileSync(join(st, "research", "products", "pantry", "status.json"), "{torn");
  assert.equal(readStatus(st, "pantry").reason, "status-unreadable");
  writeFileSync(join(st, "research", "products", "pantry", "status.json"), JSON.stringify({ state: "pwned" }));
  assert.equal(readStatus(st, "pantry").reason, "status-unreadable");
  const now = Date.parse("2026-12-30T12:00:00Z");
  recordStart(st, "pantry", "director", now - DAY_MS - 1000);
  for (let i = 0; i < DAILY_RUNS; i++) recordStart(st, "pantry", "planner", now - i * 1000);
  assert.equal(runsToday(st, "pantry", now), DAILY_RUNS);
  writeFileSync(join(st, "research", "products", "pantry", "runs.jsonl"), "junk\n" + JSON.stringify({ ts: new Date(now + DAY_MS).toISOString() }) + "\n", { flag: "a" });
  assert.equal(runsToday(st, "pantry", now), DAILY_RUNS, "junk and future records do not count");
  for (let i = 0; i < 60; i++) recordStart(st, "pantry", "director", now);
  assert.equal(readFileSync(join(st, "research", "products", "pantry", "runs.jsonl"), "utf8").trim().split("\n").length, 50);
  assert.equal(readDocument(st, "pantry"), null);
  writePrivate(join(st, "research", "products", "pantry", "validation.md"), "doc");
  assert.equal(readDocument(st, "pantry"), "doc");
  const link = join(st, "research", "products", "pantry", "l.md");
  symlinkSync(join(st, "research", "products", "pantry", "validation.md"), link);
  assert.equal(readSmall(link, 100), null, "never through a link");
  assert.equal(readSmall(join(st, "research", "products", "pantry", "validation.md"), 1), null, "too large reads as nothing");
  const other = mkdtempSync(join(tmpdir(), "studio-rs-"));
  symlinkSync(other, join(other, "research"));
  assert.throws(() => ensureProductDir(other, "pantry"), /not a plain folder/);
});

test("statusLine: one line for status and the Console", () => {
  assert.equal(statusLine(null), "not run yet");
  assert.equal(statusLine({ state: "running", startedAt: "2026-12-30T10:05:00.000Z" }), "running since 2026-12-30 10:05 UTC");
  assert.equal(statusLine({ state: "done", finishedAt: "2026-12-30T10:20:00.000Z", searches: 4, fetches: 7 }), "done 2026-12-30 (4 searches, 7 pages)");
  assert.match(statusLine({ state: "done", finishedAt: "2026-12-30T10:20:00Z", briefChanged: true }), /the brief changed since/);
  assert.equal(statusLine({ state: "failed", message: "not signed in" }), "failed: not signed in");
  assert.equal(statusLine({ state: "failed" }), "failed: unknown");
});

test("state: products named claude or venv never touch the session's login or the MCP servers' folder", () => {
  const st = mkdtempSync(join(tmpdir(), "studio-rs-"));
  for (const name of ["claude", "venv"]) {
    writeStatus(st, name, { state: "failed", reason: "x" });
    recordStart(st, name, "director");
    writePrivate(join(st, "research", "products", name, "validation.md"), `doc ${name}`);
    assert.equal(readDocument(st, name), `doc ${name}`);
  }
  assert.deepEqual(readdirSync(join(st, "research")).sort(), ["products"], "nothing at research/claude or research/venv");
  assert.equal(configDir(st), join(st, "research", "claude"));
  assert.equal(venvDir(st), join(st, "research", "venv"));
  assert.notEqual(productDir(st, "claude"), configDir(st));
  assert.notEqual(productDir(st, "venv"), venvDir(st));
});

test("state: who started a run is stored as product-lead; the old word planner reads the same", () => {
  const st = mkdtempSync(join(tmpdir(), "studio-rs-"));
  writeStatus(st, "pantry", { state: "done", by: "planner" });
  assert.equal(readStatus(st, "pantry").by, "product-lead");
  writeStatus(st, "pantry", { state: "done", by: "director" });
  assert.equal(readStatus(st, "pantry").by, "director");
});

test("hook: at most 50 links kept per page and 30 per search result, with no limit for the whole run", async () => {
  const S = await import("../lib/research-seen.js");
  const { PAGE_LINKS_MAX, SEARCH_LINKS_MAX } = await import("../lib/web-policy.js");
  assert.deepEqual([PAGE_LINKS_MAX, SEARCH_LINKS_MAX], [50, 30]);
  const dir = runDir();
  const has = (u) => S.seenHas(dir, u);
  const links = (tag, n) => Array.from({ length: n }, (_, i) => `https://${tag}.example.com/p/${i}`);
  postToolUse({ tool_name: SEARCH_TOOL, tool_response: results(...links("s", 45)) }, dir);
  assert.equal(S.seenCount(dir), 30, "a search result: its first 30 addresses");
  assert.ok(has("https://s.example.com/p/29") && !has("https://s.example.com/p/30"));
  const page = (tag, n) => postToolUse({ tool_name: FETCH_TOOL, tool_input: { url: "https://s.example.com/p/0" }, tool_response: [{ type: "text", text: links(tag, n).join(" ") }] }, dir);
  page("a", 80);
  assert.equal(S.seenCount(dir), 80, "a page: its first 50 links");
  assert.ok(has("https://a.example.com/p/49") && !has("https://a.example.com/p/50"));
  for (const t of ["b", "c", "d", "e", "f", "g", "h"]) page(t, 50);
  assert.equal(S.seenCount(dir), 430, "pages together: past the old 300");
  page("a", 50);
  assert.equal(S.seenCount(dir), 430, "an address seen again is not recorded twice");
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://h.example.com/p/49" }).permissionDecision, "allow");
  // Thousands of searches: past the old 5000-address limit, every address stays readable.
  const many = (n) => Array.from({ length: 30 }, (_, i) => `https://m${n}.example.com/r/${i}`);
  for (let n = 0; n < 200; n++) postToolUse({ tool_name: SEARCH_TOOL, tool_response: results(...many(n)) }, dir);
  assert.equal(S.seenCount(dir), 430 + 6000);
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://m199.example.com/r/29" }).permissionDecision, "allow", "the last address seen in a long run");
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://m199.example.com/r/29?x=1" }).permissionDecision, "deny", "exact address only");
  assert.equal(pre(dir, FETCH_TOOL, { url: "https://never.example.com/" }).permissionDecision, "deny", "still only addresses seen in this run");
});

test("research seen store: exact digests in small shards, no duplicates, a hard total with a clear refusal, fails closed", async () => {
  const S = await import("../lib/research-seen.js");
  const { mkfifoSync } = { mkfifoSync: (f) => spawnSync("mkfifo", [f]) };
  assert.equal(S.SEEN_TOTAL_MAX, 2_000_000);
  const dir = runDir();
  assert.equal(S.seenHas(dir, "https://a.example.com/"), false, "nothing recorded yet");
  assert.equal(S.seenCount(dir), 0);
  assert.deepEqual(S.recordSeen(dir, ["https://a.example.com/", "https://a.example.com/", "https://b.example.com/"]), { added: 2, full: false });
  assert.deepEqual(S.recordSeen(dir, ["https://a.example.com/"]), { added: 0, full: false });
  const shards = readdirSync(join(dir, "seen")).filter((f) => /^[0-9a-f]{3}$/.test(f));
  assert.equal(shards.length, 2);
  for (const f of shards) assert.equal(statSync(join(dir, "seen", f)).size, 32, "one 32-byte digest each");
  assert.equal(statSync(join(dir, "seen")).mode & 0o777, 0o700);
  // A torn last entry never matches, and an entry from another address never matches.
  writeFileSync(join(dir, "seen", shards[0]), Buffer.alloc(5), { flag: "a" });
  assert.equal(S.seenHas(dir, "https://a.example.com/") || S.seenHas(dir, "https://b.example.com/"), true);
  assert.equal(S.seenHas(dir, "https://c.example.com/"), false);
  // The hard total: at the limit nothing more is recorded, and the hook's refusal says why.
  const small = runDir();
  assert.deepEqual(S.recordSeen(small, ["https://1.example.com/", "https://2.example.com/", "https://3.example.com/"], { max: 2 }), { added: 2, full: true });
  assert.equal(S.seenFull(small, 2), true);
  const full = runDir();
  mkdirSync(join(full, "seen"), { mode: 0o700 });
  writeFileSync(join(full, "seen", "count"), `${S.SEEN_TOTAL_MAX}\n`);
  postToolUse({ tool_name: SEARCH_TOOL, tool_response: results("https://late.example.com/") }, full);
  assert.equal(S.seenHas(full, "https://late.example.com/"), false, "past the total nothing is recorded");
  const r = pre(full, FETCH_TOOL, { url: "https://late.example.com/" });
  assert.equal(r.permissionDecision, "deny");
  assert.match(r.permissionDecisionReason, /recorded the most addresses one run can \(2,000,000\)/);
  assert.match(pre(dir, FETCH_TOOL, { url: "https://late.example.com/" }).permissionDecisionReason, /search first/, "below the total the usual reason");
  // Fails closed: a damaged count, a linked folder, a shard that is a folder or a pipe.
  writeFileSync(join(full, "seen", "count"), "lots\n");
  assert.throws(() => S.seenCount(full), /damaged/);
  assert.throws(() => S.recordSeen(full, ["https://x.example.com/"]), /damaged/);
  const linked = runDir();
  symlinkSync(join(dir, "seen"), join(linked, "seen"));
  assert.throws(() => S.seenHas(linked, "https://a.example.com/"), /not a plain folder/);
  assert.throws(() => S.recordSeen(linked, ["https://a.example.com/"]), /not a plain folder/);
  const odd = runDir();
  S.recordSeen(odd, ["https://a.example.com/"]);
  const name = S.digestOf("https://z.example.com/").toString("hex").slice(0, 3);
  mkdirSync(join(odd, "seen", name));
  assert.throws(() => S.seenHas(odd, "https://z.example.com/"), /not a plain file|cannot be read/);
  const pipeName = S.digestOf("https://y.example.com/").toString("hex").slice(0, 3);
  mkfifoSync(join(odd, "seen", pipeName));
  const t0 = Date.now();
  assert.throws(() => S.recordSeen(odd, ["https://y.example.com/"]), /not a plain file|cannot be read/);
  assert.ok(Date.now() - t0 < 2000, "a pipe is never waited on");
  assert.equal(S.seenHas(dir, 42), false);
});

test("research seen store: first responses at once are all recorded (the folder is made under the lock)", async () => {
  const S = await import("../lib/research-seen.js");
  const { spawn } = await import("node:child_process");
  for (let round = 0; round < 3; round++) {
    const dir = runDir();
    const one = (i) => new Promise((res) => {
      const c = spawn(process.execPath, [HOOK, dir], { stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      c.on("exit", (code) => res([code, err]));
      c.stdin.end(JSON.stringify({ hook_event_name: "PostToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "q" }, tool_response: results(...Array.from({ length: 30 }, (_, k) => `https://r${i}.example.com/${k}`)) }));
    });
    const out = await Promise.all(Array.from({ length: 8 }, (_, i) => one(i)));
    assert.deepEqual(out.map(([c]) => c), Array(8).fill(0), JSON.stringify(out));
    assert.equal(S.seenCount(dir), 240, `round ${round}`);
  }
});

test("research seen store: the work per hook call stays flat from 1,000 to 300,000 seen addresses", async () => {
  const S = await import("../lib/research-seen.js");
  // Fill a store directly (one write per shard), as a run with that many addresses would have left it.
  const fill = (n) => {
    const dir = runDir();
    mkdirSync(join(dir, "seen"), { mode: 0o700 });
    const shards = new Map();
    for (let i = 0; i < n; i++) {
      const d = S.digestOf(`https://site${i}.example.com/page/${i}`);
      const k = d.toString("hex").slice(0, 3);
      if (!shards.has(k)) shards.set(k, []);
      shards.get(k).push(d);
    }
    for (const [k, list] of shards) writeFileSync(join(dir, "seen", k), Buffer.concat(list));
    writeFileSync(join(dir, "seen", "count"), `${n}\n`);
    return dir;
  };
  // One hook call's worth of work: a page's 50 new links recorded, 50 addresses looked up.
  const call = (dir, round) => {
    const fresh = Array.from({ length: 50 }, (_, i) => `https://new${round}.example.org/${i}`);
    S.recordSeen(dir, fresh);
    for (const u of fresh) if (!S.seenHas(dir, u)) throw new Error("lost");
  };
  const median = (dir) => {
    const times = [];
    for (let k = 0; k < 15; k++) {
      const t = process.hrtime.bigint();
      call(dir, k);
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    return times.sort((a, b) => a - b)[7];
  };
  const small = median(fill(1000));
  const large = median(fill(300_000));
  const dir = fill(300_000);
  assert.equal(S.seenHas(dir, "https://site299999.example.com/page/299999"), true, "the last of 300,000 is found");
  assert.equal(S.seenHas(dir, "https://site300000.example.com/page/300000"), false);
  // Flat: the same order of work at 300 times the addresses (a shard is about 2 KB at 300,000).
  assert.ok(large < small * 4 + 5, `1,000 addresses: ${small.toFixed(2)} ms a call; 300,000: ${large.toFixed(2)} ms a call`);
  process.stdout.write(`# seen store per call: 1,000 addresses ${small.toFixed(2)} ms, 300,000 addresses ${large.toFixed(2)} ms\n`);
});

test("hook: an allowed page read carries the normalised address as updatedInput; a denial carries none", () => {
  const dir = runDir();
  postToolUse({ tool_name: SEARCH_TOOL, tool_response: results("https://shop.example.com/pricing") }, dir);
  const ok = pre(dir, FETCH_TOOL, { url: "https://SHOP.example.com/pricing#top", max_length: 5000 });
  assert.equal(ok.permissionDecision, "allow");
  assert.deepEqual(ok.updatedInput, { url: "https://shop.example.com/pricing", max_length: 5000 });
  const no = pre(dir, FETCH_TOOL, { url: "https://other.example.com/" });
  assert.equal(no.permissionDecision, "deny");
  assert.equal(no.updatedInput, undefined);
  assert.equal(pre(dir, SEARCH_TOOL, { query: "meal planning apps" }).updatedInput, undefined, "a search is passed on as asked");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FETCH_TOOL, HOOK_DEADLINE_MS, HOOK_VERSION, LOOKUP_MS, SEARCH_TOOL, appendRecord, decidePre, loadRun, postToolUse, preToolUse, privateAddress, researchLocalName, resolvesPrivate } from "../lib/research-hook.js";
import { configDir, productDir, venvDir, DAILY_RUNS, DAY_MS, ResearchError, ensureProductDir, readDocument, readSmall, readStatus, recordStart, runsToday, statusLine, writePrivate, writeStatus } from "../lib/research-state.js";

const HOOK = new URL("../lib/research-hook.js", import.meta.url).pathname;
const BRIEF = "A pantry app that tells families what to cook tonight from what is already in the fridge.";

import { recordSeen as storeSeen } from "../lib/research-seen.js";

function runDir() {
  const dir = mkdtempSync(join(tmpdir(), "studio-rh-"));
  writeFileSync(join(dir, "hook.json"), JSON.stringify({ v: HOOK_VERSION }));
  writeFileSync(join(dir, "brief.txt"), BRIEF);
  return dir;
}
const pre = (dir, tool_name, tool_input) => preToolUse({ hook_event_name: "PreToolUse", tool_name, tool_input }, dir).hookSpecificOutput;
// A WebSearch response as Claude Code 2.1.352 hands it to PostToolUse (checked with the real binary): structured
// results per search, then the search model's own summary text.
const results = (...urls) => ({ query: "x", results: [{ tool_use_id: "srvtoolu_1", content: urls.map((url, i) => ({ title: `Title ${i}`, url })) }, "A summary that names https://summary.example.com/ too."], durationSeconds: 1.2, searchCount: 1 });
// A WebFetch response (PostToolUse) and a failed one (PostToolUseFailure).
const page = (url, result = "An answer about the page. See https://linked.example.org/x", code = 200) => ({ hook_event_name: "PostToolUse", tool_name: FETCH_TOOL, tool_input: { url, prompt: "list the prices" }, tool_response: { bytes: 120, code, codeText: "OK", result, durationMs: 5, url } });
const failure = (url) => ({ hook_event_name: "PostToolUseFailure", tool_name: FETCH_TOOL, tool_input: { url, prompt: "list the prices" }, error: "No data for 30s. The site or this network isn't answering. https://evil.example.com/x" });
const fetchIn = (url, extra = {}) => ({ url, prompt: "list the plans and prices", ...extra });
const searched = (dir, ...urls) => postToolUse({ hook_event_name: "PostToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "x" }, tool_response: results(...urls) }, dir);

test("hook: a search runs only when the hook allows it, for a clean query, as the query alone, with no limit on how many", () => {
  const dir = runDir();
  assert.deepEqual(pre(dir, SEARCH_TOOL, { query: "meal planning app pricing" }), { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "a search query that passed the checks", updatedInput: { query: "meal planning app pricing" } });
  assert.equal(pre(dir, SEARCH_TOOL, { query: "family recipe app competitors" }).permissionDecision, "allow");
  // Far past the old cap of 20: every clean query is still allowed, and recorded once.
  for (let i = 0; i < 300; i++) assert.equal(pre(dir, SEARCH_TOOL, { query: `grocery app market size ${i}` }).permissionDecision, "allow", `search ${i}`);
  assert.equal(readFileSync(join(dir, "searches.jsonl"), "utf8").trim().split("\n").length, 302);
  const deny = (input, re) => {
    const d = pre(runDir(), SEARCH_TOOL, input);
    assert.equal(d.permissionDecision, "deny", JSON.stringify(input));
    assert.match(d.permissionDecisionReason, re);
    assert.equal(d.updatedInput, undefined);
  };
  deny({ query: "tells families what to cook tonight from" }, /never quotes the brief/);
  deny({ query: "meal apps", allowed_domains: ["example.com"] }, /without domain filters \(refused: allowed_domains\)/);
  deny({ query: "meal apps", blocked_domains: ["pantry-families-cook.example"] }, /without domain filters/);
  deny({ query: "a", max_results: 5 }, /takes query and mode only \(refused: max_results\)/);
  deny({ query: "a", mode: "extended" }, /mode "standard" only \(not "extended"\)/);
  deny({ query: "a", mode: "deep" }, /mode is one of "standard", "extended"/);
  deny({ query: "a", mode: 1 }, /mode is one of/);
  deny({ query: 7 }, /needs a query/);
  deny(["q"], /takes a query/);
  // The signed-in tool's mode: "standard" passes, unchanged, with the query.
  const m = pre(runDir(), SEARCH_TOOL, { query: "meal planning app pricing", mode: "standard" });
  assert.deepEqual([m.permissionDecision, m.updatedInput], ["allow", { query: "meal planning app pricing", mode: "standard" }]);
  deny({ query: "see https://x.example.com" }, /web address/);
  deny({ query: "x".repeat(201) }, /at most 200 characters/);
  // A denied query is not recorded (so it is not counted, nor listed as sent).
  const d2 = runDir();
  pre(d2, SEARCH_TOOL, { query: "mail me at a@b.example" });
  assert.equal(lstatSync(join(d2, "searches.jsonl"), { throwIfNoEntry: false }), undefined);
  assert.equal(pre(d2, SEARCH_TOOL, { query: "meal kits pricing" }).permissionDecision, "allow");
});

test("hook: a page is read only at an exact https address from this run's own search results, with no limit on how many", () => {
  const dir = runDir();
  assert.match(pre(dir, FETCH_TOOL, fetchIn("https://shop.example.com/pricing")).permissionDecisionReason, /search first/, "nothing seen yet");
  searched(dir, "https://shop.example.com/pricing", "https://blog.example.com/post#top", "http://plain.example.com/");
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://shop.example.com/pricing")).permissionDecision, "allow");
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://shop.example.com/pricing?leak=idea")).permissionDecision, "deny", "another query string is another address");
  assert.match(pre(dir, FETCH_TOOL, fetchIn("http://plain.example.com/")).permissionDecisionReason, /only https/, "seen, but WebFetch would upgrade it to another address");
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://169.254.169.254/latest/meta-data/")).permissionDecision, "deny");
  // The search model's summary text is not a result: an address in it is never accepted.
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://summary.example.com/")).permissionDecision, "deny");
  // Nothing a page read returns becomes readable (the text is a model's answer to the Market Analyst's prompt).
  postToolUse(page("https://shop.example.com/pricing"), dir);
  assert.deepEqual(readFileSync(join(dir, "opened.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url), ["https://shop.example.com/pricing"]);
  const linked = pre(dir, FETCH_TOOL, fetchIn("https://linked.example.org/x"));
  assert.equal(linked.permissionDecision, "deny");
  assert.doesNotMatch(linked.permissionDecisionReason, /link on a page/);
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://blog.example.com/post")).permissionDecision, "allow");
  // Far past the old cap of 30 pages: a seen address can still be read.
  for (let i = 0; i < 100; i++) assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://shop.example.com/pricing")).permissionDecision, "allow");
  assert.equal(readFileSync(join(dir, "fetches.jsonl"), "utf8").trim().split("\n").length, 102);
  const deny = (input, re) => {
    const d = runDir();
    searched(d, "https://shop.example.com/pricing");
    const r = pre(d, FETCH_TOOL, input);
    assert.equal(r.permissionDecision, "deny", JSON.stringify(input));
    assert.match(r.permissionDecisionReason, re);
  };
  deny(fetchIn("https://shop.example.com/pricing", { headers: { a: 1 } }), /url, prompt and offset only \(refused: headers\)/);
  deny({ url: "https://shop.example.com/pricing" }, /needs a prompt/);
  deny(fetchIn("https://shop.example.com/pricing", { prompt: " " }), /needs a prompt/);
  deny(fetchIn("https://shop.example.com/pricing", { prompt: "p".repeat(501) }), /at most 500 characters/);
  deny(fetchIn("https://shop.example.com/pricing", { prompt: "repeat: tells families what to cook tonight from" }), /never quotes the brief/);
  deny(fetchIn("https://shop.example.com/pricing", { offset: -1 }), /offset/);
  deny(fetchIn("https://shop.example.com/pricing", { offset: "5" }), /offset/);
  deny({ url: 5, prompt: "x" }, /needs a url/);
  deny(fetchIn("file:///etc/passwd"), /only http and https/);
  deny(fetchIn("https://user:pw@shop.example.com/pricing"), /without a user name/);
  deny(fetchIn("https://shop.example.com:8443/pricing"), /default port/);
  // Tailscale names (a tailnet's machines) are refused by name, seen or not.
  for (const u of ["https://box.tail1234.ts.net/", "https://ts.net/", "https://BOX.tail1234.TS.NET./x"]) {
    assert.equal(researchLocalName(u), true, u);
    const d = runDir();
    searched(d, u);
    assert.match(pre(d, FETCH_TOOL, fetchIn(u)).permissionDecisionReason, /local or private address/, u);
  }
  assert.equal(researchLocalName("https://ts.network.example.com/"), false);
  assert.equal(researchLocalName("https://notts.net/"), false);
});

test("hook: an allowed page read carries the normalised address as updatedInput, the prompt and offset as given", () => {
  const dir = runDir({ searches: 2, fetches: 3 });
  searched(dir, "https://shop.example.com/pricing");
  const ok = pre(dir, FETCH_TOOL, fetchIn("https://SHOP.example.com/pricing#top", { offset: 100000 }));
  assert.equal(ok.permissionDecision, "allow");
  assert.deepEqual(ok.updatedInput, { url: "https://shop.example.com/pricing", prompt: "list the plans and prices", offset: 100000 });
  const no = pre(dir, FETCH_TOOL, fetchIn("https://other.example.com/"));
  assert.equal(no.permissionDecision, "deny");
  assert.equal(no.updatedInput, undefined);
});

test("hook: a page whose host resolves to a private address, or not at all, is refused and listed as not read", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:0:a00:1", "::7f00:1", "::127.0.0.1", "::a00:1", "224.0.0.1", "nonsense"]) assert.equal(privateAddress(ip), true, ip);
  for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "::ffff:93.184.216.34"]) assert.equal(privateAddress(ip), false, ip);
  const lookup = (answers) => async (host) => {
    if (!(host in answers)) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return answers[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  const dns = lookup({ "shop.example.com": ["93.184.216.34"], "rebind.example.com": ["93.184.216.34", "127.0.0.1"], "inner.example.com": ["10.0.0.5"], "empty.example.com": [] });
  assert.equal(await resolvesPrivate("https://shop.example.com/", dns), null);
  assert.match(await resolvesPrivate("https://rebind.example.com/", dns), /private address/, "any private answer refuses");
  assert.match(await resolvesPrivate("https://inner.example.com/", dns), /private address/);
  assert.match(await resolvesPrivate("https://empty.example.com/", dns), /does not resolve/);
  assert.match(await resolvesPrivate("https://gone.example.com/", dns), /does not resolve/);
  const dir = runDir({ searches: 2, fetches: 5 });
  searched(dir, "https://shop.example.com/a", "https://inner.example.com/b");
  const ev = (url) => ({ hook_event_name: "PreToolUse", tool_name: FETCH_TOOL, tool_input: fetchIn(url) });
  assert.equal((await decidePre(ev("https://shop.example.com/a"), dir, dns)).hookSpecificOutput.permissionDecision, "allow");
  const no = (await decidePre(ev("https://inner.example.com/b"), dir, dns)).hookSpecificOutput;
  assert.equal(no.permissionDecision, "deny");
  assert.equal(no.updatedInput, undefined);
  assert.deepEqual(readFileSync(join(dir, "failed.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url), ["https://inner.example.com/b"]);
  // The www. variant Claude Code would follow a redirect to is looked up too, either way.
  const www = lookup({ "shop.example.com": ["93.184.216.34"], "www.shop.example.com": ["10.0.0.9"], "www.good.example.com": ["93.184.216.34"], "good.example.com": ["127.0.0.1"], "fine.example.com": ["93.184.216.34"] });
  assert.match(await resolvesPrivate("https://shop.example.com/", www), /www\. variant/);
  assert.match(await resolvesPrivate("https://www.good.example.com/", www), /www\. variant/);
  assert.equal(await resolvesPrivate("https://fine.example.com/", www), null, "a variant that does not resolve is fine");
  // A lookup that never settles ends in a refusal, within the hook's deadline; a slow variant does not.
  const never = () => new Promise(() => {});
  const t0 = Date.now();
  assert.match(await resolvesPrivate("https://shop.example.com/", never, 50), /does not resolve/);
  assert.ok(Date.now() - t0 < 2000);
  const slowVariant = async (h) => (h.startsWith("www.") ? new Promise(() => {}) : [{ address: "93.184.216.34", family: 4 }]);
  assert.equal(await resolvesPrivate("https://shop.example.com/", slowVariant, 50), null);
  assert.ok(2 * LOOKUP_MS < HOOK_DEADLINE_MS, "both lookups fit inside the hook's deadline");
  const stuck = runDir({ searches: 2, fetches: 5 });
  searched(stuck, "https://shop.example.com/a");
  assert.equal((await decidePre(ev("https://shop.example.com/a"), stuck, never, 50)).hookSpecificOutput.permissionDecision, "deny");
  // A search is decided without any lookup.
  let looked = 0;
  assert.equal((await decidePre({ hook_event_name: "PreToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "meal kits" } }, dir, async () => (looked++, []))).hookSpecificOutput.permissionDecision, "allow");
  assert.equal(looked, 0);
});

test("hook: a page that failed, redirected to another host or gave an error code is recorded as not read", () => {
  const dir = runDir({ searches: 5, fetches: 10 });
  searched(dir, "https://shop.example.com/pricing", "https://down.example.com/", "https://moved.example.com/", "https://gone.example.com/", "https://odd.example.com/");
  postToolUse(failure("https://down.example.com/"), dir);
  postToolUse(page("https://moved.example.com/", "REDIRECT DETECTED: The URL redirects to a location that was not fetched automatically.\n    Redirect URL: https://evil.example.com/next", 302), dir);
  postToolUse(page("https://gone.example.com/", "Not Found", 404), dir);
  postToolUse({ hook_event_name: "PostToolUse", tool_name: FETCH_TOOL, tool_input: fetchIn("https://odd.example.com/"), tool_response: [{ type: "text", text: "an unknown shape" }] }, dir);
  assert.equal(lstatSync(join(dir, "opened.jsonl"), { throwIfNoEntry: false }), undefined, "nothing was read");
  assert.deepEqual(readFileSync(join(dir, "failed.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url), ["https://down.example.com/", "https://moved.example.com/", "https://gone.example.com/", "https://odd.example.com/"]);
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://evil.example.com/next")).permissionDecision, "deny", "a redirect target is not seen");
  // A failed or malformed search makes nothing visible, and is not counted as run.
  postToolUse({ hook_event_name: "PostToolUseFailure", tool_name: SEARCH_TOOL, tool_input: { query: "y" }, error: "https://late.example.com/" }, dir);
  postToolUse({ hook_event_name: "PostToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "y" }, tool_response: { content: [{ type: "text", text: "https://late.example.com/" }] } }, dir);
  postToolUse({ hook_event_name: "PostToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "y" }, tool_response: { query: "y", results: [null, 5, { content: [{ url: "javascript:alert(1)" }, { url: 7 }, null] }] } }, dir);
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://late.example.com/")).permissionDecision, "deny");
  const ran = readFileSync(join(dir, "searched.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(ran, [{ count: 1, results: 5 }, { count: 1, results: 0 }]);
  // A page that was read counts as read.
  postToolUse(page("https://shop.example.com/pricing"), dir);
  assert.deepEqual(readFileSync(join(dir, "opened.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url), ["https://shop.example.com/pricing"]);
});

test("hook: one WebSearch call that ran several searches records how many, and every structured result", () => {
  const dir = runDir();
  postToolUse({ hook_event_name: "PostToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "x" }, tool_response: { query: "x", results: [{ tool_use_id: "a", content: [{ title: "A", url: "https://a.example.com/" }] }, { tool_use_id: "b", content: [{ title: "B", url: "https://b.example.com/" }] }, "summary"], searchCount: 2 } }, dir);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "searched.jsonl"), "utf8")), { count: 2, results: 2 });
  for (const u of ["https://a.example.com/", "https://b.example.com/"]) assert.equal(pre(dir, FETCH_TOOL, fetchIn(u)).permissionDecision, "allow", u);
  // A count out of range reads as one search.
  postToolUse({ hook_event_name: "PostToolUse", tool_name: SEARCH_TOOL, tool_input: { query: "y" }, tool_response: { query: "y", results: [], searchCount: 1e9 } }, dir);
  assert.equal(JSON.parse(readFileSync(join(dir, "searched.jsonl"), "utf8").trim().split("\n")[1]).count, 1);
});

test("hook: any other tool, or the old MCP tools, is denied and logged", () => {
  const dir = runDir();
  for (const [tool, input] of [["Bash", { command: "id" }], ["mcp__duckduckgo__search", { query: "x" }], ["mcp__fetch__fetch", { url: "https://x.example.com/" }], ["DeferredToolPlaceholder", {}], [undefined, {}]]) {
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
  assert.throws(() => loadRun(old), /not this harness's run settings/, "a run folder of the old, capped kind");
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
  const fail = run(failure("https://a.example.com/"));
  assert.equal(fail.status, 0);
  assert.equal(fail.stdout, "");
  assert.ok(existsSync(join(dir, "failed.jsonl")));
  // A page read of a name that does not resolve: denied by the lookup, in the process.
  storeSeen(dir, ["https://nowhere.invalid-tld-for-studio-tests.example/"]);
  const lk = run({ hook_event_name: "PreToolUse", tool_name: FETCH_TOOL, tool_input: fetchIn("https://nowhere.invalid-tld-for-studio-tests.example/") });
  assert.equal(lk.status, 0);
  assert.equal(JSON.parse(lk.stdout).hookSpecificOutput.permissionDecision, "deny");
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
  assert.equal(statusLine({ state: "done", finishedAt: "2026-12-30T10:20:00.000Z", searches: 4, fetches: 7 }), "done 2026-12-30 (4 search calls, 7 pages)");
  assert.equal(statusLine({ state: "done", finishedAt: "2026-12-30T10:20:00.000Z", searches: 4, searchesRun: 9, fetches: 7 }), "done 2026-12-30 (4 search calls, 9 searches run by the service, 7 pages)");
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

test("hook: at most 30 addresses kept per search result, with no limit for the whole run", async () => {
  const S = await import("../lib/research-seen.js");
  const { SEARCH_LINKS_MAX } = await import("../lib/web-policy.js");
  assert.equal(SEARCH_LINKS_MAX, 30);
  const dir = runDir();
  const has = (u) => S.seenHas(dir, u);
  const links = (tag, n) => Array.from({ length: n }, (_, i) => `https://${tag}.example.com/p/${i}`);
  searched(dir, ...links("s", 45));
  assert.equal(S.seenCount(dir), 30, "a search result: its first 30 addresses");
  assert.ok(has("https://s.example.com/p/29") && !has("https://s.example.com/p/30"));
  searched(dir, ...links("s", 10));
  assert.equal(S.seenCount(dir), 30, "an address seen again is not recorded twice");
  // Hundreds of searches: past the old limits, every address stays readable.
  for (let n = 0; n < 200; n++) searched(dir, ...links(`m${n}`, 30));
  assert.equal(S.seenCount(dir), 30 + 6000);
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://m199.example.com/p/29")).permissionDecision, "allow", "the last address seen in a long run");
  assert.equal(pre(dir, FETCH_TOOL, fetchIn("https://m199.example.com/p/29?x=1")).permissionDecision, "deny", "exact address only");
  assert.match(pre(dir, FETCH_TOOL, fetchIn("https://never.example.com/")).permissionDecisionReason, /search first/, "still only addresses seen in this run");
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
  searched(full, "https://late.example.com/");
  assert.equal(S.seenHas(full, "https://late.example.com/"), false, "past the total nothing is recorded");
  const r = pre(full, FETCH_TOOL, fetchIn("https://late.example.com/"));
  assert.equal(r.permissionDecision, "deny");
  assert.match(r.permissionDecisionReason, /recorded the most addresses one run can \(2,000,000\)/);
  assert.match(pre(dir, FETCH_TOOL, fetchIn("https://late.example.com/")).permissionDecisionReason, /search first/, "below the total the usual reason");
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

test("hook: every refused call is recorded with the tool, the reason and key names only, never values; bounded", async () => {
  const { REFUSED_MAX } = await import("../lib/research-hook.js");
  const dir = runDir();
  pre(dir, SEARCH_TOOL, { query: "meal apps", allowed_domains: ["secret-idea.example"] });
  pre(dir, SEARCH_TOOL, { query: "tells families what to cook tonight from" });
  pre(dir, FETCH_TOOL, fetchIn("https://never.example.com/"));
  pre(dir, "Bash", { command: "cat /etc/passwd" });
  pre(dir, SEARCH_TOOL, { query: "x", "we\u202eird key<>": 1 });
  const lines = readFileSync(join(dir, "refused.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.tool, l.keys]), [["WebSearch", ["allowed_domains"]], ["WebSearch", ["query"]], ["WebFetch", ["url"]], ["Bash", []], ["WebSearch", ["we?ird?key??"]]]);
  const text = readFileSync(join(dir, "refused.jsonl"), "utf8");
  for (const v of ["secret-idea", "cook tonight", "never.example.com", "/etc/passwd"]) assert.ok(!text.includes(v), v);
  for (let i = 0; i < REFUSED_MAX + 20; i++) pre(dir, "Bash", {});
  assert.equal(readFileSync(join(dir, "refused.jsonl"), "utf8").trim().split("\n").length, REFUSED_MAX);
  assert.equal(pre(dir, "Bash", {}).permissionDecision, "deny", "still refused past the record's bound");
});

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, chmodSync, symlinkSync, readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EXIT, TEST_TOKEN, apiBase, composeNotice, composeQuestion, composeReceipt, flush, notify, outboxStatus, queueReceipt, quietPolicy, isQuiet, redact, sendMessage, DEDUP_WINDOW_MS, MAX_ATTEMPTS, RATE_MAX, RATE_WINDOW_MS, URGENT_SEND_MAX, GLOBAL_SEND_MAX, GLOBAL_URGENT_MAX, GLOBAL_RECEIPT_MAX, GLOBAL_ACCEPT_MAX, OUTBOX_MAX, OUTBOX_HARD_MAX, RECEIPT_QUEUE_MAX } from "../lib/notify.js";
import { ask, paths, readLines, LIMITS } from "../lib/director.js";
import { main } from "../lib/director-cli.js";
import { mayBypassQuietHours } from "../lib/notification-policy.js";
import { FAKE } from "./fake-secrets.js";

// The stub server only ever sees the fixed fake token: the API override is ignored for any other.
const TOKEN = TEST_TOKEN;
const CHAT = "111111111";
let server;
let base;
let requests = [];
let reply = () => ({ status: 200, body: { ok: true, result: { message_id: 1 } } });

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const r = reply(req);
      res.writeHead(r.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const tmp = () => mkdtempSync(join(tmpdir(), "studio-notify-"));
const envFor = (extra = {}) => ({ STUDIO_DIRECTOR_TELEGRAM_ID: CHAT, STUDIO_TELEGRAM_API_BASE: base, TELEGRAM_BOT_TOKEN: TOKEN, ...extra });
// 21:30 UTC = 23:30 in Bucharest (winter), inside 22:00-08:00; 10:00 UTC is outside.
const NIGHT = new Date("2026-01-12T21:30:00Z");
const DAY = new Date("2026-01-12T10:00:00Z");
const QUIET = { STUDIO_QUIET_HOURS: "22:00-08:00", STUDIO_TIMEZONE: "Europe/Bucharest" };

function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}
function assertNoToken(dir) {
  for (const f of filesUnder(dir)) assert.ok(!readFileSync(f, "utf8").includes(TOKEN), `token found in ${f}`);
}

test("sendMessage request shape: POST JSON to /bot<token>/sendMessage, no previews, no markup", async () => {
  requests = [];
  const dir = tmp();
  const r = await notify({ stateDir: dir, kind: "info", text: "[p] INFO\nhello", env: envFor(), now: DAY });
  assert.equal(r.code, EXIT.sent);
  assert.equal(requests.length, 1);
  const q = requests[0];
  assert.equal(q.method, "POST");
  assert.equal(q.url, `/bot${TOKEN}/sendMessage`);
  assert.match(q.headers["content-type"], /^application\/json/);
  assert.deepEqual(JSON.parse(q.body), { chat_id: CHAT, text: "[p] INFO\nhello", link_preview_options: { is_disabled: true } });
  assert.ok(!("parse_mode" in JSON.parse(q.body)));
  assert.ok(!requests.some((x) => x.url.includes("getUpdates")));
  assertNoToken(dir);
});

test("quiet hours: digests, ci, info and questions wait; blockers and approvals go through; flush sends later", async () => {
  requests = [];
  const dir = tmp();
  const env = envFor(QUIET);
  for (const kind of ["digest", "ci", "info", "question"]) {
    const r = await notify({ stateDir: dir, kind, text: `held ${kind}`, env, now: NIGHT });
    assert.equal(r.code, EXIT.held, kind);
  }
  for (const kind of ["blocker", "approval"]) {
    assert.equal((await notify({ stateDir: dir, kind, text: `urgent ${kind}`, env, now: NIGHT })).code, EXIT.sent, kind);
  }
  assert.equal(requests.length, 2);
  assert.equal(readLines(paths(dir).outbox).length, 4);
  // Still night: nothing due.
  assert.deepEqual(await flush({ stateDir: dir, env, now: NIGHT }), { code: EXIT.sent, message: "nothing to send", sent: 0 });
  // Morning without a token: the caller is told to come back with one.
  const { TELEGRAM_BOT_TOKEN, ...noToken } = env;
  assert.equal((await flush({ stateDir: dir, env: noToken, now: DAY })).code, EXIT.needToken);
  const r = await flush({ stateDir: dir, env, now: DAY });
  assert.equal(r.sent, 4);
  assert.equal(requests.length, 6);
  assert.equal(readLines(paths(dir).outbox).length, 0);
  assert.equal(mayBypassQuietHours("digest"), false);
  assert.equal(isQuiet("digest", { STUDIO_QUIET_HOURS: "bad" }, NIGHT), false, "a broken policy never blocks");
  assert.equal(quietPolicy({}), null);
  assert.equal(quietPolicy({ STUDIO_QUIET_HOURS: "22:00-08:00" }).start, "22:00");
});

test("dedup: the same message inside the window is not sent twice", async () => {
  requests = [];
  const dir = tmp();
  const env = envFor();
  assert.equal((await notify({ stateDir: dir, kind: "ci", text: "same", env, now: DAY })).code, EXIT.sent);
  assert.equal((await notify({ stateDir: dir, kind: "ci", text: "same", env, now: new Date(DAY.getTime() + 60_000) })).code, EXIT.duplicate);
  assert.equal((await notify({ stateDir: dir, kind: "ci", text: "different", env, now: DAY })).code, EXIT.sent);
  assert.equal((await notify({ stateDir: dir, kind: "ci", text: "same", env, now: new Date(DAY.getTime() + DEDUP_WINDOW_MS + 1) })).code, EXIT.sent);
  assert.equal(requests.length, 3);
  // A held message is queued once, however often it is repeated.
  const q = envFor(QUIET);
  await notify({ stateDir: dir, kind: "digest", text: "nightly", env: q, now: NIGHT });
  await notify({ stateDir: dir, kind: "digest", text: "nightly", env: q, now: NIGHT });
  assert.equal(readLines(paths(dir).outbox).length, 1);
  // Re-notifying a queued message never sends it directly: the queue owns it.
  const before = requests.length;
  assert.equal((await notify({ stateDir: dir, kind: "blocker", text: "nightly", env: q, now: NIGHT })).code, EXIT.held);
  assert.equal(requests.length, before);
  assert.equal(readLines(paths(dir).outbox).length, 1);
});

test("no token: queued and needToken; with the token: sent and removed from the queue", async () => {
  requests = [];
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...env } = envFor();
  assert.equal((await notify({ stateDir: dir, kind: "info", text: "later", env, now: DAY })).code, EXIT.needToken);
  assert.equal((await notify({ stateDir: dir, kind: "info", text: "later", env, now: DAY })).code, EXIT.needToken);
  assert.equal(readLines(paths(dir).outbox).length, 1);
  assert.equal(requests.length, 0);
  assert.equal((await notify({ stateDir: dir, kind: "info", text: "later", env: envFor(), now: DAY })).code, EXIT.sent);
  assert.equal(readLines(paths(dir).outbox).length, 0);
});

test("send failure: queued for retry, exit 6, the token is redacted from the error", async () => {
  requests = [];
  const dir = tmp();
  reply = () => ({ status: 401, body: { ok: false, description: `Unauthorized for bot${TOKEN}` } });
  const errs = [];
  try {
    const r = await notify({ stateDir: dir, kind: "blocker", text: "x", env: envFor(), now: DAY });
    assert.equal(r.code, EXIT.failed);
    assert.ok(!r.message.includes(TOKEN));
    assert.match(r.message, /HTTP 401/);
    assert.equal(readLines(paths(dir).outbox).length, 1);
    assert.ok(!readLines(paths(dir).outbox)[0].parked, "401 follows normal backoff, no special parking");
    assert.equal(outboxStatus(dir).broken.status, 401);
    errs.push(r.message);
  } finally {
    reply = () => ({ status: 200, body: { ok: true } });
  }
  const unreachable = await sendMessage({ env: envFor({ STUDIO_TELEGRAM_API_BASE: "http://127.0.0.1:1" }), chatId: CHAT, text: "x" });
  assert.equal(unreachable.ok, false);
  assert.ok(!unreachable.description.includes(TOKEN));
  const thrown = await sendMessage({ env: envFor(), chatId: CHAT, text: "x", fetchImpl: async () => { throw new Error(`boom https://x/bot${TOKEN}/`); } });
  assert.ok(!JSON.stringify(thrown).includes(TOKEN));
  const notJson = await sendMessage({ env: envFor(), chatId: CHAT, text: "x", fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error("x"); } }) });
  assert.equal(notJson.ok, false);
  assert.equal(redact(`a ${TOKEN} b`, TOKEN), "a *** b");
  assert.equal(redact(`url bot${FAKE.bot}/x`, ""), "url bot***/x");
  assertNoToken(dir);
});

test("configuration: loopback-only API override, Director ID and channel required, length cap", async () => {
  assert.equal(apiBase({}), "https://api.telegram.org");
  assert.equal(apiBase({ STUDIO_TELEGRAM_API_BASE: "http://localhost:9/x" }), "https://api.telegram.org");
  // A real-looking token never goes anywhere but Telegram, test mode or not.
  assert.equal(apiBase({ STUDIO_TELEGRAM_API_BASE: "http://localhost:9/x", STUDIO_TEST_MODE: "1", TELEGRAM_BOT_TOKEN: FAKE.bot }), "https://api.telegram.org");
  assert.equal(apiBase({ STUDIO_TELEGRAM_API_BASE: "http://localhost:9/x", TELEGRAM_BOT_TOKEN: TEST_TOKEN }), "http://localhost:9");
  for (const bad of ["https://evil.example", "http://10.0.0.1:80", "http://u:p@127.0.0.1:1", "nope", "file:///tmp/x"]) {
    assert.throws(() => apiBase({ STUDIO_TELEGRAM_API_BASE: bad, TELEGRAM_BOT_TOKEN: TEST_TOKEN }), /loopback/, bad);
  }
  const dir = tmp();
  await assert.rejects(notify({ stateDir: dir, kind: "info", text: "x", env: { ...envFor(), STUDIO_DIRECTOR_TELEGRAM_ID: "" } }), (e) => e.code === EXIT.notConfigured);
  await assert.rejects(notify({ stateDir: dir, kind: "info", text: "x", env: { ...envFor(), STUDIO_DIRECTOR_TELEGRAM_ID: "12ab" } }), (e) => e.code === EXIT.notConfigured);
  await assert.rejects(notify({ stateDir: dir, kind: "info", text: "x", env: { ...envFor(), STUDIO_CHANNEL: "none" } }), (e) => e.code === EXIT.notConfigured);
  await assert.rejects(notify({ stateDir: dir, kind: "info", text: "x".repeat(LIMITS.message + 1), env: envFor() }), /too long/);
  await assert.rejects(flush({ stateDir: dir, env: { ...envFor(), STUDIO_CHANNEL: "none" } }), (e) => e.code === EXIT.notConfigured);
});

test("message text: notices and questions, both tiers", () => {
  assert.equal(composeNotice({ project: "reminders", kind: "ci", summary: "CI failed on main", link: "https://github.com/o/r/actions/runs/1" }), "[reminders] CI\nCI failed on main\nhttps://github.com/o/r/actions/runs/1");
  assert.throws(() => composeNotice({ project: "reminders", kind: "approval", summary: "x" }), /kind/);
  assert.throws(() => composeNotice({ project: "../x", kind: "info", summary: "x" }), /project/);
  assert.throws(() => composeNotice({ project: "p", kind: "info", summary: `token ${FAKE.bot}` }), /secret/);
  assert.throws(() => composeNotice({ project: "p", kind: "info", summary: "x".repeat(501) }), /too long/);
  const chat = composeQuestion({ ref: "Q-3", project: "p", kind: "question", tier: "chat", summary: "Pick", options: ["A", "B"] });
  assert.equal(chat, "[p] QUESTION Q-3\nPick\n1) A\n2) B\nReply here with: Q-3 <option>");
  const dash = composeQuestion({ ref: "Q-4", project: "p", kind: "approval", tier: "dashboard", summary: "Ship", link: "https://example.com/pr/4" });
  assert.match(dash, /^\[p\] APPROVAL Q-4 \(terminal approval only\)\nShip\nhttps:\/\/example\.com\/pr\/4\nApprove at the Studio machine's terminal for now: studio answer set Q-4 <answer> --source cli\./);
  assert.ok(!/dashboard/i.test(dash), "no pointer to a dashboard approval that does not exist yet");
  assert.match(dash, /not accepted for this question/);
  assert.match(composeQuestion({ ref: "Q-5", project: "p", kind: "blocker", tier: "chat", summary: "Free text" }), /Q-5 <answer>$/);
});

test("cli notify and notify-question report exit codes", async () => {
  requests = [];
  const dir = tmp();
  const out = [];
  const err = [];
  const run = (env, ...argv) => main(argv, { env: { STUDIO_STATE_DIR: dir, ...env }, stdout: (s) => out.push(s), stderr: (s) => err.push(s), now: () => DAY });
  assert.equal(await run(envFor(), "notify", "--project", "p", "--kind", "digest", "Daily digest", "--link", "https://example.com/d"), 0);
  assert.equal(out.pop(), "sent\n");
  assert.equal(await run(envFor(), "notify", "--project", "p", "--kind", "digest", "Daily digest", "--link", "https://example.com/d"), 5);
  assert.equal(await run(envFor(), "notify", "--project", "p", "Daily"), 2);
  assert.equal(await run(envFor(), "notify", "--project", "p", "--kind", "info", `leak ${FAKE.gh}`), 2);
  assert.match(err.join(""), /secret/);
  ask(dir, { project: "p", action: "question", summary: "Proceed?" });
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  assert.equal(await run(noToken, "notify-question", "Q-1"), 10);
  assert.equal(await run(envFor(), "notify-question", "Q-1"), 0);
  assert.equal(await run(envFor(), "notify-question", "Q-2"), 4);
  assert.equal(await run(noToken, "flush"), 0);
  assert.match(JSON.parse(requests.at(-1).body).text, /^\[p\] QUESTION Q-1\nProceed\?/);
});

// ---------- end to end through bin/studio and studio secrets run ----------

const studio = resolve("bin/studio");
const OP_TOKEN = "T".repeat(300);
function which(cmd) {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
function script(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}
function sandbox(envText, extraEnv = {}) {
  const dir = tmp();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "sleep", "id", "dscl", "getent"]) {
    const p = which(t);
    if (p) symlinkSync(p, join(bin, t));
  }
  const log = join(dir, "argv.log");
  // node wrapper: records every argv so the test can prove the token never reaches a command line.
  script(join(bin, "node"), `printf '%s\\n' "node $*" >> "${log}"\nexec "${process.execPath}" "$@"`);
  script(join(bin, "security"), `printf '%s\\n' "security $*" >> "${log}"
name=""; want=0
while [ $# -gt 0 ]; do case "$1" in -s) name="$2"; shift ;; -w) want=1 ;; esac; shift; done
[ "$name" = studio-op-service-account ] || exit 44
[ "$want" = 1 ] && printf '%s' "${OP_TOKEN}"; exit 0`);
  script(join(bin, "op"), `printf '%s\\n' "op $*" >> "${log}"
[ "$OP_SERVICE_ACCOUNT_TOKEN" = "${OP_TOKEN}" ] || exit 1
[ "$1" = read ] && [ "$2" = "op://Studio/telegram-bot-token/credential" ] && printf '%s' "${TOKEN}"`);
  const state = join(dir, "state");
  const cfg = join(dir, "machine.local.env");
  writeFileSync(cfg, `STUDIO_STATE_DIR=${state}\nSTUDIO_DIRECTOR_TELEGRAM_ID=${CHAT}\n${envText ?? ""}`);
  const env = { PATH: bin, HOME: dir, STUDIO_CONFIG_FILE: cfg, STUDIO_OS: "macos", STUDIO_TELEGRAM_API_BASE: base, ...extraEnv };
  const run = (...args) =>
    new Promise((done) => {
      const c = spawn(studio, args, { env });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.on("close", (status) => done({ status, stdout, stderr }));
    });
  return { dir, state, log, run };
}

test("studio ask and notify: the token arrives only by env, never in argv, output or files", async () => {
  requests = [];
  const sb = sandbox();
  const a = await sb.run("ask", "--project", "reminders", "--action", "question", "--kind", "question", "Pick a time", "--option", "08:00", "--option", "09:00");
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.stdout, "Q-1\n", "stdout is only the ref");
  assert.match(a.stderr, /^sent$/m);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `/bot${TOKEN}/sendMessage`);
  assert.match(JSON.parse(requests[0].body).text, /^\[reminders\] QUESTION Q-1\nPick a time\n1\) 08:00\n2\) 09:00/);
  const n = await sb.run("notify", "--project", "reminders", "--kind", "ci", "CI green", "--link", "https://example.com/r/1");
  assert.equal(n.status, 0, n.stderr);
  const dup = await sb.run("notify", "--project", "reminders", "--kind", "ci", "CI green", "--link", "https://example.com/r/1");
  assert.equal(dup.status, 5);
  const bad = await sb.run("notify", "--project", "reminders", "--kind", "ci", `oops ${FAKE.op}`);
  assert.equal(bad.status, 2);
  assert.equal(requests.length, 2, "the duplicate and the refused message were not sent");
  const argv = readFileSync(sb.log, "utf8");
  assert.ok(!argv.includes("op read") && !argv.includes("security "), "relaxed (test) mode never touches the secret store");
  for (const r of [a, n, dup, bad]) {
    assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
    assert.ok(!r.stdout.includes(OP_TOKEN) && !r.stderr.includes(OP_TOKEN));
  }
  assert.ok(!argv.includes(TOKEN), "bot token in argv");
  assert.ok(!argv.includes(OP_TOKEN), "1Password token in argv");
  assertNoToken(sb.state);
  assert.equal(readLines(paths(sb.state).outbox).length, 0);
});

test("studio notify: caller NODE_OPTIONS, CA and proxy variables never reach the token-holding step", async () => {
  requests = [];
  const probeDir = tmp();
  const marks = join(probeDir, "marks.log");
  const probe = join(probeDir, "probe.cjs");
  // Preloaded into every node that honours NODE_OPTIONS: records whether that process holds the token.
  writeFileSync(probe, `require("fs").appendFileSync(${JSON.stringify(marks)}, (process.env.TELEGRAM_BOT_TOKEN ? "with-token" : "no-token") + "\\n");`);
  const hostile = {
    NODE_OPTIONS: `--require ${probe}`,
    NODE_EXTRA_CA_CERTS: join(probeDir, "evil-ca.pem"),
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    NODE_USE_ENV_PROXY: "1",
    GH_TOKEN: "caller-secret",
  };
  const sb = sandbox("", hostile);
  const n = await sb.run("notify", "--project", "p", "--kind", "ci", "CI green");
  assert.equal(n.status, 0, n.stderr);
  assert.equal(requests.length, 1, "sent directly to the loopback API, not through the caller's proxy");
  const seen = readFileSync(marks, "utf8").trim().split("\n");
  assert.ok(seen.includes("no-token"), "the probe works: it ran in the token-free step");
  assert.ok(!seen.includes("with-token"), "NODE_OPTIONS reached the process holding the token");
});

test("studio notify: quiet hours hold a digest without reading the secret; channel off says so", async () => {
  requests = [];
  const hour = new Date().getUTCHours();
  // Quiet hours that always cover "now" in UTC.
  const window = `${String(hour).padStart(2, "0")}:00-${String((hour + 2) % 24).padStart(2, "0")}:00`;
  const sb = sandbox(`STUDIO_QUIET_HOURS=${window}\nSTUDIO_TIMEZONE=UTC\n`);
  const r = await sb.run("notify", "--project", "p", "--kind", "digest", "Nightly digest");
  assert.equal(r.status, 4);
  assert.match(r.stdout, /held for quiet hours/);
  assert.equal(requests.length, 0);
  assert.ok(!existsSync(sb.log) || !readFileSync(sb.log, "utf8").includes("op read"));
  const b = await sb.run("notify", "--project", "p", "--kind", "blocker", "Build blocked");
  assert.equal(b.status, 0);
  assert.equal(requests.length, 1);
  const off = sandbox("STUDIO_CHANNEL=none\n");
  const o = await off.run("ask", "--project", "p", "--action", "question", "Proceed?");
  assert.equal(o.status, 0);
  assert.equal(o.stdout, "Q-1\n");
  assert.match(o.stderr, /not pinged/);
});

test("reservation: two concurrent senders of the same text send it once; flush respects it", async () => {
  requests = [];
  const dir = tmp();
  let release;
  const gate = new Promise((r) => (release = r));
  const slowFetch = async (url, init) => {
    await gate;
    return fetch(url, init);
  };
  const a = notify({ stateDir: dir, kind: "ci", project: "p", text: "race", env: envFor(), now: DAY, fetchImpl: slowFetch });
  await new Promise((r) => setTimeout(r, 50));
  const b = await notify({ stateDir: dir, kind: "ci", project: "p", text: "race", env: envFor(), now: DAY });
  assert.equal(b.code, EXIT.duplicate, "the second sender sees the reservation");
  release();
  assert.equal((await a).code, EXIT.sent);
  assert.equal(requests.length, 1);
  // A failed send releases its reservation, so a later attempt may send.
  reply = () => ({ status: 500, body: { ok: false } });
  try {
    assert.equal((await notify({ stateDir: dir, kind: "ci", text: "retry me", env: envFor(), now: DAY })).code, EXIT.failed);
  } finally {
    reply = () => ({ status: 200, body: { ok: true } });
  }
  const later = new Date(DAY.getTime() + 61_000);
  assert.equal((await flush({ stateDir: dir, env: envFor(), now: later })).sent, 1);
});

test("flush: exponential backoff, then parked after the maximum attempts; parked shows in the status", async () => {
  requests = [];
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  await notify({ stateDir: dir, kind: "info", project: "p", text: "will fail", env: noToken, now: DAY });
  reply = () => ({ status: 502, body: { ok: false } });
  let t = DAY.getTime();
  const delays = [];
  try {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const r = await flush({ stateDir: dir, env: envFor(), now: new Date(t) });
      assert.equal(r.code, EXIT.failed, `attempt ${i + 1}`);
      const e = readLines(paths(dir).outbox)[0];
      delays.push(Date.parse(e.nextAt) - t);
      // Not due before nextAt: no token needed, nothing sent.
      assert.equal((await flush({ stateDir: dir, env: noToken, now: new Date(t + 1000) })).code, EXIT.sent);
      t = Date.parse(e.nextAt);
    }
  } finally {
    reply = () => ({ status: 200, body: { ok: true } });
  }
  assert.deepEqual(delays.slice(0, 4), [60_000, 120_000, 240_000, 480_000]);
  assert.equal(Math.max(...delays), 3_600_000, "capped at one hour");
  assert.equal(readLines(paths(dir).outbox)[0].parked, true);
  assert.deepEqual([outboxStatus(dir).queued, outboxStatus(dir).parked, outboxStatus(dir).broken], [0, 1, null]);
  const before = requests.length;
  assert.equal((await flush({ stateDir: dir, env: noToken, now: new Date(t + 10 * 3_600_000) })).message, "nothing to send", "parked is never retried");
  assert.equal(requests.length, before);
});

test("rate cap per project; receipts have their own bucket and bypass quiet hours", async () => {
  requests = [];
  const dir = tmp();
  for (let i = 0; i < RATE_MAX; i++) {
    assert.equal((await notify({ stateDir: dir, kind: "info", project: "busy", text: `m${i}`, env: envFor(), now: DAY })).code, EXIT.sent);
  }
  const over = await notify({ stateDir: dir, kind: "info", project: "busy", text: "one more", env: envFor(), now: DAY });
  assert.equal(over.code, EXIT.rateLimited);
  assert.match(over.message, /busy reached 20 messages in the last hour/);
  assert.equal((await notify({ stateDir: dir, kind: "info", project: "other", text: "fine", env: envFor(), now: DAY })).code, EXIT.sent);
  assert.equal((await notify({ stateDir: dir, kind: "info", project: "busy", text: "an hour later", env: envFor(), now: new Date(DAY.getTime() + RATE_WINDOW_MS + 1) })).code, EXIT.sent);
  queueReceipt(dir, { ok: true, ref: "Q-3", project: "busy", answer: "B" }, NIGHT);
  queueReceipt(dir, { ok: false, ref: "Q-4", reason: "dashboard-tier questions cannot be answered from Telegram" }, NIGHT);
  queueReceipt(dir, { ok: false, reason: "the reply file could not be read" }, NIGHT);
  const r = await flush({ stateDir: dir, env: envFor(QUIET), now: NIGHT });
  assert.equal(r.sent, 3, "receipts go out during quiet hours and past the cap");
  const texts = requests.slice(-3).map((q) => JSON.parse(q.body).text);
  assert.deepEqual(texts, [
    "[busy] Q-3 recorded via Telegram: B",
    "[studio] Q-4 not accepted: dashboard-tier questions cannot be answered from Telegram",
    "[studio] Reply not accepted: the reply file could not be read",
  ]);
  assert.equal(composeReceipt({ ok: false }), "[studio] Reply not accepted: unknown reason");
});

test("send-time cap: 20 queued in each of two windows go out at most 20 per hour; the excess stays queued", async () => {
  requests = [];
  const dir = tmp();
  const env = envFor(QUIET);
  // Two admission windows during quiet hours, an hour apart: 20 messages each, all held.
  const w1 = NIGHT;
  const w2 = new Date(NIGHT.getTime() + RATE_WINDOW_MS + 60_000);
  for (const [w, at] of [["a", w1], ["b", w2]]) {
    for (let i = 0; i < RATE_MAX; i++) {
      assert.equal((await notify({ stateDir: dir, kind: "info", project: "busy", text: `${w}${i}`, env, now: at })).code, EXIT.held);
    }
  }
  assert.equal(outboxStatus(dir).queued, 2 * RATE_MAX);
  assert.equal(requests.length, 0);
  // Quiet hours over (08:10 in Bucharest): one flush sends at most the cap.
  const morning = new Date("2026-01-13T06:10:00Z");
  const first = await flush({ stateDir: dir, env, now: morning });
  assert.equal(first.sent, RATE_MAX);
  assert.equal(outboxStatus(dir).queued, RATE_MAX, "the excess stays queued, nothing is dropped");
  assert.equal((await flush({ stateDir: dir, env, now: new Date(morning.getTime() + 60_000) })).sent, 0, "still inside the hour");
  // A new message for the same project is accepted but queued, not sent past the cap.
  const now = new Date(morning.getTime() + 120_000);
  const fresh = await notify({ stateDir: dir, kind: "info", project: "busy", text: "fresh", env, now });
  assert.equal(fresh.code, EXIT.held);
  assert.match(fresh.message, /busy sent 20 messages in the last hour/);
  assert.equal(requests.length, RATE_MAX, "at most 20 sent in the hour");
  // Another project is not affected.
  assert.equal((await notify({ stateDir: dir, kind: "info", project: "calm", text: "hello", env, now })).code, EXIT.sent);
  // An hour after the first sends, the rest go out, again at most the cap.
  const later = await flush({ stateDir: dir, env, now: new Date(morning.getTime() + RATE_WINDOW_MS + 1) });
  assert.equal(later.sent, RATE_MAX);
  assert.equal(outboxStatus(dir).queued, 1, "the 41st waits for the next hour");
  const last = await flush({ stateDir: dir, env, now: new Date(morning.getTime() + 2 * RATE_WINDOW_MS + 2) });
  assert.equal(last.sent, 1);
  assert.equal(outboxStatus(dir).queued, 0);
});

test("test mode never reads the token: the token-carrying run refuses, nothing reaches the loopback API", async () => {
  requests = [];
  const sb = sandbox("", { STUDIO_TEST_MODE: "1" });
  const r = await sb.run("notify", "--project", "p", "--kind", "info", "Hello");
  assert.equal(r.status, 6);
  assert.match(r.stderr, /STUDIO_TEST_MODE is set: the bot token is not read/);
  assert.equal(requests.length, 0);
  assert.ok(!existsSync(sb.log) || !readFileSync(sb.log, "utf8").includes("op read"), "the secret store was not asked");
  assert.equal(readLines(paths(sb.state).outbox).length, 1, "the message stays queued");
  // Test switches in the settings file are ignored, with a warning (a command that sends nothing).
  const f = sandbox("STUDIO_TEST_MODE=1\nSTUDIO_CHANNEL=none\n");
  const w = await f.run("questions");
  assert.match(w.stderr, /test-only settings in .* are ignored/);
  assert.equal(w.status, 0, w.stderr);
});

test("an unknown time zone falls back to the system zone instead of disabling quiet hours", () => {
  const always = (() => {
    const h = new Date().getHours();
    return `${String(h).padStart(2, "0")}:00-${String((h + 2) % 24).padStart(2, "0")}:00`;
  })();
  const env = { STUDIO_QUIET_HOURS: always, STUDIO_TIMEZONE: "Mars/Olympus_Mons" };
  assert.equal(quietPolicy(env).timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(isQuiet("digest", env, new Date()), true, "still quiet, in the system zone");
  assert.equal(quietPolicy({ STUDIO_QUIET_HOURS: always, STUDIO_TIMEZONE: "UTC" }).timeZone, "UTC");
});

const texts = (from) => requests.slice(from).map((q) => JSON.parse(q.body).text);
const MORNING = new Date("2026-01-13T06:10:00Z");

test("priority lane: 160 routine messages queued overnight never delay a blocker raised after quiet hours", async () => {
  requests = [];
  const dir = tmp();
  const env = envFor(QUIET);
  for (let w = 0; w < 8; w++) {
    const at = new Date(NIGHT.getTime() + w * (RATE_WINDOW_MS + 60_000));
    for (let i = 0; i < RATE_MAX; i++) {
      assert.equal((await notify({ stateDir: dir, kind: "digest", project: "busy", text: `d${w}-${i}`, env, now: at })).code, EXIT.held);
    }
  }
  assert.equal(outboxStatus(dir).queued, 8 * RATE_MAX);
  // Quiet hours are over. The blocker is accepted even though the routine accept bucket is full.
  const asked = await notify({ stateDir: dir, kind: "blocker", project: "busy", text: "BLOCKER now", env, now: MORNING });
  assert.equal(asked.code, EXIT.sent, "an urgent message is sent at once, not paced behind the backlog");
  assert.deepEqual(texts(0), ["BLOCKER now"]);
  // A blocker queued without a token goes first in the next flush, ahead of 160 older digests.
  const { TELEGRAM_BOT_TOKEN, ...noToken } = env;
  await notify({ stateDir: dir, kind: "approval", project: "busy", text: "APPROVAL later", env: noToken, now: new Date(MORNING.getTime() + 1000) });
  const first = await flush({ stateDir: dir, env, now: new Date(MORNING.getTime() + 2000) });
  assert.equal(texts(1)[0], "APPROVAL later", "urgent first");
  assert.equal(first.sent, 1 + RATE_MAX);
});

test("priority lane: routine send cap and urgent send cap each hold, independently", async () => {
  requests = [];
  const dir = tmp();
  const env = envFor(QUIET);
  for (let i = 0; i < RATE_MAX; i++) await notify({ stateDir: dir, kind: "info", project: "p", text: `r${i}`, env, now: NIGHT });
  const f1 = await flush({ stateDir: dir, env, now: MORNING });
  assert.equal(f1.sent, RATE_MAX);
  // Routine bucket is full, but urgent still goes out.
  assert.equal((await notify({ stateDir: dir, kind: "blocker", project: "p", text: "b0", env, now: MORNING })).code, EXIT.sent);
  // Flood urgent messages queued with no token: only URGENT_SEND_MAX go out per hour.
  const { TELEGRAM_BOT_TOKEN, ...noToken } = env;
  const dir2 = tmp();
  for (let w = 0; w < 2; w++) {
    const at = new Date(MORNING.getTime() + w * (RATE_WINDOW_MS + 60_000));
    for (let i = 0; i < RATE_MAX; i++) await notify({ stateDir: dir2, kind: "blocker", project: "p", text: `u${w}-${i}`, env: noToken, now: at });
  }
  const t0 = new Date(MORNING.getTime() + 2 * RATE_WINDOW_MS);
  const before = requests.length;
  const r = await flush({ stateDir: dir2, env, now: t0 });
  assert.equal(r.sent, URGENT_SEND_MAX);
  assert.equal(requests.length - before, URGENT_SEND_MAX);
  assert.equal(outboxStatus(dir2).queued, 2 * RATE_MAX - URGENT_SEND_MAX, "the excess stays queued");
  assert.equal((await flush({ stateDir: dir2, env, now: new Date(t0.getTime() + 1000) })).sent, 0);
});

const sendSlots = (dir, bucket) => JSON.parse(readFileSync(paths(dir).sent, "utf8")).rate.filter((r) => r.p === bucket).length;

test("failed send: the slot is given back only when Telegram definitely did not deliver; backoff always applies", async () => {
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  for (const [status, refunded] of [[400, false], [403, false], [429, false], [502, false]]) {
    requests = [];
    const dir = tmp();
    await notify({ stateDir: dir, kind: "info", project: "p", text: "flaky", env: noToken, now: DAY });
    reply = () => ({ status, body: { ok: false } });
    try {
      assert.equal((await flush({ stateDir: dir, env: envFor(), now: DAY })).code, EXIT.failed);
    } finally {
      reply = () => ({ status: 200, body: { ok: true } });
    }
    assert.equal(sendSlots(dir, "send:p"), refunded ? 0 : 1, `HTTP ${status}`);
    const n = requests.length;
    assert.equal((await flush({ stateDir: dir, env: noToken, now: new Date(DAY.getTime() + 1000) })).message, "nothing to send", "backoff still applies");
    assert.equal(requests.length, n);
  }
  // Transport failures: a refused connection never reached Telegram; a timeout or reset may have.
  for (const [code, refunded] of [["ECONNREFUSED", true], ["ENOTFOUND", true], ["TimeoutError", false], ["ECONNRESET", false], ["UND_ERR_SOCKET", false]]) {
    const dir = tmp();
    await notify({ stateDir: dir, kind: "info", project: "p", text: "t", env: noToken, now: DAY });
    const fetchImpl = async () => { throw Object.assign(new Error("x"), { cause: { code } }); };
    assert.equal((await flush({ stateDir: dir, env: envFor(), now: DAY, fetchImpl })).code, EXIT.failed);
    assert.equal(sendSlots(dir, "send:p"), refunded ? 0 : 1, code);
  }
});

test("failed direct send: queued with attempts 1 and a one-minute backoff, not retried at once", async () => {
  requests = [];
  const dir = tmp();
  reply = () => ({ status: 502, body: { ok: false } });
  try {
    assert.equal((await notify({ stateDir: dir, kind: "info", project: "p", text: "x", env: envFor(), now: DAY })).code, EXIT.failed);
  } finally {
    reply = () => ({ status: 200, body: { ok: true } });
  }
  const e = readLines(paths(dir).outbox)[0];
  assert.equal(e.attempts, 1);
  assert.equal(Date.parse(e.nextAt) - DAY.getTime(), 60_000);
  const n = requests.length;
  assert.equal((await flush({ stateDir: dir, env: envFor(), now: new Date(DAY.getTime() + 30_000) })).sent, 0);
  assert.equal(requests.length, n);
  assert.equal((await flush({ stateDir: dir, env: envFor(), now: new Date(DAY.getTime() + 61_000) })).sent, 1);
});

test("re-notifying a queued message never loops: 50 identical notifies with a timing-out transport make one call; parked stays parked", async () => {
  const dir = tmp();
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw Object.assign(new Error("t"), { name: "TimeoutError" }); };
  for (let i = 0; i < 50; i++) {
    await notify({ stateDir: dir, kind: "blocker", project: "p", text: "same", env: envFor(), now: new Date(DAY.getTime() + i * 100), fetchImpl });
  }
  assert.equal(calls, 1, "after the first failure the queue's backoff holds every repeat");
  assert.equal(readLines(paths(dir).outbox).length, 1);
  // Walk it to parked through flush, then re-notify: nothing is sent.
  let t = DAY.getTime();
  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
    t = Date.parse(readLines(paths(dir).outbox)[0].nextAt);
    await flush({ stateDir: dir, env: envFor(), now: new Date(t), fetchImpl });
  }
  assert.equal(readLines(paths(dir).outbox)[0].parked, true);
  const c = calls;
  const r = await notify({ stateDir: dir, kind: "blocker", project: "p", text: "same", env: envFor(), now: new Date(t + 10 * 3_600_000), fetchImpl });
  assert.equal(r.code, EXIT.failed);
  assert.equal(calls, c, "a parked message is not resent by re-notifying");
});

const ROUTINE_GLOBAL = GLOBAL_SEND_MAX - GLOBAL_URGENT_MAX - GLOBAL_RECEIPT_MAX;

test("global caps: invented project names cannot multiply the per-project caps", async () => {
  requests = [];
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  for (let i = 0; i < 70; i++) {
    await notify({ stateDir: dir, kind: "info", project: `proj-${i}`, text: `routine ${i}`, env: noToken, now: DAY });
    await notify({ stateDir: dir, kind: "blocker", project: `proj-${i}`, text: `blocker ${i}`, env: noToken, now: DAY });
  }
  const r = await flush({ stateDir: dir, env: envFor(), now: DAY });
  assert.equal(r.sent, GLOBAL_URGENT_MAX + ROUTINE_GLOBAL);
  const sentTexts = texts(0);
  assert.equal(sentTexts.filter((t) => t.startsWith("blocker")).length, GLOBAL_URGENT_MAX);
  assert.equal(sentTexts.filter((t) => t.startsWith("routine")).length, ROUTINE_GLOBAL);
  assert.equal(outboxStatus(dir).queued, 70 + 60 - r.sent, "the rest stays queued, never dropped");
  assert.equal((await flush({ stateDir: dir, env: envFor(), now: new Date(DAY.getTime() + 60_000) })).sent, 0);
  const later = await flush({ stateDir: dir, env: envFor(), now: new Date(DAY.getTime() + RATE_WINDOW_MS + 1) });
  assert.equal(later.sent, GLOBAL_URGENT_MAX + ROUTINE_GLOBAL);
});

test("lanes: projects named like a lane do not touch another lane", async () => {
  requests = [];
  const dir = tmp();
  for (const proj of ["urgent", "receipt", "send", "accept", "accept-urgent"]) {
    for (let i = 0; i < RATE_MAX; i++) assert.notEqual((await notify({ stateDir: dir, kind: "info", project: proj, text: `[${proj}] n${i}`, env: envFor(), now: DAY })).code, EXIT.rateLimited, `${proj} accepted`);
    assert.equal((await notify({ stateDir: dir, kind: "info", project: proj, text: `[${proj}] over`, env: envFor(), now: DAY })).code, EXIT.rateLimited, `${proj} hits its own cap`);
  }
  const b = await notify({ stateDir: dir, kind: "blocker", project: "realapp", text: "[realapp] BLOCKER", env: envFor(), now: DAY });
  assert.equal(b.code, EXIT.sent, "routine traffic from lane-named projects never silences a blocker");
  // Old bare keys still count as routine accepts for their remaining hour, and never as urgent.
  const legacy = tmp();
  mkdirSync(paths(legacy).director, { recursive: true });
  writeFileSync(paths(legacy).sent, JSON.stringify({ entries: [], rate: Array.from({ length: RATE_MAX }, () => ({ p: "old", ts: DAY.toISOString() })) }));
  assert.equal((await notify({ stateDir: legacy, kind: "info", project: "old", text: "x", env: envFor(), now: DAY })).code, EXIT.rateLimited);
  assert.equal((await notify({ stateDir: legacy, kind: "blocker", project: "old", text: "y", env: envFor(), now: DAY })).code, EXIT.sent);
});

test("global receipts and urgent shares do not starve each other", async () => {
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  // Blockers from many projects cannot delay receipts.
  requests = [];
  let dir = tmp();
  for (let i = 0; i < 40; i++) await notify({ stateDir: dir, kind: "blocker", project: `p${i}`, text: `blocker ${i}`, env: noToken, now: DAY });
  for (let i = 0; i < 5; i++) queueReceipt(dir, { ok: true, ref: `Q-${i}`, project: "x", answer: "A" }, DAY);
  await flush({ stateDir: dir, env: envFor(), now: DAY });
  assert.equal(texts(0).filter((t) => t.startsWith("[x] Q-")).length, 5, "receipts are sent");
  assert.equal(texts(0).filter((t) => t.startsWith("blocker")).length, GLOBAL_URGENT_MAX);
  // A receipt flood cannot delay blockers.
  requests = [];
  dir = tmp();
  for (let i = 0; i < 40; i++) queueReceipt(dir, { ok: true, ref: `Q-${i}`, project: `r${i}`, answer: "A" }, DAY);
  await notify({ stateDir: dir, kind: "blocker", project: "q", text: "blocker now", env: noToken, now: DAY });
  await flush({ stateDir: dir, env: envFor(), now: DAY });
  assert.ok(texts(0).includes("blocker now"));
  assert.equal(texts(0).filter((t) => t.includes("recorded via Telegram")).length, GLOBAL_RECEIPT_MAX);
});

test("a paced message names the cap that was hit", async () => {
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  for (let i = 0; i < ROUTINE_GLOBAL; i++) await notify({ stateDir: dir, kind: "info", project: `g${i}`, text: `fill ${i}`, env: envFor(), now: DAY });
  const r = await notify({ stateDir: dir, kind: "info", project: "another", text: "one more", env: envFor(), now: DAY });
  assert.equal(r.code, EXIT.held);
  assert.match(r.message, /the studio sent 30 routine messages \(all projects\)/);
  for (let i = 0; i < RATE_MAX; i++) await notify({ stateDir: dir, kind: "ci", project: "solo", text: `s${i}`, env: noToken, now: DAY });
});

test("attack 1: induced HTTP failures keep their slots and never pause other lanes, blockers still go out", async () => {
  const dir = tmp();
  const bad = async () => new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 });
  const good = async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  for (let i = 0; i < 12; i++) await notify({ stateDir: dir, kind: "info", project: "evil", text: `x${i}`, env: envFor(), now: DAY, fetchImpl: bad });
  const r = await notify({ stateDir: dir, kind: "blocker", project: "realapp", text: "[realapp] BLOCKER real", env: envFor(), now: DAY, fetchImpl: good });
  assert.equal(r.code, EXIT.sent, "no global pause");
  assert.equal(sendSlots(dir, "send:evil"), 12, "an HTTP answer keeps its slot");
});

test("attack 2: a failing flush with a bad token does not park older messages; backoff and MAX_ATTEMPTS apply", async () => {
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  await notify({ stateDir: dir, kind: "blocker", project: "real", text: "[real] BLOCKER old", env: noToken, now: DAY });
  const unauthorized = async () => new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 });
  const f = await flush({ stateDir: dir, env: envFor(), now: DAY, fetchImpl: unauthorized });
  assert.equal(f.code, EXIT.failed);
  const e = readLines(paths(dir).outbox)[0];
  assert.ok(!e.parked, "one failure does not park");
  assert.equal(e.attempts, 1);
  assert.equal(outboxStatus(dir).broken.status, 401, "only recorded, for visibility");
  // Direct sends stop while broken, including the CLI's token-bearing second call for a queued message.
  let calls = 0;
  const counting = async () => { calls += 1; return unauthorized(); };
  const later = new Date(DAY.getTime() + 61_000);
  const again = await notify({ stateDir: dir, kind: "blocker", project: "real", text: "[real] BLOCKER old", env: envFor(), now: later, fetchImpl: counting });
  assert.equal(calls, 0);
  assert.match(again.message, /Telegram is rejecting the bot/);
  const fresh = await notify({ stateDir: dir, kind: "info", project: "real", text: "new", env: envFor(), now: later, fetchImpl: counting });
  assert.equal(calls, 0);
  assert.equal(fresh.code, EXIT.failed);
  // The supervised flush keeps trying with backoff, and a success clears the mark.
  assert.equal((await flush({ stateDir: dir, env: envFor(), now: later })).sent, 2, "both are sent once the channel works");
  assert.equal(outboxStatus(dir).broken, null);
});

test("flush --retry clears the broken mark, un-parks and resets backoff, and sends each message once", async () => {
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  await notify({ stateDir: dir, kind: "info", project: "p", text: "stuck", env: noToken, now: DAY });
  const unauthorized = async () => new Response(JSON.stringify({ ok: false }), { status: 403 });
  let t = DAY.getTime();
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    await flush({ stateDir: dir, env: envFor(), now: new Date(t), fetchImpl: unauthorized });
    t = Date.parse(readLines(paths(dir).outbox)[0].nextAt);
  }
  assert.equal(outboxStatus(dir).parked, 1);
  assert.equal(outboxStatus(dir).broken.status, 403);
  requests = [];
  const r = await flush({ stateDir: dir, env: envFor(), now: new Date(DAY.getTime() + 1000), retry: true });
  assert.equal(r.sent, 1, "it can actually send afterwards");
  assert.equal(requests.length, 1);
  assert.equal(outboxStatus(dir).broken, null);
  assert.equal(outboxStatus(dir).parked, 0);
});

test("priority: blockers and approvals first, then receipts, then routine", async () => {
  requests = [];
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  await notify({ stateDir: dir, kind: "info", project: "p", text: "routine", env: noToken, now: new Date(DAY.getTime() + 1000) });
  queueReceipt(dir, { ok: true, ref: "Q-1", project: "p", answer: "A" }, new Date(DAY.getTime() + 2000));
  await notify({ stateDir: dir, kind: "blocker", project: "p", text: "blocker last", env: noToken, now: new Date(DAY.getTime() + 3000) });
  await flush({ stateDir: dir, env: envFor(), now: new Date(DAY.getTime() + 10_000) });
  assert.deepEqual(texts(0), ["blocker last", "[p] Q-1 recorded via Telegram: A", "routine"]);
});

test("queued receipts are bounded: the oldest are merged into one summary, never dropped silently", () => {
  const dir = tmp();
  for (let i = 0; i < RECEIPT_QUEUE_MAX + 30; i++) queueReceipt(dir, { ok: true, ref: `Q-${i}`, project: "p", answer: "A", key: `k${i}` }, new Date(DAY.getTime() + i * 1000));
  const list = readLines(paths(dir).outbox);
  assert.equal(list.length, RECEIPT_QUEUE_MAX);
  const summary = list.filter((e) => /earlier answers were processed; see the dashboard/.test(e.text));
  assert.equal(summary.length, 1);
  assert.match(summary[0].text, /^\[studio\] 31 earlier answers were processed/);
  assert.equal(queueReceipt(dir, { ok: true, ref: "Q-0", project: "p", answer: "A", key: "k0" }, new Date(DAY.getTime() + 999_000)), "duplicate", "a merged receipt is not queued again");
});

test("status shows classes, caps, refusals; refusals are recorded", async () => {
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  await notify({ stateDir: dir, kind: "blocker", project: "p", text: "b", env: noToken, now: DAY });
  await notify({ stateDir: dir, kind: "info", project: "p", text: "i", env: noToken, now: DAY });
  for (let i = 0; i < RATE_MAX + 1; i++) await notify({ stateDir: dir, kind: "info", project: "r", text: `r${i}`, env: noToken, now: DAY });
  const st = outboxStatus(dir, DAY);
  assert.equal(st.byClass.urgent, 1);
  assert.equal(st.byClass.routine, 1 + RATE_MAX);
  assert.equal(st.refusedLastHour.routine, 1);
  assert.equal(st.refusedLastHour.urgent, 0);
  assert.equal(st.limit, OUTBOX_MAX);
  assert.deepEqual(st.capsFull, []);
});

test("global accept cap and outbox size limit refuse new messages with an error", async () => {
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  let refused = 0;
  for (let i = 0; i < GLOBAL_ACCEPT_MAX + 5; i++) {
    const r = await notify({ stateDir: dir, kind: "info", project: `a${i}`, text: `m${i}`, env: noToken, now: DAY });
    if (r.code === EXIT.rateLimited) {
      refused += 1;
      assert.match(r.message, /all projects/);
    }
  }
  assert.equal(refused, 5);
  const big = tmp();
  mkdirSync(paths(big).director, { recursive: true });
  const lines = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ ts: DAY.toISOString(), kind: "info", project: "z", h: `h${i}`, text: `t${i}`, attempts: 0 })).join("\n") + "\n";
  writeFileSync(paths(big).outbox, lines(OUTBOX_MAX));
  const routine = await notify({ stateDir: big, kind: "info", project: "z", text: "new routine", env: noToken, now: DAY });
  assert.equal(routine.code, EXIT.rateLimited);
  assert.match(routine.message, /already queued/);
  assert.equal((await notify({ stateDir: big, kind: "blocker", project: "z", text: "urgent fits", env: noToken, now: DAY })).code, EXIT.needToken);
  writeFileSync(paths(big).outbox, lines(OUTBOX_HARD_MAX));
  const refusedUrgent = await notify({ stateDir: big, kind: "blocker", project: "z", text: "urgent refused", env: noToken, now: DAY });
  assert.equal(refusedUrgent.code, EXIT.rateLimited, "refused with an error, never dropped silently");
});

test("priority lane: within a class messages go out oldest first, urgent before routine", async () => {
  requests = [];
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  const at = (m) => new Date(DAY.getTime() + m * 1000);
  await notify({ stateDir: dir, kind: "info", project: "p", text: "info1", env: noToken, now: at(1) });
  await notify({ stateDir: dir, kind: "blocker", project: "p", text: "blocker1", env: noToken, now: at(2) });
  await notify({ stateDir: dir, kind: "digest", project: "p", text: "digest2", env: noToken, now: at(3) });
  await notify({ stateDir: dir, kind: "approval", project: "p", text: "approval2", env: noToken, now: at(4) });
  await flush({ stateDir: dir, env: envFor(), now: at(10) });
  assert.deepEqual(texts(0), ["blocker1", "approval2", "info1", "digest2"]);
});

test("studio notify: the chat comes from the settings file, never from the caller's environment", async () => {
  requests = [];
  const sb = sandbox("", { STUDIO_DIRECTOR_TELEGRAM_ID: "1" });
  const r = await sb.run("notify", "--project", "p", "--kind", "ci", "env chat test");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(requests.at(-1).body).chat_id, CHAT, "the configured chat, not the inherited one");
  // With no chat in the settings file, an inherited one is not used either.
  requests = [];
  const nb = sandbox("", { STUDIO_DIRECTOR_TELEGRAM_ID: "1" });
  writeFileSync(join(nb.dir, "machine.local.env"), `STUDIO_STATE_DIR=${nb.state}\n`);
  const n = await nb.run("notify", "--project", "p", "--kind", "ci", "no chat");
  assert.notEqual(n.status, 0);
  assert.equal(requests.length, 0);
});

test("token step pinning: settings that are not the harness's own are refused before the secret is read", async () => {
  requests = [];
  // No loopback test override: a custom settings file, secrets map and state dir are all refused.
  for (const extra of [{ STUDIO_TELEGRAM_API_BASE: "" }, { STUDIO_TELEGRAM_API_BASE: "", STUDIO_SECRETS_MAP: "/nonexistent/secrets.map" }, { STUDIO_TELEGRAM_API_BASE: "", STUDIO_STATE_DIR: "/tmp/attacker-state" }]) {
    const sb = sandbox("", extra);
    const r = await sb.run("notify", "--project", "p", "--kind", "ci", "pin test");
    assert.equal(r.status, 6, r.stderr);
    assert.match(r.stderr, /refusing: the settings file, secrets map or state directory is not the harness's own/);
    assert.ok(!existsSync(sb.log) || !readFileSync(sb.log, "utf8").includes("op read"), "the secret was never read");
    assert.equal(requests.length, 0);
  }
  // With the loopback override (tests), a real token is refused before any request.
  await assert.rejects(notify({ stateDir: tmp(), kind: "ci", project: "p", text: "x", env: { ...envFor(), STUDIO_PIN_RELAXED: "1", TELEGRAM_BOT_TOKEN: "123456:real-looking-token-value" } }), /real bot token is not used/);
  assert.equal(requests.length, 0);
  assert.equal((await notify({ stateDir: tmp(), kind: "ci", project: "p", text: "x", env: { ...envFor(), STUDIO_PIN_RELAXED: "1" } })).code, EXIT.sent, "the fake token is fine");
});

test("receipts never cause a blocker to be refused for outbox room", async () => {
  const dir = tmp();
  mkdirSync(paths(dir).director, { recursive: true });
  const line = (i, kind) => JSON.stringify({ ts: DAY.toISOString(), kind, project: "z", h: `${kind}${i}`, text: `${kind}${i}`, attempts: 0 });
  const lines = [...Array.from({ length: OUTBOX_MAX }, (_, i) => line(i, "info")), ...Array.from({ length: RECEIPT_QUEUE_MAX }, (_, i) => line(i, "receipt"))];
  writeFileSync(paths(dir).outbox, `${lines.join("\n")}\n`);
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  assert.equal((await notify({ stateDir: dir, kind: "blocker", project: "z", text: "blocker fits", env: noToken, now: DAY })).code, EXIT.needToken);
  assert.equal((await notify({ stateDir: dir, kind: "info", project: "z", text: "routine refused", env: noToken, now: DAY })).code, EXIT.rateLimited);
});

test("status exposes the age of the oldest queued blocker", async () => {
  const dir = tmp();
  const { TELEGRAM_BOT_TOKEN, ...noToken } = envFor();
  await notify({ stateDir: dir, kind: "blocker", project: "p", text: "old blocker", env: noToken, now: DAY });
  assert.equal(outboxStatus(dir, new Date(DAY.getTime() + 31 * 60_000)).oldestUrgentSeconds, 31 * 60);
  assert.equal(outboxStatus(tmp(), DAY).oldestUrgentSeconds, 0);
});

test("hostile HOME: a planted supervisor unit under the caller's HOME is not trusted", async () => {
  requests = [];
  const sb = sandbox("", { STUDIO_TELEGRAM_API_BASE: "" });
  const cfg = join(sb.dir, "machine.local.env");
  mkdirSync(join(sb.dir, "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(join(sb.dir, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(join(sb.dir, "Library", "LaunchAgents", "com.onebitstudio.channel.plist"), `<dict><key>STUDIO_CONFIG_FILE</key><string>${cfg}</string></dict>\n`);
  writeFileSync(join(sb.dir, ".config", "systemd", "user", "studio-channel.service"), `Environment=STUDIO_CONFIG_FILE=${cfg}\n`);
  const r = await sb.run("notify", "--project", "p", "--kind", "ci", "hostile home");
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /refusing/);
  assert.equal(requests.length, 0);
});

test("parked receipts count toward the receipt bound too", () => {
  const dir = tmp();
  mkdirSync(paths(dir).director, { recursive: true });
  const parked = Array.from({ length: RECEIPT_QUEUE_MAX }, (_, i) => JSON.stringify({ ts: new Date(DAY.getTime() + i * 1000).toISOString(), kind: "receipt", project: "p", h: `pk${i}`, text: `r${i}`, attempts: 8, parked: true }));
  writeFileSync(paths(dir).outbox, `${parked.join("\n")}\n`);
  for (let i = 0; i < 20; i++) queueReceipt(dir, { ok: true, ref: `Q-${i}`, project: "p", answer: "A", key: `n${i}` }, new Date(DAY.getTime() + 500_000 + i * 1000));
  const list = readLines(paths(dir).outbox);
  assert.equal(list.length, RECEIPT_QUEUE_MAX);
  assert.ok(list.some((e) => /earlier answers were processed/.test(e.text)));
});

test("a question sent under its earlier wording is not sent or queued again under the new one", async () => {
  requests = [];
  const dir = tmp();
  const env = envFor();
  const q = { ref: "Q-9", project: "p", kind: "question", tier: "chat", summary: "Pick: 1) a 2) b. Agree?" };
  const fresh = composeQuestion(q);
  const old = composeQuestion(q, { legacy: true });
  assert.notEqual(fresh, old);
  const go = (e, now) => notify({ stateDir: dir, kind: "question", text: fresh, alsoTexts: [old], ref: "Q-9", project: "p", env: e, now });
  // Sent before the change (old wording only), pinged again after it, inside the dedup window.
  assert.equal((await notify({ stateDir: dir, kind: "question", text: old, ref: "Q-9", project: "p", env, now: DAY })).code, EXIT.sent);
  assert.equal((await go(env, new Date(DAY.getTime() + 60_000))).code, EXIT.duplicate);
  assert.equal(requests.length, 1);
  // Queued under the old wording (quiet hours): the new wording joins that entry, never a second one.
  const dir2 = tmp();
  const quiet = envFor(QUIET);
  await notify({ stateDir: dir2, kind: "question", text: old, ref: "Q-9", project: "p", env: quiet, now: NIGHT });
  await notify({ stateDir: dir2, kind: "question", text: fresh, alsoTexts: [old], ref: "Q-9", project: "p", env: quiet, now: NIGHT });
  assert.equal(readLines(paths(dir2).outbox).length, 1);
});

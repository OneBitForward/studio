import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, chmodSync, symlinkSync, readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EXIT, apiBase, composeNotice, composeQuestion, flush, notify, quietPolicy, isQuiet, redact, sendMessage, DEDUP_WINDOW_MS } from "../lib/notify.js";
import { ask, paths, readLines, LIMITS } from "../lib/director.js";
import { main } from "../lib/director-cli.js";
import { mayBypassQuietHours } from "../lib/notification-policy.js";
import { FAKE } from "./fake-secrets.js";

const TOKEN = FAKE.bot;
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
  // flush skips a queued message that was already sent through another path.
  await notify({ stateDir: dir, kind: "blocker", text: "nightly", env: q, now: NIGHT });
  const before = requests.length;
  assert.equal((await flush({ stateDir: dir, env: q, now: DAY })).sent, 0);
  assert.equal(requests.length, before);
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
    const f = await flush({ stateDir: dir, env: envFor(), now: DAY });
    assert.equal(f.code, EXIT.failed);
    errs.push(f.message);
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
  assert.equal(redact(`url bot${TOKEN}/x`, ""), "url bot***/x");
  assertNoToken(dir);
});

test("configuration: loopback-only API override, Director ID and channel required, length cap", async () => {
  assert.equal(apiBase({}), "https://api.telegram.org");
  assert.equal(apiBase({ STUDIO_TELEGRAM_API_BASE: "http://localhost:9/x" }), "http://localhost:9");
  for (const bad of ["https://evil.example", "http://10.0.0.1:80", "http://u:p@127.0.0.1:1", "nope", "file:///tmp/x"]) {
    assert.throws(() => apiBase({ STUDIO_TELEGRAM_API_BASE: bad }), /loopback/, bad);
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
  assert.match(dash, /^\[p\] APPROVAL Q-4 \(dashboard only\)\nShip\nhttps:\/\/example\.com\/pr\/4\nApprove in the studio dashboard/);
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
  ask(dir, { project: "p", summary: "Proceed?" });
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
function sandbox(envText) {
  const dir = tmp();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "sleep"]) {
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
  const env = { PATH: bin, HOME: dir, STUDIO_CONFIG_FILE: cfg, STUDIO_OS: "macos", STUDIO_TELEGRAM_API_BASE: base };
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
  const a = await sb.run("ask", "--project", "reminders", "--kind", "question", "Pick a time", "--option", "08:00", "--option", "09:00");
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
  assert.ok(argv.includes("op read op://Studio/telegram-bot-token/credential"));
  for (const r of [a, n, dup, bad]) {
    assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
    assert.ok(!r.stdout.includes(OP_TOKEN) && !r.stderr.includes(OP_TOKEN));
  }
  assert.ok(!argv.includes(TOKEN), "bot token in argv");
  assert.ok(!argv.includes(OP_TOKEN), "1Password token in argv");
  assertNoToken(sb.state);
  assert.equal(readLines(paths(sb.state).outbox).length, 0);
  // The secret was fetched only for messages that were ready to send.
  assert.equal(argv.split("\n").filter((l) => l.startsWith("op read")).length, 2);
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
  const o = await off.run("ask", "--project", "p", "Proceed?");
  assert.equal(o.status, 0);
  assert.equal(o.stdout, "Q-1\n");
  assert.match(o.stderr, /not pinged/);
});

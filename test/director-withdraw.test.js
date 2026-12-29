// studio questions withdraw: only the Director at a terminal retires a question; append-only; a withdrawn
// question is never answered and never an approval. Temp state directories only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DirectorError, LIMITS, WITHDRAWN, appendLine, ask, cleanReason, ensureDir, findQuestion, paths, readLines, record, state, withdraw } from "../lib/director.js";
import { TEST_TOKEN, composeQuestion, flush, notify, queueWithdrawNotice } from "../lib/notify.js";
import { main } from "../lib/director-cli.js";
import { approvalProblems, verifiedStages } from "../lib/product.js";
import { withoutAgentMarkers } from "./tty-env.js";

const statMode = (p) => statSync(p).mode & 0o777;
const tmp = () => mkdtempSync(join(tmpdir(), "studio-withdraw-"));
const T0 = new Date("2026-03-01T10:00:00Z");
const TTY = { method: "tty", pid: 4242, ppid: 1, uid: 501, tty: "ttys001", at: T0.toISOString() };
const CODE = "AAAAAA"; // what the challenge is with pick: () => 0

function fakeTerminal(line) {
  const written = [];
  let opened = 0;
  return { written, opened: () => opened, open: () => { opened += 1; return { write: (t) => written.push(t), readLine: () => line, close: () => {} }; } };
}

// cli: the director CLI in-process, with no agent markers (tests run inside agent sessions).
function cli(dir, { env = {}, terminal = null, ...opts } = {}) {
  const out = [];
  const err = [];
  const run = (...argv) =>
    main(argv, {
      env: { ...withoutAgentMarkers({}), STUDIO_STATE_DIR: dir, STUDIO_CHANNEL: "none", USER: "director", ...env },
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      openTerminal: terminal ? terminal.open : () => null,
      pick: () => 0,
      ttyName: () => "ttys009",
      sleep: () => {},
      pollSeconds: 0.01,
      ...opts,
    });
  return { run, out: () => out.join(""), err: () => err.join(""), reset: () => { out.length = 0; err.length = 0; } };
}

const director = (dir, extra = {}) => cli(dir, { terminal: fakeTerminal(CODE), ...extra });

function setup(questions = [{ action: "question", summary: "Pick a time", options: ["08:00", "09:00"] }]) {
  const dir = tmp();
  for (const q of questions) ask(dir, { project: "reminders", ...q }, T0);
  return dir;
}

test("agent or CI markers: refused before anything is read or opened, nothing written", async () => {
  const dir = setup();
  for (const marker of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "AI_AGENT", "STUDIO_AGENT", "CI", "GITHUB_ACTIONS"]) {
    const t = fakeTerminal(CODE);
    const c = cli(dir, { env: { [marker]: "" }, terminal: t });
    assert.equal(await c.run("questions", "withdraw", "Q-1"), 2, marker);
    assert.match(c.err(), new RegExp(`agent or CI session \\(${marker} set\\)`));
    assert.equal(t.opened(), 0, `${marker}: the terminal is never opened`);
    // Refused even for a ref that does not exist, so an agent learns nothing from it.
    assert.equal(await c.run("questions", "withdraw", "Q-99"), 2);
  }
  assert.equal(existsSync(paths(dir).withdrawals), false);
  assert.equal(findQuestion(dir, "Q-1").status, "open");
});

test("no terminal and a wrong code are refused, for chat-tier questions too; nothing is written", async () => {
  const dir = setup();
  const none = cli(dir);
  assert.equal(await none.run("questions", "withdraw", "Q-1"), 2);
  assert.match(none.err(), /no terminal to confirm on/);
  assert.match(none.err(), /Only the Director withdraws questions/);
  const t = fakeTerminal("Q-1");
  const wrong = cli(dir, { terminal: t });
  assert.equal(await wrong.run("questions", "withdraw", "Q-1"), 2);
  assert.match(wrong.err(), /not confirmed/);
  assert.match(t.written.join(""), /^Withdraw Q-1 \(chat-tier question, project reminders\): Pick a time\n/);
  assert.match(t.written.join(""), /Type AAAAAA to confirm/);
  assert.match(t.written.join(""), /Not confirmed/);
  assert.equal(existsSync(paths(dir).withdrawals), false);
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  // The store itself refuses a withdrawal without the terminal record.
  for (const confirm of [undefined, {}, { ...TTY, method: "telegram" }, { ...TTY, pid: "1" }]) {
    assert.throws(() => withdraw(dir, { ref: "Q-1", confirm }, T0), /interactive confirmation/);
  }
});

test("production path: without a controlling terminal it is refused and stdin is never read", async () => {
  const dir = setup();
  const child = spawn(process.execPath, [resolve("lib/director-cli.js"), "questions", "withdraw", "Q-1"], {
    env: { ...withoutAgentMarkers(process.env), STUDIO_STATE_DIR: dir, STUDIO_CHANNEL: "none" }, detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.stdin.end("AAAAAA\n");
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 2, out);
  assert.match(out, /no terminal to confirm on/);
  assert.doesNotMatch(out, /Type [A-Z2-9]{6}/);
  assert.equal(findQuestion(dir, "Q-1").status, "open");
});

test("the Director withdraws: one audit line with provenance; the status follows from it; lists and snapshot", async () => {
  const dir = setup([{ action: "question", summary: "Pick a time" }, { action: "feedback", summary: "Still open" }]);
  ensureDir(paths(dir).concierge);
  const c = director(dir, { now: () => T0 });
  assert.equal(await c.run("questions", "withdraw", "Q-1", "--reason", "throwaway product"), 0);
  assert.equal(c.out(), "Q-1 withdrawn\n");
  const lines = readLines(paths(dir).withdrawals);
  assert.equal(lines.length, 2);
  // The withdrawal first, then the notice step's record (the channel is off here).
  assert.deepEqual(lines[1], { ref: "Q-1", ts: T0.toISOString(), notice: "off" });
  assert.deepEqual(Object.keys(lines[0]), ["ref", "ts", "by", "reason", "confirm"]);
  assert.equal(lines[0].ref, "Q-1");
  assert.equal(lines[0].ts, T0.toISOString());
  assert.equal(lines[0].by, "cli:director");
  assert.equal(lines[0].reason, "throwaway product");
  assert.equal(lines[0].confirm.method, "tty");
  assert.equal(lines[0].confirm.pid, process.pid);
  assert.equal(lines[0].confirm.tty, "ttys009");
  // Nothing else changed: the question line is still there, untouched; no answer was written.
  assert.equal(readLines(paths(dir).questions).length, 2);
  assert.equal(readLines(paths(dir).questions)[0].status, "open");
  assert.equal(existsSync(paths(dir).answers), false);
  assert.equal(statMode(paths(dir).withdrawals), 0o600);
  const q = findQuestion(dir, "Q-1");
  assert.equal(q.status, "withdrawn");
  assert.equal(q.answer, null);
  assert.deepEqual(q.withdrawn, { ts: T0.toISOString(), by: "cli:director", reason: "throwaway product", noticeDone: true });
  c.reset();
  await c.run("questions", "--open", "--json");
  assert.deepEqual(JSON.parse(c.out()).map((x) => x.ref), ["Q-2"]);
  c.reset();
  await c.run("questions");
  assert.match(c.out(), /^Q-1\twithdrawn\treminders\tquestion\tchat\t/m);
  assert.match(c.out(), /^Q-2\topen\t/m);
  const snap = JSON.parse(readFileSync(paths(dir).snapshot, "utf8"));
  assert.deepEqual(snap.open.map((x) => x.ref), ["Q-2"], "the concierge no longer sees it");
});

test("audit line first: when the line cannot be written, the question stays open; unconfirmed lines never count", async () => {
  const dir = setup();
  writeFileSync(paths(dir).withdrawals, "", { mode: 0o400 }); // readable but not writable: the append fails
  const c = director(dir);
  assert.equal(await c.run("questions", "withdraw", "Q-1"), 1);
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  // A line written by hand without the terminal record (or with a broken one) is ignored.
  const d2 = setup();
  const p = paths(d2);
  appendLine(p.withdrawals, { ref: "Q-1", ts: T0.toISOString(), by: "agent" });
  appendLine(p.withdrawals, { ref: "Q-1", ts: T0.toISOString(), by: "agent", confirm: { method: "tty" } });
  appendLine(p.withdrawals, { ref: "Q-1", by: "agent", confirm: TTY });
  assert.equal(findQuestion(d2, "Q-1").status, "open");
});

test("an answered question cannot be withdrawn; an answer always wins over a later withdrawal line", async () => {
  const dir = setup();
  record(dir, { ref: "Q-1", answer: "08:00", source: "cli" }, T0);
  const t = fakeTerminal(CODE);
  const c = cli(dir, { terminal: t });
  assert.equal(await c.run("questions", "withdraw", "Q-1"), 2);
  assert.match(c.err(), /Q-1 is already answered, so it is settled and cannot be withdrawn/);
  assert.equal(t.opened(), 0, "no code is asked for a refusal");
  assert.throws(() => withdraw(dir, { ref: "Q-1", confirm: TTY }, T0), /already answered/);
  assert.equal(existsSync(paths(dir).withdrawals), false);
  // Even a confirmed-looking line forged after the answer cannot erase it.
  appendLine(paths(dir).withdrawals, { ref: "Q-1", ts: T0.toISOString(), by: "x", confirm: TTY });
  const q = findQuestion(dir, "Q-1");
  assert.equal(q.status, "answered");
  assert.equal(q.answer.answer, "08:00");
  assert.ok(!("withdrawn" in q));
});

test("withdrawing twice is a no-op with a clear message; unknown refs and usage errors", async () => {
  const dir = setup();
  const c = director(dir);
  assert.equal(await c.run("questions", "withdraw", "Q-1"), 0);
  c.reset();
  assert.equal(await c.run("questions", "withdraw", "Q-1", "--reason", "again"), 0);
  assert.equal(c.out(), "Q-1 was already withdrawn; nothing changed\n");
  assert.equal(readLines(paths(dir).withdrawals).length, 2);
  assert.equal(withdraw(dir, { ref: "Q-1", confirm: TTY }, T0).already, true, "the store re-checks under the lock");
  assert.equal(readLines(paths(dir).withdrawals).length, 2);
  assert.equal(await c.run("questions", "withdraw", "Q-7"), 4);
  assert.equal(await c.run("questions", "withdraw"), 2);
  assert.equal(await c.run("questions", "withdraw", "Q-1", "Q-2"), 2);
  assert.equal(await c.run("questions", "withdraw", "nope"), 2);
  assert.equal(await c.run("questions", "withdraw", "Q-1", "--colour", "x"), 2);
  assert.throws(() => withdraw(dir, { ref: "Q-7", confirm: TTY }, T0), (e) => e instanceof DirectorError && e.code === 4);
});

test("answer get: a withdrawal while waiting stops the wait at once with exit 8 and never prints an answer", async () => {
  const dir = setup();
  let polls = 0;
  const c = cli(dir, {
    sleep: () => {
      polls += 1;
      if (polls === 2) withdraw(dir, { ref: "Q-1", reason: "no longer needed", confirm: TTY }, T0);
    },
  });
  assert.equal(await c.run("answer", "get", "Q-1", "--wait", "600"), WITHDRAWN);
  assert.equal(WITHDRAWN, 8);
  assert.equal(polls, 2, "it stopped at the first look after the withdrawal");
  assert.equal(c.out(), "");
  assert.equal(c.err(), "Q-1 was withdrawn by the Director: no longer needed\n");
  c.reset();
  assert.equal(await c.run("answer", "get", "Q-1"), 8);
  // Without a reason, just the fact.
  const d2 = setup();
  withdraw(d2, { ref: "Q-1", confirm: TTY }, T0);
  const c2 = cli(d2);
  assert.equal(await c2.run("answer", "get", "Q-1", "--wait", "5"), 8);
  assert.equal(c2.err(), "Q-1 was withdrawn by the Director\n");
});

test("answer set and record() refuse a withdrawn question, before any code is asked", async () => {
  const dir = setup([{ action: "question", summary: "Pick a time", options: ["08:00", "09:00"] }, { action: "deploy", summary: "Ship v2", options: ["approve", "changes"] }]);
  withdraw(dir, { ref: "Q-1", confirm: TTY }, T0);
  withdraw(dir, { ref: "Q-2", confirm: TTY }, T0);
  for (const ref of ["Q-1", "Q-2"]) {
    const t = fakeTerminal(CODE);
    const c = cli(dir, { terminal: t });
    assert.equal(await c.run("answer", "set", ref, ref === "Q-1" ? "08:00" : "approve", "--source", "cli"), 8);
    assert.match(c.err(), new RegExp(`${ref} was withdrawn by the Director and can no longer be answered`));
    assert.equal(t.opened(), 0);
  }
  assert.throws(() => record(dir, { ref: "Q-1", answer: "08:00", source: "cli" }, T0), (e) => e instanceof DirectorError && e.code === 8);
  assert.throws(() => record(dir, { ref: "Q-2", answer: "approve", source: "cli", confirm: TTY }, T0), /withdrawn/);
  assert.equal(existsSync(paths(dir).answers), false, "no answer line is written");
});

test("a Telegram reply to a withdrawn question is refused with a short receipt", async () => {
  const dir = setup();
  ensureDir(paths(dir).replies);
  withdraw(dir, { ref: "Q-1", confirm: TTY }, T0);
  const f = join(paths(dir).replies, "Q-1-abc123.json");
  writeFileSync(f, JSON.stringify({ ref: "Q-1", answer: "08:00" }));
  const old = new Date(Date.now() - 60_000);
  utimesSync(f, old, old);
  const c = cli(dir, { env: { STUDIO_CHANNEL: "telegram" } });
  assert.equal(await c.run("ingest"), 0);
  assert.match(c.out(), /dropped 1/);
  assert.equal(existsSync(paths(dir).answers), false);
  const receipt = readLines(paths(dir).outbox).find((e) => e.kind === "receipt");
  assert.equal(receipt.text, "[reminders] Q-1 not accepted: Q-1 was withdrawn by the Director and can no longer be answered");
  assert.equal(findQuestion(dir, "Q-1").status, "withdrawn");
});

test("a withdrawn approval ref is never an approval: product status and the stage list report it", () => {
  const dir = setup([{ action: "question", kind: "approval", summary: "Approve the spec", options: ["approve", "changes"] }]);
  withdraw(dir, { ref: "Q-1", confirm: TTY }, T0);
  const stages = [{ stage: "Brief", state: "done", approval: "" }, { stage: "Spec and prototype", state: "done", approval: "Q-1" }, { stage: "Architecture", state: "not started", approval: "" }];
  const problems = approvalProblems(stages, "reminders", dir);
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /^approval ref Q-1 was withdrawn by the Director, so it is not an approval/);
  const v = verifiedStages({ stages, current: "Architecture" }, "reminders", dir);
  assert.equal(v.current, "Spec and prototype");
  assert.equal(v.unverified, 1);
});

test("hostile reason text: control, line-break, direction and invisible characters are removed; long or secret refused", async () => {
  assert.equal(cleanReason("  done\u001b[2K\r\nfake line\u202egnp.exe\u200b  \u2028x "), "done [2K fake linegnp.exe x");
  assert.equal(cleanReason("\u200b\u202e \n"), undefined);
  assert.equal(cleanReason(undefined), undefined);
  assert.throws(() => cleanReason(5), /reason must be text/);
  assert.throws(() => cleanReason("x".repeat(LIMITS.reason + 1)), /reason is too long/);
  assert.throws(() => cleanReason(`token ghp_${"a1B2".repeat(8)}`), /looks like it contains a secret/);
  const dir = setup();
  const t = fakeTerminal(CODE);
  const c = cli(dir, { terminal: t });
  assert.equal(await c.run("questions", "withdraw", "Q-1", "--reason", "x".repeat(LIMITS.reason + 1)), 2);
  assert.equal(t.opened(), 0, "an invalid reason is refused before the code is asked");
  assert.equal(await c.run("questions", "withdraw", "Q-1", "--reason", "ok\u001b]0;pwned\u0007\nSecond line\u202e"), 0);
  const typed = t.written.join("");
  assert.doesNotMatch(typed, /[\u0000-\u0008\u000b-\u001f\u007f\u202e]/u);
  assert.match(typed, /\nReason: ok ]0;pwned Second line\n/);
  const stored = readLines(paths(dir).withdrawals)[0].reason;
  assert.equal(stored, "ok ]0;pwned Second line");
  // A reason tampered into the log is cleaned again when it is read and printed.
  const d2 = setup();
  appendLine(paths(d2).withdrawals, { ref: "Q-1", ts: T0.toISOString(), by: "cli:x\u001b[2K", reason: "bad\u001b[2K\nline", confirm: TTY });
  const c2 = cli(d2);
  assert.equal(await c2.run("answer", "get", "Q-1"), 8);
  assert.doesNotMatch(c2.err(), /\u001b/);
  assert.equal(c2.err().split("\n").length, 2, "one line");
});

test("Telegram notice: one short notice when the ping went out; an unsent ping is taken off the queue instead", async () => {
  // The ping was sent (not in the outbox): one notice is queued, once.
  const dir = setup();
  const c = director(dir, { env: { STUDIO_CHANNEL: "telegram" } });
  assert.equal(await c.run("questions", "withdraw", "Q-1"), 0);
  let outbox = readLines(paths(dir).outbox);
  assert.equal(outbox.length, 1);
  assert.deepEqual([outbox[0].kind, outbox[0].project, outbox[0].text], ["info", "reminders", "[reminders] Q-1 withdrawn"]);
  assert.equal(await c.run("questions", "withdraw", "Q-1"), 0);
  assert.equal(queueWithdrawNotice(dir, findQuestion(dir, "Q-1"), T0), "done");
  assert.equal(readLines(paths(dir).outbox).length, 1);
  assert.deepEqual(readLines(paths(dir).withdrawals).filter((w) => w.notice).map((w) => w.notice), ["queued"]);
  // The ping is still queued (quiet hours, no token): it is removed and nothing else is queued.
  const d2 = setup();
  const q = findQuestion(d2, "Q-1");
  appendLine(paths(d2).outbox, { ts: T0.toISOString(), kind: "question", project: "reminders", h: sha(composeQuestion(q)), text: composeQuestion(q), attempts: 0 });
  appendLine(paths(d2).outbox, { ts: T0.toISOString(), kind: "info", project: "reminders", h: "other", text: "other", attempts: 0 });
  assert.equal(await director(d2, { env: { STUDIO_CHANNEL: "telegram" } }).run("questions", "withdraw", "Q-1"), 0);
  outbox = readLines(paths(d2).outbox);
  assert.deepEqual(outbox.map((e) => e.h), ["other"]);
  // Channel off: nothing is queued.
  const d3 = setup();
  assert.equal(await director(d3).run("questions", "withdraw", "Q-1"), 0);
  assert.equal(existsSync(paths(d3).outbox), false);
  // A ping that was tried before (it may have reached Telegram) gets the notice; its pending retry is
  // dropped so it is not sent again after the notice.
  const d5 = setup();
  const q5 = findQuestion(d5, "Q-1");
  appendLine(paths(d5).outbox, { ts: T0.toISOString(), kind: "question", project: "reminders", h: sha(composeQuestion(q5)), text: composeQuestion(q5), attempts: 1, nextAt: T0.toISOString() });
  assert.equal(queueWithdrawNotice(d5, q5, T0), "queued");
  assert.deepEqual(readLines(paths(d5).outbox).map((e) => e.text), ["[reminders] Q-1 withdrawn"]);
  // The notice was queued but its record was lost (a crash in between): it is not queued twice.
  writeFileSync(paths(d5).withdrawals, "");
  assert.equal(queueWithdrawNotice(d5, q5, T0), "duplicate");
  assert.equal(readLines(paths(d5).outbox).length, 1);
});

test("a send that crashed after Telegram took it: the entry is marked tried, so a withdrawal queues the notice", async () => {
  const env = { STUDIO_CHANNEL: "telegram", STUDIO_DIRECTOR_TELEGRAM_ID: "12345", TELEGRAM_BOT_TOKEN: TEST_TOKEN };
  const dir = setup();
  const q = findQuestion(dir, "Q-1");
  const ping = sha(composeQuestion(q));
  appendLine(paths(dir).outbox, { ts: T0.toISOString(), kind: "question", project: "reminders", h: ping, text: composeQuestion(q), attempts: 0 });
  // The process dies during the request, after reserveSend: what is on disk at that moment is what is left.
  let atCrash = null;
  await flush({ stateDir: dir, env, now: T0, fetchImpl: async () => {
    atCrash = readFileSync(paths(dir).outbox, "utf8");
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  } });
  writeFileSync(paths(dir).outbox, atCrash);
  const entry = readLines(paths(dir).outbox).find((e) => e.h === ping);
  assert.equal(entry.tried, true, "marked under the same lock as the reservation, before the request");
  assert.equal(entry.attempts, 0);
  // Later than the reservation window: the reservation is gone, but tried still says it may have gone out.
  const later = new Date(T0.getTime() + 10 * 60_000);
  writeFileSync(paths(dir).sent, `${JSON.stringify({ entries: [], rate: [] })}\n`);
  assert.equal(queueWithdrawNotice(dir, q, later), "queued");
  assert.deepEqual(readLines(paths(dir).outbox).map((e) => e.text), ["[reminders] Q-1 withdrawn"]);
});

test("notify-question: a question withdrawn or answered before its ping is queued or sent is never pinged", async () => {
  const env = { STUDIO_CHANNEL: "telegram", STUDIO_DIRECTOR_TELEGRAM_ID: "12345", TELEGRAM_BOT_TOKEN: TEST_TOKEN };
  const dir = setup([{ action: "question", summary: "First" }, { action: "question", summary: "Second" }, { action: "question", summary: "Third" }]);
  withdraw(dir, { ref: "Q-1", confirm: TTY }, T0);
  record(dir, { ref: "Q-2", answer: "ok", source: "cli" }, T0);
  const sent = [];
  const fetchImpl = async (_u, init) => { sent.push(JSON.parse(init.body).text); return new Response(JSON.stringify({ ok: true }), { status: 200 }); };
  for (const [ref, why] of [["Q-1", "Q-1 was withdrawn by the Director"], ["Q-2", "Q-2 was already answered"]]) {
    const c = cli(dir, { env, fetchImpl });
    assert.equal(await c.run("notify-question", ref), 0, ref);
    assert.equal(c.out(), `not sent: ${why}\n`);
  }
  assert.deepEqual(sent, []);
  assert.equal(existsSync(paths(dir).outbox), false, "nothing queued either");
  // The check runs while the state lock is held (the same lock that queues or reserves the message).
  const d2 = setup();
  let locked = null;
  const r = await notify({ stateDir: d2, kind: "question", project: "reminders", text: "x", env, now: T0, fetchImpl, stale: () => { locked = existsSync(paths(d2).lock); return "Q-1 was withdrawn by the Director"; } });
  assert.equal(locked, true);
  assert.deepEqual(r, { code: 0, message: "not sent: Q-1 was withdrawn by the Director" });
  assert.equal(existsSync(paths(d2).outbox), false);
  // Without the token (first phase), a stale ping is not queued either.
  const c2 = cli(dir, { env: { STUDIO_CHANNEL: "telegram", STUDIO_DIRECTOR_TELEGRAM_ID: "12345" } });
  assert.equal(await c2.run("notify-question", "Q-1"), 0);
  assert.equal(existsSync(paths(dir).outbox), false);
  // An open question is still pinged.
  const c3 = cli(dir, { env, fetchImpl });
  assert.equal(await c3.run("notify-question", "Q-3"), 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Q-3/);
});

test("notice step failed: the withdrawal stands; a confirmed repeat finishes only the notice; agents are still refused", async () => {
  const dir = setup();
  mkdirSync(paths(dir).outbox); // the outbox cannot be read or written
  const c = director(dir, { env: { STUDIO_CHANNEL: "telegram" } });
  assert.equal(await c.run("questions", "withdraw", "Q-1"), 0);
  assert.match(c.err(), /its Telegram notice step failed .*Run studio questions withdraw Q-1 again to finish it/);
  let q = findQuestion(dir, "Q-1");
  assert.equal(q.status, "withdrawn");
  assert.equal(q.withdrawn.noticeDone, false);
  // Still failing: the repeat says so and exits 1.
  const again = director(dir, { env: { STUDIO_CHANNEL: "telegram" } });
  assert.equal(await again.run("questions", "withdraw", "Q-1"), 1);
  rmSync(paths(dir).outbox, { recursive: true });
  // An agent cannot finish it, and a wrong code changes nothing.
  const agent = cli(dir, { env: { STUDIO_CHANNEL: "telegram", CLAUDECODE: "1" }, terminal: fakeTerminal(CODE) });
  assert.equal(await agent.run("questions", "withdraw", "Q-1"), 2);
  const t = fakeTerminal("nope");
  assert.equal(await cli(dir, { env: { STUDIO_CHANNEL: "telegram" }, terminal: t }).run("questions", "withdraw", "Q-1"), 2);
  assert.match(t.written.join(""), /Q-1 is already withdrawn, but its Telegram notice step did not finish/);
  assert.equal(existsSync(paths(dir).outbox), false);
  // The Director's confirmed repeat: only the notice step, no second withdrawal line.
  const fix = director(dir, { env: { STUDIO_CHANNEL: "telegram" } });
  assert.equal(await fix.run("questions", "withdraw", "Q-1"), 0);
  assert.equal(fix.out(), "Q-1 was already withdrawn; its Telegram notice step is now done\n");
  assert.deepEqual(readLines(paths(dir).outbox).map((e) => e.text), ["[reminders] Q-1 withdrawn"]);
  const lines = readLines(paths(dir).withdrawals);
  assert.equal(lines.filter((w) => w.confirm).length, 1);
  assert.deepEqual(lines.filter((w) => w.notice).map((w) => w.notice), ["queued"]);
  q = findQuestion(dir, "Q-1");
  assert.equal(q.withdrawn.noticeDone, true);
  // Nothing left: no code is asked, nothing changes.
  const t2 = fakeTerminal(CODE);
  const done = cli(dir, { env: { STUDIO_CHANNEL: "telegram" }, terminal: t2 });
  assert.equal(await done.run("questions", "withdraw", "Q-1"), 0);
  assert.equal(done.out(), "Q-1 was already withdrawn; nothing changed\n");
  assert.equal(t2.opened(), 0);
  // With the channel off, the repeat records the step as skipped.
  const d2 = setup();
  mkdirSync(paths(d2).director, { recursive: true });
  withdraw(d2, { ref: "Q-1", confirm: TTY }, T0);
  const off = director(d2);
  assert.equal(await off.run("questions", "withdraw", "Q-1"), 0);
  assert.equal(findQuestion(d2, "Q-1").withdrawn.noticeDone, true);
  assert.equal(queueWithdrawNotice(d2, findQuestion(d2, "Q-1"), T0, { channel: false }), "done");
});

test("withdraw vs a ping being sent: in flight counts as sent; a ping taken off the queue is never sent", async () => {
  const env = { STUDIO_CHANNEL: "telegram", STUDIO_DIRECTOR_TELEGRAM_ID: "12345", TELEGRAM_BOT_TOKEN: TEST_TOKEN };
  const okResponse = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  // 1. The flush has reserved the ping and is sending it right now: the withdrawal keeps it and queues the notice.
  const dir = setup();
  const q = findQuestion(dir, "Q-1");
  const ping = sha(composeQuestion(q));
  appendLine(paths(dir).outbox, { ts: T0.toISOString(), kind: "question", project: "reminders", h: ping, text: composeQuestion(q), attempts: 0 });
  const seen = [];
  let during = null;
  await flush({ stateDir: dir, env, now: T0, fetchImpl: async (_url, init) => {
    const text = JSON.parse(init.body).text;
    seen.push(text);
    if (text === composeQuestion(q)) during = queueWithdrawNotice(dir, q, T0);
    return okResponse();
  } });
  assert.equal(during, "queued", "in flight counts as sent");
  assert.deepEqual(readLines(paths(dir).outbox).map((e) => e.text), ["[reminders] Q-1 withdrawn"]);
  // 2. The ping is taken off the queue after this flush listed it but before it reserved it: never sent.
  const d2 = setup([{ action: "question", summary: "Pick a time" }]);
  const q2 = findQuestion(d2, "Q-1");
  const earlier = new Date(T0.getTime() - 60_000).toISOString();
  appendLine(paths(d2).outbox, { ts: earlier, kind: "info", project: "reminders", h: "first", text: "first", attempts: 0 });
  appendLine(paths(d2).outbox, { ts: T0.toISOString(), kind: "question", project: "reminders", h: sha(composeQuestion(q2)), text: composeQuestion(q2), attempts: 0 });
  const sent2 = [];
  let removed = null;
  await flush({ stateDir: d2, env, now: T0, fetchImpl: async (_url, init) => {
    const text = JSON.parse(init.body).text;
    sent2.push(text);
    if (text === "first") removed = queueWithdrawNotice(d2, q2, T0);
    return okResponse();
  } });
  assert.equal(removed, "unsent");
  assert.deepEqual(sent2, ["first"], "the withdrawn question's ping never went out");
  assert.deepEqual(readLines(paths(d2).outbox), []);
});

const sha = (t) => createHash("sha256").update(t).digest("hex");

test("concurrent withdraw and answer: whichever is recorded first wins, the other is refused", async () => {
  const N = 8;
  const dir = setup(Array.from({ length: N }, (_, i) => ({ action: "question", summary: `Race ${i + 1}` })));
  const lib = pathToFileURL(resolve("lib/director.js")).href;
  const run = (code) =>
    new Promise((done) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("close", () => done(out.trim()));
    });
  const body = (op) => `import * as d from ${JSON.stringify(lib)};
const dir = ${JSON.stringify(dir)};
const results = [];
for (let i = 1; i <= ${N}; i++) {
  try {
    ${op}
    results.push(r);
  } catch (e) { results.push("refused:" + e.code); }
}
process.stdout.write(JSON.stringify(results));`;
  const [w, a] = await Promise.all([
    run(body(`const x = d.withdraw(dir, { ref: "Q-" + i, confirm: ${JSON.stringify(TTY)} }); const r = x.already ? "noop" : "withdrawn";`)),
    run(body(`const x = d.record(dir, { ref: "Q-" + i, answer: "yes", source: "cli" }); const r = x.reason ? "not-accepted" : "answered";`)),
  ]);
  const ws = JSON.parse(w);
  const as = JSON.parse(a);
  const final = state(dir);
  for (let i = 0; i < N; i++) {
    const q = final[i];
    if (q.status === "withdrawn") {
      assert.equal(ws[i], "withdrawn", q.ref);
      assert.equal(as[i], "refused:8", q.ref);
    } else {
      assert.equal(q.status, "answered", q.ref);
      assert.equal(as[i], "answered", q.ref);
      assert.equal(ws[i], "refused:2", q.ref);
    }
  }
  // Exactly one record per question in total.
  assert.equal(readLines(paths(dir).withdrawals).length + readLines(paths(dir).answers).length, N);
});

test("a withdrawal recorded while the code is being typed: the second one is a no-op, no second line", async () => {
  const dir = setup();
  const racing = { open: () => ({ write: () => {}, readLine: () => { withdraw(dir, { ref: "Q-1", confirm: TTY }, T0); return CODE; }, close: () => {} }) };
  const c = cli(dir, { terminal: racing, env: { STUDIO_CHANNEL: "telegram" } });
  assert.equal(await c.run("questions", "withdraw", "Q-1"), 0);
  assert.equal(c.out(), "Q-1 was already withdrawn; its Telegram notice step is now done\n");
  assert.equal(readLines(paths(dir).withdrawals).filter((w) => w.confirm).length, 1, "one withdrawal");
  assert.deepEqual(readLines(paths(dir).outbox).map((e) => e.text), ["[reminders] Q-1 withdrawn"], "the notice step the racing withdrawal left is finished once");
});

test("questions --history N: every open question and the newest N settled, by when they were settled; bounded input", async () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.director);
  const Q = 600;
  const qs = [];
  const as = [];
  const ws = [];
  for (let i = 1; i <= Q; i++) {
    qs.push(JSON.stringify({ ref: `Q-${i}`, ts: T0.toISOString(), project: "p", kind: "question", action: "question", tier: "chat", summary: `S${i}`, status: "open" }));
    // Q-1..Q-3 stay open; the rest settle, answered or withdrawn, in an order unrelated to their refs.
    if (i <= 3) continue;
    const at = new Date(T0.getTime() + ((i * 7919) % Q) * 1000).toISOString();
    if (i % 2) as.push(JSON.stringify({ ref: `Q-${i}`, ts: at, source: "cli", answer: "ok", by: "cli" }));
    else ws.push(JSON.stringify({ ref: `Q-${i}`, ts: at, by: "cli", confirm: TTY }));
  }
  writeFileSync(p.questions, `${qs.join("\n")}\n`);
  writeFileSync(p.answers, `${as.join("\n")}\n`);
  writeFileSync(p.withdrawals, `${ws.join("\n")}\n`);
  const c = cli(dir);
  assert.equal(await c.run("questions", "--json", "--history", "50"), 0);
  const list = JSON.parse(c.out());
  assert.equal(list.length, 53);
  assert.deepEqual(list.slice(0, 3).map((q) => q.ref), ["Q-1", "Q-2", "Q-3"]);
  const at = (q) => Date.parse(q.answer?.ts ?? q.withdrawn?.ts);
  const settled = list.slice(3);
  for (let i = 1; i < settled.length; i++) assert.ok(at(settled[i - 1]) >= at(settled[i]), "newest settled first");
  const all = state(dir).filter((q) => q.status !== "open").map(at).sort((a, b) => b - a);
  assert.equal(at(settled[0]), all[0]);
  assert.equal(at(settled[49]), all[49]);
  assert.ok(settled.some((q) => q.status === "withdrawn") && settled.some((q) => q.status === "answered"));
  for (const bad of ["0", "201", "x", "-1", "1.5"]) assert.equal(await c.run("questions", "--json", "--history", bad), 2, bad);
  assert.equal(await c.run("questions", "--open", "--history", "5"), 2);
  c.reset();
  assert.equal(await c.run("questions", "--history", "200"), 0);
  assert.equal(c.out().trim().split("\n").length, 203);
});

const CHANNEL = { STUDIO_CHANNEL: "telegram", STUDIO_DIRECTOR_TELEGRAM_ID: "12345" };
const WITH_TOKEN = { ...CHANNEL, TELEGRAM_BOT_TOKEN: TEST_TOKEN };
const reply = (status = 200) => new Response(JSON.stringify({ ok: status === 200 }), { status });
// queuePing: what `studio ask` does without the token: the ping is queued, tagged with its ref.
async function queuePing(dir, ref, now = T0) {
  const q = findQuestion(dir, ref);
  const r = await notify({ stateDir: dir, kind: q.kind, project: q.project, text: composeQuestion(q), ref, env: CHANNEL, now });
  assert.equal(r.code, 10, r.message);
  return q;
}

test("withdraw with the channel off: the question's queued ping is still taken off the queue, and no notice is queued", async () => {
  const dir = setup();
  await queuePing(dir, "Q-1");
  // Even one an earlier attempt tried: with the channel off nothing is sent at all.
  const tried = readLines(paths(dir).outbox).map((e) => ({ ...e, tried: true }));
  writeFileSync(paths(dir).outbox, tried.map((e) => `${JSON.stringify(e)}\n`).join(""));
  assert.equal(await director(dir).run("questions", "withdraw", "Q-1"), 0);
  assert.deepEqual(readLines(paths(dir).outbox), []);
  assert.deepEqual(readLines(paths(dir).withdrawals).filter((w) => w.notice).map((w) => w.notice), ["off"]);
});

test("flush drops the ping of a question withdrawn or answered meanwhile, and never sends it", async () => {
  // Queued while the channel was on; withdrawn without a notice step (the channel was off); flushed later.
  const dir = setup([{ action: "question", summary: "First" }, { action: "question", summary: "Second" }, { action: "question", summary: "Third" }]);
  for (const ref of ["Q-1", "Q-2", "Q-3"]) await queuePing(dir, ref);
  assert.ok(readLines(paths(dir).outbox).every((e) => e.ref), "queued pings carry their ref");
  withdraw(dir, { ref: "Q-1", confirm: TTY }, T0);
  record(dir, { ref: "Q-2", answer: "ok", source: "cli" }, T0);
  const sent = [];
  await flush({ stateDir: dir, env: WITH_TOKEN, now: T0, fetchImpl: async (_u, init) => { sent.push(JSON.parse(init.body).text); return reply(); } });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Q-3/);
  assert.deepEqual(readLines(paths(dir).outbox), [], "stale pings are dropped, not left queued");
  assert.deepEqual(readLines(paths(dir).pings).map((x) => x.ref), ["Q-3"], "a delivered ping is remembered");
});

test("an in-flight ping that fails after the withdrawal is not retried after the notice", async () => {
  const dir = setup();
  const q = await queuePing(dir, "Q-1");
  const sent = [];
  let during = null;
  await flush({ stateDir: dir, env: WITH_TOKEN, now: T0, fetchImpl: async (_u, init) => {
    sent.push(JSON.parse(init.body).text);
    withdraw(dir, { ref: "Q-1", confirm: TTY }, T0);
    during = queueWithdrawNotice(dir, q, T0);
    return reply(500);
  } });
  assert.equal(during, "queued", "in flight: the ping is left to finish and the notice is queued");
  assert.equal(readLines(paths(dir).outbox).find((e) => e.ref === "Q-1").attempts, 1, "the failed send waits for a retry");
  const later = new Date(T0.getTime() + 60 * 60_000);
  const after = [];
  await flush({ stateDir: dir, env: WITH_TOKEN, now: later, fetchImpl: async (_u, init) => { after.push(JSON.parse(init.body).text); return reply(); } });
  assert.deepEqual(after, ["[reminders] Q-1 withdrawn"], "only the notice goes out; the stale ping is dropped");
  assert.deepEqual(readLines(paths(dir).outbox), []);
});

test("a question pinged long ago and queued again gets the notice: pings are remembered beyond the dedup window", async () => {
  const dir = setup();
  const q = await queuePing(dir, "Q-1");
  await flush({ stateDir: dir, env: WITH_TOKEN, now: T0, fetchImpl: async () => reply() });
  assert.deepEqual(readLines(paths(dir).pings).map((x) => [x.ref, x.pinged]), [["Q-1", true]]);
  // An hour later the dedup window has forgotten it, and a re-ping is queued (never tried).
  const later = new Date(T0.getTime() + 60 * 60_000);
  await queuePing(dir, "Q-1", later);
  assert.equal(readLines(paths(dir).outbox)[0].tried, undefined);
  assert.equal(queueWithdrawNotice(dir, q, later), "queued");
  assert.deepEqual(readLines(paths(dir).outbox).map((e) => e.text), ["[reminders] Q-1 withdrawn"], "the re-ping is dropped, the notice queued");
  // The direct send path (token at hand) records the ping too.
  const d2 = setup();
  const q2 = findQuestion(d2, "Q-1");
  const r = await notify({ stateDir: d2, kind: q2.kind, project: q2.project, text: composeQuestion(q2), ref: "Q-1", env: WITH_TOKEN, now: T0, fetchImpl: async () => reply() });
  assert.equal(r.code, 0);
  assert.equal(readLines(paths(d2).pings).length, 1);
});

// studio questions withdraw: only the Director at a terminal retires a question; append-only; a withdrawn
// question is never answered and never an approval. Temp state directories only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DirectorError, LIMITS, WITHDRAWN, appendLine, ask, cleanReason, ensureDir, findQuestion, paths, readLines, record, state, withdraw } from "../lib/director.js";
import { composeQuestion, queueWithdrawNotice } from "../lib/notify.js";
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
  assert.equal(lines.length, 1);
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
  assert.deepEqual(q.withdrawn, { ts: T0.toISOString(), by: "cli:director", reason: "throwaway product" });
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
  assert.equal(readLines(paths(dir).withdrawals).length, 1);
  assert.equal(withdraw(dir, { ref: "Q-1", confirm: TTY }, T0).already, true, "the store re-checks under the lock");
  assert.equal(readLines(paths(dir).withdrawals).length, 1);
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
  assert.equal(queueWithdrawNotice(dir, findQuestion(dir, "Q-1"), T0), "duplicate");
  assert.equal(readLines(paths(dir).outbox).length, 1);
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
  // A notice that cannot be queued never undoes the withdrawal.
  const d4 = setup();
  mkdirSync(paths(d4).outbox);
  const c4 = director(d4, { env: { STUDIO_CHANNEL: "telegram" } });
  assert.equal(await c4.run("questions", "withdraw", "Q-1"), 0);
  assert.match(c4.err(), /the Telegram notice could not be queued/);
  assert.equal(findQuestion(d4, "Q-1").status, "withdrawn");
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
  assert.equal(c.out(), "Q-1 was already withdrawn; nothing changed\n");
  assert.equal(readLines(paths(dir).withdrawals).length, 1);
  assert.equal(existsSync(paths(dir).outbox), false, "no notice for a no-op");
});

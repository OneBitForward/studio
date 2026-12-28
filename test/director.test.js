import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, statSync, symlinkSync, existsSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ask, record, state, ingest, findQuestion, rejectReason, secretKind, cleanText, validLink, validProject, validRef,
  isHighStakes, paths, withLock, readLines, writeSnapshot, DirectorError, LIMITS, ensureDir,
} from "../lib/director.js";
import { main } from "../lib/director-cli.js";

import { FAKE } from "./fake-secrets.js";

const tmp = () => mkdtempSync(join(tmpdir(), "studio-director-"));
const mode = (p) => statSync(p).mode & 0o777;
const T0 = new Date("2026-03-01T10:00:00Z");

function cli(dir, extraEnv = {}, opts = {}) {
  const out = [];
  const err = [];
  const run = (...argv) =>
    main(argv, {
      env: { STUDIO_STATE_DIR: dir, STUDIO_CHANNEL: "none", ...extraEnv },
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      stdinIsTTY: false,
      sleep: () => {},
      pollSeconds: 0.01,
      ...opts,
    });
  return { run, out: () => out.join(""), err: () => err.join(""), reset: () => { out.length = 0; err.length = 0; } };
}

test("question and answer records have the documented shape, files are private", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.concierge);
  const { question } = ask(dir, { project: "reminders", kind: "question", tier: "chat", summary: "Pick a default time", options: ["08:00", "09:00"], link: "https://example.com/pr/1" }, T0);
  assert.deepEqual(Object.keys(question), ["ref", "ts", "project", "kind", "tier", "summary", "options", "link", "status"]);
  assert.equal(question.ref, "Q-1");
  assert.equal(question.status, "open");
  assert.equal(question.ts, T0.toISOString());
  const r = record(dir, { ref: "Q-1", answer: "09:00", source: "cli", by: "cli:test" }, T0);
  assert.deepEqual(Object.keys(r.answer), ["ref", "ts", "source", "answer", "by"]);
  assert.equal(r.reason, null);
  const lines = readFileSync(p.questions, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), question);
  assert.equal(mode(p.director), 0o700);
  assert.equal(mode(p.questions), 0o600);
  assert.equal(mode(p.answers), 0o600);
  assert.equal(mode(p.snapshot), 0o600);
  // Snapshot for the concierge lists only open questions.
  ask(dir, { project: "reminders", summary: "Second question" }, T0);
  const snap = JSON.parse(readFileSync(p.snapshot, "utf8"));
  assert.deepEqual(snap.open.map((q) => q.ref), ["Q-2"]);
  assert.equal(snap.open[0].answerIn, "telegram");
});

test("refs count up, survive torn lines and never repeat", () => {
  const dir = tmp();
  for (let i = 0; i < 3; i++) ask(dir, { project: "p", summary: `q${i}` }, T0);
  const p = paths(dir);
  writeFileSync(p.questions, readFileSync(p.questions, "utf8") + '{"ref":"Q-9","summ', { flag: "w" });
  assert.equal(state(dir).length, 3, "torn line is skipped");
  assert.equal(ask(dir, { project: "p", summary: "after torn line" }, T0).question.ref, "Q-4");
});

test("concurrent writers never interleave lines or reuse a ref", async () => {
  const dir = tmp();
  const lib = resolve("lib/director.js");
  const script = `import { ask, record } from ${JSON.stringify(lib)};
for (let i = 0; i < 15; i++) { const { question } = ask(process.argv[1], { project: "load", summary: "parallel " + process.argv[2] + " " + i }); record(process.argv[1], { ref: question.ref, answer: "x".repeat(900), source: "cli" }); }`;
  const workers = Array.from({ length: 6 }, (_, w) =>
    new Promise((done, fail) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script, dir, String(w)], { stdio: ["ignore", "ignore", "pipe"] });
      let e = "";
      c.stderr.on("data", (d) => (e += d));
      c.on("close", (code) => (code === 0 ? done() : fail(new Error(e))));
    }));
  await Promise.all(workers);
  const p = paths(dir);
  const qLines = readFileSync(p.questions, "utf8").trim().split("\n");
  const aLines = readFileSync(p.answers, "utf8").trim().split("\n");
  assert.equal(qLines.length, 90);
  assert.equal(aLines.length, 90);
  for (const l of [...qLines, ...aLines]) JSON.parse(l); // every line is complete JSON
  const refs = qLines.map((l) => JSON.parse(l).ref);
  assert.equal(new Set(refs).size, 90);
  assert.deepEqual([...refs].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))), Array.from({ length: 90 }, (_, i) => `Q-${i + 1}`));
  assert.ok(!existsSync(p.lock), "lock released");
});

test("a stale lock from a dead process is broken; a live one times out", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.director);
  mkdirSync(p.lock);
  writeFileSync(join(p.lock, "pid"), "999999");
  const old = new Date(Date.now() - 5000);
  utimesSync(p.lock, old, old);
  assert.equal(withLock(p, () => 42), 42);
  mkdirSync(p.lock);
  writeFileSync(join(p.lock, "pid"), String(process.pid));
  assert.throws(() => withLock(p, () => 1, { timeoutMs: 100 }), /locked/);
});

test("tier gate: a Telegram answer never answers a dashboard-tier question", () => {
  const dir = tmp();
  ask(dir, { project: "reminders", kind: "approval", summary: "Ship release 1.2" }, T0); // approval defaults to dashboard
  assert.equal(findQuestion(dir, "Q-1").tier, "dashboard");
  const r = record(dir, { ref: "Q-1", answer: "approve", source: "telegram", by: "director-telegram" }, T0);
  assert.match(r.reason, /cannot be answered from Telegram/);
  const q = findQuestion(dir, "Q-1");
  assert.equal(q.status, "open");
  assert.equal(q.answer, null);
  assert.equal(q.rejected, 1);
  // The same answer from the terminal (the dashboard stand-in) is accepted.
  record(dir, { ref: "Q-1", answer: "approve", source: "cli" }, T0);
  assert.equal(findQuestion(dir, "Q-1").answer.source, "cli");
  // Rules in isolation.
  assert.equal(rejectReason({ tier: "chat" }, { source: "telegram", answer: "ok" }), null);
  assert.match(rejectReason({ tier: "chat" }, { source: "sms", answer: "ok" }), /unknown source/);
  assert.match(rejectReason({ tier: "chat", options: ["a"] }, { source: "cli", answer: "b" }), /not one of the options/);
  assert.match(rejectReason({ tier: "chat" }, { source: "cli", answer: "" }), /invalid/);
});

test("high-stakes topics are moved to the dashboard tier even when chat was asked", () => {
  const dir = tmp();
  for (const s of ["Deploy to production tonight?", "Run the schema migration for users", "Spend 20 USD on a domain", "Make the repo public", "Grant a security exception for lib X", "Change the harness rules for merging"]) {
    const { question, upgraded } = ask(dir, { project: "p", tier: "chat", summary: s }, T0);
    assert.equal(question.tier, "dashboard", s);
    assert.equal(upgraded, true);
  }
  assert.equal(isHighStakes("Pick a colour for the button"), false);
  assert.equal(ask(dir, { project: "p", tier: "chat", summary: "Pick a colour" }, T0).question.tier, "chat");
});

test("first accepted answer wins; options are matched by text or number", () => {
  const dir = tmp();
  ask(dir, { project: "p", summary: "Which?", options: ["Alpha", "Beta"] }, T0);
  assert.equal(record(dir, { ref: "Q-1", answer: "gamma", source: "telegram" }, T0).reason, "answer is not one of the options");
  assert.equal(record(dir, { ref: "Q-1", answer: "beta", source: "telegram" }, T0).answer.answer, "Beta");
  assert.equal(record(dir, { ref: "Q-1", answer: "1", source: "cli" }, T0).reason, "question already answered");
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "Beta");
  assert.throws(() => record(dir, { ref: "Q-7", answer: "x", source: "cli" }), (e) => e.code === 4);
  assert.throws(() => record(dir, { ref: "Q-1", answer: "x", source: "dashboard2" }), /source/);
});

test("input validation: projects, refs, links, kinds, tiers, lengths and control characters", () => {
  const dir = tmp();
  for (const bad of ["", "../etc", "a/b", "UPPER", "-lead", "x".repeat(41), "a b", "a\nb"]) assert.throws(() => validProject(bad), DirectorError, bad);
  assert.equal(validProject("reminders.v2_x-1"), "reminders.v2_x-1");
  for (const bad of ["Q-0", "Q-01", "q-1", "Q-1/../x", "Q-1 ", "Q-1234567890", "1"]) assert.throws(() => validRef(bad), DirectorError, bad);
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "ftp://x", "https://user:pw@example.com/", "not a url", "https://e.com/a b"]) assert.throws(() => validLink(bad), DirectorError, bad);
  assert.equal(validLink("https://github.com/o/r/pull/1"), "https://github.com/o/r/pull/1");
  assert.throws(() => ask(dir, { project: "p", kind: "order", summary: "x" }), /kind/);
  assert.throws(() => ask(dir, { project: "p", tier: "sms", summary: "x" }), /tier/);
  assert.throws(() => ask(dir, { project: "p", summary: "x".repeat(LIMITS.summary + 1) }), /too long/);
  assert.throws(() => ask(dir, { project: "p", summary: "line\nbreak" }), /control characters/);
  assert.throws(() => ask(dir, { project: "p", summary: "bidi \u202e trick" }), /control characters/);
  assert.throws(() => ask(dir, { project: "p", summary: "   " }), /empty/);
  assert.throws(() => ask(dir, { project: "p", summary: "x", options: Array.from({ length: 9 }, (_, i) => `o${i}`) }), /at most/);
  assert.throws(() => ask(dir, { project: "p", summary: "x", options: ["A", "a"] }), /different/);
  assert.throws(() => ask(dir, { project: "p", summary: 5 }), /text/);
  assert.throws(() => paths("relative/dir"), /absolute/);
  assert.equal(readLines(join(dir, "missing.jsonl")).length, 0);
});

test("secret shapes are refused everywhere text enters", () => {
  const dir = tmp();
  for (const [name, value] of Object.entries(FAKE)) {
    assert.ok(secretKind(`here: ${value}`), name);
    assert.throws(() => ask(dir, { project: "p", summary: `see ${value}` }), /looks like it contains a secret/, name);
    assert.throws(() => ask(dir, { project: "p", summary: "ok", options: [value.slice(0, 100)] }), /secret/, name);
  }
  assert.throws(() => validLink(`https://example.com/?t=${FAKE.bot}`), /secret/);
  assert.equal(secretKind("commit 0123456789abcdef0123456789abcdef01234567 is fine"), null);
  assert.equal(secretKind("Pick 08:00 or 09:00"), null);
  assert.throws(() => cleanText(FAKE.pass, { field: "answer", max: 1000 }), /secret/);
});

test("ingest: reply files become telegram answers whatever they claim, bad files are dropped", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.replies);
  ask(dir, { project: "p", summary: "Proceed?", options: ["yes", "no"] }, T0);
  ask(dir, { project: "p", kind: "approval", summary: "Ship it" }, T0);
  writeFileSync(join(p.replies, "Q-1-a.json"), JSON.stringify({ ref: "Q-1", answer: "yes", source: "cli", by: "dashboard" }));
  writeFileSync(join(p.replies, "Q-2-a.json"), JSON.stringify({ ref: "Q-2", answer: "approve", source: "dashboard" }));
  writeFileSync(join(p.replies, "junk.json"), "{not json");
  writeFileSync(join(p.replies, "big.json"), JSON.stringify({ ref: "Q-1", answer: "x".repeat(5000) }));
  writeFileSync(join(p.replies, "traversal.json"), JSON.stringify({ ref: "../../etc/passwd", answer: "x" }));
  writeFileSync(join(p.replies, "secret.json"), JSON.stringify({ ref: "Q-1", answer: FAKE.op }));
  writeFileSync(join(p.director, "target.txt"), "do not read");
  symlinkSync(join(p.director, "target.txt"), join(p.replies, "link.json"));
  mkdirSync(join(p.replies, "sub"));
  const r = ingest(dir, T0);
  assert.deepEqual(r, { accepted: 1, recorded: 2, dropped: 5 });
  assert.deepEqual(readdirSync(p.replies), ["sub"]);
  const answers = readLines(p.answers);
  assert.ok(answers.every((a) => a.source === "telegram" && a.by === "director-telegram"));
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "yes");
  assert.equal(findQuestion(dir, "Q-2").status, "open", "dashboard tier stays open after a Telegram answer");
  assert.equal(readFileSync(join(p.director, "target.txt"), "utf8"), "do not read");
  assert.deepEqual(ingest(tmp()), { accepted: 0, recorded: 0, dropped: 0 });
});

test("writeSnapshot does nothing without a concierge directory", () => {
  const dir = tmp();
  writeSnapshot(dir);
  assert.ok(!existsSync(paths(dir).snapshot));
});

test("ensureDir refuses a symlinked state directory and fixes loose modes", () => {
  const dir = tmp();
  mkdirSync(join(dir, "real"), { mode: 0o755 });
  symlinkSync(join(dir, "real"), join(dir, "director"));
  assert.throws(() => ask(dir, { project: "p", summary: "x" }), /not a directory/);
  const d2 = join(tmp(), "loose");
  mkdirSync(d2, { mode: 0o755 });
  ensureDir(d2);
  assert.equal(mode(d2), 0o700);
});

// ---------- CLI ----------

test("cli: ask prints the ref, answer get waits, exits 3 without an answer and 4 for unknown refs", async () => {
  const dir = tmp();
  const c = cli(dir);
  assert.equal(await c.run("ask", "--project", "reminders", "--kind", "question", "--tier", "chat", "Pick one", "--option", "A", "--option", "B", "--link", "https://example.com/x"), 0);
  assert.equal(c.out(), "Q-1\n");
  c.reset();
  assert.equal(await c.run("answer", "get", "Q-1"), 3);
  assert.match(c.err(), /no accepted answer/);
  assert.equal(await c.run("answer", "get", "Q-9"), 4);
  assert.equal(await c.run("answer", "get", "Q-1", "--wait", "abc"), 2);
  assert.equal(await c.run("answer", "get", "Q-1", "--wait", "999999"), 2);
  // An answer that arrives while waiting is picked up (the reply file is ingested on each poll).
  let polls = 0;
  const w = cli(dir, {}, {
    sleep: () => {
      if (++polls === 2) writeFileSync(join(paths(dir).replies, "Q-1-z.json"), JSON.stringify({ ref: "Q-1", answer: "b" }));
    },
  });
  mkdirSync(paths(dir).replies, { recursive: true });
  assert.equal(await w.run("answer", "get", "Q-1", "--wait", "5"), 0);
  assert.deepEqual(JSON.parse(w.out()), { ...JSON.parse(w.out()), ref: "Q-1", source: "telegram", answer: "B" });
});

test("cli: answer get ignores a telegram answer to a dashboard-tier question", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("ask", "--project", "p", "--kind", "approval", "--tier", "dashboard", "Ship v2");
  record(dir, { ref: "Q-1", answer: "yes", source: "telegram" }, T0);
  c.reset();
  assert.equal(await c.run("answer", "get", "Q-1"), 3);
  assert.match(c.err(), /1 not accepted/);
  assert.equal(c.out(), "");
});

test("cli: answer set takes only --source cli; dashboard tier needs a typed confirmation on a TTY", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("ask", "--project", "p", "Proceed?");
  await c.run("ask", "--project", "p", "--kind", "approval", "Ship v2");
  for (const src of ["telegram", "dashboard"]) assert.equal(await c.run("answer", "set", "Q-1", "yes", "--source", src), 2);
  assert.equal(await c.run("answer", "set", "Q-1", "yes"), 2);
  assert.equal(await c.run("answer", "set", "Q-3", "yes", "--source", "cli"), 4);
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-1", "yes", "--source", "cli"), 0);
  assert.equal(JSON.parse(c.out()).source, "cli");
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-1", "again", "--source", "cli"), 1);
  assert.match(c.err(), /already answered/);
  // No TTY (an agent): refused.
  assert.equal(await c.run("answer", "set", "Q-2", "approve", "--source", "cli"), 2);
  assert.match(c.err(), /dashboard-tier/);
  assert.equal(findQuestion(dir, "Q-2").status, "open");
});

test("cli: questions lists text and JSON, --open filters", async () => {
  const dir = tmp();
  let clock = Date.now();
  const c = cli(dir, {}, { now: () => new Date(clock) });
  await c.run("ask", "--project", "p", "First");
  await c.run("ask", "--project", "p", "Second");
  clock += 120_000;
  record(dir, { ref: "Q-1", answer: "ok", source: "cli" });
  c.reset();
  await c.run("questions");
  assert.match(c.out(), /^Q-1\tanswered\tp\tquestion\tchat\t\d+m\tFirst$/m);
  c.reset();
  await c.run("questions", "--open", "--json");
  const list = JSON.parse(c.out());
  assert.deepEqual(list.map((q) => q.ref), ["Q-2"]);
  assert.ok(list[0].ageSeconds >= 119);
  assert.ok(!("rejected" in list[0]));
  assert.equal(await c.run("questions", "extra"), 2);
});

test("cli: usage errors, unknown commands and options, init and ingest", async () => {
  const dir = tmp();
  const c = cli(dir);
  assert.equal(await c.run("bogus"), 2);
  assert.equal(await c.run("ask", "no project"), 2);
  assert.equal(await c.run("ask", "--project", "p", "--colour", "x", "s"), 2);
  assert.equal(await c.run("ask", "--project", "p", "--project", "q", "s"), 2);
  assert.equal(await c.run("ask", "--project"), 2);
  assert.equal(await c.run("answer"), 2);
  assert.equal(await c.run("answer", "get"), 2);
  assert.equal(await c.run("notify-question"), 2);
  assert.equal(await c.run("flush", "x"), 2);
  assert.equal(await cli("relative").run("questions"), 1);
  assert.equal(await c.run("init"), 0);
  assert.equal(mode(paths(dir).replies), 0o700);
  assert.ok(existsSync(paths(dir).snapshot));
  await c.run("ask", "--project", "p", "Q");
  writeFileSync(join(paths(dir).replies, "a.json"), JSON.stringify({ ref: "Q-1", answer: "fine" }));
  c.reset();
  assert.equal(await c.run("ingest"), 0);
  assert.match(c.out(), /ingested 1 \(1 accepted\), dropped 0/);
  assert.equal(await c.run("ask", "--project", "p", "--", "-- dashes are text"), 0);
  // A non-DirectorError failure is reported without details.
  writeFileSync(join(dir, "file"), "");
  const broken = cli(join(dir, "file"));
  assert.equal(await broken.run("ask", "--project", "p", "x"), 1);
  assert.match(broken.err(), /^error: /);
});

test("cli: high-stakes upgrade is noted on stderr", async () => {
  const c = cli(tmp());
  assert.equal(await c.run("ask", "--project", "p", "--tier", "chat", "Deploy to production now"), 0);
  assert.match(c.err(), /only be approved in the dashboard/);
});

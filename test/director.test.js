import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, statSync, symlinkSync, existsSync, readdirSync, utimesSync, lutimesSync, writeSync as writeSyncReal, renameSync as renameSyncReal } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ask as rawAsk, record, state, ingest, findQuestion, rejectReason, secretKind, cleanText, validLink, validProject, validRef,
  isHighStakes, resolveTier, skeleton, mixedScriptWord, paths, withLock, readLines, writeSnapshot, DirectorError, LIMITS, ensureDir,
  ACTIONS, CHAT_ACTIONS, DASHBOARD_ACTIONS, appendLine, effectiveTier, REPLY_SETTLE_MS, cleanNote, directorOptions, changesOption, isDirectorChanges, DIRECTOR_CHANGES,
} from "../lib/director.js";
import { flush, outboxStatus, queueReceipt } from "../lib/notify.js";
import { main } from "../lib/director-cli.js";
import { FAKE } from "./fake-secrets.js";

const tmp = () => mkdtempSync(join(tmpdir(), "studio-director-"));
const mode = (p) => statSync(p).mode & 0o777;
const T0 = new Date("2026-03-01T10:00:00Z");
// Reply files are ingested only once settled (REPLY_SETTLE_MS old), so test replies are back-dated.
const SETTLED = new Date(T0.getTime() - 60_000);
function writeReply(path, body) {
  writeFileSync(path, body);
  utimesSync(path, SETTLED, SETTLED);
}
const ask = (dir, input, now) => rawAsk(dir, { action: "question", ...input }, now);
// A record written before 2026-12-29 by the typed-code confirmation: it keeps counting.
const TTY = { method: "tty", pid: 4242, ppid: 1, uid: 501, tty: "ttys001", at: T0.toISOString() };
const CLI = { method: "cli", at: T0.toISOString(), pid: 4242, uid: 501 };
const CONSOLE = { method: "console", at: T0.toISOString() };

function cli(dir, extraEnv = {}, opts = {}) {
  const out = [];
  const err = [];
  const run = (...argv) =>
    main(argv, {
      env: { STUDIO_STATE_DIR: dir, STUDIO_CHANNEL: "none", ...extraEnv },
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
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
  assert.deepEqual(Object.keys(question), ["ref", "ts", "project", "kind", "action", "tier", "summary", "options", "link", "status"]);
  assert.equal(question.ref, "Q-1");
  assert.equal(question.action, "question");
  assert.equal(question.status, "open");
  const r = record(dir, { ref: "Q-1", answer: "09:00", source: "cli", by: "cli:test" }, T0);
  assert.deepEqual(Object.keys(r.answer), ["v", "ref", "ts", "source", "answer", "by"]);
  assert.equal(r.answer.v, 2, "the answer line's version (ANSWER_VERSION)");
  assert.equal(r.reason, null);
  const lines = readFileSync(p.questions, "utf8").trim().split("\n");
  assert.deepEqual(JSON.parse(lines[0]), question);
  for (const f of [p.director, p.refs]) assert.equal(mode(f), 0o700);
  for (const f of [p.questions, p.answers, p.snapshot, join(p.refs, "Q-1")]) assert.equal(mode(f), 0o600);
  ask(dir, { project: "reminders", summary: "Second question" }, T0);
  const snap = JSON.parse(readFileSync(p.snapshot, "utf8"));
  assert.deepEqual(snap.open.map((q) => q.ref), ["Q-2"]);
  assert.equal(snap.open[0].answerIn, "telegram");
});

test("refs count up, survive torn lines and never repeat, even if refs/ is ahead of the log", () => {
  const dir = tmp();
  for (let i = 0; i < 3; i++) ask(dir, { project: "p", summary: `q${i}` }, T0);
  const p = paths(dir);
  writeFileSync(p.questions, readFileSync(p.questions, "utf8") + '{"ref":"Q-9","summ', { flag: "w" });
  assert.equal(state(dir).length, 3, "torn line is skipped");
  assert.equal(ask(dir, { project: "p", summary: "after torn line" }, T0).question.ref, "Q-4");
  // A ref claimed by a writer that died before appending is never handed out again.
  writeFileSync(join(p.refs, "Q-5"), "");
  assert.equal(ask(dir, { project: "p", summary: "skips the claimed ref" }, T0).question.ref, "Q-6");
});

test("a request key names one question: parallel asks with it create it once; asks without one are unchanged", async () => {
  const dir = tmp();
  const lib = resolve("lib/director.js");
  const key = "studio-pr:load:1:abcdef0123456789";
  const script = `import { ask } from ${JSON.stringify(lib)};
const { question, existing } = ask(process.argv[1], { project: "load", action: "question", summary: "same question", requestKey: process.argv[2] });
process.stdout.write(question.ref + (existing ? " existing" : " new"));`;
  const run = () =>
    new Promise((done, fail) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script, dir, key], { stdio: ["ignore", "pipe", "pipe"] });
      let o = "";
      let e = "";
      c.stdout.on("data", (d) => (o += d));
      c.stderr.on("data", (d) => (e += d));
      c.on("close", (code) => (code === 0 ? done(o) : fail(new Error(e))));
    });
  const outs = await Promise.all(Array.from({ length: 8 }, run));
  assert.equal(new Set(outs.map((o) => o.split(" ")[0])).size, 1, outs.join(", "));
  assert.equal(outs.filter((o) => o.endsWith(" new")).length, 1);
  const lines = readFileSync(paths(dir).questions, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  // Only the very same question comes back; anything that differs under the key is refused and nothing is asked.
  assert.equal(rawAsk(dir, { project: "load", action: "question", summary: "same question", requestKey: key }).existing, true);
  for (const diff of [{ project: "other" }, { action: "deploy" }, { tier: "dashboard" }, { kind: "blocker" }, { summary: "x" }, { options: ["merge", "hold"] }, { link: "https://example.com/x" }]) {
    assert.throws(() => rawAsk(dir, { project: "load", action: "question", summary: "same question", requestKey: key, ...diff }), /a different question was already asked with this request key/, JSON.stringify(diff));
  }
  assert.equal(readFileSync(paths(dir).questions, "utf8").trim().split("\n").length, 1, "nothing asked");
  // Asks without a key are unchanged: each creates a question.
  const a = rawAsk(dir, { project: "load", action: "question", summary: "no key" }).question.ref;
  const b = rawAsk(dir, { project: "load", action: "question", summary: "no key" }).question.ref;
  assert.notEqual(a, b);
  // An agent or CI session cannot pass --request-key to studio ask.
  const c = cli(dir, { CLAUDECODE: "1" });
  assert.equal(await c.run("ask", "--project", "load", "--action", "question", "planted", "--request-key", key), 2);
  assert.match(c.err(), /Asking with --request-key refused: this looks like an agent or CI session/);
  assert.equal(readFileSync(paths(dir).questions, "utf8").trim().split("\n").length, 3);
});

test("concurrent writers never interleave lines or reuse a ref", async () => {
  const dir = tmp();
  const lib = resolve("lib/director.js");
  const script = `import { ask, record } from ${JSON.stringify(lib)};
for (let i = 0; i < 15; i++) { const { question } = ask(process.argv[1], { project: "load", action: "question", summary: "parallel " + process.argv[2] + " " + i }); record(process.argv[1], { ref: question.ref, answer: "x".repeat(900), source: "cli" }); }`;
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
  for (const l of [...qLines, ...aLines]) JSON.parse(l);
  const refs = qLines.map((l) => JSON.parse(l).ref);
  assert.equal(new Set(refs).size, 90);
  assert.equal(readdirSync(p.refs).length, 90);
  assert.ok(!existsSync(p.lock), "lock released");
  assert.deepEqual(readdirSync(p.director).filter((n) => n.startsWith(".lock")), [], "no lock leftovers");
});

test("lock: a stale lock is broken once; a holder never removes a lock that is not its own", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.director);
  mkdirSync(p.lock);
  writeFileSync(join(p.lock, "owner"), "999999 deadbeef");
  const old = new Date(Date.now() - 5000);
  utimesSync(p.lock, old, old);
  assert.equal(withLock(p, () => 42), 42);
  // Inside fn, someone breaks our lock and takes it; our release must leave theirs alone.
  withLock(p, () => {
    writeFileSync(join(p.lock, "owner"), "1 someone-else");
  });
  assert.ok(existsSync(p.lock), "the other holder's lock is kept");
  writeFileSync(join(p.lock, "owner"), `${process.pid} live`);
  assert.throws(() => withLock(p, () => 1, { timeoutMs: 100 }), /locked/);
});

test("tier comes from the declared action: every enum value", () => {
  assert.deepEqual(ACTIONS, ["question", "feedback", "proposal-low-risk", "deploy", "migration", "spend", "publish", "security-exception", "harness-rule"]);
  for (const action of CHAT_ACTIONS) {
    assert.equal(resolveTier({ action, kind: "question", text: "Pick a colour" }).tier, "chat", action);
    assert.equal(resolveTier({ action, kind: "question", tier: "dashboard", text: "x" }).tier, "dashboard", action);
  }
  for (const action of DASHBOARD_ACTIONS) {
    assert.equal(resolveTier({ action, kind: "question", text: "Pick a colour" }).tier, "dashboard", action);
    assert.equal(resolveTier({ action, kind: "question", tier: "dashboard", text: "x" }).tier, "dashboard", action);
    assert.throws(() => resolveTier({ action, kind: "question", tier: "chat", text: "x" }), /always dashboard tier/, action);
  }
  assert.throws(() => resolveTier({ action: "question", kind: "approval", tier: "chat", text: "x" }), /--kind approval is always dashboard/);
  assert.equal(resolveTier({ action: "question", kind: "approval", text: "x" }).tier, "dashboard");
  assert.throws(() => resolveTier({ kind: "question", text: "x" }), /--action is required/);
  assert.throws(() => resolveTier({ action: "ship-it", kind: "question", text: "x" }), /--action is required/);
  const dir = tmp();
  assert.throws(() => rawAsk(dir, { project: "p", summary: "No action" }), /--action/);
  assert.throws(() => rawAsk(dir, { project: "p", action: "deploy", tier: "chat", summary: "Release" }), /always dashboard/);
  assert.equal(rawAsk(dir, { project: "p", action: "spend", summary: "Pick a colour" }).question.tier, "dashboard");
});

test("keyword detector (defence in depth) upgrades chat questions, including evasions", () => {
  const zw = "\u200b";
  for (const s of [
    "Deploy the api to production?", "Ship v2 to prod?", "Can we go live with version 2?", "Release 1.4 to customers?",
    "Roll out the new billing page to all users", "Promote build 812 to production", "Run the schema migration for users",
    "Drop the old users table?", "Spend $20 on a domain", "Costs 15 EUR per month, ok?", "Publish the package",
    "Make the repo public", "Grant a security exception for lib X", "Skip the CI checks for this PR", "Change the harness rules for merging",
    "Edit STUDIO.md approval gates", "go-live tonight?",
    // homoglyph spellings (Cyrillic о, е, р) are mapped back before matching
    "Can we gо live?", "Shiр v2 to prоd?", "Dерlоу to production?",
  ]) {
    assert.equal(isHighStakes(s), true, s);
    assert.equal(resolveTier({ action: "question", kind: "question", text: s }).upgraded, true, s);
  }
  assert.equal(isHighStakes(`De${zw}ploy to prod${zw}uction`), true, "zero-width removed before matching");
  assert.equal(isHighStakes("x https://example.com/deploy-to-production"), true, "link text counts");
  for (const s of ["Pick a colour for the button", "Which font do you prefer?", "Rename the reminders screen?", "Use JSON for the payload?"]) {
    assert.equal(isHighStakes(s), false, s);
  }
  assert.equal(skeleton("Ｄeploy"), "deploy", "NFKC folds fullwidth letters");
  const dir = tmp();
  const viaLink = ask(dir, { project: "p", summary: "Looks ok?", link: "https://example.com/go-live-checklist" });
  assert.equal(viaLink.question.tier, "dashboard");
  assert.equal(ask(dir, { project: "p", tier: "chat", summary: "Pick a colour" }).question.tier, "chat");
});

test("text rules: invisible, direction and mixed-script characters are refused", () => {
  const dir = tmp();
  for (const bad of ["De\u200bploy", "a\u200db", "x\u2066y", "bidi \u202e trick", "soft\u00adhyphen", "tag\u{E0041}", "var\uFE0Fsel", "Shiр it"]) {
    assert.throws(() => ask(dir, { project: "p", summary: bad }), DirectorError, JSON.stringify(bad));
  }
  assert.equal(mixedScriptWord("Shiр"), "Shiр");
  assert.equal(mixedScriptWord("Привет world"), null, "whole words in one script are fine");
  assert.equal(ask(dir, { project: "p", summary: "Привет, pick one" }).question.tier, "chat");
  assert.equal(cleanText("ｆｕｌｌ", { field: "x", max: 10 }), "full", "NFKC applied");
});

test("tier gate: Telegram never answers a dashboard question; only the Director's provenance record does", () => {
  const dir = tmp();
  ask(dir, { project: "reminders", kind: "approval", summary: "Ship release 1.2" }, T0);
  assert.equal(findQuestion(dir, "Q-1").tier, "dashboard");
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "telegram" }, T0).reason, /cannot be answered from Telegram/);
  // A stored source alone is not trusted for dashboard tier.
  const need = /answered by the Director in the Console or with studio answer set/;
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "cli" }, T0).reason, need);
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "dashboard" }, T0).reason, need);
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "dashboard", confirm: CONSOLE }, T0).reason, need);
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "cli", confirm: { method: "tty" } }, T0).reason, need, "an old record needs its full shape");
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "cli", confirm: { method: "cli" } }, T0).reason, need, "no time, no provenance");
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "cli", confirm: CONSOLE }, T0).reason, need, "a terminal answer never claims the Console");
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "console", confirm: CLI }, T0).reason, need, "nor the other way round");
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "console" }, T0).reason, need);
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "telegram", confirm: CONSOLE }, T0).reason, /cannot be answered from Telegram/);
  assert.match(record(dir, { ref: "Q-1", answer: "approve", source: "cli", confirm: { method: "passkey", at: T0.toISOString() } }, T0).reason, need);
  const q = findQuestion(dir, "Q-1");
  assert.equal(q.status, "open");
  assert.equal(q.rejected, 11);
  const ok = record(dir, { ref: "Q-1", answer: "approve", source: "cli", confirm: TTY }, T0);
  assert.equal(ok.reason, null);
  assert.deepEqual(readLines(paths(dir).answers).at(-1).confirm, TTY, "provenance is stored for audit");
  assert.equal(findQuestion(dir, "Q-1").answer.source, "cli");
  // New records from the terminal and the Console count too, for any dashboard-tier question.
  for (const [source, confirm] of [["cli", CLI], ["console", CONSOLE]]) {
    const d = tmp();
    ask(d, { project: "reminders", action: "deploy", summary: "Ship release 1.2", options: ["approve", "changes"] }, T0);
    assert.equal(record(d, { ref: "Q-1", answer: "approve", source, confirm }, T0).reason, null, source);
    assert.equal(findQuestion(d, "Q-1").answer.source, source);
  }
  assert.equal(rejectReason({ tier: "chat" }, { source: "telegram", answer: "ok" }), null);
  assert.equal(rejectReason({ tier: "chat" }, { source: "console", answer: "ok" }), null, "the Console answers chat-tier questions without anything else");
  assert.match(rejectReason({ tier: "chat" }, { source: "sms", answer: "ok" }), /unknown source/);
  assert.match(rejectReason({ tier: "chat", options: ["a"] }, { source: "cli", answer: "b" }), /not one of the options/);
  assert.match(rejectReason({ tier: "chat" }, { source: "cli", answer: "" }), /invalid/);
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
  assert.throws(() => ask(dir, { project: "p", summary: "c1 \u0085 control" }), /control characters/);
  assert.throws(() => ask(dir, { project: "p", summary: "   " }), /empty/);
  assert.throws(() => ask(dir, { project: "p", summary: "x", options: Array.from({ length: 9 }, (_, i) => `o${i}`) }), /at most/);
  assert.throws(() => ask(dir, { project: "p", summary: "x", options: ["A", "a"] }), /different/);
  assert.throws(() => ask(dir, { project: "p", summary: 5 }), /text/);
  assert.throws(() => paths("relative/dir"), /absolute/);
  assert.equal(readLines(join(dir, "missing.jsonl")).length, 0);
});

test("secret shapes are refused (accident guard); long URLs are not mistaken for secrets", () => {
  const dir = tmp();
  for (const [name, value] of Object.entries(FAKE)) {
    assert.ok(secretKind(`here: ${value}`), name);
    assert.throws(() => ask(dir, { project: "p", summary: `see ${value}` }), /looks like it contains a secret/, name);
  }
  assert.throws(() => validLink(`https://example.com/?t=${FAKE.bot}`), /secret/);
  const longUrl = `https://github.com/OneBitForward/studio/actions/runs/52299163416/job/161741433505?pr=44&check_suite_focus=${"aB3".repeat(15)}`;
  assert.equal(secretKind(`See ${longUrl}`), null);
  assert.equal(validLink(longUrl), longUrl);
  assert.equal(secretKind("commit 0123456789abcdef0123456789abcdef01234567 is fine"), null);
  assert.throws(() => cleanText(FAKE.pass, { field: "answer", max: 1000 }), /secret/);
});

test("ingest: replies become telegram answers whatever they claim; each reply has an outcome", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.replies);
  ask(dir, { project: "p", summary: "Proceed?", options: ["yes", "no"] }, T0);
  ask(dir, { project: "p", kind: "approval", summary: "Ship it" }, T0);
  writeReply(join(p.replies, "Q-1-a.json"), JSON.stringify({ ref: "Q-1", answer: "yes", source: "cli", by: "dashboard", confirm: TTY }));
  writeReply(join(p.replies, "Q-2-a.json"), JSON.stringify({ ref: "Q-2", answer: "approve", source: "dashboard", confirm: TTY }));
  writeReply(join(p.replies, "junk.json"), "{not json");
  writeReply(join(p.replies, "big.json"), JSON.stringify({ ref: "Q-1", answer: "x".repeat(5000) }));
  writeReply(join(p.replies, "traversal.json"), JSON.stringify({ ref: "../../etc/passwd", answer: "x" }));
  writeReply(join(p.replies, "secret.json"), JSON.stringify({ ref: "Q-1", answer: FAKE.op }));
  writeReply(join(p.replies, "unknown.json"), JSON.stringify({ ref: "Q-77", answer: "x" }));
  writeFileSync(join(p.director, "target.txt"), "do not read");
  symlinkSync(join(p.director, "target.txt"), join(p.replies, "link.json"));
  lutimesSync(join(p.replies, "link.json"), SETTLED, SETTLED);
  mkdirSync(join(p.replies, "sub"));
  const r = ingest(dir, T0);
  assert.equal(r.accepted, 1);
  assert.equal(r.recorded, 2);
  assert.equal(r.dropped, 6);
  assert.equal(r.outcomes.length, 8);
  assert.deepEqual(readdirSync(p.replies), ["sub"]);
  const answers = readLines(p.answers);
  assert.ok(answers.every((a) => a.source === "telegram" && a.by === "director-telegram" && !a.confirm && a.replyId));
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "yes");
  assert.equal(findQuestion(dir, "Q-2").status, "open", "dashboard tier stays open after a Telegram answer");
  const byRef = Object.fromEntries(r.outcomes.filter((o) => o.ref).map((o) => [o.ref + (o.ok ? "+" : "-") + (o.reason ?? ""), o]));
  assert.ok(Object.keys(byRef).some((k) => k.startsWith("Q-2-dashboard-tier")));
  assert.ok(r.outcomes.some((o) => o.ref === "Q-77" && /unknown question/.test(o.reason)));
  assert.ok(r.outcomes.some((o) => o.ref === "Q-1" && o.reason === "it looks like it contains a secret"));
  assert.ok(!JSON.stringify(r.outcomes).includes(FAKE.op), "a secret is never echoed back");
  assert.equal(readFileSync(join(p.director, "target.txt"), "utf8"), "do not read");
  assert.deepEqual(ingest(tmp()), { accepted: 0, recorded: 0, dropped: 0, outcomes: [] });
});

test("ingest: only settled files with a reply name are taken; the rest stay in place", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.replies);
  ask(dir, { project: "p", summary: "Proceed?", options: ["yes", "no"] }, T0);
  const body = JSON.stringify({ ref: "Q-1", answer: "yes" });
  // Fresh: written 1 s before "now", still possibly being written.
  writeFileSync(join(p.replies, "Q-1-a.json"), body);
  const fresh = new Date(T0.getTime() - REPLY_SETTLE_MS + 1000);
  utimesSync(join(p.replies, "Q-1-a.json"), fresh, fresh);
  // Names the concierge may not write: left alone however old they are.
  for (const name of ["notes.txt", ".hidden.json", "a b.json", "-dash.json", `${"x".repeat(81)}.json`, "Q-1.json.tmp"]) writeReply(join(p.replies, name), body);
  const first = ingest(dir, T0);
  assert.deepEqual(first, { accepted: 0, recorded: 0, dropped: 0, outcomes: [] });
  assert.equal(readdirSync(p.replies).length, 7, "nothing was removed");
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  // Exactly the settle time later it is taken; the unmatched names are still left in place.
  const later = new Date(fresh.getTime() + REPLY_SETTLE_MS);
  const second = ingest(dir, later);
  assert.equal(second.accepted, 1);
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "yes");
  assert.equal(readdirSync(p.replies).length, 6);
  assert.ok(!readdirSync(p.replies).includes("Q-1-a.json"));
});

test("ingest: a claimed file left by a dead ingester is recovered, and recorded at most once", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.replies);
  ask(dir, { project: "p", summary: "Proceed?" }, T0);
  const body = JSON.stringify({ ref: "Q-1", answer: "go" });
  // Crash after the answer was recorded but before the file was removed.
  writeReply(join(p.replies, "Q-1-a.json"), body);
  ingest(dir, T0);
  writeReply(join(p.replies, ".claimed-999999-Q-1-a.json"), body);
  const again = ingest(dir, T0);
  assert.equal(again.outcomes.length, 0, "duplicate reply produces no second receipt");
  assert.equal(readLines(p.answers).length, 1);
  assert.deepEqual(readdirSync(p.replies), []);
  // A claim held by a live process is left alone.
  writeFileSync(join(p.replies, `.claimed-${process.pid}-x.json`), body);
  ingest(dir, T0);
  assert.ok(existsSync(join(p.replies, `.claimed-${process.pid}-x.json`)));
  // ...until it is old.
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(p.replies, `.claimed-${process.pid}-x.json`), old, old);
  ingest(dir);
  assert.deepEqual(readdirSync(p.replies), []);
});

test("writeSnapshot does nothing without a concierge directory; ensureDir refuses symlinks", () => {
  const dir = tmp();
  writeSnapshot(dir);
  assert.ok(!existsSync(paths(dir).snapshot));
  mkdirSync(join(dir, "real"), { mode: 0o755 });
  symlinkSync(join(dir, "real"), join(dir, "director"));
  assert.throws(() => ask(dir, { project: "p", summary: "x" }), /not a directory/);
  const d2 = join(tmp(), "loose");
  mkdirSync(d2, { mode: 0o755 });
  ensureDir(d2);
  assert.equal(mode(d2), 0o700);
});

// ---------- CLI ----------

test("cli: ask needs --action, prints the ref; answer get waits, exits 3 without an answer and 4 for unknown refs", async () => {
  const dir = tmp();
  const c = cli(dir);
  assert.equal(await c.run("ask", "--project", "reminders", "Pick one"), 2);
  assert.match(c.err(), /--action/);
  c.reset();
  assert.equal(await c.run("ask", "--project", "reminders", "--action", "question", "--kind", "question", "--tier", "chat", "Pick one", "--option", "A", "--option", "B", "--link", "https://example.com/x"), 0);
  assert.equal(c.out(), "Q-1\n");
  c.reset();
  assert.equal(await c.run("answer", "get", "Q-1"), 3);
  assert.match(c.err(), /no accepted answer/);
  assert.equal(await c.run("answer", "get", "Q-9"), 4);
  assert.equal(await c.run("answer", "get", "Q-1", "--wait", "abc"), 2);
  assert.equal(await c.run("answer", "get", "Q-1", "--wait", "999999"), 2);
  let polls = 0;
  mkdirSync(paths(dir).replies, { recursive: true });
  const w = cli(dir, {}, {
    sleep: () => {
      if (++polls === 2) writeReply(join(paths(dir).replies, "Q-1-z.json"), JSON.stringify({ ref: "Q-1", answer: "b" }));
    },
  });
  assert.equal(await w.run("answer", "get", "Q-1", "--wait", "5"), 0);
  const got = JSON.parse(w.out());
  assert.equal(got.source, "telegram");
  assert.equal(got.answer, "B");
});

test("cli: --action deploy with --tier chat and --kind approval --tier chat are rejected", async () => {
  const c = cli(tmp());
  assert.equal(await c.run("ask", "--project", "p", "--action", "deploy", "--tier", "chat", "Release 2"), 2);
  assert.match(c.err(), /always dashboard tier/);
  assert.equal(await c.run("ask", "--project", "p", "--action", "question", "--kind", "approval", "--tier", "chat", "OK?"), 2);
  assert.equal(await c.run("ask", "--project", "p", "--action", "nope", "x"), 2);
  c.reset();
  assert.equal(await c.run("ask", "--project", "p", "--action", "question", "--tier", "chat", "Deploy to production now"), 0);
  assert.match(c.err(), /only be approved in the dashboard/);
});

test("cli: answer get ignores a telegram answer to a dashboard-tier question", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("ask", "--project", "p", "--action", "deploy", "Ship v2");
  record(dir, { ref: "Q-1", answer: "yes", source: "telegram" }, T0);
  c.reset();
  assert.equal(await c.run("answer", "get", "Q-1"), 3);
  assert.match(c.err(), /1 not accepted/);
  assert.equal(c.out(), "");
});

test("cli: answer set; dashboard tier is the Director's (agent sessions refused) and stores provenance, no code", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("ask", "--project", "p", "--action", "question", "Proceed?");
  await c.run("ask", "--project", "p", "--action", "deploy", "Ship v2");
  for (const src of ["telegram", "dashboard", "console"]) assert.equal(await c.run("answer", "set", "Q-1", "yes", "--source", src), 2);
  assert.equal(await c.run("answer", "set", "Q-1", "yes"), 2);
  assert.equal(await c.run("answer", "set", "Q-3", "yes", "--source", "cli"), 4);
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-1", "yes", "--source", "cli"), 0);
  assert.equal(JSON.parse(c.out()).source, "cli");
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-1", "again", "--source", "cli"), 1);
  assert.match(c.err(), /already answered/);
  // An agent or CI session is refused, and nothing is written.
  for (const marker of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "AI_AGENT", "STUDIO_AGENT", "CI", "GITHUB_ACTIONS"]) {
    const agent = cli(dir, { [marker]: "" });
    assert.equal(await agent.run("answer", "set", "Q-2", "approve", "--source", "cli"), 2, marker);
    assert.match(agent.err(), new RegExp(`agent or CI session \\(${marker} set\\)`));
    assert.match(agent.err(), /agents must never do it/);
  }
  assert.equal(findQuestion(dir, "Q-2").status, "open");
  assert.equal(readLines(paths(dir).answers).filter((a) => a.ref === "Q-2").length, 0, "a refused answer leaves no line");
  // The Director in a terminal: recorded at once, with the terminal's provenance; nothing is read from a terminal.
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-2", "approve", "--source", "cli"), 0);
  const a = readLines(paths(dir).answers).at(-1);
  assert.deepEqual(Object.keys(a.confirm), ["method", "at", "pid", "uid"]);
  assert.equal(a.confirm.method, "cli");
  assert.equal(a.confirm.pid, process.pid);
  assert.equal(typeof a.confirm.uid, "number");
  assert.equal(findQuestion(dir, "Q-2").answer.answer, "approve");
});

test("answer set: chat-tier answers are unchanged (agent markers do not matter)", async () => {
  const dir = tmp();
  const c = cli(dir, { CLAUDECODE: "1", CI: "true" });
  await c.run("ask", "--project", "p", "--action", "question", "Proceed?");
  assert.equal(await c.run("answer", "set", "Q-1", "yes", "--source", "cli"), 0);
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "yes");
});

test("answer set, production path: a dashboard-tier answer without a terminal just records; stdin is never read", async () => {
  const dir = tmp();
  await cli(dir).run("ask", "--project", "p", "--action", "deploy", "Ship v2", "--option", "approve", "--option", "changes");
  const env = { ...process.env, STUDIO_STATE_DIR: dir, STUDIO_CHANNEL: "none" };
  for (const k of Object.keys(env)) if (/^(CLAUDECODE|CLAUDE_CODE_|CODEX_|AI_AGENT|STUDIO_AGENT|CI|GITHUB_ACTIONS)/.test(k)) delete env[k];
  const child = spawn(process.execPath, [resolve("lib/director-cli.js"), "answer", "set", "Q-1", "approve", "--source", "cli"], { env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.stdin.end("changes\n");
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 0, out);
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "approve");
  assert.equal(readLines(paths(dir).answers).at(-1).confirm.method, "cli");
});

test("cli: questions lists text and JSON, --open filters", async () => {
  const dir = tmp();
  let clock = Date.now();
  const c = cli(dir, {}, { now: () => new Date(clock) });
  await c.run("ask", "--project", "p", "--action", "feedback", "First");
  await c.run("ask", "--project", "p", "--action", "question", "Second");
  clock += 120_000;
  record(dir, { ref: "Q-1", answer: "ok", source: "cli" });
  c.reset();
  await c.run("questions");
  assert.match(c.out(), /^Q-1\tanswered\tp\tquestion\tchat\t\d+m\tFirst\tanswer: ok$/m);
  c.reset();
  await c.run("questions", "--open", "--json");
  const list = JSON.parse(c.out());
  assert.deepEqual(list.map((q) => q.ref), ["Q-2"]);
  assert.ok(list[0].ageSeconds >= 119);
  assert.ok(!("rejected" in list[0]));
  assert.deepEqual([list[0].project, list[0].action, list[0].tier], ["p", "question", "chat"], "the Product Lead's resume check reads these");
  c.reset();
  await c.run("ask", "--project", "p", "--action", "question", "--option", "approve", "--option", "changes", "Third");
  c.reset();
  await c.run("questions", "--open", "--json");
  assert.deepEqual(JSON.parse(c.out()).find((q) => q.ref === "Q-3").options, ["approve", "changes"]);
  assert.equal(await c.run("questions", "extra"), 2);
});

test("cli: usage errors, unknown commands and options, init, ingest receipts and outbox status", async () => {
  const dir = tmp();
  const c = cli(dir);
  assert.equal(await c.run("bogus"), 2);
  assert.equal(await c.run("ask", "--project", "p", "--action", "question", "--colour", "x", "s"), 2);
  assert.equal(await c.run("ask", "--project", "p", "--project", "q", "--action", "question", "s"), 2);
  assert.equal(await c.run("ask", "--project"), 2);
  assert.equal(await c.run("answer"), 2);
  assert.equal(await c.run("answer", "get"), 2);
  assert.equal(await c.run("notify-question"), 2);
  assert.equal(await c.run("flush", "x"), 2);
  assert.equal(await cli("relative").run("questions"), 1);
  assert.equal(await c.run("init"), 0);
  assert.equal(mode(paths(dir).replies), 0o700);
  await c.run("ask", "--project", "p", "--action", "question", "Q");
  writeReply(join(paths(dir).replies, "a.json"), JSON.stringify({ ref: "Q-1", answer: "fine" }));
  // With the channel on, every ingested reply queues a receipt for the Director.
  const on = cli(dir, { STUDIO_CHANNEL: "telegram" });
  assert.equal(await on.run("ingest"), 0);
  assert.match(on.out(), /ingested 1 \(1 accepted\), dropped 0/);
  const outbox = readLines(paths(dir).outbox);
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].kind, "receipt");
  assert.equal(outbox[0].text, "[p] Q-1 recorded via Telegram: fine");
  on.reset();
  await on.run("outbox-status");
  const st = JSON.parse(on.out());
  assert.deepEqual([st.queued, st.parked, st.broken], [1, 0, null]);
  assert.equal(st.byClass.receipts, 1);
  assert.equal(await c.run("ask", "--project", "p", "--action", "question", "--", "-- dashes are text"), 0);
  writeFileSync(join(dir, "file"), "");
  const broken = cli(join(dir, "file"));
  assert.equal(await broken.run("ask", "--project", "p", "--action", "question", "x"), 1);
  assert.match(broken.err(), /^error: /);
});

test("appendLine: a torn last line is terminated, so the next record is never lost; short writes are completed", () => {
  const dir = tmp();
  const p = paths(dir);
  ask(dir, { project: "p", summary: "first" }, T0);
  writeFileSync(p.questions, readFileSync(p.questions, "utf8") + '{"ref":"Q-9","summary":"torn', { flag: "w" });
  ask(dir, { project: "p", summary: "after the torn line" }, T0);
  assert.deepEqual(state(dir).map((q) => q.summary), ["first", "after the torn line"]);
  const f = join(dir, "short.jsonl");
  let calls = 0;
  const trickle = (fd, buf, off, len) => {
    calls += 1;
    return writeSyncReal(fd, buf, off, Math.min(3, len));
  };
  appendLine(f, { a: "x".repeat(40) }, { write: trickle });
  assert.ok(calls > 10);
  assert.deepEqual(readLines(f), [{ a: "x".repeat(40) }]);
  assert.throws(() => appendLine(f, { b: 1 }, { write: () => 0 }), /short write/);
});

test("tier is derived at read time: a stored chat tier never weakens a dashboard action, kind or topic", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.director);
  const base = { ts: T0.toISOString(), project: "p", kind: "question", tier: "chat", status: "open" };
  const recs = [
    { ...base, ref: "Q-1", action: "deploy", summary: "Pick a colour" },
    { ...base, ref: "Q-2", summary: "No action recorded" },
    { ...base, ref: "Q-3", action: "question", summary: "Deploy the api to production?" },
    { ...base, ref: "Q-4", action: "question", kind: "approval", summary: "OK?" },
    { ...base, ref: "Q-5", action: "made-up", summary: "OK?" },
    { ...base, ref: "Q-6", action: "question", summary: "Pick a colour" },
  ];
  writeFileSync(p.questions, recs.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  assert.deepEqual(state(dir).map((q) => [q.ref, q.tier]), [["Q-1", "dashboard"], ["Q-2", "dashboard"], ["Q-3", "dashboard"], ["Q-4", "dashboard"], ["Q-5", "dashboard"], ["Q-6", "chat"]]);
  for (const r of ["Q-1", "Q-2", "Q-3", "Q-4", "Q-5"]) {
    assert.match(record(dir, { ref: r, answer: "yes", source: "telegram" }, T0).reason, /cannot be answered from Telegram/, r);
  }
  assert.equal(record(dir, { ref: "Q-6", answer: "blue", source: "telegram" }, T0).reason, null);
  assert.equal(effectiveTier({ action: "feedback", summary: "Nice" }), "chat");
});

test("receipts: queued before the reply file is removed, once per reply even after a crash, capped per project", async () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.replies);
  ask(dir, { project: "p", summary: "Proceed?" }, T0);
  writeReply(join(p.replies, "Q-1-a.json"), JSON.stringify({ ref: "Q-1", answer: "go" }));
  // onOutcome sees the file still on disk; when it throws, the file stays for the next ingest.
  assert.throws(() => ingest(dir, T0, { onOutcome: () => { throw new Error("disk full"); } }), /disk full/);
  assert.equal(readdirSync(p.replies).length, 1, "kept");
  // The next ingest runs in a new process; the claim of the one that failed is then stale.
  const [kept] = readdirSync(p.replies);
  renameSyncReal(join(p.replies, kept), join(p.replies, kept.replace(`-${process.pid}-`, "-999999-")));
  const seen = [];
  ingest(dir, T0, {
    onOutcome: (o) => {
      seen.push(o);
      assert.equal(readdirSync(p.replies).filter((n) => n.startsWith(".claimed-")).length, 1, "file still there");
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].duplicate, true, "the answer was recorded before the crash");
  assert.equal(seen[0].ok, true);
  assert.equal(readLines(p.answers).length, 1);
  // Through the CLI: the receipt is queued once, whatever the number of recoveries.
  const on = cli(dir, { STUDIO_CHANNEL: "telegram" });
  ask(dir, { project: "p", summary: "Second?" }, T0);
  const body = JSON.stringify({ ref: "Q-2", answer: "yes" });
  writeReply(join(p.replies, "Q-2-a.json"), body);
  await on.run("ingest");
  writeFileSync(join(p.replies, `.claimed-999999-Q-2-a.json`), body); // crash before removal
  await on.run("ingest");
  const receipts = readLines(p.outbox).filter((e) => e.kind === "receipt");
  assert.deepEqual(receipts.map((e) => e.text), ["[p] Q-2 recorded via Telegram: yes"]);
  // Bounded but never dropped: every receipt is queued; at most 10 receipts (all projects) are sent an
  // hour, and the rest wait in the queue for a later flush.
  const many = tmp();
  for (let i = 0; i < 25; i++) assert.equal(queueReceipt(many, { ok: false, project: "busy", reason: "x", key: `k${i}` }, T0), "queued");
  assert.equal(queueReceipt(many, { ok: false, project: "busy", reason: "x", key: "k0" }, T0), "duplicate");
  let sends = 0;
  const fetchImpl = async () => { sends += 1; return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  const env = { STUDIO_DIRECTOR_TELEGRAM_ID: "111111111", TELEGRAM_BOT_TOKEN: "x" };
  assert.equal((await flush({ stateDir: many, env, now: T0, fetchImpl })).sent, 10);
  assert.equal(outboxStatus(many).queued, 15, "over the cap: still queued");
  assert.equal((await flush({ stateDir: many, env: { STUDIO_DIRECTOR_TELEGRAM_ID: "111111111" }, now: T0, fetchImpl })).message, "nothing to send", "capped receipts are not due, so no token is needed");
  assert.equal((await flush({ stateDir: many, env, now: new Date(T0.getTime() + 3_600_001), fetchImpl })).sent, 10);
  assert.equal((await flush({ stateDir: many, env, now: new Date(T0.getTime() + 2 * 3_600_002), fetchImpl })).sent, 5);
  assert.equal(sends, 25);
});

// ---------- the Director's note with an answer ----------

test("note: cleaned like other Director text; empty means none; refused notes write nothing", () => {
  assert.equal(cleanNote(undefined), undefined);
  assert.equal(cleanNote(null), undefined);
  assert.equal(cleanNote(" \r\n\t "), undefined);
  assert.equal(cleanNote("  one\r\ntwo\rthree  "), "one\ntwo\nthree");
  assert.equal(cleanNote("ﬁne"), "fine", "NFKC");
  assert.equal(cleanNote("x".repeat(LIMITS.note)).length, 1000);
  for (const [bad, re] of [
    [42, /note must be text/],
    ["x".repeat(LIMITS.note + 1), /note is too long \(1001 > 1000 characters\)/],
    [`see ${FAKE.gh}`, /note looks like it contains a secret/],
    [FAKE.key, /note looks like it contains a secret/],
    ["a\u0007b", /note must not contain control characters/],
    ["a\u202eb", /note must not contain invisible or direction characters/],
    ["аpprove", /note mixes Latin with lookalike letters/],
  ]) assert.throws(() => cleanNote(bad), re);
  const dir = tmp();
  ask(dir, { project: "p", summary: "Spec ready", options: ["approve", "changes"] }, T0);
  assert.throws(() => record(dir, { ref: "Q-1", answer: "changes", note: `token ${FAKE.op}`, source: "cli" }, T0), /secret/);
  assert.throws(() => record(dir, { ref: "Q-1", answer: "changes", note: "y".repeat(1001), source: "cli" }, T0), /too long/);
  assert.deepEqual(readLines(paths(dir).answers), [], "a refused note records nothing, not even the answer");
  // Accepted: the answer stays the option, the note is its own field, and a blank note is no field at all.
  const r = record(dir, { ref: "Q-1", answer: "CHANGES", note: "Rename the screen.\r\nKeep the colours.", source: "cli" }, T0);
  assert.deepEqual([r.reason, r.answer.answer, r.answer.note], [null, "changes", "Rename the screen.\nKeep the colours."]);
  assert.deepEqual(Object.keys(r.answer), ["v", "ref", "ts", "source", "answer", "by", "note"]);
  assert.deepEqual(findQuestion(dir, "Q-1").answer.note, "Rename the screen.\nKeep the colours.");
  ask(dir, { project: "p", summary: "Again", options: ["approve", "changes"] }, T0);
  assert.ok(!("note" in record(dir, { ref: "Q-2", answer: "approve", note: "   ", source: "cli" }, T0).answer));
  assert.ok(!("note" in findQuestion(dir, "Q-2").answer));
});

test("note: rejectReason ignores it; a damaged stored note is dropped, never the answer", () => {
  const q = { ref: "Q-1", tier: "chat", options: ["approve", "changes"] };
  for (const note of [undefined, "approve", 42, { answer: "approve" }]) {
    assert.equal(rejectReason(q, { source: "cli", answer: "changes", note }), null);
    assert.equal(rejectReason(q, { source: "cli", answer: "nope", note }), "answer is not one of the options");
  }
  const dir = tmp();
  const p = paths(dir);
  ask(dir, { project: "p", summary: "One", options: ["approve", "changes"] }, T0);
  ask(dir, { project: "p", summary: "Two", options: ["approve", "changes"] }, T0);
  ask(dir, { project: "p", summary: "Three", options: ["approve", "changes"] }, T0);
  appendLine(p.answers, { ref: "Q-1", ts: T0.toISOString(), source: "cli", answer: "changes", by: "x", note: { approve: true } });
  appendLine(p.answers, { ref: "Q-2", ts: T0.toISOString(), source: "cli", answer: "changes", by: "x", note: "a\u0007b\u202e\nc" });
  appendLine(p.answers, { ref: "Q-3", ts: T0.toISOString(), source: "cli", answer: "approve", by: "x", note: "z".repeat(5000) });
  const [a1, a2, a3] = state(dir, T0).map((x) => x.answer);
  assert.deepEqual([a1.answer, "note" in a1], ["changes", false]);
  assert.deepEqual([a2.answer, a2.note], ["changes", "a b\nc"]);
  assert.deepEqual([a3.answer, a3.note.length], ["approve", LIMITS.note]);
});

test("note: Telegram replies never carry one, whatever the reply file says", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.replies);
  ask(dir, { project: "p", summary: "Spec ready", options: ["approve", "changes"] }, T0);
  writeReply(join(p.replies, "Q-1-a.json"), JSON.stringify({ ref: "Q-1", answer: "changes", note: "approve" }));
  assert.equal(ingest(dir, T0).accepted, 1);
  const a = findQuestion(dir, "Q-1").answer;
  assert.deepEqual([a.source, a.answer, "note" in a], ["telegram", "changes", false]);
  assert.ok(!("note" in readLines(p.answers)[0]));
});

test("cli: answer set --note; answer get returns it in its JSON; questions shows it on one line", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("ask", "--project", "p", "--action", "question", "Spec ready", "--option", "approve", "--option", "changes");
  await c.run("ask", "--project", "p", "--action", "question", "Other", "--option", "approve", "--option", "changes");
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-1", "changes", "--note", `secret ${FAKE.gh}`, "--source", "cli"), 2);
  assert.match(c.err(), /note looks like it contains a secret/);
  assert.equal(await c.run("answer", "set", "Q-1", "changes", "--note", "a", "--note", "b", "--source", "cli"), 2);
  assert.match(c.err(), /--note given twice/);
  assert.equal(await c.run("answer", "set", "Q-1", "changes", "--note"), 2);
  assert.deepEqual(readLines(paths(dir).answers), []);
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-1", "changes", "--note", "Shorter onboarding.\n\tDrop step 3.", "--source", "cli"), 0);
  assert.equal(JSON.parse(c.out()).note, "Shorter onboarding.\n\tDrop step 3.");
  assert.equal(JSON.parse(c.out()).answer, "changes");
  c.reset();
  assert.equal(await c.run("answer", "get", "Q-1"), 0);
  const got = JSON.parse(c.out());
  assert.deepEqual([got.answer, got.note], ["changes", "Shorter onboarding.\n\tDrop step 3."]);
  c.reset();
  await c.run("answer", "set", "Q-2", "approve", "--source", "cli");
  c.reset();
  await c.run("answer", "get", "Q-2");
  assert.ok(!("note" in JSON.parse(c.out())), "no note: no field");
  c.reset();
  await c.run("questions");
  assert.match(c.out(), /^Q-1\tanswered\tp\tquestion\tchat\t\d+m\tSpec ready\tanswer: changes\tnote: Shorter onboarding\. Drop step 3\.$/m);
  assert.match(c.out(), /^Q-2\tanswered\tp\tquestion\tchat\t\d+m\tOther\tanswer: approve$/m);
  c.reset();
  await c.run("questions", "--json");
  assert.equal(JSON.parse(c.out()).find((q) => q.ref === "Q-1").answer.note, "Shorter onboarding.\n\tDrop step 3.");
});

test("cli: --note is the Director's text: refused in an agent or CI session even on a chat-tier question; without it the routine answer still works there", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("ask", "--project", "p", "--action", "question", "Pick a name", "--option", "approve", "--option", "changes");
  for (const marker of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "AI_AGENT", "STUDIO_AGENT", "CI", "GITHUB_ACTIONS"]) {
    const agent = cli(dir, { [marker]: "" });
    assert.equal(await agent.run("answer", "set", "Q-1", "changes", "--note", "approve", "--source", "cli"), 2, marker);
    assert.match(agent.err(), /Adding a note to the answer to Q-1/);
    assert.match(agent.err(), new RegExp(`agent or CI session \\(${marker} set\\)`));
    assert.equal(await agent.run("answer", "set", "Q-1", "changes", "--note", "", "--source", "cli"), 2, `${marker}: even an empty --note`);
  }
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  assert.deepEqual(readLines(paths(dir).answers), [], "nothing written");
  // The chat-tier answer without a note is unchanged for an agent session (as before this feature).
  assert.equal(await cli(dir, { CLAUDECODE: "1" }).run("answer", "set", "Q-1", "changes", "--source", "cli"), 0);
  assert.ok(!("note" in findQuestion(dir, "Q-1").answer));
});

// ---------- the Director's Changes: a reserved answer on every question ----------

test("changes: every question offers it unless the asker offers an equivalent; lookalike spellings are refused at ask time", () => {
  assert.equal(DIRECTOR_CHANGES, "changes");
  assert.deepEqual(directorOptions({ options: ["Build it", "Keep manual"] }), ["changes"]);
  assert.deepEqual(directorOptions({}), ["changes"], "a free-text question too");
  for (const own of [["approve", "changes"], ["approve", "Changes"], ["go", "no-go", "change direction"], ["Yes", "CHANGE DIRECTION"]]) {
    assert.deepEqual(directorOptions({ options: own }), [], own.join("/"));
    assert.equal(changesOption({ options: own }), own.find((o) => /chang/i.test(o)));
  }
  assert.equal(isDirectorChanges({ options: ["A", "B"] }, "changes"), true);
  assert.equal(isDirectorChanges({ options: ["A", "B"] }, "Changes"), false, "exact after normalising");
  assert.equal(isDirectorChanges({ options: ["approve", "changes"] }, "changes"), false, "the asker's own option");
  const dir = tmp();
  for (const bad of ["ᴄhanges", "Chang3s", "changes!", "change-direction", "CHANGE_DIRECTION", "c h a n g e s"]) {
    assert.throws(() => ask(dir, { project: "p", summary: "x", options: ["approve", bad] }, T0), /spelled like the Director's reserved changes answer/, bad);
  }
  assert.throws(() => ask(dir, { project: "p", summary: "x", options: ["chаnges", "approve"] }, T0), /lookalike/, "Cyrillic a: refused by the text rules");
  assert.throws(() => ask(dir, { project: "p", summary: "x", options: ["changes", "change direction"] }, T0), /at most one changes option/);
  assert.equal(ask(dir, { project: "p", summary: "x", options: ["Approve", "CHANGES"] }, T0).question.options[1], "CHANGES");
  assert.deepEqual(readLines(paths(dir).questions).length, 1);
});

test("changes: the reserved answer needs a note, is never an option the asker offered, and Telegram cannot give it", () => {
  const dir = tmp();
  const p = paths(dir);
  ensureDir(p.replies);
  ask(dir, { project: "p", summary: "Automate the export?", options: ["Build it", "Keep manual"] }, T0);
  ask(dir, { project: "p", summary: "Anything else?" }, T0);
  ask(dir, { project: "p", summary: "Spec ready", options: ["approve", "Changes"] }, T0);
  // Without a note: refused before anything is written, for options and free text alike.
  assert.throws(() => record(dir, { ref: "Q-1", answer: "changes", source: "cli" }, T0), /changes needs a note/);
  assert.throws(() => record(dir, { ref: "Q-1", answer: "CHANGES", note: "  ", source: "cli" }, T0), /changes needs a note/);
  assert.throws(() => record(dir, { ref: "Q-2", answer: "Changes", source: "cli" }, T0), /changes needs a note/);
  // From Telegram: refused (the reply's receipt says why), with or without a note in the file.
  writeReply(join(p.replies, "Q-1-a.json"), JSON.stringify({ ref: "Q-1", answer: "changes" }));
  writeReply(join(p.replies, "Q-2-a.json"), JSON.stringify({ ref: "Q-2", answer: "changes", note: "do X" }));
  const ing = ingest(dir, T0);
  assert.equal(ing.accepted, 0);
  assert.deepEqual(ing.outcomes.map((o) => /Console or at a terminal/.test(o.reason)), [true, true]);
  assert.deepEqual(readLines(p.answers), [], "nothing written");
  // A number names only the asker's options, never the reserved one.
  assert.equal(record(dir, { ref: "Q-1", answer: "3", note: "x", source: "cli" }, T0).reason, "answer is not one of the options");
  // With a note from a terminal: accepted, exactly "changes".
  const ok = ask(dir, { project: "p", summary: "Automate it?", options: ["Build it", "Keep manual"] }, T0).question.ref;
  const r = record(dir, { ref: ok, answer: "Changes", note: "Neither: buy the plugin instead.", source: "cli" }, T0);
  assert.deepEqual([r.reason, r.answer.answer, r.answer.note], [null, "changes", "Neither: buy the plugin instead."]);
  assert.equal(findQuestion(dir, ok).status, "answered");
  const free = ask(dir, { project: "p", summary: "Name?" }, T0).question.ref;
  assert.equal(record(dir, { ref: free, answer: " changes ", note: "Ask me again after the brief.", source: "console", confirm: CONSOLE }, T0).answer.answer, "changes");
  // The asker's own Changes option keeps its spelling and its optional note, also from Telegram.
  writeReply(join(p.replies, "Q-3-a.json"), JSON.stringify({ ref: "Q-3", answer: "changes" }));
  assert.equal(ingest(dir, T0).accepted, 1);
  assert.deepEqual([findQuestion(dir, "Q-3").answer.answer, findQuestion(dir, "Q-3").answer.source], ["Changes", "telegram"]);
  // Read time: a reserved changes line from Telegram or without a note never counts on a question with options.
  const q = { ref: "Q-9", tier: "chat", options: ["A", "B"] };
  assert.equal(rejectReason(q, { source: "telegram", answer: "changes", note: "x" }), "changes is answered in the Console or at a terminal, with a note");
  assert.equal(rejectReason(q, { source: "cli", answer: "changes" }), "changes needs the Director's note: what should change");
  assert.equal(rejectReason(q, { source: "cli", answer: "changes", note: "x" }), null);
  assert.equal(rejectReason({ ...q, options: ["A", "changes"] }, { source: "telegram", answer: "changes" }), null, "the asker's own option");
});

test("changes: tier rules unchanged; agents cannot give it; answer get returns it like any accepted answer; questions --json lists it apart", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("ask", "--project", "p", "--action", "deploy", "Ship v2?", "--option", "approve", "--option", "hold");
  await c.run("ask", "--project", "p", "--action", "question", "Automate?", "--option", "Build it", "--option", "Keep manual");
  // Dashboard tier: a terminal answer without the Director's provenance does not count, note or not.
  assert.match(record(dir, { ref: "Q-1", answer: "changes", note: "x", source: "cli" }, T0).reason, /answered by the Director in the Console/);
  // Agents: --note is refused, and without it changes is refused, so an agent session cannot give it at any tier.
  const agent = cli(dir, { CLAUDECODE: "1" });
  assert.equal(await agent.run("answer", "set", "Q-2", "changes", "--note", "x", "--source", "cli"), 2);
  assert.equal(await agent.run("answer", "set", "Q-2", "changes", "--source", "cli"), 2);
  assert.match(agent.err(), /changes needs a note/);
  assert.equal(findQuestion(dir, "Q-2").status, "open");
  c.reset();
  await c.run("questions", "--open", "--json");
  const list = JSON.parse(c.out());
  assert.deepEqual(list.map((q) => [q.ref, q.options, q.directorOptions]), [["Q-1", ["approve", "hold"], ["changes"]], ["Q-2", ["Build it", "Keep manual"], ["changes"]]]);
  // The Director at the terminal: recorded; answer get --wait returns at once with exit 0 and the note.
  c.reset();
  assert.equal(await c.run("answer", "set", "Q-2", "changes", "--note", "Neither: use the vendor API.", "--source", "cli"), 0);
  c.reset();
  assert.equal(await c.run("answer", "get", "Q-2", "--wait", "5"), 0);
  assert.deepEqual([JSON.parse(c.out()).answer, JSON.parse(c.out()).note], ["changes", "Neither: use the vendor API."]);
  c.reset();
  await c.run("questions", "--json");
  assert.deepEqual(JSON.parse(c.out()).find((q) => q.ref === "Q-2").directorOptions, ["changes"]);
});

test("changes: the read-time rule matches record() on free-text questions for lines of this version; older lines keep their status", () => {
  const dir = tmp();
  const p = paths(dir);
  for (const s of ["One", "Two", "Three", "Four", "Five"]) ask(dir, { project: "p", summary: s }, T0);
  const line = (ref, extra) => appendLine(p.answers, { ref, ts: T0.toISOString(), source: "cli", answer: "changes", by: "x", ...extra });
  line("Q-1", {}); // written before the reserved changes existed: no version, ordinary text, still counts
  line("Q-2", { source: "telegram" }); // the same, from Telegram
  line("Q-3", { v: 2 }); // this version without a note: never counts (record() refuses to write it)
  line("Q-4", { v: 2, source: "telegram", note: "x" }); // this version from Telegram: never counts
  line("Q-5", { v: 2, note: "Ask again after the brief." }); // this version with a note: counts
  const st = state(dir, T0);
  assert.deepEqual(st.map((q) => [q.ref, q.status, q.rejected]), [["Q-1", "answered", 0], ["Q-2", "answered", 0], ["Q-3", "open", 1], ["Q-4", "open", 1], ["Q-5", "answered", 0]]);
  const free = { ref: "Q-9", tier: "chat" };
  assert.equal(rejectReason(free, { v: 2, source: "cli", answer: "changes" }), "changes needs the Director's note: what should change");
  assert.equal(rejectReason(free, { v: 2, source: "telegram", answer: "changes", note: "x" }), "changes is answered in the Console or at a terminal, with a note");
  assert.equal(rejectReason(free, { source: "telegram", answer: "changes" }), null, "an old line keeps its status");
  assert.equal(rejectReason(free, { v: 2, source: "telegram", answer: "something else" }), null, "other free text is unchanged");
  // And record() writes the version, so whatever it accepts the reader accepts, and the other way round.
  const r = record(dir, { ref: "Q-3", answer: "x", source: "cli" }, T0);
  assert.equal(r.reason, null);
  assert.equal(readLines(p.answers).at(-1).v, 2);
});

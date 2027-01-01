// studio answer from-conversation (Product Director, 2026-12-31, Q-24): a Product Lead started with Remote Control records
// what the Director typed in its conversation as the answer to its own routine question, marked as such. Nothing else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask as libAsk, appendLine, findQuestion, paths, readLines, record, rejectReason, state, CONVERSATION_LABEL } from "../lib/director.js";
import { askedProblem } from "../lib/product-pr-worker.js";
import { main } from "../lib/director-cli.js";
import { questionsPage } from "../dashboard/pages.js";

const tmp = () => mkdtempSync(join(tmpdir(), "studio-conv-"));
const PL = { STUDIO_AGENT: "1", STUDIO_PRODUCT_LEAD_PRODUCT: "pantry", STUDIO_PRODUCT_LEAD_REMOTE: "1" };

function cli(dir, env = PL) {
  const out = [];
  const err = [];
  const run = (...argv) => main(argv, { env: { STUDIO_STATE_DIR: dir, STUDIO_CHANNEL: "none", ...env }, stdout: (s) => out.push(s), stderr: (s) => err.push(s), sleep: () => {}, pollSeconds: 0.01 });
  return { run, out: () => out.join(""), err: () => err.join(""), reset: () => { out.length = 0; err.length = 0; } };
}
// The harness's own start record: this product's session was started with Remote Control.
const target = (dir, product = "pantry", remote = true) => {
  mkdirSync(join(dir, "product-lead", product), { recursive: true });
  writeFileSync(join(dir, "product-lead", product, "target.json"), JSON.stringify({ remote, ts: new Date().toISOString() }));
};
// ask: as pantry's Product Lead (studio ask in its session records askedBy). plainAsk: as anyone else (the studio, a terminal).
const ask = (dir, ...a) => cli(dir, PL).run("ask", ...a);
const plainAsk = (dir, ...a) => cli(dir, { STUDIO_CHANNEL: "none" }).run("ask", ...a);

test("from-conversation: the happy path records a marked answer, lists it everywhere and queues the notice", async () => {
  const dir = tmp();
  target(dir);
  await ask(dir, "--project", "pantry", "--action", "question", "Which default?", "--option", "08:00", "--option", "09:00");
  const c = cli(dir);
  assert.equal(await c.run("answer", "from-conversation", "Q-1", "09:00"), 0, c.err());
  const a = JSON.parse(c.out());
  assert.equal(a.source, "conversation");
  assert.equal(a.by, "product-lead:pantry");
  assert.equal(a.label, CONVERSATION_LABEL);
  assert.equal(a.answer, "09:00");
  const q = findQuestion(dir, "Q-1");
  assert.equal(q.status, "answered");
  assert.deepEqual([q.answer.source, q.answer.by, q.answer.label], ["conversation", "product-lead:pantry", CONVERSATION_LABEL]);
  // studio answer get and studio questions show it.
  const g = cli(dir);
  assert.equal(await g.run("answer", "get", "Q-1"), 0);
  assert.equal(JSON.parse(g.out()).label, CONVERSATION_LABEL);
  const j = cli(dir);
  await j.run("questions", "--history", "5", "--json");
  assert.equal(JSON.parse(j.out()).find((x) => x.ref === "Q-1").answer.label, CONVERSATION_LABEL);
  // The Console's history marks it.
  const page = questionsPage(state(dir));
  assert.match(page, /Answered in the Product Lead&#39;s conversation \(recorded by the Product Lead\)|Answered in the Product Lead's conversation \(recorded by the Product Lead\)/);
  // The Director gets the usual notice, saying where the answer came from.
  const outbox = readFileSync(paths(dir).outbox, "utf8");
  assert.match(outbox, /answered in the Product Lead's conversation \(recorded by the Product Lead\): 09:00/);
  // First answer wins: a later tap behaves as today.
  assert.equal(record(dir, { ref: "Q-1", answer: "08:00", source: "console", by: "console", confirm: { method: "console", at: new Date().toISOString() } }).reason, "question already answered");
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "09:00");
});

test("from-conversation: changes needs a note; free text is as the Console takes it", async () => {
  const dir = tmp();
  target(dir);
  await ask(dir, "--project", "pantry", "--action", "feedback", "Does this read well?", "--option", "yes", "--option", "no");
  const c = cli(dir);
  assert.equal(await c.run("answer", "from-conversation", "Q-1", "changes"), 2, "no note");
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  assert.equal(await c.run("answer", "from-conversation", "Q-1", "changes", "--note", "shorter please"), 0, c.err());
  assert.equal(findQuestion(dir, "Q-1").answer.note, "shorter please");
  assert.equal(findQuestion(dir, "Q-1").answer.source, "conversation");
});

test("from-conversation: every refusal leaves the question open and writes nothing", async () => {
  const dir = tmp();
  target(dir);
  const a = (...x) => ask(dir, ...x);
  await a("--project", "pantry", "--action", "question", "Pick one", "--option", "A", "--option", "B"); // Q-1
  await a("--project", "meals", "--action", "question", "Other product", "--option", "A", "--option", "B"); // Q-2
  await a("--project", "pantry", "--action", "deploy", "Ship it", "--option", "A", "--option", "B"); // Q-3
  await a("--project", "pantry", "--action", "spend", "Pay", "--option", "A", "--option", "B"); // Q-4
  await a("--project", "pantry", "--action", "question", "--kind", "approval", "Approve the spec", "--option", "approve", "--option", "changes"); // Q-5
  await a("--project", "pantry", "--action", "question", "Go or no-go", "--option", "go", "--option", "no-go"); // Q-6
  const lines = () => readLines(paths(dir).answers).length;
  const refuse = async (env, ref, ans, re, why) => {
    const c = cli(dir, env);
    assert.notEqual(await c.run("answer", "from-conversation", ref, ans), 0, why);
    assert.match(c.err(), re, why);
    assert.equal(lines(), 0, `${why}: nothing written`);
  };
  await refuse({}, "Q-1", "A", /only inside a Product Lead session/, "not an agent session");
  await refuse({ STUDIO_AGENT: "1" }, "Q-1", "A", /only inside a Product Lead session/, "an agent that is not a Product Lead");
  await refuse({ CLAUDECODE: "1", CI: "true" }, "Q-1", "A", /only inside a Product Lead session/, "CI or a main session");
  await refuse({ ...PL, STUDIO_PRODUCT_LEAD_REMOTE: "0" }, "Q-1", "A", /started with Remote Control/, "no Remote Control");
  await refuse({ ...PL, STUDIO_PRODUCT_LEAD_PRODUCT: "Bad Name" }, "Q-1", "A", /only inside a Product Lead session/, "a bad product name");
  await refuse(PL, "Q-2", "A", /not asked by the Product Lead of pantry/, "another product's question");
  await refuse(PL, "Q-3", "A", /deploy, which only the Director answers/, "a high-stakes action");
  await refuse(PL, "Q-4", "A", /spend, which only the Director answers/, "spend");
  await refuse(PL, "Q-5", "approve", /is an approval/, "kind approval");
  await refuse(PL, "Q-6", "go", /approve or go|dashboard tier|approval/, "go");
  await refuse(PL, "Q-1", "C", /not one of the options/, "an answer that is not an option");
  await refuse(PL, "Q-9", "A", /unknown question/, "unknown ref");
  // The refused one that did record a line is not an accepted answer.
  assert.equal(findQuestion(dir, "Q-1").status, "open");
});

test("from-conversation: already answered, withdrawn and the answer text", async () => {
  const dir = tmp();
  target(dir);
  await ask(dir, "--project", "pantry", "--action", "question", "Pick one", "--option", "A", "--option", "B");
  const d = cli(dir, {});
  assert.equal(await d.run("answer", "set", "Q-1", "B", "--source", "cli"), 0);
  const c = cli(dir);
  assert.equal(await c.run("answer", "from-conversation", "Q-1", "A"), 2);
  assert.match(c.err(), /already answered \(B, via cli\)[^]*tell the Director in the conversation/);
  assert.equal(findQuestion(dir, "Q-1").answer.answer, "B");
  assert.equal(readLines(paths(dir).answers).length, 1);
});

test("from-conversation: a forged answer line is never accepted by the store (rejectReason)", async () => {
  const dir = tmp();
  target(dir);
  await ask(dir, "--project", "pantry", "--action", "deploy", "Ship it", "--option", "yes", "--option", "no");
  await ask(dir, "--project", "pantry", "--action", "question", "Pick one", "--option", "A", "--option", "B");
  await ask(dir, "--project", "pantry", "--action", "question", "--kind", "approval", "Approve", "--option", "approve");
  const qs = state(dir);
  const line = (q, over) => ({ v: 2, ref: q.ref, ts: new Date().toISOString(), source: "conversation", answer: q.options[0], by: "product-lead:pantry", ...over });
  assert.match(rejectReason(qs[0], line(qs[0])), /deploy/);
  assert.match(rejectReason(qs[2], line(qs[2])), /approval/);
  assert.equal(rejectReason(qs[1], line(qs[1])), null);
  assert.match(rejectReason(qs[1], line(qs[1], { by: "product-lead:meals" })), /own Product Lead/);
  assert.match(rejectReason(qs[1], line(qs[1], { by: "cli:me" })), /own Product Lead/);
  // A dashboard-tier question is never answered by a conversation line, even with a confirm record.
  assert.ok(rejectReason(qs[0], line(qs[0], { confirm: { method: "console", at: "x" } })));
});

test("from-conversation: the Product Lead's allowlist and the sandbox exception", async () => {
  const P = await import("../lib/product-lead.js");
  const c = P.loadCatalogue();
  assert.ok(c.allow.includes("Bash(studio answer from-conversation *)"));
  assert.ok(P.excludedCommands(c, "pantry").includes("studio answer from-conversation *"), "runs outside the sandbox: it writes the question store");
  assert.ok(c.deny.some((r) => r.startsWith("Bash(studio answer set")), "answer set stays denied");
  assert.match(readFileSync("config/product-lead-permissions.json", "utf8"), /Conversation answers for routine questions, Product Director, 2026-12-31 \(approved, Q-24\)[^]*Close it automatically/);
});

test("from-conversation: only a question this product's own Product Lead asked, in a session whose start record says Remote Control", async () => {
  const dir = tmp();
  target(dir);
  const q = (...a) => ask(dir, "--project", "pantry", "--action", "question", ...a);
  await q("Own question", "--option", "A", "--option", "B"); // Q-1: asked by pantry's Product Lead
  await plainAsk(dir, "--project", "pantry", "--action", "question", "Asked by the studio", "--option", "A", "--option", "B"); // Q-2: no askedBy
  await cli(dir, { ...PL, STUDIO_PRODUCT_LEAD_PRODUCT: "meals" }).run("ask", "--project", "pantry", "--action", "question", "Asked by another Product Lead", "--option", "A", "--option", "B"); // Q-3
  libAsk(dir, { project: "pantry", action: "question", summary: "after 3 review rounds, another?", options: ["another round", "hold"], requestKey: "pr:pantry:rounds:abcdef12" }); // Q-4: the worker's kind of question
  libAsk(dir, { project: "pantry", action: "question", kind: "blocker", summary: "A blocker", options: ["A", "B"], askedBy: "product-lead:meals" }); // Q-5: another product's name on it
  // A question stored before askedBy existed: written as the old code did.
  appendLine(paths(dir).questions, { ref: "Q-6", ts: new Date().toISOString(), project: "pantry", kind: "question", action: "question", tier: "chat", summary: "Old question", options: ["A", "B"], status: "open" });
  const c = cli(dir);
  for (const [ref, ans] of [["Q-2", "A"], ["Q-3", "A"], ["Q-4", "another round"], ["Q-5", "A"], ["Q-6", "A"]]) {
    c.reset();
    assert.notEqual(await c.run("answer", "from-conversation", ref, ans), 0, ref);
    assert.match(c.err(), /not asked by this product's Product Lead|asked by the harness/, ref);
    assert.equal(findQuestion(dir, ref).status, "open", ref);
  }
  assert.equal(readLines(paths(dir).answers).length, 0, "nothing written");
  // Forged lines are refused on read too, for every one of them (also a blocker asked by pantry's own Product Lead, if it carried a request key).
  for (const ref of ["Q-2", "Q-3", "Q-4", "Q-5", "Q-6"]) {
    const qq = state(dir).find((x) => x.ref === ref);
    assert.ok(rejectReason(qq, { v: 2, ref, ts: new Date().toISOString(), source: "conversation", answer: qq.options[0], by: "product-lead:pantry" }), ref);
  }
  // No start record, or one without Remote Control: refused even with the right variables.
  const noRec = tmp();
  await ask(noRec, "--project", "pantry", "--action", "question", "Own", "--option", "A", "--option", "B");
  const n = cli(noRec);
  assert.equal(await n.run("answer", "from-conversation", "Q-1", "A"), 2);
  assert.match(n.err(), /no start record with Remote Control/);
  target(noRec, "pantry", false);
  assert.equal(await cli(noRec).run("answer", "from-conversation", "Q-1", "A"), 2);
  assert.equal(findQuestion(noRec, "Q-1").status, "open");
  target(noRec);
  const ok = cli(noRec);
  assert.equal(await ok.run("answer", "from-conversation", "Q-1", "A"), 0, ok.err());
});

test("from-conversation: the worker's own questions never take a conversation answer (askedProblem), at any tier", () => {
  const dir = tmp();
  const expect = { project: "pantry", action: "question", options: ["another round", "hold"], requestKey: "pr:pantry:rounds:abcdef12", head: "after 3 review rounds" };
  const { question } = libAsk(dir, { project: "pantry", action: "question", summary: "pantry: after 3 review rounds, another?", options: expect.options, requestKey: expect.requestKey });
  assert.equal(askedProblem(state(dir)[0], expect), null, "the harness's question, unanswered");
  // Written straight into the store (a forged line): never accepted on read, and askedProblem refuses it anyway.
  appendLine(paths(dir).answers, { v: 2, ref: question.ref, ts: new Date().toISOString(), source: "conversation", answer: "another round", by: "product-lead:pantry" });
  const q = state(dir)[0];
  assert.equal(q.status, "open", "the store does not accept it");
  assert.equal(q.rejected, 1);
  // And if an answer of that source were ever stored as accepted, the worker still refuses it.
  assert.match(askedProblem({ ...q, status: "answered", answer: { source: "conversation", answer: "another round", by: "product-lead:pantry" } }, expect), /recorded by the Product Lead/);
  assert.match(askedProblem({ ...q, tier: "dashboard", answer: { source: "conversation", answer: "approve" } }, { ...expect, dashboard: true }), /recorded by the Product Lead/);
});

test("studio ask records askedBy from the Product Lead session variables only", async () => {
  const dir = tmp();
  await ask(dir, "--project", "pantry", "--action", "question", "Mine");
  await plainAsk(dir, "--project", "pantry", "--action", "question", "Anyone's");
  await cli(dir, { STUDIO_PRODUCT_LEAD_PRODUCT: "pantry" }).run("ask", "--project", "pantry", "--action", "question", "Marker missing");
  const qs = readLines(paths(dir).questions);
  assert.equal(qs[0].askedBy, "product-lead:pantry");
  assert.equal(qs[1].askedBy, undefined);
  assert.equal(qs[2].askedBy, undefined, "STUDIO_AGENT=1 is part of the marker");
  assert.throws(() => libAsk(dir, { project: "pantry", action: "question", summary: "x", askedBy: "product-lead:Bad Name" }), /askedBy/);
});

test("from-conversation: the Director's notice is queued with the answer, or nothing is recorded", async () => {
  const dir = tmp();
  target(dir);
  await ask(dir, "--project", "pantry", "--action", "question", "Pick one", "--option", "A", "--option", "B");
  await ask(dir, "--project", "pantry", "--action", "question", "Pick two", "--option", "A", "--option", "B");
  const notices = () => readLines(paths(dir).outbox).filter((e) => e.kind === "receipt" && /Q-1 answered in the Product Lead's conversation/.test(e.text));
  // The notice cannot be queued (the outbox is a folder): the answer is not recorded, the exit is non-zero, the question stays open.
  const { rmSync, mkdirSync: mk } = await import("node:fs");
  rmSync(paths(dir).outbox, { force: true });
  mk(paths(dir).outbox);
  const c = cli(dir);
  assert.notEqual(await c.run("answer", "from-conversation", "Q-1", "A"), 0);
  assert.match(c.err(), /notice could not be queued, so nothing was recorded/);
  assert.equal(readLines(paths(dir).answers).length, 0);
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  rmSync(paths(dir).outbox, { recursive: true });
  // A crash between the queued notice and the answer line (simulated: the append fails once): the question is open, the
  // notice is queued once, and the retry records the answer without a second notice.
  const { queueReceiptLocked } = await import("../lib/notify.js");
  assert.throws(() => record(dir, { ref: "Q-1", answer: "A", source: "conversation", by: "product-lead:pantry", beforeAppend: (qq, a) => { queueReceiptLocked(paths(dir), { ok: true, ref: "Q-1", project: qq.project, answer: a.answer, via: "conversation", key: "conversation:Q-1" }); throw new Error("crash"); } }), /crash/);
  assert.equal(notices().length, 1, "queued first");
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  const c3 = cli(dir);
  assert.equal(await c3.run("answer", "from-conversation", "Q-1", "A"), 0, c3.err());
  assert.equal(findQuestion(dir, "Q-1").status, "answered");
  assert.equal(notices().length, 1, "no duplicate notice on retry");
});

test("from-conversation: a waiting notice is never merged into the receipt summary, and a retry never records an answer with no notice", async () => {
  const { flush, queueReceipt, queueReceiptLocked, RECEIPT_QUEUE_MAX } = await import("../lib/notify.js");
  const { createHash } = await import("node:crypto");
  const env = { STUDIO_DIRECTOR_TELEGRAM_ID: "111111111", TELEGRAM_BOT_TOKEN: "x" };
  const texts = [];
  const fetchImpl = async (_u, o) => { texts.push(JSON.parse(o.body).text); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  const dir = tmp();
  target(dir);
  await ask(dir, "--project", "pantry", "--action", "question", "Pick one", "--option", "A", "--option", "B");
  const T0 = Date.now();
  const convH = createHash("sha256").update("receipt:conversation:Q-1").digest("hex");
  const sentHashes = () => { try { return JSON.parse(readFileSync(paths(dir).sent, "utf8")).entries.map((e) => e.h); } catch { return []; } };
  const waiting = () => readLines(paths(dir).outbox).filter((e) => e.conv && e.conv.ref === "Q-1");
  // 1. The notice is queued, then the answer line fails to be written.
  assert.throws(() => record(dir, { ref: "Q-1", answer: "A", source: "conversation", by: "product-lead:pantry", beforeAppend: (qq, a) => { queueReceiptLocked(paths(dir), { ok: true, ref: "Q-1", project: qq.project, answer: a.answer, via: "conversation", key: "conversation:Q-1" }, new Date(T0)); throw new Error("crash"); } }, new Date(T0)), /crash/);
  assert.equal(waiting().length, 1);
  // 2. More than RECEIPT_QUEUE_MAX later receipts pile up: the oldest ones are merged, the waiting notice is not.
  for (let i = 0; i < RECEIPT_QUEUE_MAX + 20; i++) queueReceipt(dir, { ok: true, ref: `Q-${i + 100}`, project: "p", answer: "A", key: `k${i}` }, new Date(T0 + (i + 1) * 1000));
  const receipts = readLines(paths(dir).outbox).filter((e) => e.kind === "receipt");
  assert.ok(receipts.some((e) => Number.isInteger(e.merged)), "the older receipts were merged");
  assert.equal(receipts.filter((e) => e.kind === "receipt" && !e.conv).length, RECEIPT_QUEUE_MAX - 1, "the cap holds for the ordinary receipts");
  assert.equal(waiting().length, 1, "the waiting notice is still queued on its own");
  assert.ok(!sentHashes().includes(convH), "its key never goes into sent");
  // 3. The retry records the answer and the notice that was waiting is the one that is delivered, saying that answer.
  const c = cli(dir);
  assert.equal(await c.run("answer", "from-conversation", "Q-1", "B"), 0, c.err());
  assert.equal(findQuestion(dir, "Q-1").status, "answered");
  await flush({ stateDir: dir, env, now: new Date(T0 + 500_000), fetchImpl });
  const mine = texts.filter((t) => /Q-1 answered in the Product Lead's conversation/.test(t));
  assert.equal(mine.length, 1, texts.join("\n").slice(0, 400));
  assert.match(mine[0], /: B\b/);
  assert.ok(!texts.some((t) => /earlier answers were processed/.test(t) && /Q-1\b/.test(t)));
  // Once ready to send (its answer recorded), a conversation notice may be merged like any receipt.
  await ask(dir, "--project", "pantry", "--action", "question", "Pick two", "--option", "A", "--option", "B");
  assert.equal(await cli(dir).run("answer", "from-conversation", "Q-2", "A"), 0);
  for (let i = 0; i < RECEIPT_QUEUE_MAX + 5; i++) queueReceipt(dir, { ok: true, ref: `Q-${i + 900}`, project: "p", answer: "A", key: `m${i}` }, new Date(T0 + 600_000 + i * 1000));
  assert.equal(readLines(paths(dir).outbox).filter((e) => e.conv && e.conv.ref === "Q-2").length, 0, "merged once ready");
  // A key remembered as sent while the question is still open (the state the old merge left behind) refuses the
  // answer: it would be recorded with no notice of its own.
  await ask(dir, "--project", "pantry", "--action", "question", "Pick three", "--option", "A", "--option", "B");
  const h3 = createHash("sha256").update("receipt:conversation:Q-3").digest("hex");
  const doc = JSON.parse(readFileSync(paths(dir).sent, "utf8"));
  doc.entries.push({ h: h3, ts: new Date().toISOString(), state: "sent", receipt: true });
  writeFileSync(paths(dir).sent, `${JSON.stringify(doc)}\n`);
  const answersBefore = readLines(paths(dir).answers).length;
  const r = cli(dir);
  assert.notEqual(await r.run("answer", "from-conversation", "Q-3", "A"), 0);
  assert.match(r.err(), /already recorded as sent[^]*nothing was recorded/);
  assert.equal(readLines(paths(dir).answers).length, answersBefore);
  assert.equal(findQuestion(dir, "Q-3").status, "open");
});

test("from-conversation: a notice is delivered only for the answer that was recorded, and says that answer", async () => {
  const { flush, queueReceiptLocked } = await import("../lib/notify.js");
  const env = { STUDIO_DIRECTOR_TELEGRAM_ID: "111111111", TELEGRAM_BOT_TOKEN: "x" };
  const texts = [];
  const fetchImpl = async (_u, o) => { texts.push(JSON.parse(o.body).text); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  const T = new Date();
  const dir = tmp();
  target(dir);
  await ask(dir, "--project", "pantry", "--action", "question", "Pick one", "--option", "A", "--option", "B");
  // The notice is queued, then the answer line fails to be written: nothing may be delivered while the question is open.
  assert.throws(() => record(dir, { ref: "Q-1", answer: "A", source: "conversation", by: "product-lead:pantry", beforeAppend: (qq, a) => { queueReceiptLocked(paths(dir), { ok: true, ref: "Q-1", project: qq.project, answer: a.answer, via: "conversation", key: "conversation:Q-1" }); throw new Error("crash"); } }), /crash/);
  assert.equal(findQuestion(dir, "Q-1").status, "open");
  await flush({ stateDir: dir, env, now: T, fetchImpl });
  assert.deepEqual(texts, [], "no notice for an answer that was not recorded");
  assert.equal(readLines(paths(dir).outbox).filter((e) => e.conv).length, 1, "it waits");
  // The retry records another answer: exactly one notice, carrying the recorded one.
  const c = cli(dir);
  assert.equal(await c.run("answer", "from-conversation", "Q-1", "B"), 0, c.err());
  await flush({ stateDir: dir, env, now: T, fetchImpl });
  await flush({ stateDir: dir, env, now: T, fetchImpl });
  assert.equal(texts.length, 1);
  assert.match(texts[0], /Q-1 answered in the Product Lead's conversation \(recorded by the Product Lead\): B\b/);
  assert.doesNotMatch(texts[0], /: A\b/);
  // A normal path: one notice.
  await ask(dir, "--project", "pantry", "--action", "question", "Pick two", "--option", "A", "--option", "B");
  assert.equal(await cli(dir).run("answer", "from-conversation", "Q-2", "A"), 0);
  await flush({ stateDir: dir, env, now: T, fetchImpl });
  assert.equal(texts.length, 2);
  assert.match(texts[1], /Q-2 answered in the Product Lead's conversation[^]*: A\b/);
  // A notice whose question the Director answered another way is dropped, never sent.
  await ask(dir, "--project", "pantry", "--action", "question", "Pick three", "--option", "A", "--option", "B");
  assert.throws(() => record(dir, { ref: "Q-3", answer: "A", source: "conversation", by: "product-lead:pantry", beforeAppend: (qq, a) => { queueReceiptLocked(paths(dir), { ok: true, ref: "Q-3", project: qq.project, answer: a.answer, via: "conversation", key: "conversation:Q-3" }); throw new Error("crash"); } }), /crash/);
  record(dir, { ref: "Q-3", answer: "B", source: "console", by: "console", confirm: { method: "console", at: new Date().toISOString() } });
  await flush({ stateDir: dir, env, now: T, fetchImpl });
  assert.equal(texts.length, 2, "dropped");
  assert.equal(readLines(paths(dir).outbox).filter((e) => e.conv && e.conv.ref === "Q-3").length, 0);
});

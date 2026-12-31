// studio answer from-conversation (Product Director, 2026-12-31, Q-24): a Product Lead started with Remote Control records
// what the Director typed in its conversation as the answer to its own routine question, marked as such. Nothing else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findQuestion, paths, readLines, record, rejectReason, state, CONVERSATION_LABEL } from "../lib/director.js";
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
const ask = (dir, ...a) => cli(dir, { STUDIO_CHANNEL: "none" }).run("ask", ...a);

test("from-conversation: the happy path records a marked answer, lists it everywhere and queues the notice", async () => {
  const dir = tmp();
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

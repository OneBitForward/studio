// The Director's actions in Studio Console: answering and withdrawing questions (Questions page) and
// confirming a repository check (POST /repos/confirm). A real question store in a temporary state folder;
// the page reads it through a stub studio that runs the real `studio questions` (lib/director-cli.js).
// No code anywhere; the session, CSRF token and same-origin check keep other websites out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
import { ask, findQuestion, paths, readLines, record, withdraw } from "../lib/director.js";
import { checkAll } from "../lib/repos.js";
import { approvalProblems } from "../lib/product.js";
import { confirmRepoCheck } from "../lib/confirm-cli.js";
import * as C from "../lib/confirmations.js";
import { rules, catalogue, fakeGh, healthyRoutes, ok, err, PRODUCT, HARNESS } from "./repo-fixtures.js";

const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
const HOSTILE = '<script>alert("x")</script> & \'q\'';
const T0 = Date.parse("2026-12-29T10:00:00.000Z");
const DAY = 86_400_000;
const DIRECTOR_CLI = resolve("lib/director-cli.js");

let dir, stateDir, server, port, cookie, csrf;
let confirmRoutes = null; // GitHub as the confirm route's live re-check sees it (null: healthy)
const info = (over = {}) => ok({ id: 4242, owner: { id: 77 }, default_branch: "main", visibility: "public", private: false, security_and_analysis: null, delete_branch_on_merge: true, ...over });

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const here = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
fs.appendFileSync(here + "/calls.log", JSON.stringify(a) + "\\n");
if (a[0] === "questions") {
  const r = spawnSync(process.execPath, [${JSON.stringify(DIRECTOR_CLI)}, ...a], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: ${JSON.stringify(join(dir, "state"))} }, encoding: "utf8" });
  process.stdout.write(r.stdout); process.exit(r.status);
}
if (a[0] === "repo" && a[1] === "check") { process.stdout.write(fs.existsSync(here + "/report.json") ? fs.readFileSync(here + "/report.json", "utf8") : "x"); process.exit(0); }
if (a[0] === "config" && a[1] === "list") {
  const channel = fs.existsSync(here + "/channel") ? fs.readFileSync(here + "/channel", "utf8") : "none";
  process.stdout.write(JSON.stringify([{ key: "STUDIO_REPOS", kind: "text", value: ${JSON.stringify(PRODUCT)}, default: "", description: "Repos", cliOnly: true }, { key: "STUDIO_CHANNEL", kind: "enum", value: channel, default: "telegram", description: "Channel", cliOnly: true }]));
  process.exit(0);
}
process.exit(0);
`);
  chmodSync(stub, 0o755);
  return stub;
}
const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", fail);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const origin = () => `http://127.0.0.1:${port}`;
function post(path, fields, headers = {}) {
  const body = new URLSearchParams({ csrf, ...fields }).toString();
  return request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin(), "Sec-Fetch-Site": "same-origin", ...headers }, body });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-q-"));
  chmodSync(dir, 0o700);
  stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  server = createServer({
    studioCommand: UNLINKED, studioBin: writeStub(), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS,
    stateDir, now: () => T0,
    repoConfirm: (args) => confirmRepoCheck({ ...args, gh: fakeGh(confirmRoutes ?? healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() })), rules, catalogue, harness: HARNESS }),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
  ask(stateDir, { project: "reminders", action: "question", summary: "First question" }, new Date(T0));
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/questions")).body)[1];
});
after(() => server.close());

// Each test uses its own refs, asked into the one store.
const askOne = (q) => ask(stateDir, { project: "reminders", action: "question", ...q }, new Date(T0)).question.ref;
const answers = (ref) => readLines(paths(stateDir).answers).filter((a) => a.ref === ref);

test("answer by option (chat tier): one click; labels with a capital first letter, the first option primary; recorded from the Console with its provenance", async () => {
  const ref = askOne({ summary: "Spec and prototype for notes ready", options: ["approve", "changes"], tier: "chat" });
  const page = (await request("/questions")).body;
  const card = page.slice(page.indexOf(`<code>${ref}</code>`));
  assert.match(card, /<button type="submit" name="answer" value="approve" class="ob-button ob-button--primary">Approve<\/button><button type="submit" name="answer" value="changes" class="ob-button ob-button--secondary">Changes<\/button>/);
  const r = await post("/questions/answer", { ref, answer: "approve" });
  assert.equal(r.status, 303, r.body);
  assert.equal(r.headers.location, "/questions?done=answered");
  const [a] = answers(ref);
  assert.deepEqual(a, { v: 2, ref, ts: new Date(T0).toISOString(), source: "console", answer: "approve", by: "console", confirm: { method: "console", at: new Date(T0).toISOString() } });
  assert.equal(findQuestion(stateDir, ref).answer.answer, "approve");
  assert.match((await request("/questions?done=answered")).body, /Answer recorded\./);
  // A plain approve (no fingerprint from studio product approval request) never satisfies a gate, wherever it was
  // answered (test/approvals.test.js covers a fingerprinted approval answered in the Console).
  const stages = [{ stage: "Spec and prototype", approval: ref }];
  assert.match(approvalProblems(stages, "reminders", stateDir)[0].message, /asked without a fingerprint of what it approves/);
});

test("answer refusals: an option not offered, empty or too long text, answered, withdrawn, unknown and bad refs; nothing is written", async () => {
  const opt = askOne({ summary: "Pick a time", options: ["08:00", "09:00"] });
  const free = askOne({ summary: "What should change?" });
  for (const [fields, status, re] of [
    [{ ref: opt, answer: "10:00" }, 400, /not one of the options/],
    [{ ref: opt, answer: "1" }, 400, /not one of the options/, "no numbers, no case folding: exactly an option"],
    [{ ref: opt, answer: "08:00 " }, 400, /not one of the options/],
    [{ ref: opt }, 400, /not one of the options/],
    [{ ref: free, answer: "   " }, 400, /Type an answer first/],
    [{ ref: free, answer: "x".repeat(1001) }, 400, /longer than 1000 characters/],
    [{ ref: free, answer: `token ghp_${"a1B2".repeat(8)}` }, 400, /looks like it contains a secret/],
    [{ ref: "Q-99999", answer: "x" }, 404, /There is no question Q-99999/],
    [{ ref: `Q-1${HOSTILE}`, answer: "x" }, 400, /not a question reference/],
    [{ answer: "x" }, 400, /not a question reference/],
  ]) {
    const r = await post("/questions/answer", fields);
    assert.equal(r.status, status, JSON.stringify(fields));
    assert.match(r.body, re);
    assert.ok(!r.body.includes("<script>alert"));
  }
  assert.deepEqual(answers(opt).concat(answers(free)), []);
  // 1000 characters exactly is fine; CRLF from the text box is stored as LF.
  assert.equal((await post("/questions/answer", { ref: free, answer: `line one\r\n${"y".repeat(990)}` })).status, 303);
  assert.equal(answers(free)[0].answer, `line one\n${"y".repeat(990)}`);
  // Already answered, and withdrawn: refused with 409, no second line.
  const again = await post("/questions/answer", { ref: free, answer: "more" });
  assert.equal(again.status, 409);
  assert.match(again.body, /already answered, so it cannot be answered again/);
  assert.equal(answers(free).length, 1);
  const gone = askOne({ summary: "Gone" });
  withdraw(stateDir, { ref: gone, confirm: { method: "cli", at: new Date(T0).toISOString(), pid: 1, uid: 1 } }, new Date(T0));
  const w = await post("/questions/answer", { ref: gone, answer: "x" });
  assert.equal(w.status, 409);
  assert.match(w.body, /already withdrawn/);
  assert.deepEqual(answers(gone), []);
});

test("high-stakes: the first POST only shows the confirm page; the second records; Telegram never counts", async () => {
  const ref = askOne({ action: "deploy", summary: `Launch notes to production ${HOSTILE}`, options: ["approve", "changes"], link: "https://example.com/pr/9" });
  assert.equal(findQuestion(stateDir, ref).tier, "dashboard");
  // Telegram's answer does not count for it.
  assert.match(record(stateDir, { ref, answer: "approve", source: "telegram" }, new Date(T0)).reason, /cannot be answered from Telegram/);
  const step = await post("/questions/answer", { ref, answer: "approve" });
  assert.equal(step.status, 200);
  assert.match(step.body, /<h1 class="studio-title">Confirm your answer to Q-\d+<\/h1>/);
  assert.match(step.body, /Launch notes to production &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;/);
  assert.ok(!step.body.includes("<script>alert"));
  assert.match(step.body, /<dt>Action<\/dt><dd><code>deploy<\/code><\/dd>/);
  assert.match(step.body, /<dt>Link<\/dt><dd><code>https:\/\/example.com\/pr\/9<\/code><\/dd>/);
  assert.match(step.body, /<dt>Your answer<\/dt><dd><strong class="studio-confirm__answer">approve<\/strong><\/dd>/);
  assert.match(step.body, /<input type="hidden" name="answer" value="approve"><input type="hidden" name="step" value="confirm">\s*<div class="ob-field studio-note"><label class="ob-field__label" for="note-confirm">Add a note \(optional\)<\/label>[^]*?<div class="studio-confirm__actions"><button type="submit" class="ob-button ob-button--primary">Confirm Approve<\/button>/);
  assert.match(step.body, new RegExp(`name="csrf" value="${csrf}"`));
  assert.match(step.body, /<a class="ob-button ob-button--ghost" href="\/questions">Cancel<\/a>/);
  assert.equal(findQuestion(stateDir, ref).status, "open", "nothing recorded by the first step");
  assert.equal(answers(ref).filter((a) => a.source === "console").length, 0);
  // A wrong step value is the first step again.
  assert.equal((await post("/questions/answer", { ref, answer: "approve", step: "yes" })).status, 200);
  // The confirm step re-checks the answer too.
  assert.equal((await post("/questions/answer", { ref, answer: "ship it", step: "confirm" })).status, 400);
  const done = await post("/questions/answer", { ref, answer: "approve", step: "confirm" });
  assert.equal(done.status, 303);
  const q = findQuestion(stateDir, ref);
  assert.equal(q.answer.source, "console");
  assert.equal(q.answer.answer, "approve");
  // A plain deploy approve from the Console passes every question check but carries no fingerprint, so the gate
  // is not satisfied (test/approvals.test.js covers a fingerprinted launch approval from the Console).
  assert.match(approvalProblems([{ stage: "Launch", approval: ref }], "reminders", stateDir)[0].message, /asked without a fingerprint of what it approves/);
  // A free-text high-stakes answer is shown in full on the confirm page, escaped.
  const spend = askOne({ action: "spend", summary: "Budget for the beta?" });
  const s = await post("/questions/answer", { ref: spend, answer: `Up to 50 EUR ${HOSTILE}` });
  assert.equal(s.status, 200);
  assert.match(s.body, /<strong class="studio-confirm__answer">Up to 50 EUR &lt;script&gt;/);
  assert.match(s.body, /<button type="submit" class="ob-button ob-button--primary">Confirm answer<\/button>/);
  assert.match(s.body, /<input type="hidden" name="answer" value="Up to 50 EUR &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;">/);
  assert.ok(!s.body.includes("<script>alert"));
});

// Anything Telegram cannot answer asks twice: every way a question becomes dashboard tier gets the confirm
// step, and a direct POST without step=confirm records nothing. Chat-tier questions take one POST.
test("asks twice for every dashboard-tier question (action, approval kind, wording, explicit tier, unknown action); chat tier once", async () => {
  // A question stored without an action (written by an older harness or by hand) is dashboard tier.
  const unknownRef = askOne({ summary: "Old-style question", options: ["yes", "no"] });
  const p = paths(stateDir);
  const lines = readFileSync(p.questions, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const stored = lines.find((q) => q.ref === unknownRef);
  delete stored.action;
  writeFileSync(p.questions, lines.map((q) => JSON.stringify(q)).join("\n") + "\n");
  const cases = [
    ["declared high-stakes action", askOne({ action: "migration", summary: "Move the reminders table", options: ["approve", "changes"] })],
    ["approval kind", askOne({ kind: "approval", summary: "Spec for notes ready", options: ["approve", "changes"] })],
    ["raised by the wording", askOne({ summary: "Publish the notes repository?", options: ["approve", "changes"] })],
    ["raised explicitly", askOne({ summary: "Pick the colour", options: ["blue", "green"], tier: "dashboard" })],
    ["unknown action", unknownRef],
  ];
  const page = (await request("/questions")).body;
  for (const [why, ref] of cases) {
    const q = findQuestion(stateDir, ref);
    assert.equal(q.tier, "dashboard", why);
    const card = page.slice(page.indexOf(`<code>${ref}</code>`)).split("</li>")[0];
    assert.match(card, /Telegram cannot answer it, so it asks twice/, why);
    assert.doesNotMatch(card, /studio-answer__options[^]*ob-button--primary/, `${why}: every option secondary`);
    const [first] = q.options;
    const step = await post("/questions/answer", { ref, answer: first });
    assert.equal(step.status, 200, why);
    assert.match(step.body, /Confirm your answer to/, why);
    for (const s of [undefined, "", "Confirm", "yes"]) {
      const r = await post("/questions/answer", { ref, answer: first, ...(s === undefined ? {} : { step: s }) });
      assert.equal(r.status, 200, `${why}: step=${s} is the first step again`);
    }
    assert.deepEqual(answers(ref), [], `${why}: a direct POST without step=confirm records nothing`);
    assert.equal((await post("/questions/answer", { ref, answer: first, step: "confirm" })).status, 303, why);
    assert.equal(findQuestion(stateDir, ref).answer.answer, first, why);
  }
  // Chat tier: one POST records, and its card says Telegram can answer it.
  const chat = askOne({ summary: "Which name do you like?", options: ["Notes", "Jot"] });
  assert.equal(findQuestion(stateDir, chat).tier, "chat");
  const fresh = (await request("/questions")).body;
  const chatCard = fresh.slice(fresh.indexOf(`<code>${chat}</code>`)).split("</li>")[0];
  assert.match(chatCard, /value="Notes" class="ob-button ob-button--primary">Notes<\/button><button type="submit" name="answer" value="Jot" class="ob-button ob-button--secondary">Jot</);
  assert.match(chatCard, /Or answer in Telegram/);
  assert.equal((await post("/questions/answer", { ref: chat, answer: "Jot" })).status, 303);
  assert.equal(findQuestion(stateDir, chat).answer.answer, "Jot");
});

// ---------- the Director's note with an answer ----------

const cardOf = (page, ref) => page.slice(page.indexOf(`<code>${ref}</code>`)).split("</li>")[0];

test("note: every question with options has an optional note field above its buttons, kept as a browser draft; the hint names the options it is for", async () => {
  const spec = askOne({ summary: "Spec ready", options: ["approve", "changes"] });
  const spend = askOne({ action: "spend", summary: "Buy a domain?", options: ["Approve", "Decline"] });
  const plain = askOne({ summary: "Pick a time", options: ["08:00", "09:00"] });
  const free = askOne({ summary: "Anything else?" });
  const page = (await request("/questions")).body;
  const ts = Date.parse(findQuestion(stateDir, spec).ts);
  const card = cardOf(page, spec);
  assert.match(card, new RegExp(`<form method="post" action="/questions/answer" class="studio-answer" data-draft="question:${spec}:${ts}"`));
  // The field comes before the buttons (in the same form, so a click sends both), and is never required.
  assert.match(card, new RegExp(`<label class="ob-field__label" for="note-${spec}">Add a note \\(optional\\)</label>\n<textarea class="ob-textarea studio-note__text" id="note-${spec}" name="note" rows="2" maxlength="1000" aria-describedby="note-${spec}-hint"></textarea>[^]*<div class="studio-answer__options"`));
  assert.doesNotMatch(card.slice(card.indexOf("studio-note"), card.indexOf("</textarea>")), /required/);
  assert.match(card, /Sent with the option you choose, up to 1000 characters\. Choosing Changes\? Say what should change\./);
  assert.match(cardOf(page, spend), /Choosing Decline\? Say why\./);
  assert.match(cardOf(page, plain), /Sent with the option you choose, up to 1000 characters\. Changes means none of these as asked: say what should change \(needed\)\.<\/p>/);
  assert.doesNotMatch(card, /Changes means none of these/, "a question with its own changes option gets no reserved one");
  // A free-text question has no separate note: its answer is the text.
  assert.doesNotMatch(cardOf(page, free), /name="note"/);
});

test("note: chat tier: approve with a note is one click; changes without a note asks what should change; with a note it is one click", async () => {
  const a = askOne({ summary: "Spec A", options: ["approve", "changes"] });
  const r1 = await post("/questions/answer", { ref: a, answer: "approve", note: "Nice work.\r\nShip it." });
  assert.equal(r1.status, 303);
  assert.deepEqual([answers(a)[0].answer, answers(a)[0].note], ["approve", "Nice work.\nShip it."]);
  // An empty or blank note is no note.
  const b = askOne({ summary: "Spec B", options: ["approve", "changes"] });
  assert.equal((await post("/questions/answer", { ref: b, answer: "approve", note: "  \r\n " })).status, 303);
  assert.ok(!("note" in answers(b)[0]));
  // Changes without a note: the second page; nothing recorded until it is sent, with or without a note.
  const c = askOne({ summary: `Spec C ${HOSTILE}`, options: ["approve", "changes"] });
  const step = await post("/questions/answer", { ref: c, answer: "changes" });
  assert.equal(step.status, 200);
  assert.match(step.body, /<h1 class="studio-title">Your answer to Q-\d+<\/h1>/);
  assert.doesNotMatch(step.body, /High-stakes/);
  assert.match(step.body, /<label class="ob-field__label" for="note-confirm">What should change\?<\/label>/);
  assert.match(step.body, /Optional\. Up to 1000 characters\. It goes with your answer, which stays <strong>Changes<\/strong>\./);
  assert.match(step.body, /<button type="submit" class="ob-button ob-button--primary">Send Changes<\/button>/);
  assert.match(step.body, new RegExp(`data-draft="question:${c}:\\d+" data-draft-server`), "the same draft as the card; what the server sent wins");
  assert.ok(!step.body.includes("<script>alert"));
  assert.deepEqual(answers(c), []);
  assert.equal((await post("/questions/answer", { ref: c, answer: "changes", step: "confirm", note: "Fewer steps." })).status, 303);
  assert.deepEqual([answers(c)[0].answer, answers(c)[0].note], ["changes", "Fewer steps."]);
  const d = askOne({ summary: "Spec D", options: ["approve", "changes"] });
  assert.equal((await post("/questions/answer", { ref: d, answer: "changes" })).status, 200);
  assert.equal((await post("/questions/answer", { ref: d, answer: "changes", step: "confirm" })).status, 303, "the note stays optional");
  assert.deepEqual([answers(d)[0].answer, "note" in answers(d)[0]], ["changes", false]);
  // With a note typed on the card: one click.
  const e = askOne({ summary: "Spec E", options: ["approve", "changes"] });
  assert.equal((await post("/questions/answer", { ref: e, answer: "changes", note: "Use the blue accent." })).status, 303);
  assert.deepEqual([answers(e)[0].answer, answers(e)[0].note], ["changes", "Use the blue accent."]);
  // A note can never pick or change the option: an answer that is not an option is refused, whatever the note.
  const f = askOne({ summary: "Spec F", options: ["approve", "changes"] });
  assert.equal((await post("/questions/answer", { ref: f, answer: "", note: "approve" })).status, 400);
  assert.equal((await post("/questions/answer", { ref: f, answer: "changes: approve", note: "approve", step: "confirm" })).status, 400);
  assert.deepEqual(answers(f), []);
});

test("note: dashboard tier: the confirm page carries the card's note (escaped) and the option's label; Decline asks why", async () => {
  const ref = askOne({ action: "spend", summary: "Buy the domain?", options: ["Approve", "Decline"] });
  const step = await post("/questions/answer", { ref, answer: "Approve", note: `Max 15 EUR ${HOSTILE}` });
  assert.equal(step.status, 200);
  assert.match(step.body, /Confirm your answer to/);
  assert.match(step.body, /<label class="ob-field__label" for="note-confirm">Add a note \(optional\)<\/label>/);
  assert.match(step.body, /<textarea class="ob-textarea studio-note__text" id="note-confirm" name="note" rows="2" maxlength="1000" aria-describedby="note-confirm-hint">Max 15 EUR &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;<\/textarea>/);
  assert.ok(!step.body.includes("<script>alert"));
  assert.deepEqual(answers(ref), []);
  assert.equal((await post("/questions/answer", { ref, answer: "Approve", note: `Max 15 EUR ${HOSTILE}`, step: "confirm" })).status, 303);
  assert.deepEqual([answers(ref)[0].answer, answers(ref)[0].note], ["Approve", `Max 15 EUR ${HOSTILE}`]);
  const no = askOne({ action: "spend", summary: "Buy the other domain?", options: ["Approve", "Decline"] });
  const why = await post("/questions/answer", { ref: no, answer: "Decline" });
  assert.match(why.body, /for="note-confirm">Why\?<\/label>/);
  assert.match(why.body, />Confirm Decline<\/button>/);
  // The history shows the answer and the note under it, escaped, line breaks kept.
  const page = (await request("/questions")).body;
  const item = page.slice(page.indexOf(`<code>${ref}</code>`)).split("</li>")[0];
  assert.match(item, /<span class="studio-history__answer">Answer: <strong>Approve<\/strong><\/span><span class="studio-history__note"><span class="ob-text-secondary">Your note:<\/span> Max 15 EUR &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;<\/span>/);
  assert.ok(!page.includes("<script>alert"));
});

test("note: refused when too long, secret-looking or with control characters, before any page; nothing is written; a long non-Latin note fits the body limit", async () => {
  const ref = askOne({ summary: "Spec G", options: ["approve", "changes"] });
  for (const [note, re] of [
    ["n".repeat(1001), /The note is too long \(1001 &gt; 1000 characters\)/],
    [`here ${"ghp_" + "a1B2".repeat(8)}`, /The note looks like it contains a secret/],
    ["bad\u0007bell", /The note must not contain control characters/],
  ]) {
    for (const step of [undefined, "confirm"]) {
      const r = await post("/questions/answer", { ref, answer: "changes", note, ...(step ? { step } : {}) });
      assert.equal(r.status, 400, `${note.slice(0, 20)} ${step}`);
      assert.match(r.body, re);
      assert.match(r.body, /data-draft-refused="question:"/, "says whether the draft is saved in this browser");
    }
  }
  assert.deepEqual(answers(ref), []);
  const long = "あ".repeat(1000);
  const r = await post("/questions/answer", { ref, answer: "changes", note: long });
  assert.equal(r.status, 303, "about 9 KB once encoded: within the answer route's body limit");
  assert.equal(answers(ref)[0].note, long);
});

test("changes (reserved): a Changes button on every card without its own; it asks what should change (needed) and records changes with the note", async () => {
  const plain = askOne({ summary: "Automate the export?", options: ["Build it", "Keep manual"] });
  const own = askOne({ summary: "Spec ready", options: ["approve", "changes"] });
  const free = askOne({ summary: "What should the product be called?" });
  const page = (await request("/questions")).body;
  assert.match(cardOf(page, plain), /value="Keep manual" class="ob-button ob-button--secondary">Keep manual<\/button><button type="submit" name="answer" value="changes" class="ob-button ob-button--secondary">Changes<\/button><\/div>/);
  assert.equal(cardOf(page, own).match(/>Changes</g).length, 1, "no duplicate next to the asker's own changes");
  assert.match(cardOf(page, free), /<div class="studio-answer__options"><button type="submit" class="ob-button ob-button--primary">Send<\/button><button type="submit" name="changes" value="1" formnovalidate class="ob-button ob-button--secondary">Changes<\/button><\/div>/);
  // Changes without a note: the note page, with the note needed.
  const step = await post("/questions/answer", { ref: plain, answer: "changes" });
  assert.equal(step.status, 200);
  assert.match(step.body, /<label class="ob-field__label" for="note-confirm">What should change\?<\/label>\n<textarea class="ob-textarea studio-note__text" id="note-confirm" name="note" rows="2" maxlength="1000" required/);
  assert.match(step.body, /Needed, up to 1000 characters\. Changes means none of the options as asked/);
  assert.match(step.body, />Send Changes<\/button>/);
  assert.deepEqual(answers(plain), []);
  // Sending it without a note (no browser check): refused, nothing written.
  const empty = await post("/questions/answer", { ref: plain, answer: "changes", step: "confirm", note: "   " });
  assert.equal(empty.status, 400);
  assert.match(empty.body, /Changes needs a note saying what should change/);
  assert.deepEqual(answers(plain), []);
  assert.equal((await post("/questions/answer", { ref: plain, answer: "changes", step: "confirm", note: "Neither: buy the plugin." })).status, 303);
  assert.deepEqual([answers(plain)[0].answer, answers(plain)[0].note], ["changes", "Neither: buy the plugin."]);
  // With the card's note: one click on a chat-tier question.
  const quick = askOne({ summary: "Pick a host", options: ["A", "B"] });
  assert.equal((await post("/questions/answer", { ref: quick, answer: "changes", note: "Neither, use C." })).status, 303);
  assert.equal(answers(quick)[0].answer, "changes");
  // A free-text question: Changes (changes=1) takes what was typed in the box as the note's first draft.
  const fstep = await post("/questions/answer", { ref: free, changes: "1", answer: `Not yet ${HOSTILE}` });
  assert.equal(fstep.status, 200);
  assert.match(fstep.body, /<input type="hidden" name="answer" value="changes">/);
  assert.match(fstep.body, /required aria-describedby="note-confirm-hint">Not yet &lt;script&gt;/);
  assert.match(fstep.body, /Changes means none of this as asked/);
  assert.doesNotMatch(fstep.body, /class="studio-confirm__form" data-draft=/, "no draft here: the card's draft holds its answer box");
  assert.ok(!fstep.body.includes("<script>alert"));
  assert.equal((await post("/questions/answer", { ref: free, answer: "changes", step: "confirm", note: "Ask after the brief." })).status, 303);
  assert.deepEqual([answers(free)[0].answer, answers(free)[0].note], ["changes", "Ask after the brief."]);
  // "changes" typed as a free-text answer is the Director's Changes too, so it needs the note.
  const typed = askOne({ summary: "Anything else?" });
  assert.equal((await post("/questions/answer", { ref: typed, answer: "Changes" })).status, 200);
  assert.deepEqual(answers(typed), []);
  // A question with its own changes option: the reserved one is not offered, so changes=1 picks nothing new.
  assert.equal((await post("/questions/answer", { ref: own, answer: "changes", note: "Tighter copy." })).status, 303);
  assert.equal(answers(own)[0].answer, "changes");
});

test("changes (reserved) on a dashboard-tier question: the confirm page asks what should change; Confirm records; history shows it", async () => {
  const ref = askOne({ action: "deploy", summary: "Ship v2 to production?", options: ["approve", "hold"] });
  const step = await post("/questions/answer", { ref, answer: "changes", note: "Ship v1.9 first." });
  assert.equal(step.status, 200);
  assert.match(step.body, /Confirm your answer to/);
  assert.match(step.body, /for="note-confirm">What should change\?<\/label>[^]*required[^]*>Ship v1\.9 first\.<\/textarea>/);
  assert.match(step.body, />Confirm Changes<\/button>/);
  assert.deepEqual(answers(ref), []);
  assert.equal((await post("/questions/answer", { ref, answer: "changes", note: "Ship v1.9 first.", step: "confirm" })).status, 303);
  const page = (await request("/questions")).body;
  assert.match(page.slice(page.indexOf(`<code>${ref}</code>`)).split("</li>")[0], /Answer: <strong>changes<\/strong><\/span><span class="studio-history__note"><span class="ob-text-secondary">Your note:<\/span> Ship v1\.9 first\.<\/span>/);
});

test("withdraw: optional reason, recorded from the Console; the notice step follows the channel; refusals", async () => {
  const ref = askOne({ summary: "Old question" });
  const r = await post("/questions/withdraw", { ref, reason: `throwaway ${HOSTILE}\u001b[2K` });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/questions?done=withdrawn");
  const q = findQuestion(stateDir, ref);
  assert.equal(q.status, "withdrawn");
  assert.deepEqual(q.withdrawn, { ts: new Date(T0).toISOString(), by: "console", reason: `throwaway ${HOSTILE} [2K`, noticeDone: true });
  const line = readLines(paths(stateDir).withdrawals).find((w) => w.ref === ref && w.confirm);
  assert.deepEqual(line.confirm, { method: "console", at: new Date(T0).toISOString() });
  const page = (await request("/questions?done=withdrawn")).body;
  assert.match(page, /Question withdrawn\./);
  assert.match(page, /reason: throwaway &lt;script&gt;/, "the history shows the reason, escaped");
  assert.ok(!page.includes("<script>alert"));
  // Again: refused, nothing more written.
  const n = readLines(paths(stateDir).withdrawals).length;
  const again = await post("/questions/withdraw", { ref });
  assert.equal(again.status, 409);
  assert.match(again.body, /already withdrawn/);
  assert.equal(readLines(paths(stateDir).withdrawals).length, n);
  // Answered: settled.
  const answered = askOne({ summary: "Settled" });
  await post("/questions/answer", { ref: answered, answer: "yes" });
  const s = await post("/questions/withdraw", { ref: answered });
  assert.equal(s.status, 409);
  assert.match(s.body, /already answered, so it is settled/);
  // Reasons: too long, secret-looking; unknown refs; no reason at all is fine.
  const open = askOne({ summary: "Still open" });
  assert.equal((await post("/questions/withdraw", { ref: open, reason: "x".repeat(201) })).status, 400);
  const secret = await post("/questions/withdraw", { ref: open, reason: `ghp_${"a1B2".repeat(8)}` });
  assert.equal(secret.status, 400);
  assert.match(secret.body, /looks like it contains a secret/);
  assert.equal((await post("/questions/withdraw", { ref: "Q-99999" })).status, 404);
  assert.equal(findQuestion(stateDir, open).status, "open");
  // Telegram channel on: the notice step queues to the outbox (the ping was never sent, so it is taken off).
  writeFileSync(join(dir, "channel"), "telegram");
  assert.equal((await post("/questions/withdraw", { ref: open })).status, 303);
  assert.equal(findQuestion(stateDir, open).withdrawn.noticeDone, true);
  writeFileSync(join(dir, "channel"), "none");
  // The notice step fails (outbox not writable): the withdrawal stands, a fixed toast says what to do.
  const failing = askOne({ summary: "Notice fails" });
  writeFileSync(join(dir, "channel"), "telegram");
  rmSync(paths(stateDir).outbox, { force: true });
  mkdirSync(paths(stateDir).outbox);
  const nf = await post("/questions/withdraw", { ref: failing });
  assert.equal(nf.headers.location, "/questions?done=withdrawn-unsent");
  assert.equal(findQuestion(stateDir, failing).status, "withdrawn");
  assert.match((await request("/questions?done=withdrawn-unsent")).body, /could not be queued/);
  rmSync(paths(stateDir).outbox, { recursive: true });
  // A repeat from the Console finishes only the notice step.
  assert.equal((await post("/questions/withdraw", { ref: failing })).headers.location, "/questions?done=withdrawn");
  assert.equal(findQuestion(stateDir, failing).withdrawn.noticeDone, true);
  assert.equal(readLines(paths(stateDir).withdrawals).filter((w) => w.ref === failing && w.confirm).length, 1);
  writeFileSync(join(dir, "channel"), "none");
});

test("other websites cannot drive the routes: no session 401, wrong CSRF or Origin 403, cross-site 403, GET 405", async () => {
  const ref = askOne({ summary: "Guarded", options: ["approve", "changes"] });
  for (const path of ["/questions/answer", "/questions/withdraw", "/repos/confirm"]) {
    const fields = { ref, answer: "approve", repo: PRODUCT, check: "secret-scanning" };
    assert.equal((await post(path, { ...fields, csrf: "0".repeat(64) })).status, 403, `${path} wrong csrf`);
    const noCsrf = new URLSearchParams(fields).toString();
    assert.equal((await request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(noCsrf), Origin: origin() }, body: noCsrf })).status, 403, `${path} no csrf`);
    assert.equal((await post(path, fields, { Origin: "http://evil.example" })).status, 403, `${path} origin`);
    assert.equal((await post(path, fields, { Origin: undefined })).status, 403, `${path} no origin`);
    assert.equal((await post(path, fields, { "Sec-Fetch-Site": "cross-site" })).status, 403, `${path} cross-site`);
    assert.equal((await post(path, fields, { "Sec-Fetch-Site": "same-site", Origin: origin() })).status, 403, `${path} same-site`);
    assert.equal((await post(path, fields, { Cookie: undefined })).status, 401, `${path} no session`);
    const get = await request(path);
    assert.equal(get.status, 405, `${path} GET`);
    assert.equal(get.headers.allow, "POST");
  }
  assert.equal(findQuestion(stateDir, ref).status, "open");
  assert.equal(C.loadValid(stateDir, T0).length, 0);
});

test("without a state folder the routes refuse; nothing falls back to a default folder", async () => {
  const s = createServer({ studioCommand: UNLINKED, studioBin: join(dir, "studio"), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS, stateDir: null });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  const req = (path, opts = {}) => new Promise((done) => {
    const h = http.request({ host: "127.0.0.1", port: p, path, method: opts.method ?? "GET", headers: { Host: `127.0.0.1:${p}`, ...opts.headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: data }));
    });
    if (opts.body) h.write(opts.body);
    h.end();
  });
  const c = (await req(`/?k=${s.launchKey}`)).headers["set-cookie"][0].split(";")[0];
  const token = /name="csrf" value="([0-9a-f]+)"/.exec((await req("/questions", { headers: { Cookie: c } })).body)[1];
  for (const path of ["/questions/answer", "/questions/withdraw", "/repos/confirm"]) {
    const body = new URLSearchParams({ csrf: token, ref: "Q-1", answer: "x", repo: PRODUCT, check: "secret-scanning" }).toString();
    const r = await req(path, { method: "POST", headers: { Cookie: c, Origin: `http://127.0.0.1:${p}`, "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) }, body });
    assert.equal(r.status, 503, path);
    assert.match(r.body, /started without its state folder/);
  }
  s.close();
});

test("POST /repos/confirm: Mark as checked on the repository page; the CLI's confirm function; the page shows it at once", async () => {
  // The kept repository result, as `studio repo check --json` gives it before anything is confirmed.
  const gh = fakeGh(healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() }));
  writeFileSync(join(dir, "report.json"), JSON.stringify(await checkAll([PRODUCT], { gh, rules, catalogue, harness: HARNESS, now: () => new Date(T0) })));
  await server.health.repos.refresh();
  const pageUrl = `/health/repos/${PRODUCT}`;
  const before = (await request(pageUrl)).body;
  const row = (html, id) => new RegExp(`<li class="studio-page-check" data-status="[^"]*"[^>]* data-key="${id}" id="check-${id}">[^]*?</details>[^]*?</li>`).exec(html)[0];
  assert.match(row(before, "secret-scanning"), /<button type="submit" class="ob-button ob-button--primary">Mark as checked<\/button><\/form>/);
  assert.match(row(before, "secret-scanning"), /data-needs-you/);
  assert.doesNotMatch(before, /confirmed by you/);
  // A manual re-check just ran, so another one would be throttled: the confirmation must not depend on it.
  assert.equal((await server.health.repos.refresh({ manual: true })).throttled, true);
  const r = await post("/repos/confirm", { repo: PRODUCT, check: "secret-scanning" });
  assert.equal(r.status, 303, r.body);
  assert.equal(r.headers.location, `/health/repos/${PRODUCT}?done=confirmed#check-secret-scanning`);
  const [rec] = C.loadValid(stateDir, T0);
  assert.equal(rec.checkId, "secret-scanning");
  assert.equal(rec.confirmedAt, new Date(T0).toISOString());
  assert.equal(rec.expiresAt, new Date(T0 + 90 * DAY).toISOString());
  const line = JSON.parse(readFileSync(C.confirmationPaths(stateDir).audit, "utf8").trim().split("\n").at(-1));
  assert.deepEqual([line.action, line.via], ["confirm", "console"], "the audit says it came from the Console");
  // The page shows the mark at once, the counts change, and the fixed notice says what happened.
  const after = (await request(`${pageUrl}?done=confirmed`)).body;
  const done = row(after, "secret-scanning");
  assert.match(done, /data-confirmed/);
  assert.match(done, /Confirmed by the Director/);
  assert.doesNotMatch(done, /Mark as checked/);
  assert.match(after, /1 confirmed by you/);
  assert.match(after, /Marked as checked\./);
  // The Director is told, as from the terminal.
  await new Promise((d) => setTimeout(d, 200));
  assert.ok(calls().some((x) => x[0] === "notify" && /secret-scanning confirmed by the Director in the Console until 2027-03-29/.test(x.at(-1))));
  // --days equivalent, and the refusals: not managed, unknown check, a check that does not need you, bad days.
  assert.equal((await post("/repos/confirm", { repo: PRODUCT, check: "push-protection", days: "7" })).status, 303);
  assert.equal(C.loadValid(stateDir, T0).find((x) => x.checkId === "push-protection").expiresAt, new Date(T0 + 7 * DAY).toISOString());
  for (const [fields, status, re] of [
    [{ repo: "example-org/other", check: "secret-scanning" }, 400, /not managed/],
    [{ repo: `${PRODUCT}${HOSTILE}`, check: "secret-scanning" }, 400, /not managed/],
    [{ repo: PRODUCT, check: `nope${HOSTILE}` }, 400, /unknown check nope&lt;script&gt;/],
    [{ repo: PRODUCT, check: "dependabot-alerts" }, 409, /not &quot;needs you&quot;; there is nothing to confirm/],
    [{ repo: PRODUCT, check: "secret-scanning", days: "0" }, 400, /--days takes a whole number/],
    [{ repo: PRODUCT, check: "secret-scanning", days: "abc" }, 400, /--days/],
  ]) {
    const x = await post("/repos/confirm", fields);
    assert.equal(x.status, status, JSON.stringify(fields));
    assert.match(x.body, re);
    assert.ok(!x.body.includes("<script>alert"));
  }
  // A check that needs you for a reason the harness should be able to read is never confirmable.
  confirmRoutes = healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info(), [`repos/${PRODUCT}/rulesets/1`]: err("timeout") });
  const nc = await post("/repos/confirm", { repo: PRODUCT, check: "ruleset-bypass" });
  confirmRoutes = null;
  assert.equal(nc.status, 409);
  assert.match(nc.body, /\(read-failed\)\. Only settings GitHub shows to admins only can be confirmed/);
  assert.equal(C.loadValid(stateDir, T0).length, 2);
});

test("POST /repos/confirm keeps the page's filter: each filter value, an invalid one, and the empty-after-action case", async () => {
  const gh = fakeGh(healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() }));
  writeFileSync(join(dir, "report.json"), JSON.stringify(await checkAll([PRODUCT], { gh, rules, catalogue, harness: HARNESS, now: () => new Date(T0) })));
  await server.health.repos.refresh();
  const pageUrl = `/health/repos/${PRODUCT}`;
  // The form on a filtered page carries the filter; on the unfiltered page it carries none.
  const filtered = (await request(`${pageUrl}?status=manual`)).body;
  assert.match(filtered, /name="check" value="secret-scanning"><input type="hidden" name="status" value="manual">/);
    assert.match((await request(pageUrl)).body, /name="check" value="secret-scanning"><input type="hidden" name="status" value=""><button/);
  const where = (check, status) => post("/repos/confirm", { repo: PRODUCT, check, ...(status === undefined ? {} : { status }) });
  const ids = ["secret-scanning", "push-protection", "code-scanning", "dependabot-alerts"];
  // Every known value comes back in the redirect (the check may or may not be confirmable; try until one is).
  let n = 0;
  for (const f of ["pass", "warn", "fail", "manual", "confirmed"]) {
    const r = await where(ids[n % 2], f);
    if (r.status !== 303) continue;
    n++;
    const row = f === "confirmed" ? `#check-${ids[(n - 1) % 2]}` : "";
    assert.equal(r.headers.location, `/health/repos/${PRODUCT}?done=confirmed&status=${f}${row}`);
  }
  assert.ok(n >= 1);
  // Invalid values never come back: no filter at all.
  for (const bad of ["", "nope", "__proto__", `manual${HOSTILE}`, "manual&done=x", "../x"]) {
    const r = await where("secret-scanning", bad);
    assert.equal(r.status, 303);
    assert.doesNotMatch(r.headers.location, /status=/);
    assert.match(r.headers.location, /^\/health\/repos\/example-org\/example-repo\?done=confirmed#check-secret-scanning$/);
  }
  // Empty after the action: the page still asks for the filter and offers Show all checks.
  const page = (await request(`${pageUrl}?status=fail&done=confirmed`)).body;
  assert.match(page, /aria-pressed="true"/);
  assert.match(page, /<div data-filter-empty>/);
  assert.match(page, /name="status" value="" class="ob-button ob-button--secondary ob-button--sm">Show all checks/);
});

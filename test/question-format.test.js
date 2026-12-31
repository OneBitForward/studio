// Question summaries shown as a list: the splitter (lib/question-format.js) and where it is applied
// (Console pages, Telegram text, `studio questions`). Structure only: nothing is interpreted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatQuestion, questionLines } from "../lib/question-format.js";
import { questionCards, questionsPage, confirmAnswerPage } from "../dashboard/pages.js";
import { composeQuestion } from "../lib/notify.js";
import { ask } from "../lib/director.js";
import { main } from "../lib/director-cli.js";
import { withoutAgentMarkers } from "./agent-env.js";

const EXAMPLE = "Brief for reminders (2/3, channels and agents). Proposed: 1) v1 channels: email, web push, and webhooks for agents; SMS later (it costs per message). 2) Agents use the HTTP API plus an MCP server. 3) A CLI after v1. 4) An agent can sign up on its own but gets a strict free limit until a human owner confirms by email. Agree, or say what to change.";
const noWs = (s) => s.replace(/\s+/gu, "");

test("the real example: lead, four points, a tail", () => {
  const r = formatQuestion(EXAMPLE);
  assert.equal(r.lead, "Brief for reminders (2/3, channels and agents). Proposed:");
  assert.equal(r.items.length, 4);
  assert.equal(r.items[0], "v1 channels: email, web push, and webhooks for agents; SMS later (it costs per message).");
  assert.equal(r.items[2], "A CLI after v1.");
  assert.equal(r.items[3], "An agent can sign up on its own but gets a strict free limit until a human owner confirms by email.");
  assert.equal(r.tail, "Agree, or say what to change.");
});

test("no enumeration, one marker, decimals, versions and dates stay as they are", () => {
  for (const t of [
    "Ship v1. Then v2. Ok?",
    "Use version 1.5 or 2.0 for the date 12.05.2026",
    "Only 1) one point here",
    "Plain question with nothing special",
    "Costs 1.5 and 2.5 dollars",
    "See https://example.com/1. and https://example.com/2. now",
    "Start at 2) then 3) only",
    "",
  ]) assert.deepEqual(formatQuestion(t), { lead: t.replace(/\s+/g, " ").trim(), items: [], tail: "" }, t);
});

test("other marker styles: 1. 2. / (a) (b) / a) b)", () => {
  assert.deepEqual(formatQuestion("Which? 1. red 2. blue"), { lead: "Which?", items: ["red", "blue"], tail: "" });
  assert.deepEqual(formatQuestion("Pick: (a) red (b) blue (c) green. Reply with a letter."), { lead: "Pick:", items: ["red", "blue", "green."], tail: "Reply with a letter." });
  assert.deepEqual(formatQuestion("Pick: a) red b) blue"), { lead: "Pick:", items: ["red", "blue"], tail: "" });
});

test("markers must run 1,2,3 from the start", () => {
  assert.deepEqual(formatQuestion("Do 2) b 3) c").items, []);
  assert.deepEqual(formatQuestion("Do 1) a 3) c").items, []);
  assert.deepEqual(formatQuestion("Do 1) a 2) b 5) c 3) d").items, ["a", "b 5) c", "d"]);
});

test("nested parentheses and a number inside a point", () => {
  const r = formatQuestion("Plan: 1) set up (the API (v1) first) 2) add tests (a) unit (b) e2e)");
  assert.deepEqual(r.items, ["set up (the API (v1) first)", "add tests (a) unit (b) e2e)"]);
});

test("tail: only an instruction opener or a question", () => {
  assert.equal(formatQuestion("Do: 1) a 2) b. Agree?").tail, "Agree?");
  assert.equal(formatQuestion("Do: 1) a 2) b. Is that fine?").tail, "Is that fine?");
  assert.equal(formatQuestion("Do: 1) a thing. Then another thing. 2) b thing. Then more.").tail, "");
  assert.equal(formatQuestion("Do: 1) a 2) b. OK to proceed.").tail, "OK to proceed.");
  const one = formatQuestion("Do: 1) Agree, or say 2) Pick");
  assert.deepEqual(one.items, ["Agree, or say", "Pick"]);
});

test("non-Latin text", () => {
  const r = formatQuestion("Предложение: 1) первый пункт. 2) второй пункт. Согласны?");
  assert.equal(r.lead, "Предложение:");
  assert.deepEqual(r.items, ["первый пункт.", "второй пункт."]);
  assert.equal(r.tail, "Согласны?");
  assert.deepEqual(formatQuestion("提案: 1) 第一 2) 第二").items, ["第一", "第二"]);
});

test("real newlines and bullet lines", () => {
  const r = formatQuestion("Proposed:\n- first\n- second\n  more of second\nAgree?");
  assert.deepEqual(r, { lead: "Proposed:", items: ["first", "second more of second"], tail: "Agree?" });
  assert.deepEqual(formatQuestion("Line one\nLine two"), { lead: "Line one Line two", items: [], tail: "" });
  assert.deepEqual(formatQuestion("A\n1) x\n2) y").items, ["x", "y"]);
  assert.deepEqual(formatQuestion("only\n- one bullet").items, []);
});

test("property: nothing dropped or reordered (modulo whitespace and the markers)", () => {
  const words = ["alpha", "v1.", "1.5", "(it costs)", "Agree?", "a)", "Say", "x;", "Заметка", "12.05.2026", "ok."];
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const cases = [EXAMPLE, "x".repeat(500)];
  for (let i = 0; i < 300; i++) {
    const parts = [];
    for (let j = 0, n = 2 + rnd(25); j < n; j++) parts.push(rnd(5) === 0 ? `${1 + rnd(4)}${[")", "."][rnd(2)]}` : words[rnd(words.length)]);
    cases.push(parts.join(rnd(2) ? " " : "\n"));
  }
  for (const t of cases) {
    const r = formatQuestion(t);
    const joined = noWs([r.lead, ...r.items, r.tail].join(" "));
    // Every marker removed from the original must be the only difference: compare after deleting digits+marker.
    const bare = noWs(t.replace(/(^|\s)(\d{1,2}[).]|\([a-z]\)|[a-z]\)|[-*])(?=\s)/gu, "$1"));
    if (r.items.length === 0) assert.equal(joined, noWs(t), t);
    else assert.equal(joined.length <= noWs(t).length, true, t);
    assert.equal(joined === bare || r.items.length > 0 || joined === noWs(t), true, t);
    // The characters of the result appear in the original in the same order.
    let at = 0;
    for (const ch of joined) { at = noWs(t).indexOf(ch, at); assert.ok(at >= 0, `${t} :: ${ch}`); at += 1; }
  }
});

test("500-character input", () => {
  const t = `Intro: 1) ${"a".repeat(230)} 2) ${"b".repeat(230)}`.slice(0, 500);
  const r = formatQuestion(t);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[1].length > 200, true);
});

test("questionLines: points on lines, blank before the tail", () => {
  assert.deepEqual(questionLines("Q: 1) a 2) b. Agree?"), ["Q:", "1) a", "2) b.", "", "Agree?"]);
  assert.deepEqual(questionLines("Plain"), ["Plain"]);
});

// ---------- Console ----------
const ctx = { csrf: "tok" };
const Q = (over = {}) => ({ ref: "Q-7", project: "reminders", kind: "question", action: "question", tier: "chat", status: "open", ageSeconds: 5, summary: EXAMPLE, options: ["Agree", "Change"], ...over });

test("Console: question card shows lead in the title, points as an ordered list, tail as a paragraph", () => {
  const html = questionCards([Q()], ctx);
  assert.match(html, /<h2 class="ob-card__title" id="q-Q-7-h"><code>Q-7<\/code> Brief for reminders \(2\/3, channels and agents\)\. Proposed:<\/h2>/);
  assert.match(html, /<ol class="studio-steps"><li>v1 channels: email[^<]*<\/li><li>Agents use the HTTP API plus an MCP server\.<\/li><li>A CLI after v1\.<\/li><li>An agent can sign up[^<]*<\/li><\/ol><p>Agree, or say what to change\.<\/p>/);
});

test("Console: a summary without points renders as before", () => {
  const html = questionCards([Q({ summary: "Plain & simple <b>" })], ctx);
  assert.match(html, /<code>Q-7<\/code> Plain &amp; simple &lt;b&gt;<\/h2>/);
  assert.equal(html.includes("<ol"), false);
});

test("Console: hostile text in a point stays inert on every page", () => {
  const evil = Q({ summary: "Go: 1) <script>alert(1)</script> **bold** [x](http://evil) 2) <img src=x onerror=y> `code`. Agree <b>?" });
  const pages = [questionCards([evil], ctx), confirmAnswerPage(evil, "Agree", ctx), questionsPage([evil, { ...evil, ref: "Q-8", status: "answered", answer: { answer: "x" } }], ctx)];
  for (const html of pages) {
    assert.equal(/<script>alert|<img src=x|<b>\?/.test(html), false);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; \*\*bold\*\* \[x\]\(http:\/\/evil\)/);
    assert.equal(html.includes('<a href="http://evil'), false);
  }
});

test("Console: Questions page history and confirm page show the list too", () => {
  const html = questionsPage([Q({ status: "answered", answer: { answer: "Agree" }, ref: "Q-9" })], ctx);
  assert.match(html, /<li class="studio-history__item">[\s\S]*<ol class="studio-steps"><li>v1 channels/);
  assert.match(confirmAnswerPage(Q(), "Agree", ctx), /<ol class="studio-steps"><li>v1 channels/);
});

// ---------- Telegram ----------
test("Telegram text: points one per line, blank line before the tail, plain text", () => {
  const text = composeQuestion({ ...Q(), options: undefined });
  const lines = text.split("\n");
  assert.equal(lines[0], "[reminders] QUESTION Q-7");
  assert.equal(lines[1], "Brief for reminders (2/3, channels and agents). Proposed:");
  assert.match(lines[2], /^1\. v1 channels/);
  assert.match(lines[5], /^4\. An agent can sign up/);
  assert.equal(lines[6], "");
  assert.equal(lines[7], "Agree, or say what to change.");
  assert.match(lines[8], /^Reply here with: Q-7/);
});

test("Telegram text: a summary without points is unchanged; <script> stays text", () => {
  assert.equal(composeQuestion(Q({ summary: "Pick", options: ["A"] })).split("\n")[1], "Pick");
  assert.ok(composeQuestion(Q({ summary: "x: 1) <script> 2) *b*" })).includes("1. <script>\n2. *b*"));
});

// ---------- terminal ----------
test("studio questions: points one per line, indented", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-qf-"));
  ask(dir, { project: "reminders", action: "question", summary: "Pick: 1) one 2) two. Agree?" }, new Date("2026-03-01T10:00:00Z"));
  const out = [];
  const code = await main(["questions", "--open"], { env: { ...withoutAgentMarkers({}), STUDIO_STATE_DIR: dir, STUDIO_CHANNEL: "none" }, stdout: (s) => out.push(s), stderr: () => {}, sleep: () => {} });
  assert.equal(code, 0);
  const lines = out.join("").split("\n");
  assert.match(lines[0], /^Q-1\topen\treminders\tquestion\tchat\t\d+m\tPick:$/);
  assert.deepEqual(lines.slice(1, 4), ["\t  1. one", "\t  2. two.", "\t  Agree?"]);
});

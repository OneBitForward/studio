// The cost ledger (lib/costs.js) and its money rules (lib/spend.js): amounts in integer cents, sums per currency,
// renewal windows, superseding revisions, malformed lines, Director-only writes, and an approved spend question
// becoming exactly one entry. A temporary state folder only; never the real one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as C from "../lib/costs.js";
import * as S from "../lib/spend.js";
import { ask, record, state } from "../lib/director.js";
import { main as directorMain } from "../lib/director-cli.js";
import { FAKE } from "./fake-secrets.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NOW = new Date("2026-12-30T10:00:00.000Z");
const TODAY = "2026-12-30";
const KNOWN = ["tally", "notes"];
const HOSTILE = '<script>alert("x")</script>';

function fresh() {
  const d = mkdtempSync(join(tmpdir(), "studio-costs-"));
  chmodSync(d, 0o700);
  return join(d, "state");
}
const add = (st, input, opts = {}) => C.addCost(st, { product: "tally", category: "hosting", what: "Web hosting", amount: "12", cadence: "monthly", ...input }, { source: "console", known: KNOWN, now: NOW, today: TODAY, ...opts });
const entries = (st) => C.readLedger(st, { questions: state(st) }).entries;
const lines = (st) => readFileSync(C.costPaths(st).file, "utf8").split("\n").filter(Boolean);
const consoleConfirm = { method: "console", at: NOW.toISOString() };
const askSpend = (st, spend = {}, extra = {}) => ask(st, { project: "tally", action: "spend", summary: "Approve hosting for tally?", spend: { amount: "12", cadence: "monthly", category: "hosting", what: "Web hosting", product: "tally", ...spend }, ...extra }, NOW).question;
const approve = (st, ref, answer = "Approve") => record(st, { ref, answer, source: "console", by: "console", confirm: consoleConfirm }, NOW);

// ---------- money ----------

test("parseAmount: whole cents from text, at most two decimals, positive, capped; never a float", () => {
  assert.equal(S.parseAmount("12"), 1200);
  assert.equal(S.parseAmount("12.5"), 1250);
  assert.equal(S.parseAmount(" 12.05 "), 1205);
  assert.equal(S.parseAmount("0.01"), 1);
  assert.equal(S.parseAmount("1000000"), 100_000_000);
  assert.equal(S.parseAmount("0.29"), 29, "0.29 * 100 is 28.999... as a float; the integer parse is exact");
  for (const bad of ["0", "0.00", "-1", "1.234", "1e3", "12.", ".5", "abc", "", "1000000.01", "12 50"]) assert.throws(() => S.parseAmount(bad), S.SpendError, bad);
  assert.throws(() => S.parseAmount("1,50"), /dot for decimals/);
});

test("formatMoney: exact from the integer, symbols for EUR, USD and GBP, the code otherwise", () => {
  assert.equal(S.formatMoney(1200, "EUR"), "€12.00");
  assert.equal(S.formatMoney(120050, "USD"), "$1,200.50");
  assert.equal(S.formatMoney(5, "GBP"), "£0.05");
  assert.equal(S.formatMoney(700, "RON"), "RON 7.00");
  assert.equal(S.formatMoney(100_000_000, "CHF"), "CHF 1,000,000.00");
});

test("totals: per currency, never added across; yearly as twelfths rounded half up; ended and past-end costs left out", () => {
  const e = (o) => ({ status: "active", starts: "2026-01-01", ...o });
  const t = S.totals([
    e({ amountMinor: 1200, currency: "EUR", cadence: "monthly" }),
    e({ amountMinor: 1299, currency: "EUR", cadence: "yearly" }), // 108.25 a month
    e({ amountMinor: 6, currency: "USD", cadence: "yearly" }), // 0.5 a month: half up to 1
    e({ amountMinor: 5, currency: "USD", cadence: "yearly" }), // with the one above: 11/12 = 0.9166 -> 1
    e({ amountMinor: 5000, currency: "EUR", cadence: "one-off", starts: "2026-06-01" }),
    e({ amountMinor: 7000, currency: "EUR", cadence: "one-off", starts: "2025-12-31" }), // last year: not this year's
    e({ amountMinor: 9999, currency: "EUR", cadence: "monthly", status: "ended" }),
    e({ amountMinor: 8888, currency: "EUR", cadence: "monthly", ends: "2026-12-29" }), // ended yesterday
    e({ amountMinor: 100, currency: "EUR", cadence: "monthly", ends: TODAY }), // ends today: still counts today
  ], TODAY);
  assert.deepEqual(t.map((x) => x.currency), ["EUR", "USD"]);
  const [eur, usd] = t;
  assert.equal(eur.yearlyMinor, 1200 * 12 + 1299 + 100 * 12);
  assert.equal(eur.monthlyMinor, Math.floor((eur.yearlyMinor + 6) / 12));
  assert.equal(eur.monthlyMinor, 1300 + 108);
  assert.equal(eur.monthlyExact, false);
  assert.equal(eur.oneOffMinor, 5000);
  assert.deepEqual({ y: usd.yearlyMinor, m: usd.monthlyMinor, exact: usd.monthlyExact, one: usd.oneOffMinor }, { y: 11, m: 1, exact: false, one: 0 });
  // Exactly half a cent rounds up; just below half rounds down.
  assert.equal(S.totals([e({ amountMinor: 6, currency: "EUR", cadence: "yearly" })], TODAY)[0].monthlyMinor, 1);
  assert.equal(S.totals([e({ amountMinor: 5, currency: "EUR", cadence: "yearly" })], TODAY)[0].monthlyMinor, 0);
  assert.equal(S.totals([e({ amountMinor: 1200, currency: "EUR", cadence: "yearly" })], TODAY)[0].monthlyExact, true);
});

test("renewals: active recurring costs within the window, by day; the window's last day included, the next one not; passed days marked overdue", () => {
  const e = (id, renews, o = {}) => ({ id, status: "active", cadence: "monthly", amountMinor: 100, currency: "EUR", starts: "2026-01-01", renews, ...o });
  const list = [
    e("C-1", S.addDays(TODAY, 60)),
    e("C-2", S.addDays(TODAY, 61)),
    e("C-3", "2026-12-01"),
    e("C-4", TODAY),
    e("C-5", "2027-01-10", { status: "ended" }),
    e("C-6", "2027-01-10", { cadence: "one-off" }),
    e("C-7", "2027-01-10", { ends: "2027-01-05" }), // ends before it would renew
    e("C-8", "2027-01-10"),
    e("C-9", "2027-01-10"),
  ];
  const r = S.renewals(list, TODAY, 60);
  assert.deepEqual(r.map((x) => [x.entry.id, x.overdue]), [["C-3", true], ["C-4", false], ["C-8", false], ["C-9", false], ["C-1", false]]);
  assert.equal(S.addDays("2026-12-30", 2), "2027-01-01");
  assert.equal(S.addDays("2028-02-28", 1), "2028-02-29");
});

test("validDay: real calendar days only", () => {
  for (const d of ["2026-12-30", "2028-02-29"]) assert.ok(S.validDay(d), d);
  for (const d of ["2026-02-30", "2027-02-29", "2026-13-01", "26-12-30", "2026-1-1", "1999-12-31", "", null]) assert.ok(!S.validDay(d), String(d));
});

test("describeSpend: the cost in plain words, with the year for a monthly one", () => {
  assert.equal(S.describeSpend({ amountMinor: 1200, currency: "EUR", cadence: "monthly", category: "hosting", provider: "Provider X", product: "tally" }), "€12.00 a month, hosting, Provider X, for tally — about €144.00 a year");
  assert.equal(S.describeSpend({ amountMinor: 1500, currency: "USD", cadence: "yearly", category: "domain", product: "studio" }), "$15.00 a year, domain, shared by the studio");
  assert.equal(S.describeSpend({ amountMinor: 0, currency: "EUR", cadence: "monthly" }), "no amount given");
});

// ---------- the ledger ----------

test("add, edit and end: each a new revision, the history kept, the file 600 in a 700 folder; an edit changes only what it names", () => {
  const st = fresh();
  const a = add(st, { provider: "Provider X", renews: "2027-01-05" });
  assert.equal(a.id, "C-1");
  assert.equal(a.rev, 1);
  assert.equal(statSync(C.costPaths(st).file).mode & 0o777, 0o600);
  assert.equal(statSync(C.costPaths(st).dir).mode & 0o777, 0o700);
  const b = C.editCost(st, "C-1", { amount: "15.50", provider: "" }, { source: "director-terminal", known: KNOWN, now: NOW, today: TODAY });
  assert.deepEqual([b.rev, b.amountMinor, b.provider, b.renews, b.what], [2, 1550, undefined, "2027-01-05", "Web hosting"]);
  const c = C.endCost(st, "C-1", { on: "2027-01-31", note: "moved", source: "console", now: NOW, today: TODAY });
  assert.deepEqual([c.rev, c.status, c.ends, c.note], [3, "ended", "2027-01-31", "moved"]);
  assert.throws(() => C.endCost(st, "C-1", { source: "console", now: NOW, today: TODAY }), /already ended/);
  const [e] = entries(st);
  assert.deepEqual([e.id, e.rev, e.status, e.history.map((h) => h.rev), e.history.map((h) => h.amountMinor)], ["C-1", 3, "ended", [1, 2, 3], [1200, 1550, 1550]]);
  assert.equal(lines(st).length, 3, "append-only: three lines, nothing rewritten");
  assert.equal(add(st, {}).id, "C-2", "ids only grow");
  assert.throws(() => C.editCost(st, "C-9", { amount: "1" }, { source: "console", known: KNOWN, now: NOW }), (e2) => e2.code === 4);
  assert.throws(() => C.endCost(st, "C-1", { on: "2020-01-01", source: "console", now: NOW, today: TODAY }), /already ended/);
  const d = add(st, { starts: "2026-12-01" });
  assert.throws(() => C.endCost(st, d.id, { on: "2026-11-30", source: "console", now: NOW, today: TODAY }), /before the cost starts/);
});

test("checkEntry: dropdown values only, known products or studio, sane days, plain words; secrets, email addresses and markup refused", () => {
  const st = fresh();
  const refuse = (input, re) => assert.throws(() => add(st, input), re);
  refuse({ product: "unknown" }, /unknown product/);
  refuse({ product: "Bad Name" }, /product must be/);
  refuse({ category: "rent" }, /category must be one of/);
  refuse({ cadence: "weekly" }, /cadence must be one of/);
  refuse({ currency: "JPY" }, /currency must be one of/);
  refuse({ amount: "12,50" }, /dot for decimals/);
  refuse({ what: "" }, /what is required/);
  refuse({ what: "x".repeat(101) }, /too long/);
  refuse({ what: HOSTILE }, /plain words/);
  refuse({ provider: "<b>x</b>" }, /plain words/);
  refuse({ note: `card ${FAKE.gh}` }, /secret/);
  refuse({ note: "billing to someone@example.com" }, /email address/);
  refuse({ cadence: "one-off", renews: "2027-01-01" }, /does not renew/);
  refuse({ starts: "2027-02-30" }, /starts must be a day/);
  refuse({ starts: "2027-01-10", renews: "2027-01-01" }, /renews must not be before starts/);
  refuse({ starts: "2027-01-10", ends: "2027-01-01" }, /ends must not be before starts/);
  refuse({ approval: "Q-0" }, /question ref/);
  assert.equal(add(st, { product: "studio", currency: "usd" }).currency, "USD");
  assert.equal(add(st, {}, { defaultCurrency: "GBP" }).currency, "GBP");
  assert.equal(add(st, {}, { defaultCurrency: "nonsense" }).currency, "EUR");
  assert.equal(add(st, {}).starts, TODAY);
  // Control and invisible characters are cleaned, not stored.
  assert.equal(add(st, { what: "Web\u0007 hosting\u200b" }).what, "Web hosting");
});

test("only the Director writes: an agent, a Product Lead or the approval source is refused by add, edit and end", () => {
  const st = fresh();
  add(st, {});
  for (const source of ["agent", "product-lead", "approval", undefined]) {
    assert.throws(() => add(st, {}, { source }), /only the Director/, String(source));
    assert.throws(() => C.editCost(st, "C-1", { amount: "1" }, { source, known: KNOWN, now: NOW }), /only the Director/);
    assert.throws(() => C.endCost(st, "C-1", { source, now: NOW }), /only the Director/);
  }
});

test("malformed lines are skipped and counted, never fatal; a repeated revision keeps its first line; an entry without revision 1 is not shown", () => {
  const st = fresh();
  add(st, {});
  const file = C.costPaths(st).file;
  const good = JSON.parse(lines(st)[0]);
  const bad = [
    "not json",
    "[1,2]",
    JSON.stringify({ ...good, v: 2 }),
    JSON.stringify({ ...good, id: "C-2", amountMinor: 12.5 }),
    JSON.stringify({ ...good, id: "C-2", amountMinor: -1 }),
    JSON.stringify({ ...good, id: "C-2", currency: "XXX" }),
    JSON.stringify({ ...good, id: "C-2", starts: "2026-02-30" }),
    JSON.stringify({ ...good, id: "C-2", source: "agent" }),
    JSON.stringify({ ...good, id: "C-2", product: "../x" }),
    JSON.stringify({ ...good, id: "C-2", cadence: "one-off", renews: "2027-01-01" }),
    JSON.stringify({ ...good, id: "C-2", rev: 2, source: "approval", approval: "Q-1" }), // only a first revision may come from an approval
    JSON.stringify({ ...good, id: "C-2", source: "approval" }), // an approval line without its ref
    JSON.stringify({ ...good, id: "C-3", rev: 2 }), // no revision 1
    JSON.stringify({ ...good, rev: 1, amountMinor: 999 }), // a repeat of C-1 rev 1: the first line wins
    '{"v":1,"id":"C-4","rev":1,', // torn
  ];
  appendFileSync(file, `${bad.join("\n")}\n`);
  const { entries: list, skipped } = C.readLedger(st, { questions: [] });
  assert.deepEqual(list.map((e) => [e.id, e.amountMinor]), [["C-1", 1200]]);
  assert.equal(skipped, 14, "every bad line counted; the repeated revision is not a bad line");
  // Writes still work after the bad lines (a torn last line is terminated first by appendLine).
  assert.equal(add(st, {}).id, "C-2");
  assert.equal(C.doctorLine(st, { today: TODAY }).split("\t")[0], "info");
});

test("readLedger never throws on a missing folder; costPaths refuses a relative state folder", () => {
  assert.deepEqual(C.readLedger(fresh()).entries, []);
  assert.throws(() => C.costPaths("relative/state"), /absolute/);
});

// ---------- spend questions and approvals ----------

test("ask --action spend with an amount: the spend block stored, exactly Approve and Decline offered; wrong options, other actions and bad fields refused", () => {
  const st = fresh();
  const q = askSpend(st, { provider: "Provider X" });
  assert.deepEqual(q.options, ["Approve", "Decline"]);
  assert.deepEqual(q.spend, { amountMinor: 1200, currency: "EUR", cadence: "monthly", category: "hosting", product: "tally", what: "Web hosting", provider: "Provider X" });
  assert.equal(q.tier, "dashboard");
  assert.deepEqual(askSpend(st, {}, { options: ["approve", "decline"] }).options, ["Approve", "Decline"]);
  assert.equal(askSpend(st, { defaultCurrency: "RON" }).spend.currency, "RON");
  assert.throws(() => askSpend(st, {}, { options: ["Yes", "No"] }), /exactly Approve and Decline/);
  assert.throws(() => ask(st, { project: "tally", action: "question", summary: "x", spend: { amount: "1" } }, NOW), /for --action spend only/);
  assert.throws(() => askSpend(st, { amount: "1.234" }), /--amount must be/);
  assert.throws(() => askSpend(st, { cadence: "daily" }), /--cadence must be one of/);
  assert.throws(() => askSpend(st, { product: "Not A Name" }), /--product must be/);
  assert.throws(() => askSpend(st, { what: "" }), /--what is required/);
  // The same word rules as a ledger entry, at ask time (lib/spend.js cleanCostText).
  assert.throws(() => askSpend(st, { what: "pay someone@example.com" }), /--what contains an email address/);
  assert.throws(() => askSpend(st, { provider: "<b>x</b>" }), /--provider must be plain words/);
  assert.throws(() => askSpend(st, { what: "x".repeat(101) }), /--what is too long/);
  assert.equal(askSpend(st, { what: "Web\u200b hosting\u0007" }).spend.what, "Web hosting");
  assert.throws(() => askSpend(st, { what: `key ${FAKE.sk}` }), /secret/);
  // Without the fields a spend question works as before.
  assert.equal(ask(st, { project: "tally", action: "spend", summary: "Buy a domain?", options: ["yes", "no"] }, NOW).question.spend, undefined);
});

test("an approved spend question becomes exactly one entry: repeated and concurrent syncs, a re-read answer and a second answer add nothing", async () => {
  const st = fresh();
  const q = askSpend(st, { provider: "Provider X" });
  const declined = askSpend(st, { what: "Something declined" });
  askSpend(st, { what: "Still open" });
  assert.deepEqual(C.syncApprovals(st, { now: NOW }), [], "nothing approved yet");
  assert.equal(approve(st, q.ref).reason, null);
  approve(st, declined.ref, "Decline");
  // Four processes at once, each syncing twice.
  const script = `import { syncApprovals } from ${JSON.stringify(join(ROOT, "lib", "costs.js"))}; for (let i = 0; i < 2; i++) syncApprovals(process.argv[1]);`;
  const runs = await Promise.all([0, 1, 2, 3].map(() => new Promise((done) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script, st], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    p.on("close", (code) => done({ code, err }));
  })));
  for (const r of runs) assert.equal(r.code, 0, r.err);
  assert.deepEqual(C.syncApprovals(st, { now: NOW }), []);
  assert.equal(approve(st, q.ref).reason, "question already answered");
  assert.deepEqual(C.syncApprovals(st, { now: NOW }), []);
  const list = entries(st);
  assert.equal(list.length, 1);
  assert.equal(lines(st).length, 1, "one line in the ledger");
  const [e] = list;
  assert.deepEqual([e.origin, e.source, e.approval, e.amountMinor, e.provider, e.status, e.unbacked], ["approval", "approval", q.ref, 1200, "Provider X", "active", undefined]);
  // The Director edits it later: still backed (the first revision matches the approval).
  C.editCost(st, e.id, { amount: "14" }, { source: "console", known: KNOWN, now: NOW, today: TODAY });
  assert.equal(entries(st)[0].unbacked, undefined);
});

test("an entry that claims an approval the question store does not show is unbacked and left out of every sum", () => {
  const st = fresh();
  const q = askSpend(st, {});
  const file = C.costPaths(st).file;
  add(st, {}); // C-1: a Director entry, counted
  const forged = (id, extra) => JSON.stringify({ v: 1, id, rev: 1, ts: NOW.toISOString(), source: "approval", product: "tally", category: "hosting", what: "Web hosting", amountMinor: 1200, currency: "EUR", cadence: "monthly", starts: TODAY, status: "active", ...extra });
  appendFileSync(file, `${forged("C-7", { approval: "Q-99" })}\n${forged("C-8", { approval: q.ref })}\n`); // Q-99 does not exist; q is still open
  let list = entries(st);
  assert.deepEqual(list.map((e) => [e.id, Boolean(e.unbacked)]), [["C-8", true], ["C-7", true], ["C-1", false]]);
  // The question is approved now, for 12.00. C-8 matches it, so it is the entry and nothing new is written; C-9 claims
  // the same approval with another amount, C-10 with the same values: one approval backs one entry, the first.
  approve(st, q.ref);
  appendFileSync(file, `${forged("C-9", { approval: q.ref, amountMinor: 99_999 })}\n${forged("C-10", { approval: q.ref })}\n`);
  assert.deepEqual(C.syncApprovals(st, { now: NOW }), []);
  list = entries(st);
  assert.equal(list.find((e) => e.id === "C-8").unbacked, undefined, "C-8 now matches the approved question");
  assert.equal(list.find((e) => e.id === "C-9").unbacked, true);
  assert.equal(list.find((e) => e.id === "C-10").unbacked, true, "a second entry for one approval is not counted twice");
  const view = C.costView(list, { today: TODAY });
  assert.equal(view.totals[0].monthlyMinor, 2400, "C-1 and C-8 only");
  assert.ok(view.entries.some((e) => e.id === "C-9"), "an unbacked entry is still listed, so the Director sees it");
  // Without the question store every approval entry is unbacked.
  assert.ok(C.readLedger(st).entries.filter((e) => e.origin === "approval").every((e) => e.unbacked));
});

test("an approval line with other values never blocks the real entry: syncApprovals writes the matching one", () => {
  const st = fresh();
  const q = askSpend(st, {});
  approve(st, q.ref);
  mkdirSync(C.costPaths(st).dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(C.costPaths(st).dir, "ledger.jsonl"), `${JSON.stringify({ v: 1, id: "C-50", rev: 1, ts: NOW.toISOString(), source: "approval", approval: q.ref, product: "tally", category: "hosting", what: "Web hosting", amountMinor: 1, currency: "EUR", cadence: "monthly", starts: TODAY, status: "active" })}\n`);
  const [w] = C.syncApprovals(st, { now: NOW });
  assert.equal(w.approval, q.ref);
  assert.equal(w.amountMinor, 1200);
  const list = entries(st);
  assert.deepEqual(list.map((e) => [e.id, Boolean(e.unbacked)]), [["C-50", true], [w.id, false]]);
  assert.deepEqual(C.syncApprovals(st, { now: NOW }), []);
});

test("costView: product counts unfiltered by product, the filters applied to sums, renewals and entries", () => {
  const st = fresh();
  add(st, { product: "tally", renews: "2027-01-05" });
  add(st, { product: "notes", category: "domain", cadence: "yearly", amount: "10" });
  add(st, { product: "studio", category: "tools", amount: "8" });
  const all = entries(st);
  const v = C.costView(all, { product: "tally", today: TODAY });
  assert.deepEqual(v.products, [{ name: "studio", count: 1 }, { name: "notes", count: 1 }, { name: "tally", count: 1 }]);
  assert.deepEqual(v.entries.map((e) => e.product), ["tally"]);
  assert.equal(v.totals[0].monthlyMinor, 1200);
  assert.equal(v.renewals.length, 1);
  const byCat = C.costView(all, { category: "domain", today: TODAY });
  assert.deepEqual(byCat.products, [{ name: "notes", count: 1 }]);
});

test("doctorLine: warn within 14 days or past due, info otherwise or when empty; nothing is written", () => {
  const st = fresh();
  assert.equal(C.doctorLine(st, { today: TODAY }), "info\tno costs recorded\t0 active\t");
  add(st, { renews: S.addDays(TODAY, 15) });
  assert.match(C.doctorLine(st, { today: TODAY }), /^info\tno recurring cost renews in the next 14 days\t1 active\t$/);
  add(st, { what: "Domain", cadence: "yearly", renews: S.addDays(TODAY, 14) });
  const [status, title, detail, fix] = C.doctorLine(st, { today: TODAY }).split("\t");
  assert.equal(status, "warn");
  assert.equal(title, "1 recurring cost renews within 14 days or is past due");
  assert.match(detail, /^C-2 Domain on 2027-01-13 \(€12\.00\)$/);
  assert.equal(fix, "bin/studio costs list");
  add(st, { starts: "2026-01-01", renews: "2026-12-01" });
  assert.match(C.doctorLine(st, { today: TODAY }), /^warn\t2 recurring costs renew within 14 days or are past due\tC-3 Web hosting was due 2026-12-01/);
});

// ---------- the CLI ----------

async function cli(argv, { env = {}, stateDir, knownProducts = async () => KNOWN, productLeadProduct = async () => null } = {}) {
  let out = "";
  let err = "";
  const code = await C.main(argv, { env: { STUDIO_STATE_DIR: stateDir, ...env }, stdout: (s) => (out += s), stderr: (s) => (err += s), now: () => NOW, today: () => TODAY, knownProducts, productLeadProduct, lockMs: 50 });
  return { code, out, err };
}

test("studio costs add, edit, end: the Director's own; refused in an agent or CI session before anything is written", async () => {
  const st = fresh();
  for (const marker of ["CLAUDECODE", "STUDIO_AGENT", "CI"]) {
    for (const argv of [["add", "--product", "tally", "--category", "hosting", "--what", "x", "--amount", "1", "--cadence", "monthly"], ["edit", "C-1", "--amount", "2"], ["end", "C-1"]]) {
      const r = await cli(argv, { stateDir: st, env: { [marker]: "1" } });
      assert.equal(r.code, 2, `${marker} ${argv[0]}`);
      assert.match(r.err, /refused: this looks like an agent or CI session/);
    }
  }
  assert.deepEqual(C.readLedger(st).entries, []);
  let r = await cli(["add", "--product", "tally", "--category", "hosting", "--what", "Web hosting", "--amount", "12.50", "--cadence", "monthly", "--renews", "2027-01-05"], { stateDir: st, env: { STUDIO_CURRENCY: "USD" } });
  assert.deepEqual([r.code, r.out], [0, "C-1\n"]);
  r = await cli(["add", "--product", "ghost", "--category", "hosting", "--what", "x", "--amount", "1", "--cadence", "monthly"], { stateDir: st });
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown product ghost/);
  r = await cli(["edit", "C-1", "--amount", "13"], { stateDir: st });
  assert.deepEqual([r.code, r.out], [0, "C-1 revision 2\n"]);
  r = await cli(["edit", "C-1"], { stateDir: st });
  assert.match(r.err, /at least one field/);
  r = await cli(["end", "C-1", "--on", "2027-01-31"], { stateDir: st });
  assert.deepEqual([r.code, r.out], [0, "C-1 ended on 2027-01-31\n"]);
  const e = C.readLedger(st).entries[0];
  assert.deepEqual([e.currency, e.amountMinor, e.status, e.history.map((h) => h.source)], ["USD", 1300, "ended", ["director-terminal", "director-terminal", "director-terminal"]]);
});

test("studio costs list and show: anyone may read (agents too); --json carries sums per currency, renewals and entries; filters checked", async () => {
  const st = fresh();
  add(st, { renews: "2027-01-05" });
  add(st, { product: "studio", currency: "USD", cadence: "yearly", amount: "12.99" });
  let r = await cli(["list", "--json"], { stateDir: st, env: { CLAUDECODE: "1" } });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual(Object.keys(j), ["today", "totals", "renewals", "entries"]);
  assert.deepEqual(j.totals.map((t) => [t.currency, t.monthlyMinor, t.yearlyMinor]), [["EUR", 1200, 14400], ["USD", 108, 1299]]);
  assert.deepEqual(j.renewals, [{ id: "C-1", day: "2027-01-05", overdue: false }]);
  assert.deepEqual(j.entries.map((e) => [e.id, e.revisions]), [["C-2", 1], ["C-1", 1]]);
  assert.ok(!("history" in j.entries[0]));
  r = await cli(["list", "--product", "studio"], { stateDir: st });
  assert.match(r.out, /^USD\tmonthly \$1\.08 \(rounded\)\tyearly \$12\.99\tone-off this year \$0\.00\n/);
  assert.match(r.out, /C-2\tactive\tstudio\thosting\t\$12\.99 a year\t-\t-\tWeb hosting/);
  assert.doesNotMatch(r.out, /C-1/);
  r = await cli(["list", "--category", "rent"], { stateDir: st });
  assert.equal(r.code, 2);
  r = await cli(["show", "C-1", "--json"], { stateDir: st });
  assert.deepEqual(JSON.parse(r.out).history.map((h) => h.rev), [1]);
  r = await cli(["show", "C-1"], { stateDir: st });
  assert.match(r.out, /^C-1\tactive\ttally\thosting\t€12\.00 a month\t2027-01-05\t-\tWeb hosting\n  rev 1\t2026-12-30\tconsole\tactive\t€12\.00 a month\n$/);
  r = await cli(["show", "C-9"], { stateDir: st });
  assert.equal(r.code, 4);
  r = await cli(["show", "L-1"], { stateDir: st });
  assert.match(r.err, /looks like C-12/);
  r = await cli([], { stateDir: st });
  assert.equal(r.code, 2);
  assert.match(r.out, /^usage: studio costs list/);
  r = await cli(["frobnicate"], { stateDir: st });
  assert.match(r.err, /unknown command frobnicate/);
  r = await cli(["list", "--bogus"], { stateDir: st });
  assert.match(r.err, /unknown option --bogus/);
  r = await cli(["list"], { stateDir: "relative" });
  assert.equal(r.code, 1);
  r = await cli(["doctor-line"], { stateDir: st });
  assert.match(r.out, /^warn\t1 recurring cost renews/);
});

test("studio costs list writes the entry of an approved spend question first (exactly once), from any session", async () => {
  const st = fresh();
  const q = askSpend(st, {});
  approve(st, q.ref);
  for (let i = 0; i < 3; i++) await cli(["list"], { stateDir: st, env: { CLAUDECODE: "1" } });
  assert.equal(lines(st).length, 1);
  const r = await cli(["list", "--json"], { stateDir: st });
  assert.deepEqual(JSON.parse(r.out).entries.map((e) => [e.origin, e.approval]), [["approval", q.ref]]);
});

test("studio ask --action spend: the flags, the product from --project or studio, an unknown --product refused; studio answer set records the cost", async () => {
  const st = fresh();
  let out = "";
  let err = "";
  const run = (argv, env = {}) => {
    out = "";
    err = "";
    return directorMain(argv, { env: { STUDIO_STATE_DIR: st, ...env }, stdout: (s) => (out += s), stderr: (s) => (err += s), now: () => NOW, knownProducts: async () => KNOWN });
  };
  assert.equal(await run(["ask", "--project", "tally", "--action", "spend", "--amount", "12", "--cadence", "monthly", "--category", "hosting", "--what", "Web hosting", "--provider", "Provider X", "Approve hosting?"], { STUDIO_CURRENCY: "GBP" }), 0, err);
  const ref = out.trim();
  let q = state(st).find((x) => x.ref === ref);
  assert.deepEqual([q.spend.product, q.spend.currency, q.options], ["tally", "GBP", ["Approve", "Decline"]]);
  assert.equal(await run(["ask", "--project", "studio", "--action", "spend", "--amount", "8", "--cadence", "monthly", "--category", "tools", "--what", "Password manager", "Approve?"]), 0, err);
  assert.equal(state(st).find((x) => x.ref === out.trim()).spend.product, "studio");
  assert.equal(await run(["ask", "--project", "tally", "--action", "spend", "--product", "ghost", "--amount", "1", "--cadence", "monthly", "--category", "tools", "--what", "x", "Approve?"]), 2);
  assert.match(err, /--product ghost is not a known product/);
  assert.equal(await run(["ask", "--project", "tally", "--action", "question", "--amount", "1", "Pick?"]), 2);
  assert.match(err, /for --action spend only/);
  // The Director approves at the terminal (no agent markers): the cost is recorded at once, once.
  assert.equal(await run(["answer", "set", ref, "Approve", "--source", "cli"], { USER: "director" }), 0, err);
  // The cost is printed first (before anything is recorded), then the entry it became.
  assert.match(err, /^Q-1: Approve records exactly this: £12\.00 a month, hosting, Provider X, for tally — about £144\.00 a year \(Web hosting\)\nrecorded cost C-1 for Q-1\n$/);
  assert.equal(await run(["answer", "set", ref, "Approve", "--source", "cli"]), 1);
  assert.match(err, /already answered/);
  assert.equal(lines(st).length, 1);
  q = state(st).find((x) => x.ref === ref);
  assert.equal(q.answer.answer, "Approve");
});

test("bin/studio costs: help lists it; --dry-run is refused", async () => {
  const { spawnSync } = await import("node:child_process");
  const env = { PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), "studio-costs-home-")), STUDIO_CONFIG_FILE: "/dev/null", STUDIO_TEST: "1" };
  const help = spawnSync(join(ROOT, "bin", "studio"), ["help"], { env, encoding: "utf8" });
  assert.match(help.stdout, /^ {2}costs {7}What the studio and its products cost in money/m);
  const dry = spawnSync(join(ROOT, "bin", "studio"), ["costs", "list", "--dry-run"], { env, encoding: "utf8" });
  assert.equal(dry.status, 2);
  assert.match(dry.stderr, /no --dry-run/);
});

// ---------- review round: dates, answer day, question store, Product Lead scope, lists that only grow ----------

test("a cost that starts after today counts in no sum; one whose last day has passed neither counts nor warns, even while marked active", () => {
  const e = (o) => ({ id: "C-1", status: "active", currency: "EUR", amountMinor: 1200, cadence: "monthly", starts: "2026-01-01", ...o });
  const future = [e({ starts: "2026-12-31" }), e({ cadence: "yearly", starts: "2027-03-01" }), e({ cadence: "one-off", starts: "2026-12-31" })];
  assert.deepEqual(S.totals(future, TODAY), []);
  assert.equal(S.totals([e({ starts: TODAY })], TODAY)[0].monthlyMinor, 1200, "starting today counts today");
  assert.equal(S.totals([e({ cadence: "one-off", starts: TODAY })], TODAY)[0].oneOffMinor, 1200);
  // Last day yesterday, still active, renewal day passed: no sum, no renewal.
  const lapsed = e({ ends: "2026-12-29", renews: "2026-12-15" });
  assert.deepEqual(S.totals([lapsed], TODAY), []);
  assert.deepEqual(S.renewals([lapsed], TODAY, 60), []);
  assert.deepEqual(S.renewals([e({ ends: TODAY, renews: "2026-12-15" })], TODAY, 60).map((r) => r.overdue), [true], "last day today: still running");
  // A future-starting entry still lists its first renewal (it is coming).
  assert.equal(S.renewals([e({ starts: "2027-01-10", renews: "2027-01-10" })], TODAY, 60).length, 1);
  assert.equal(C.statusWord(e({ starts: "2027-01-10" }), TODAY), "starts 2027-01-10");
  assert.equal(C.statusWord(lapsed, TODAY), "ended 2026-12-29");
  assert.equal(C.statusWord(e({ status: "ended" }), TODAY), "ended");
  assert.equal(C.statusWord(e({}), TODAY), "active");
});

test("doctorLine: an active entry past its last day gives no warning; a future one counts as not active yet", () => {
  const st = fresh();
  add(st, { starts: "2026-11-01", renews: "2026-12-20", ends: "2026-12-29" });
  assert.match(C.doctorLine(st, { today: TODAY }), /^info\t/);
});

test("an approval entry starts on the local day of the Director's answer, not the day it is written (across a year boundary)", () => {
  const st = fresh();
  const q = askSpend(st, {});
  const answered = new Date(2026, 11, 31, 23, 30); // 31 December, 23:30 local time
  record(st, { ref: q.ref, answer: "Approve", source: "console", by: "console", confirm: { method: "console", at: answered.toISOString() } }, answered);
  const [row] = C.syncApprovals(st, { now: new Date(2027, 0, 2, 9, 0) });
  assert.equal(row.starts, "2026-12-31");
  // It is a cost that ran in 2026: on 2 January it counts in the 2027 run-rate (recurring), and as a one-off it
  // would have been last year's.
  assert.equal(C.costView(entries(st), { today: "2027-01-02" }).totals[0].monthlyMinor, 1200);
});

test("when the question store cannot be read, approval entries are not counted and doctor and list say why", async () => {
  const st = fresh();
  const q = askSpend(st, {});
  approve(st, q.ref);
  C.syncApprovals(st, { now: NOW });
  add(st, { what: "Manual" });
  const { paths: dpaths } = await import("../lib/director.js");
  const qfile = dpaths(st).questions;
  const saved = readFileSync(qfile);
  const { rmSync, mkdirSync: mk, writeFileSync: wf } = await import("node:fs");
  rmSync(qfile);
  mk(qfile); // a folder where the file should be: the store cannot be read
  try {
    assert.equal(C.readQuestionStore(st).ok, false);
    const [status, title, , fix] = C.doctorLine(st, { today: TODAY }).split("\t");
    assert.deepEqual([status, title, fix], ["info", "costs not fully checked: the question store could not be read", "bin/studio questions"]);
    const r = await cli(["list", "--json"], { stateDir: st });
    assert.match(r.err, /question store could not be read/);
    assert.equal(JSON.parse(r.out).totals[0].monthlyMinor, 1200, "only the manual entry");
  } finally {
    rmSync(qfile, { recursive: true });
    wf(qfile, saved);
  }
  assert.equal(C.readQuestionStore(st).ok, true);
});

test("a Product Lead session reads its own product's costs only: filled in, another --product refused, show of another product refused", async () => {
  const st = fresh();
  add(st, { product: "tally" });
  add(st, { product: "notes" });
  add(st, { product: "studio" });
  const lead = { env: { CLAUDECODE: "1" }, productLeadProduct: async () => "tally" };
  const run = (argv, o = lead) => cli(argv, { stateDir: st, ...o });
  let r = await run(["list", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).entries.map((e) => e.product), ["tally"]);
  r = await run(["list", "--product", "tally"]);
  assert.equal(r.code, 0);
  for (const other of ["notes", "studio"]) {
    r = await run(["list", "--product", other]);
    assert.equal(r.code, 2);
    assert.match(r.err, /works on tally; it reads the costs of tally only/);
  }
  assert.equal((await run(["show", "C-1"])).code, 0);
  r = await run(["show", "C-2"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /reads the costs of tally only/);
  // Another agent (not in a Product Lead worktree) and the Director read everything.
  r = await run(["list", "--json"], { env: { CLAUDECODE: "1" }, productLeadProduct: async () => null });
  assert.equal(JSON.parse(r.out).entries.length, 3);
  r = await run(["list", "--json"], { productLeadProduct: async () => "tally" });
  assert.equal(JSON.parse(r.out).entries.length, 3, "no agent markers: the Director's terminal");
});

test("studio costs show never writes: an approved spend question gets its entry from list, not show", async () => {
  const st = fresh();
  add(st, {});
  const q = askSpend(st, {});
  approve(st, q.ref);
  await cli(["show", "C-1"], { stateDir: st });
  assert.equal(lines(st).length, 1);
  await cli(["list"], { stateDir: st });
  assert.equal(lines(st).length, 2);
});

test("a full ledger or a busy lock during studio answer set: the answer is still recorded, and the next list writes the entry", async () => {
  const { mkdirSync: mk, rmSync, truncateSync, writeFileSync: wf } = await import("node:fs");
  for (const how of ["busy", "full"]) {
    const st = fresh();
    const q = askSpend(st, {});
    const p = C.costPaths(st);
    mk(p.dir, { recursive: true, mode: 0o700 });
    if (how === "busy") {
      mk(p.lock);
      wf(join(p.lock, "owner"), `${process.pid} test`); // held by a live process: never broken as stale
    }
    else wf(p.file, `${"x".repeat(C.LIMITS.storeBytes)}\n`);
    let err = "";
    let out = "";
    const code = await directorMain(["answer", "set", q.ref, "Approve", "--source", "cli"], { env: { STUDIO_STATE_DIR: st, USER: "director" }, stdout: (s) => (out += s), stderr: (s) => (err += s), now: () => NOW, knownProducts: async () => KNOWN, costLockMs: 50 });
    assert.equal(code, 0, `${how}: ${err}`);
    assert.match(err, /was not written yet .*studio costs list writes it/, how);
    assert.equal(JSON.parse(out).answer, "Approve");
    assert.equal(state(st).find((x) => x.ref === q.ref).answer.answer, "Approve");
    if (how === "busy") rmSync(p.lock, { recursive: true });
    else truncateSync(p.file, 0);
    await cli(["list"], { stateDir: st });
    assert.deepEqual(C.readLedger(st, { questions: state(st) }).entries.map((e) => [e.approval, Boolean(e.unbacked)]), [[q.ref, false]], how);
  }
});

test("studio questions shows a spend question's cost line (text and --json); Telegram's text carries it too", async () => {
  const st = fresh();
  const q = askSpend(st, { provider: "Provider X" });
  ask(st, { project: "tally", action: "spend", summary: "Buy a domain?", options: ["yes", "no"] }, NOW);
  let out = "";
  await directorMain(["questions"], { env: { STUDIO_STATE_DIR: st }, stdout: (s) => (out += s), stderr: () => {}, now: () => NOW });
  assert.match(out, /^Q-1\topen\ttally[^\n]*\n\tApprove records exactly this: €12\.00 a month, hosting, Provider X, for tally — about €144\.00 a year \(Web hosting\)\nQ-2[^\n]*\n\tCost: no amount given; Approve records nothing under Costs\n$/);
  out = "";
  await directorMain(["questions", "--json"], { env: { STUDIO_STATE_DIR: st }, stdout: (s) => (out += s), stderr: () => {}, now: () => NOW });
  assert.deepEqual(JSON.parse(out).map((x) => x.costLine), ["Approve records exactly this: €12.00 a month, hosting, Provider X, for tally — about €144.00 a year (Web hosting)", "Cost: no amount given; Approve records nothing under Costs"]);
  const { composeQuestion } = await import("../lib/notify.js");
  const text = composeQuestion(state(st).find((x) => x.ref === q.ref));
  assert.match(text, /\nApprove records exactly this: €12\.00 a month/);
  assert.match(text, /Answers sent in this chat are not accepted/);
  assert.equal(S.spendText({ action: "deploy" }), "");
});

test("the category and currency lists only grow; a line with a value this version does not know is skipped, never mapped to other; effective is reserved", () => {
  for (const v of ["hosting", "domain", "database", "storage", "email", "payments", "monitoring", "auth", "ai-api", "tools", "other"]) assert.ok(S.CATEGORIES.includes(v), v);
  for (const v of ["EUR", "USD", "GBP", "RON", "CHF"]) assert.ok(S.CURRENCIES.includes(v), v);
  const st = fresh();
  add(st, {});
  const good = JSON.parse(lines(st)[0]);
  appendFileSync(C.costPaths(st).file, [{ ...good, id: "C-2", category: "rent" }, { ...good, id: "C-3", currency: "JPY" }, { ...good, id: "C-4", effective: "2027-01-01" }, { ...good, id: "C-5", effective: "soon" }].map((o) => JSON.stringify(o)).join("\n") + "\n");
  const { entries: list, skipped } = C.readLedger(st);
  assert.deepEqual(list.map((e) => e.id), ["C-4", "C-1"]);
  assert.equal(list[0].effective, "2027-01-01");
  assert.equal(skipped, 3);
});

test("a spend question and a gate approval (spec, validation, ...) never mix: spend fields on a gate question are refused; a spend Approve writes no gate record", async () => {
  const st = fresh();
  const { GATE_DEFS } = await import("../lib/approval-record.js");
  for (const gate of Object.keys(GATE_DEFS)) {
    assert.throws(() => ask(st, { project: "tally", action: "spend", summary: "x", approval: { gate }, spend: { amount: "1", cadence: "monthly", category: "tools", what: "x", product: "tally" } }, NOW), /a gate approval question carries no spend fields/, gate);
  }
  const q = askSpend(st, {});
  assert.equal(q.approval, undefined);
  approve(st, q.ref);
  const { readdirSync, existsSync } = await import("node:fs");
  const approvals = join(st, "director", "approvals.jsonl");
  assert.ok(!existsSync(approvals) || readFileSync(approvals, "utf8").trim() === "", "no gate approval record");
  assert.equal(C.syncApprovals(st, { now: NOW }).length, 1);
  assert.ok(readdirSync(st).includes("costs"));
});

test("payment card numbers are refused in what, provider and note (entries and spend questions); dates, amounts and order numbers are not", () => {
  const st = fresh();
  const cards = ["4111111111111111", "4111 1111 1111 1111", "4111-1111-1111-1111", "3782-822463-10005", "5500 0000 0000 0004"];
  for (const card of cards) {
    for (const field of ["what", "provider", "note"]) assert.throws(() => add(st, { [field]: `paid with ${card}` }), new RegExp(`${field} looks like it contains a payment card number`), `${field} ${card}`);
    assert.throws(() => askSpend(st, { what: `card ${card}` }), /--what looks like it contains a payment card number/);
    assert.throws(() => askSpend(st, { provider: card }), /--provider looks like it contains a payment card number/);
  }
  for (const fine of ["Renewed 2026-12-30, next 2027-12-30", "€1,200.50 a year", "Order 123456789012", "Invoice 4111111111111112", "Order ORD-2026-000123", "Ref 12 34 56 78 90 12 34 56", "Plan 2026 12 30 1200"]) {
    assert.equal(add(st, { note: fine }).note, fine, fine);
  }
  assert.equal(S.cardNumber("4111111111111111"), true);
  assert.equal(S.cardNumber("2026-12-30 2027-01-05"), false);
});

test("an approval entry's question ref never changes; a hand-added ref is confirmed only by a matching spend Approve", async () => {
  const st = fresh();
  const q = askSpend(st, {});
  approve(st, q.ref);
  const [row] = C.syncApprovals(st, { now: NOW });
  for (const approval of ["Q-99", ""]) {
    assert.throws(() => C.editCost(st, row.id, { approval }, { source: "console", known: KNOWN, now: NOW, today: TODAY }), /cannot be changed or cleared/);
    const r = await cli(["edit", row.id, "--approval", approval], { stateDir: st });
    assert.equal(r.code, 2);
  }
  C.editCost(st, row.id, { approval: q.ref, note: "kept" }, { source: "console", known: KNOWN, now: NOW, today: TODAY });
  // Hand-added: the same cost with the approved question's ref is confirmed; another amount, or an unknown ref, is linked.
  add(st, { approval: q.ref });
  add(st, { approval: q.ref, amount: "99" });
  add(st, { approval: "Q-77" });
  const byId = Object.fromEntries(entries(st).map((e) => [e.id, e]));
  assert.deepEqual([row.id, "C-2", "C-3", "C-4"].map((id) => byId[id].approvalConfirmed), [true, true, false, false]);
  const r = await cli(["list"], { stateDir: st });
  assert.match(r.out, /\nC-4\tactive\ttally\thosting\t€12\.00 a month\t-\tlinked Q-77\t/);
  assert.match(r.out, new RegExp(`\\n${row.id}\\tactive\\ttally\\thosting\\t€12\\.00 a month\\t-\\tapproved ${q.ref}\\t`));
});

test("Product Lead allowlist: studio costs list in its bare form and with options, nothing broader", async () => {
  const P = await import("../lib/product-lead.js");
  assert.equal(P.allowFamilyOf("Bash(studio costs list)"), "studio-costs-read");
  assert.equal(P.allowFamilyOf("Bash(studio costs list *)"), "studio-costs-read");
  for (const r of ["Bash(studio costs *)", "Bash(studio costs list*)", "Bash(studio costs add *)", "Bash(studio costs show *)"]) assert.notEqual(P.allowFamilyOf(r), "studio-costs-read", r);
});

test("the Director's note never decides a spend: Decline with a note that says Approve adds no entry; Approve with a note adds one", () => {
  const st = fresh();
  const declined = askSpend(st, { what: "Declined hosting" });
  const approved = askSpend(st, { what: "Approved hosting" });
  const ok = (ref, answer, note) => record(st, { ref, answer, note, source: "console", by: "console", confirm: consoleConfirm }, NOW);
  assert.equal(ok(declined.ref, "Decline", "Approve").reason, null);
  assert.deepEqual(C.syncApprovals(st, { now: NOW }), [], "a Decline with any note adds nothing");
  assert.equal(ok(approved.ref, "approve", "Decline if it goes over budget").reason, null);
  const rows = C.syncApprovals(st, { now: NOW });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].approval, approved.ref);
  assert.equal(entries(st).length, 1);
});

test("the Director's reserved changes on a spend question needs a note and records no cost", () => {
  const st = fresh();
  const q = askSpend(st, { what: "Changed hosting" });
  assert.throws(() => record(st, { ref: q.ref, answer: "changes", source: "console", by: "console", confirm: consoleConfirm }, NOW), /changes needs a note/);
  const r = record(st, { ref: q.ref, answer: "changes", note: "Approve a cheaper plan instead", source: "console", by: "console", confirm: consoleConfirm }, NOW);
  assert.deepEqual([r.reason, r.answer.answer], [null, "changes"]);
  assert.deepEqual(C.syncApprovals(st, { now: NOW }), []);
  assert.equal(entries(st).length, 0);
});

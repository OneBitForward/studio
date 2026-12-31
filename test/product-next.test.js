// The product card's one next action (dashboard/product-next.js): a pure decision from the product's state and its
// Product Lead session, one case per state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEAD_STATUS, leadStatus, nextAction } from "../dashboard/product-next.js";
import { waitingFor } from "../dashboard/lifecycle-page.js";

const stagesOf = (states) => ["Brief", "Validation", "Spec and prototype", "Architecture", "Build", "Launch", "Maintain"].map((stage, i) => ({ stage, state: states[i] ?? "not started" }));
const P = (o = {}) => ({ name: "reminders", location: "kickoff", branch: "product/reminders-kickoff", status: "ok", current: "Brief", stages: stagesOf(["in progress"]), unverified: 0, leftover: false, ...o });
const T = Date.parse("2026-12-31T10:00:00.000Z");
const decide = (p, entry, known = true) => nextAction(p, waitingFor(p), leadStatus(entry, known));

test("leadStatus: unknown, none, starting (no hook yet: folder trust), waiting, running, ended (at once or later)", () => {
  assert.deepEqual(leadStatus(undefined, false), { state: "unknown" });
  assert.deepEqual(leadStatus(undefined), { state: "none" });
  assert.deepEqual(leadStatus({ state: "running", started: T, quiet: true }), { state: "starting", started: T });
  assert.deepEqual(leadStatus({ state: "running", started: T }), { state: "running", started: T });
  assert.deepEqual(leadStatus({ state: "waiting for input", started: T, since: T + 1 }), { state: "waiting", started: T, since: T + 1, guard: null });
  const guard = { files: ["package.json scripts"], at: T, waiting: true };
  assert.equal(leadStatus({ state: "waiting for input", started: T, since: T, guard }).guard, guard);
  assert.equal(leadStatus({ state: "waiting for input", guard: { ...guard, waiting: false } }).guard, null, "a guard ask that is not why it waits");
  assert.deepEqual(leadStatus({ state: "ended", started: T, quiet: true }), { state: "ended", started: T, atOnce: true });
  assert.deepEqual(leadStatus({ state: "ended" }), { state: "ended", started: null, atOnce: false });
  assert.deepEqual(leadStatus({ state: "weird" }), { state: "unknown" });
  for (const s of ["unknown", "none", "starting", "waiting", "running", "ended"]) assert.ok(LEAD_STATUS[s].label, s);
});

test("just created, no session: Start the Product Lead, and the line does not claim it works", () => {
  const d = decide(P(), undefined);
  assert.deepEqual(d.primary, { type: "start", again: false });
  assert.equal(d.line, "Brief is in progress. No Product Lead is running.");
  assert.equal(decide(P({ stages: stagesOf(["not started"]) }), undefined).line, "Brief is next. No Product Lead is running.");
  assert.equal(decide(P({ location: "main" }), undefined).primary, null, "no kickoff working copy to start in");
});

test("started, no hook has fired yet: the folder-trust question, attach is the action", () => {
  const d = decide(P(), { state: "running", started: T, quiet: true });
  assert.deepEqual(d.primary, { type: "attach", why: "trust" });
  assert.match(d.line, /folder-trust question/);
});

test("waiting at its terminal: attach, with why (the checks guard, or input)", () => {
  assert.deepEqual(decide(P(), { state: "waiting for input", since: T }).primary, { type: "attach", why: "input" });
  assert.deepEqual(decide(P(), { state: "waiting for input", since: T, guard: { files: [], at: T, waiting: true } }).primary, { type: "attach", why: "guard" });
  // A terminal prompt blocks the Product Lead, so it leads even when a question is open too.
  assert.equal(decide(P({ stages: stagesOf(["waiting for Director"]) }), { state: "waiting for input", since: T }).primary.type, "attach");
});

test("a question waits for the Director: the link to it (the open approval question when the list names one)", () => {
  const brief = decide(P({ stages: stagesOf(["waiting for Director"]) }), { state: "running", started: T });
  assert.deepEqual(brief.primary, { type: "question", ref: null });
  assert.match(brief.line, /Answer the Product Lead's questions about the brief/);
  const spec = P({ current: "Spec and prototype", stages: stagesOf(["done", "approved", "waiting for Director"]), approvals: { spec: { state: "not-approved", open: [{ ref: "Q-12", drifted: false }] } } });
  assert.deepEqual(decide(spec, { state: "running", started: T }).primary, { type: "question", ref: "Q-12" });
  // No session: answering still comes first; the line says no Product Lead runs.
  const idle = decide(spec, undefined);
  assert.equal(idle.primary.type, "question");
  assert.match(idle.line, /No Product Lead is running\.$/);
});

test("running, nothing needed from the Director: no action, a plain state line", () => {
  const d = decide(P(), { state: "running", started: T });
  assert.equal(d.primary, null);
  assert.equal(d.line, "The Product Lead is working on Brief.");
  const research = decide(P({ current: "Validation", stages: stagesOf(["done", "in progress"]) }), { state: "running", started: T });
  assert.equal(research.primary, null, "the Product Lead starts the research itself: Run research is never the lead");
});

test("ended: start it again; ended at once says it exited before it began", () => {
  assert.deepEqual(decide(P(), { state: "ended", started: T }).primary, { type: "start", again: true });
  assert.equal(decide(P(), { state: "ended", started: T }).line, "The Product Lead exited.");
  assert.equal(decide(P(), { state: "ended", started: T, quiet: true }).line, "The Product Lead exited before it began work.");
});

test("sessions unknown: no action, and the line says so instead of guessing", () => {
  const d = decide(P(), undefined, false);
  assert.equal(d.primary, null);
  assert.equal(d.line, "Brief is in progress. Its Product Lead session could not be read.");
});

test("files unreadable or approval not verified: the stage table command; stopped or launched: nothing to do", () => {
  assert.deepEqual(decide(P({ status: "malformed", current: null, stages: [] }), undefined).primary, { type: "status" });
  assert.deepEqual(decide(P({ unverified: 1 }), { state: "running", started: T }).primary, { type: "status" });
  const stopped = decide(P({ current: "Validation", stages: stagesOf(["done", "stopped"]) }), undefined);
  assert.equal(stopped.primary, null);
  assert.match(stopped.line, /no-go/);
  assert.equal(decide(P({ current: "launched" }), undefined).primary, null);
});

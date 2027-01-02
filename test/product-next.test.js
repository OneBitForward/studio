// The product card's one next action (dashboard/product-next.js): a pure decision from the product's state and its
// Product Lead session, one case per state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEAD_STATUS, TRUST_AFTER_MS, isLive, leadStatus, nextAction } from "../dashboard/product-next.js";
import { waitingFor } from "../dashboard/lifecycle-page.js";

const stagesOf = (states) => ["Brief", "Validation", "Spec and prototype", "Architecture", "Build", "Launch", "Maintain"].map((stage, i) => ({ stage, state: states[i] ?? "not started" }));
const P = (o = {}) => ({ name: "reminders", location: "kickoff", branch: "product/reminders-kickoff", status: "ok", current: "Brief", stages: stagesOf(["in progress"]), unverified: 0, leftover: false, ...o });
const T = Date.parse("2026-12-31T10:00:00.000Z");
const NOW = T + 60_000;
const decide = (p, entry, known = true, now = NOW) => nextAction(p, waitingFor(p), leadStatus(entry, known, now));

test("leadStatus: unknown, none, starting, trust (no hook 20 s after start), waiting, running, ended (at once or later)", () => {
  assert.deepEqual(leadStatus(undefined, false), { state: "unknown" });
  assert.deepEqual(leadStatus(undefined), { state: "none" });
  assert.deepEqual(leadStatus({ state: "running", started: T, quiet: true }, true, T + 5_000), { state: "starting", started: T }, "just started: no folder-trust wording yet");
  assert.deepEqual(leadStatus({ state: "running", started: T, quiet: true }, true, T + TRUST_AFTER_MS), { state: "trust", started: T });
  assert.deepEqual(leadStatus({ state: "running", quiet: true }), { state: "trust", started: null }, "when it started is unknown");
  assert.ok(isLive({ state: "starting" }) && isLive({ state: "trust" }) && isLive({ state: "waiting" }) && !isLive({ state: "ended" }) && !isLive({ state: "none" }));
  assert.deepEqual(leadStatus({ state: "running", started: T }), { state: "running", started: T });
  assert.deepEqual(leadStatus({ state: "waiting for input", started: T, since: T + 1 }), { state: "waiting", started: T, since: T + 1, guard: null });
  const guard = { files: ["package.json scripts"], at: T, waiting: true };
  assert.equal(leadStatus({ state: "waiting for input", started: T, since: T, guard }).guard, guard);
  assert.equal(leadStatus({ state: "waiting for input", guard: { ...guard, waiting: false } }).guard, null, "a guard ask that is not why it waits");
  assert.deepEqual(leadStatus({ state: "ended", started: T, quiet: true }), { state: "ended", started: T, atOnce: true });
  assert.deepEqual(leadStatus({ state: "ended" }), { state: "ended", started: null, atOnce: false });
  assert.deepEqual(leadStatus({ state: "weird" }), { state: "unknown" });
  for (const s of ["unknown", "none", "starting", "trust", "waiting", "running", "ended"]) assert.ok(LEAD_STATUS[s].label, s);
});

test("just created, no session: Start the Product Lead, and the line does not claim it works", () => {
  const d = decide(P(), undefined);
  assert.deepEqual(d.primary, { type: "start", again: false, command: false });
  assert.equal(d.line, "Next: start the Product Lead. It reviews your brief with you.");
  assert.equal(decide(P({ stages: stagesOf(["not started"]) }), undefined).line, "Next: start the Product Lead. It reviews your brief with you.");
  assert.equal(decide(P({ current: "Spec and prototype", stages: stagesOf(["done", "done", "in progress"]) }), undefined).line, "Next: start the Product Lead. It picks up Spec and prototype.");
  assert.equal(decide(P({ location: "main" }), undefined).primary, null, "no kickoff working copy to start in");
});

test("started, no hook has fired yet: Starting for 20 s, then the folder-trust question with attach as the action", () => {
  const early = decide(P(), { state: "running", started: T, quiet: true }, true, T + 3_000);
  assert.equal(early.primary, null);
  assert.equal(early.line, "The Product Lead is starting.");
  const d = decide(P(), { state: "running", started: T, quiet: true });
  assert.deepEqual(d.primary, { type: "attach", why: "trust" });
  assert.equal(d.line, "Next: attach and answer Claude Code's folder-trust question.");
});

test("waiting at its terminal: attach, with why (the checks guard, or input)", () => {
  assert.deepEqual(decide(P(), { state: "waiting for input", since: T }).primary, { type: "attach", why: "input" });
  assert.deepEqual(decide(P(), { state: "waiting for input", since: T, guard: { files: [], at: T, waiting: true } }).primary, { type: "attach", why: "guard" });
  // A terminal prompt blocks the Product Lead, so it leads even when a question is open too.
  assert.equal(decide(P({ stages: stagesOf(["waiting for Director"]) }), { state: "waiting for input", since: T }).primary.type, "attach");
  // Whatever the stage: also on a stopped or launched product (Codex review).
  assert.equal(decide(P({ current: "Validation", stages: stagesOf(["done", "stopped"]) }), { state: "waiting for input", since: T }).primary.type, "attach");
  assert.equal(decide(P({ current: "launched" }), { state: "waiting for input", since: T }).primary.type, "attach");
});

test("a question waits for the Director: the link to it (the open approval question when the list names one)", () => {
  const brief = decide(P({ stages: stagesOf(["waiting for Director"]) }), { state: "running", started: T });
  assert.deepEqual(brief.primary, { type: "question", ref: null });
  assert.equal(brief.line, "Next: answer the Product Lead's questions about the brief on the Questions page.");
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
  assert.deepEqual(decide(P(), { state: "ended", started: T }).primary, { type: "start", again: true, command: false });
  assert.deepEqual(decide(P(), { state: "ended", started: T, quiet: true }).primary, { type: "start", again: true, command: true }, "it ended at once: the terminal command in view");
  assert.equal(decide(P(), { state: "ended", started: T }).line, "The Product Lead exited. Next: start the Product Lead again.");
  assert.equal(decide(P(), { state: "ended", started: T, quiet: true }).line, "The Product Lead exited before it began work. Next: start the Product Lead again.");
});

test("sessions unknown: Start with the terminal command in view (Codex review), and the line says so instead of guessing", () => {
  const d = decide(P(), undefined, false);
  assert.deepEqual(d.primary, { type: "start", again: false, command: true });
  assert.equal(decide(P({ location: "main" }), undefined, false).primary, null);
  assert.equal(d.line, "Brief is in progress. Its Product Lead session could not be read. Next: start the Product Lead.");
});

test("files unreadable or approval not verified: the stage table command; stopped or launched: nothing to do", () => {
  assert.deepEqual(decide(P({ status: "malformed", current: null, stages: [] }), undefined).primary, { type: "status" });
  assert.deepEqual(decide(P({ unverified: 1 }), { state: "running", started: T }).primary, { type: "status" });
  const stopped = decide(P({ current: "Validation", stages: stagesOf(["done", "stopped"]) }), undefined);
  assert.equal(stopped.primary, null);
  assert.match(stopped.line, /no-go/);
  assert.equal(decide(P({ current: "launched" }), undefined).primary, null);
  // A stopped product with a newer open question: the question leads (Codex review).
  const again = decide(P({ current: "Validation", stages: stagesOf(["done", "stopped"]), approvals: { validation: { state: "stopped", ref: "Q-3", date: "2026-12-30", open: [{ ref: "Q-9", drifted: false }] } } }), undefined);
  assert.deepEqual(again.primary, { type: "question", ref: "Q-9" });
  assert.match(again.line, /no-go[^]*Q-9 waits for your answer\. No Product Lead is running\.$/);
});

test("research failed: Run research again is the one main action, unless a session waits or a question is open", async () => {
  const { researchFailed } = await import("../dashboard/product-next.js");
  const V = P({ current: "Validation", stages: stagesOf(["done", "in progress"]) });
  const run = (p, entry, research) => nextAction(p, waitingFor(p), leadStatus(entry, true, NOW), research);
  for (const r of [
    { state: "failed", reason: "no-sources" },
    { state: "failed", reason: "stalled" },
    { state: "failed", reason: "worker-gone" },
    { state: "stopped", reason: "stopped" },
    { state: "done", fetches: 0, recommendation: "go" },
  ]) {
    assert.equal(researchFailed(r), true, JSON.stringify(r));
    for (const entry of [{ state: "running", started: T }, undefined, { state: "ended", started: T }]) {
      const d = run(V, entry, r);
      assert.deepEqual(d.primary, { type: "research" }, `${JSON.stringify(r)} ${JSON.stringify(entry)}`);
      assert.equal(d.line, "Next: run the market research again (Validation). The last run did not finish.");
    }
  }
  const failed = { state: "failed", reason: "no-sources" };
  // A session waiting at its terminal, or an open question, still comes first.
  assert.equal(run(V, { state: "waiting for input", started: T }, failed).primary.type, "attach");
  assert.equal(run(V, { state: "running", quiet: true, started: T - 60_000 }, failed).primary.type, "attach");
  const asked = P({ current: "Validation", stages: stagesOf(["done", "waiting for Director"]) });
  assert.equal(run(asked, { state: "running", started: T }, failed).primary.type, "question");
  // Not in a kickoff working copy: no research action.
  assert.notEqual(run({ ...V, location: "main" }, undefined, failed).primary?.type, "research");
  // Done with pages read, running, never run or not known: not the lead.
  for (const r of [{ state: "done", fetches: 3, recommendation: "go" }, { state: "running" }, null, undefined]) {
    assert.equal(researchFailed(r), false, JSON.stringify(r));
    assert.notEqual(run(V, { state: "running", started: T }, r).primary?.type, "research", JSON.stringify(r));
  }
});

test("Validation, research never run, nobody working on it: Run research is the next step; a running Product Lead does it itself", () => {
  const V = P({ current: "Validation", stages: stagesOf(["done", "in progress"]) });
  const run = (p, entry, research) => nextAction(p, waitingFor(p), leadStatus(entry, true, NOW), research);
  for (const entry of [undefined, { state: "ended", started: T }]) {
    const d = run(V, entry, null);
    assert.deepEqual(d.primary, { type: "research" });
    assert.equal(d.line, "Next: run the market research. It is the first step of Validation.");
  }
  assert.equal(run(V, { state: "running", started: T }, null).primary, null);
  assert.equal(run(V, undefined, undefined).primary.type, "start", "research state not known: the lead action stays Start");
  assert.equal(run(V, undefined, { state: "running" }).primary.type, "start");
  assert.equal(run({ ...V, location: "main" }, undefined, null).primary, null);
  assert.equal(run(P({ current: "Validation", stages: stagesOf(["done", "stopped"]) }), undefined, null).primary, null, "stopped: nothing to run");
});

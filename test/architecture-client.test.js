import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initialState, reduce, view, keyAction, edgeKey, IDLE, PLAY_MS } from "../dashboard/architecture-client.js";
import { clientData } from "../dashboard/architecture-page.js";

const MODEL = JSON.parse(readFileSync(new URL("../architecture/model.json", import.meta.url), "utf8"));
const DATA = JSON.parse(clientData(MODEL));
const run = (state, ...actions) => actions.reduce((s, a) => reduce(DATA, s, a), state);

test("initial state: tour from ?tour=1, a part or a flow from the hash", () => {
  assert.equal(initialState(DATA, { tour: true }).mode, "tour");
  assert.deepEqual(initialState(DATA, { hash: "#c-dashboard" }), { ...IDLE, mode: "component", component: "dashboard" });
  assert.equal(initialState(DATA, { hash: "#f-secret" }).flow, "secret");
  assert.deepEqual(initialState(DATA, { hash: "#f-unknown" }), IDLE);
  assert.deepEqual(initialState(DATA, { hash: "#<script>" }), IDLE);
  assert.deepEqual(initialState(DATA), IDLE);
  assert.deepEqual(initialState({ flows: [] }, { tour: true }), IDLE, "no tour steps, no tour");
});

test("selecting a part highlights it and its links", () => {
  const v = view(DATA, run(IDLE, { type: "select", id: "secrets" }));
  assert.equal(v.pane, "component");
  assert.deepEqual(v.nodes, { secrets: "selected" });
  assert.equal(v.edges[edgeKey("secrets", "onepassword")], "path");
  assert.equal(v.edges[edgeKey("studio-cli", "secrets")], "path");
  assert.equal(v.dim, false);
});

test("a flow highlights its path step by step, with badges and a step label", () => {
  let s = run(IDLE, { type: "flow", id: "question" });
  let v = view(DATA, s);
  assert.equal(v.pane, "flow:question");
  assert.equal(v.stepLabel, "Step 1 of 7");
  assert.deepEqual(v.nodes, { brain: "current", "studio-cli": "current", "director-inbox": "current" });
  assert.equal(v.edges[edgeKey("brain", "studio-cli")], "current");
  assert.equal(v.badges.telegram, "3", "future parts show the first step that uses them");
  s = run(s, { type: "step", delta: 3 });
  v = view(DATA, s);
  assert.equal(v.step, 3);
  assert.equal(v.nodes["front-desk"], "current");
  assert.equal(v.nodes.brain, "path");
  assert.equal(v.badges.telegram, "4", "parts in the current step show that step");
  assert.equal(v.edges[edgeKey("telegram", "front-desk")], "current");
  assert.equal(v.edges[edgeKey("brain", "studio-cli")], "path");
  assert.equal(run(s, { type: "step", delta: 99 }).step, 6, "clamped at the end");
  assert.equal(run(s, { type: "step", delta: -99 }).step, 0, "clamped at the start");
  assert.equal(run(s, { type: "goto", index: 5 }).step, 5);
  assert.deepEqual(run(IDLE, { type: "flow", id: "nope" }), IDLE);
  assert.deepEqual(run(IDLE, { type: "goto", index: 2 }), IDLE, "no flow, nothing to step");
  assert.deepEqual(run(IDLE, { type: "step", delta: 1 }), IDLE);
});

test("play advances on each tick, stops at the last step, and restarts from the end", () => {
  assert.ok(PLAY_MS >= 1000, "a restrained pace");
  let s = run(IDLE, { type: "flow", id: "secret" }, { type: "play" });
  assert.equal(view(DATA, s).playing, true);
  for (let i = 0; i < 10; i++) s = run(s, { type: "tick" });
  assert.equal(s.step, 4);
  assert.equal(s.playing, false);
  assert.equal(run(s, { type: "tick" }), s, "ticks after the end change nothing");
  s = run(s, { type: "toggle-play" });
  assert.equal(s.step, 0, "play at the end starts again");
  assert.equal(s.playing, true);
  s = run(s, { type: "toggle-play" });
  assert.equal(s.playing, false);
  assert.equal(run(s, { type: "tick" }), s, "no ticks while paused");
  assert.equal(run(s, { type: "play" }, { type: "step", delta: 1 }).playing, false, "manual stepping pauses");
  assert.deepEqual(run(IDLE, { type: "play" }), IDLE);
});

test("the tour steps forward and back and highlights its parts", () => {
  let s = run(IDLE, { type: "tour-start" });
  let v = view(DATA, s);
  assert.equal(v.pane, "tour:0");
  assert.equal(v.dim, true);
  assert.deepEqual(Object.keys(v.nodes).sort(), ["director-desk", "director-phone"]);
  s = run(s, { type: "tour-prev" });
  assert.equal(s.tour, 0);
  for (let i = 0; i < 20; i++) s = run(s, { type: "tour-next" });
  assert.equal(s.tour, DATA.tour.length - 1);
  v = view(DATA, run(IDLE, { type: "tour-start" }, { type: "tour-next" }, { type: "tour-next" }));
  assert.equal(v.edges[edgeKey("brain", "engineers")], "current", "links between highlighted parts light up");
  assert.deepEqual(run(IDLE, { type: "tour-next" }), IDLE, "tour keys do nothing outside the tour");
  assert.deepEqual(run(IDLE, { type: "tour-prev" }), IDLE);
  assert.deepEqual(reduce({ tour: [] }, IDLE, { type: "tour-start" }), IDLE);
  assert.equal(view(DATA, { ...IDLE, mode: "tour", tour: 99 }).pane, "intro");
  assert.deepEqual(run(s, { type: "close" }), IDLE);
  assert.equal(run(s, { type: "unknown" }), s);
});

test("keyboard: Escape closes, arrows step through flows and the tour", () => {
  assert.equal(keyAction(IDLE, "Escape"), null);
  assert.deepEqual(keyAction({ ...IDLE, mode: "component" }, "Escape"), { type: "close" });
  const flow = { ...IDLE, mode: "flow", flow: "secret" };
  assert.deepEqual(keyAction(flow, "ArrowRight"), { type: "step", delta: 1 });
  assert.deepEqual(keyAction(flow, "ArrowLeft"), { type: "step", delta: -1 });
  const tour = { ...IDLE, mode: "tour" };
  assert.deepEqual(keyAction(tour, "ArrowRight"), { type: "tour-next" });
  assert.deepEqual(keyAction(tour, "ArrowLeft"), { type: "tour-prev" });
  assert.equal(keyAction(tour, "a"), null);
});

test("view of an idle or broken state is the intro", () => {
  assert.equal(view(DATA, IDLE).pane, "intro");
  assert.equal(view(DATA, { ...IDLE, mode: "flow", flow: "gone" }).pane, "intro");
  assert.equal(view({}, { ...IDLE, mode: "component", component: "x" }).pane, "component");
});

test("a group (the Software Factory) is chosen from the flow chooser or the address and highlights its parts", () => {
  const g = DATA.groups.find((x) => x.id === "software-factory");
  assert.deepEqual([...g.nodes].sort(), ["architecture-reviewer", "branch-rules", "ci-gates", "code-reviewer", "engineers", "security-reviewer"]);
  const st = run(IDLE, { type: "pick", value: "group:software-factory" });
  assert.deepEqual(st, { ...IDLE, mode: "group", group: "software-factory" });
  const v = view(DATA, st);
  assert.equal(v.pane, "group:software-factory");
  assert.equal(v.pick, "group:software-factory", "the chooser shows the group");
  assert.equal(v.flow, "", "no flow player for a group");
  assert.equal(v.dim, true);
  assert.deepEqual(Object.keys(v.nodes).sort(), [...g.nodes].sort());
  assert.ok(Object.values(v.nodes).every((c) => c === "current"));
  assert.equal(v.edges[edgeKey("engineers", "code-reviewer")] ?? v.edges[edgeKey("code-reviewer", "engineers")] ?? "none", DATA.links.some((l) => [l.from, l.to].sort().join() === "code-reviewer,engineers") ? "current" : "none");
  for (const k of Object.keys(v.edges)) {
    const [a, b] = k.split(">");
    assert.ok(g.nodes.includes(a) && g.nodes.includes(b), `${k} joins two members`);
  }
  // A flow from the same chooser, an unknown group, and the address.
  assert.equal(view(DATA, run(IDLE, { type: "pick", value: "secret" })).pick, "secret");
  assert.deepEqual(run(IDLE, { type: "pick", value: "group:ghost" }), IDLE);
  assert.deepEqual(run(IDLE, { type: "pick", value: "" }), IDLE);
  assert.deepEqual(initialState(DATA, { hash: "#g-software-factory" }), { ...IDLE, mode: "group", group: "software-factory" });
  assert.deepEqual(initialState(DATA, { hash: "#g-ghost" }), IDLE);
  assert.deepEqual(run(st, { type: "close" }), IDLE);
  assert.deepEqual(keyAction(st, "Escape"), { type: "close" });
  assert.equal(keyAction(st, "ArrowRight"), null);
});

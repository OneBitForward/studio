// Browser logic for the Architecture page, as pure functions (tested in node).
// dashboard/app.js imports this module and applies view() to the page; nothing here touches the DOM.

export const PLAY_MS = 2600;

export const IDLE = Object.freeze({ mode: "idle", component: null, flow: null, group: null, step: 0, playing: false, tour: 0 });

const flowOf = (data, id) => (data.flows ?? []).find((f) => f.id === id);
const groupOf = (data, id) => (data.groups ?? []).find((g) => g.id === id);
const clamp = (i, n) => Math.max(0, Math.min(n - 1, i));

// initialState: ?tour=1 starts the tour; #c-<id> selects a part; #f-<id> shows a flow; #g-<id> a group.
export function initialState(data, { tour = false, hash = "" } = {}) {
  if (tour && (data.tour ?? []).length) return { ...IDLE, mode: "tour" };
  const m = /^#([cfg])-([a-z0-9-]+)$/.exec(hash);
  if (m && m[1] === "c") return { ...IDLE, mode: "component", component: m[2] };
  if (m && m[1] === "f" && flowOf(data, m[2])) return { ...IDLE, mode: "flow", flow: m[2] };
  if (m && m[1] === "g" && groupOf(data, m[2])) return { ...IDLE, mode: "group", group: m[2] };
  return { ...IDLE };
}

// reduce: the next state for one user action.
export function reduce(data, state, action) {
  const flow = flowOf(data, state.flow);
  const steps = flow ? flow.steps.length : 0;
  const tourLen = (data.tour ?? []).length;
  switch (action.type) {
    case "select":
      return { ...IDLE, mode: "component", component: action.id };
    case "flow":
      return flowOf(data, action.id) ? { ...IDLE, mode: "flow", flow: action.id } : { ...IDLE };
    case "group":
      return groupOf(data, action.id) ? { ...IDLE, mode: "group", group: action.id } : { ...IDLE };
    case "pick": {
      // The flow chooser: a flow id, or group:<id>.
      const v = String(action.value ?? "");
      return v.startsWith("group:") ? reduce(data, state, { type: "group", id: v.slice(6) }) : reduce(data, state, { type: "flow", id: v });
    }
    case "goto":
      return flow ? { ...state, mode: "flow", step: clamp(action.index, steps), playing: false } : state;
    case "step":
      return flow ? { ...state, step: clamp(state.step + action.delta, steps), playing: false } : state;
    case "play":
      if (!flow) return state;
      return { ...state, playing: true, step: state.step >= steps - 1 ? 0 : state.step };
    case "pause":
      return { ...state, playing: false };
    case "toggle-play":
      return reduce(data, state, { type: state.playing ? "pause" : "play" });
    case "tick":
      if (!flow || !state.playing) return state;
      if (state.step >= steps - 1) return { ...state, playing: false };
      return { ...state, step: state.step + 1, playing: state.step + 1 < steps - 1 };
    case "tour-start":
      return tourLen ? { ...IDLE, mode: "tour" } : state;
    case "tour-next":
      return state.mode === "tour" ? { ...state, tour: clamp(state.tour + 1, tourLen) } : state;
    case "tour-prev":
      return state.mode === "tour" ? { ...state, tour: clamp(state.tour - 1, tourLen) } : state;
    case "close":
      return { ...IDLE };
    default:
      return state;
  }
}

export const edgeKey = (from, to) => `${from}>${to}`;

// linksBetween: drawn links whose ends are in `a` and `b` (either direction).
function linksBetween(data, a, b) {
  const out = [];
  for (const l of data.links ?? []) {
    if ((a.has(l.from) && b.has(l.to)) || (a.has(l.to) && b.has(l.from))) out.push(edgeKey(l.from, l.to));
  }
  return out;
}

// view: what the page should show for a state. Classes: current, path, selected.
export function view(data, state) {
  const out = { pane: "intro", nodes: {}, edges: {}, badges: {}, dim: false, playing: false, stepLabel: "", step: -1, total: 0, flow: "", pick: "" };
  if (state.mode === "component" && state.component) {
    out.pane = "component";
    out.nodes[state.component] = "selected";
    for (const l of data.links ?? []) {
      if (l.from === state.component || l.to === state.component) out.edges[edgeKey(l.from, l.to)] = "path";
    }
    return out;
  }
  if (state.mode === "tour") {
    const t = (data.tour ?? [])[state.tour];
    if (!t) return out;
    out.pane = `tour:${state.tour}`;
    out.dim = true;
    for (const n of t.nodes) out.nodes[n] = "current";
    const s = new Set(t.nodes);
    for (const k of linksBetween(data, s, s)) out.edges[k] = "current";
    return out;
  }
  const group = groupOf(data, state.group);
  if (state.mode === "group" && group) {
    out.pane = `group:${group.id}`;
    out.pick = `group:${group.id}`;
    out.dim = true;
    for (const n of group.nodes) out.nodes[n] = "current";
    const s = new Set(group.nodes);
    for (const k of linksBetween(data, s, s)) out.edges[k] = "current";
    return out;
  }
  const flow = flowOf(data, state.flow);
  if (state.mode !== "flow" || !flow) return out;
  const step = clamp(state.step, flow.steps.length);
  out.pane = `flow:${flow.id}`;
  out.flow = flow.id;
  out.pick = flow.id;
  out.dim = true;
  out.step = step;
  out.total = flow.steps.length;
  out.playing = state.playing === true;
  out.stepLabel = `Step ${step + 1} of ${flow.steps.length}`;
  // Badge: the current step number for parts in it, otherwise the first step that uses the part.
  flow.steps.forEach((s, i) => {
    for (const n of s.nodes) {
      if (i <= step && out.nodes[n] !== "current") out.nodes[n] = i === step ? "current" : "path";
      if (i === step || !out.badges[n]) out.badges[n] = String(i + 1);
    }
  });
  for (let i = 0; i <= step; i++) {
    const here = new Set(flow.steps[i].nodes);
    const before = i > 0 ? new Set(flow.steps[i - 1].nodes) : new Set();
    const keys = [...linksBetween(data, here, here), ...linksBetween(data, before, here)];
    for (const k of keys) out.edges[k] = i === step ? "current" : out.edges[k] === "current" ? "current" : "path";
  }
  return out;
}

// keyAction: the action for a key press on the page (Escape closes, arrows step through a flow or the tour).
export function keyAction(state, key) {
  if (key === "Escape" && state.mode !== "idle") return { type: "close" };
  if (state.mode === "flow" && key === "ArrowRight") return { type: "step", delta: 1 };
  if (state.mode === "flow" && key === "ArrowLeft") return { type: "step", delta: -1 };
  if (state.mode === "tour" && key === "ArrowRight") return { type: "tour-next" };
  if (state.mode === "tour" && key === "ArrowLeft") return { type: "tour-prev" };
  return null;
}

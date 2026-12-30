// The flow diagram of the Product lifecycle page: six stages left to right, the review loop over the
// stages it runs in, and your approvals as connectors to a "You" lane (the question loop).
// Pure functions of the model, in the Architecture map's visual language: the same node, edge, arrow,
// chip and status classes (architecture.css) and its text helpers. Wide screens get inline SVG; narrow
// screens get the same stages as a stacked list (renderLifecycleStack). No inline styles.
import { esc, icon } from "./ui.js";
import { wrap, roundedPath } from "./architecture-map.js";
import { stageTitle } from "../lib/lifecycle.js";

export const LC_GEOMETRY = { width: 1120, margin: 24, nodeW: 144, nodeH: 104, nodeY: 84, laneY: 262, laneH: 66, loopRise: 26, loopHalf: 40 };

// Status in words and form: an icon and a label next to the colour, never colour alone.
export const LC_STATUS = {
  live: { text: "Live", icon: "pass", badge: "ob-badge ob-badge--success" },
  partly: { text: "Partly built", icon: "warn", badge: "ob-badge ob-badge--warning" },
  planned: { text: "Planned", icon: "info", badge: "ob-badge" },
};
export const lcStatus = (s) => (Object.hasOwn(LC_STATUS, s) ? s : "planned");

const list = (v) => (Array.isArray(v) ? v : []);

// lcBadge: the status pill (the design system's badge with the Architecture page's status class).
export function lcBadge(status) {
  const s = lcStatus(status);
  return `<span class="${LC_STATUS[s].badge} arch-status" data-status="${s}">${icon(LC_STATUS[s].icon)}${LC_STATUS[s].text}</span>`;
}

// gateLabel: where your approval for a stage counts, in two words.
export const gateLabel = (gate) => (gate && gate.kind === "approval" ? (gate.telegram ? "Telegram, Console or terminal" : "Console or terminal") : "");

// layoutLifecycle: node positions, the review loops and the approval connectors.
export function layoutLifecycle(model, g = LC_GEOMETRY) {
  const stages = list(model.stages);
  const n = Math.max(stages.length, 1);
  const gap = (g.width - 2 * g.margin - n * g.nodeW) / Math.max(n - 1, 1);
  const nodes = stages.map((s, i) => {
    const x = g.margin + i * (g.nodeW + gap);
    return { stage: s, index: i, x, y: g.nodeY, w: g.nodeW, h: g.nodeH, cx: x + g.nodeW / 2 };
  });
  const midY = g.nodeY + g.nodeH / 2;
  const arrows = nodes.slice(1).map((b, i) => ({ from: nodes[i].stage.id, to: b.stage.id, points: [[nodes[i].x + g.nodeW, midY], [b.x - 1, midY]] }));
  const review = list(model.loops).find((l) => l && l.id === "review");
  const loops = nodes
    .filter((nd) => review && list(review.stages).includes(nd.stage.id))
    .map((nd) => ({
      stage: nd.stage.id,
      cx: nd.cx,
      points: [[nd.cx + g.loopHalf, g.nodeY], [nd.cx + g.loopHalf, g.nodeY - g.loopRise], [nd.cx - g.loopHalf, g.nodeY - g.loopRise], [nd.cx - g.loopHalf, g.nodeY - 1]],
    }));
  const gates = nodes
    .filter((nd) => nd.stage.gate && nd.stage.gate.kind === "approval")
    .map((nd) => ({ stage: nd.stage.id, cx: nd.cx, telegram: nd.stage.gate.telegram === true, points: [[nd.cx, g.nodeY + g.nodeH + 1], [nd.cx, g.laneY - 1]] }));
  return { width: g.width, height: g.laneY + g.laneH + 18, nodes, arrows, loops, gates, lane: { x: g.margin, y: g.laneY, w: g.width - 2 * g.margin, h: g.laneH } };
}

// lifecycleDescription: the diagram in words (for screen readers, and as the caption's source).
export function lifecycleDescription(model) {
  const stages = list(model.stages);
  const names = stages.map((s, i) => `${i + 1}, ${stageTitle(s)} (${LC_STATUS[lcStatus(s.status)].text})`).join("; ");
  const review = list(model.loops).find((l) => l && l.id === "review");
  const loopAt = review ? stages.filter((s) => list(review.stages).includes(s.id)).map((s) => s.title).join(" and ") : "";
  const gates = stages.filter((s) => s.gate && s.gate.kind === "approval").map((s) => `${s.title} ends with your approval (${gateLabel(s.gate).toLowerCase()})`);
  return [
    `The stages run from left to right: ${names}.`,
    loopAt ? `A review loop runs inside ${loopAt}: every pull request is checked and reviewed before it is merged.` : "",
    gates.length ? `${gates.join("; ")}.` : "",
    "Below the stages is you, the Product Director: the Product Lead can ask you a question in any stage.",
  ].filter(Boolean).join(" ");
}

function nodeSvg(nd) {
  const s = nd.stage;
  const st = lcStatus(s.status);
  const lines = wrap(s.short ?? s.title, 116, 2, 14.5);
  const titleY = lines.length === 1 ? nd.y + 56 : nd.y + 48;
  const label = LC_STATUS[st].text;
  const iconX = nd.cx - (label.length * 6.1 + 18) / 2;
  const tspans = lines.map((l, i) => `<tspan x="${nd.cx}"${i ? ' dy="17"' : ""}>${esc(l)}</tspan>`).join("");
  return `<a class="node lc-node s-${st}" href="#stage-${esc(s.id)}" data-stage="${esc(s.id)}" aria-label="Stage ${nd.index + 1}, ${esc(stageTitle(s))}: ${label}">
<rect class="box" x="${nd.x}" y="${nd.y}" width="${nd.w}" height="${nd.h}" rx="10"/>
<circle class="lc-num" cx="${nd.x + 18}" cy="${nd.y + 18}" r="11"/><text class="lc-num-text" x="${nd.x + 18}" y="${nd.y + 22}" text-anchor="middle">${nd.index + 1}</text>
<text class="name" x="${nd.cx}" y="${titleY}" text-anchor="middle">${tspans}</text>
<g class="st" transform="translate(${Math.round(iconX)} ${nd.y + nd.h - 25})"><svg class="map-icon" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ob-icon-${LC_STATUS[st].icon}"/></svg><text x="18" y="10.5">${label}</text></g>
</a>`;
}

export function renderLifecycleSvg(model, layout = layoutLifecycle(model)) {
  const g = LC_GEOMETRY;
  const arrows = layout.arrows.map((a) => `<path class="edge lc-step" d="${roundedPath(a.points)}"/>`).join("\n");
  const loops = layout.loops
    .map((l) => `<path class="edge lc-loop" d="${roundedPath(l.points)}"/>
<a class="lc-link" href="#loop-review" aria-label="Review loop, on every pull request"><text class="lc-loop-title" x="${l.cx}" y="${g.nodeY - g.loopRise - 22}" text-anchor="middle">Review loop</text><text class="lc-loop-sub" x="${l.cx}" y="${g.nodeY - g.loopRise - 8}" text-anchor="middle">every pull request</text></a>`)
    .join("\n");
  const gates = layout.gates
    .map((gt) => {
      const y = (g.nodeY + g.nodeH + g.laneY) / 2;
      return `<path class="edge lc-gate${gt.telegram ? "" : " lc-gate--terminal"}" data-both="1" d="${roundedPath(gt.points)}"/>
<text class="lc-gate-title" x="${gt.cx + 9}" y="${y - 3}">You approve</text><text class="lc-gate-sub" x="${gt.cx + 9}" y="${y + 13}">${gt.telegram ? "Telegram, Console or terminal" : "Console or terminal"}</text>`;
    })
    .join("\n");
  const ln = layout.lane;
  const lane = `<a class="lc-link lc-lane" href="#loop-question" aria-label="You, the Product Director. Question loop: the Product Lead asks, you answer, in any stage">
<rect x="${ln.x}" y="${ln.y}" width="${ln.w}" height="${ln.h}" rx="14"/>
<text class="lc-lane-title" x="${ln.x + 20}" y="${ln.y + 28}">You, the Product Director</text>
<text class="lc-lane-sub" x="${ln.x + 20}" y="${ln.y + 48}">Question loop: in any stage the Product Lead can ask you a numbered question, and waits for your answer.</text>
</a>`;
  const nodes = layout.nodes.map(nodeSvg).join("\n");
  return `<svg class="map-svg lc-svg" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" role="group" aria-labelledby="lc-map-h" aria-describedby="lc-map-desc">
<defs>
<marker id="arrow" class="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0 0.5L10 5L0 9.5z"/></marker>
</defs>
<g class="edges">${arrows}
${loops}
${gates}</g>
${lane}
<g class="nodes">${nodes}</g>
</svg>`;
}

// renderLifecycleStack: the same flow for narrow screens, stacked top to bottom.
export function renderLifecycleStack(model) {
  const review = list(model.loops).find((l) => l && l.id === "review");
  const items = list(model.stages)
    .map((s, i) => {
      const st = lcStatus(s.status);
      const notes = [];
      if (review && list(review.stages).includes(s.id)) notes.push(`<span class="lc-chip-note">${icon("check")}Review loop on every pull request</span>`);
      if (s.gate && s.gate.kind === "approval") notes.push(`<span class="lc-chip-note">${icon("user")}You approve: ${gateLabel(s.gate)}</span>`);
      return `<li><a class="chip node lc-chip s-${st}" href="#stage-${esc(s.id)}" data-stage="${esc(s.id)}"><span class="chip-name"><span class="lc-chip-num">${i + 1}</span>${esc(stageTitle(s))}</span><span class="st">${icon(LC_STATUS[st].icon)}${LC_STATUS[st].text}</span>${notes.join("")}</a></li>`;
    })
    .join("");
  return `<ol class="lc-stack" aria-label="The stages, in order">${items}</ol>
<a class="chip lc-chip lc-chip--you" href="#loop-question"><span class="chip-name">You, the Product Director</span><span class="lc-chip-note">${icon("info")}In any stage the Product Lead can ask you a question</span></a>`;
}

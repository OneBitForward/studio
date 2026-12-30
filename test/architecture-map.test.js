import { test } from "node:test";
import { asInReview } from "./architecture-in-review.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  layoutMap, segments, roundedPath, renderMapSvg, renderStackMap, mapDescription, wrap, textWidth,
  mapRows, channelCrossings, orderLanes, statusIcon, statusBadge, GEOMETRY,
} from "../dashboard/architecture-map.js";

const MODEL = JSON.parse(readFileSync(new URL("../architecture/model.json", import.meta.url), "utf8"));
const clone = (v) => structuredClone(v);
const HOSTILE = '<script>alert("x")</script>&\'';

const nodesOf = (layout) => layout.rows.flatMap((r) => r.nodes);
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// crossings: a horizontal piece of one link crossing a vertical piece of another.
function crossings(layout) {
  const segs = segments(layout);
  let n = 0;
  for (const h of segs) {
    if (h.a[1] !== h.b[1]) continue;
    for (const v of segs) {
      if (v.edge === h.edge || v.a[0] !== v.b[0]) continue;
      const x = v.a[0];
      const y = h.a[1];
      if (x > Math.min(h.a[0], h.b[0]) + 0.5 && x < Math.max(h.a[0], h.b[0]) - 0.5 && y > Math.min(v.a[1], v.b[1]) + 0.5 && y < Math.max(v.a[1], v.b[1]) - 0.5) n++;
    }
  }
  return n;
}

test("the real map: parts never overlap, stay inside the drawing, and links are tidy", () => {
  const layout = layoutMap(MODEL);
  const nodes = nodesOf(layout);
  assert.equal(nodes.length, MODEL.components.length);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    assert.ok(n.x >= GEOMETRY.left - 1 && n.x + n.w <= GEOMETRY.right + 1 && n.y >= 0 && n.y + n.h <= layout.height, n.id);
    for (const m of nodes.slice(i + 1)) assert.ok(!overlaps(n, m), `${n.id} overlaps ${m.id}`);
  }
  for (const s of segments(layout)) {
    assert.ok(s.a[0] === s.b[0] || s.a[1] === s.b[1], `${s.edge} has a diagonal piece`);
    for (const n of nodes) {
      const inside = Math.max(s.a[0], s.b[0]) > n.x + 1 && Math.min(s.a[0], s.b[0]) < n.x + n.w - 1
        && Math.max(s.a[1], s.b[1]) > n.y + 1 && Math.min(s.a[1], s.b[1]) < n.y + n.h - 1;
      assert.ok(!inside, `${s.edge} passes through ${n.id}`);
    }
  }
  assert.equal(crossings(layout), 0, "links cross");
  // Planned parts have no drawn links; every other link is drawn.
  const planned = new Set(MODEL.components.filter((c) => c.status === "planned").map((c) => c.id));
  assert.equal(layout.edges.length, MODEL.links.filter((l) => !planned.has(l.from) && !planned.has(l.to)).length);
  // The machine zone encloses its layers.
  const machine = layout.zones.find((z) => z.kind === "machine");
  for (const r of layout.rows.filter((row) => row.zone.kind === "machine")) assert.ok(r.y > machine.top && r.y + GEOMETRY.nodeH < machine.bottom);
});

test("map labels fit their boxes", () => {
  for (const c of MODEL.components) {
    for (const line of wrap(c.short)) assert.ok(textWidth(line) <= 122, `${c.id}: ${line}`);
  }
});

test("wrap and textWidth", () => {
  assert.deepEqual(wrap("Telegram front desk"), ["Telegram front", "desk"]);
  assert.deepEqual(wrap("Costs"), ["Costs"]);
  const long = wrap("one two three four five six seven eight nine ten eleven twelve", 60, 2);
  assert.equal(long.length, 2);
  assert.ok(long[1].endsWith("\u2026") && textWidth(long[1]) <= 60);
  assert.ok(wrap("Supercalifragilisticexpialidocious", 50)[0].endsWith("\u2026"));
  assert.ok(textWidth("WWW") > textWidth("iii"));
  assert.ok(textWidth("ABC") > textWidth("abc"));
  assert.ok(textWidth("rI") < textWidth("ab"));
});

test("rows split after six parts, and parts without columns spread evenly", () => {
  const m = clone(MODEL);
  for (const c of m.components) delete c.col;
  // Enough extra planned parts that the layer has seven, one more than a row holds.
  const extra = 7 - m.components.filter((c) => c.layer === "planned").length;
  m.components.push(...Array.from({ length: extra }, (_, i) => String.fromCharCode(97 + i)).map((id) => ({ id: `x-${id}`, layer: "planned", name: id, short: id, purpose: "p", description: "d", status: "planned", evidence: [] })));
  const rows = mapRows(m);
  assert.equal(rows.filter((r) => r.layer.id === "planned").length, 2);
  const layout = layoutMap(m);
  const people = layout.rows[0].nodes;
  const span = GEOMETRY.right - GEOMETRY.left;
  assert.equal(people[0].cx, GEOMETRY.left + span / 4);
  assert.equal(people[1].cx, GEOMETRY.left + (3 * span) / 4);
  const nodes = nodesOf(layout);
  for (let i = 0; i < nodes.length; i++) for (const n of nodes.slice(i + 1)) assert.ok(!overlaps(nodes[i], n));
  for (const s of segments(layout)) assert.ok(s.a[0] === s.b[0] || s.a[1] === s.b[1]);
});

test("same-row links: neighbours join side to side, others loop below the row", () => {
  // The Agent team row: security-reviewer, architecture-reviewer, code-reviewer, brain, engineers, web-guidance.
  const layout = layoutMap(MODEL);
  const side = layout.edges.find((e) => e.from === "brain" && e.to === "engineers");
  assert.equal(side.kind, "side");
  assert.equal(side.points.length, 2);
  assert.equal(side.points[0][1], side.points[1][1]);
  const loop = layout.edges.find((e) => e.from === "brain" && e.to === "security-reviewer");
  assert.equal(loop.kind, "below");
  const brain = nodesOf(layout).find((n) => n.id === "brain");
  assert.ok(loop.points.every((p) => p[1] >= brain.y + brain.h));
  // A right-to-left neighbour link starts on the left side.
  const back = layout.edges.find((e) => e.from === "brain" && e.to === "code-reviewer");
  assert.equal(back.kind, "side");
  assert.ok(back.points[0][0] > back.points[1][0]);
});

test("lane ordering avoids crossings in a channel", () => {
  const a = { x1: 0, x2: 100, stubs: [{ x: 0, to: "top" }, { x: 100, to: "bottom" }] };
  const b = { x1: 50, x2: 150, stubs: [{ x: 50, to: "top" }, { x: 150, to: "bottom" }] };
  // b's top stub (x 50) lies inside a, and a's bottom stub (x 100) inside b: b must run above a.
  assert.equal(channelCrossings([a, b], [a, b]), 2);
  assert.equal(channelCrossings([a, b], [b, a]), 0);
  assert.deepEqual(orderLanes([a, b]), [b, a]);
  const pass = { x1: 60, x2: 60, stubs: [{ x: 60, to: "top" }, { x: 60, to: "bottom" }] };
  assert.equal(channelCrossings([a, pass], [a]), 2, "a vertical passing through always crosses");
  const many = Array.from({ length: 8 }, (_, i) => ({ x1: i * 10, x2: i * 10 + 5, stubs: [] }));
  assert.equal(orderLanes([...many].reverse())[0], many[0], "large channels fall back to left-to-right");
});

test("roundedPath softens corners and keeps straight lines straight", () => {
  assert.equal(roundedPath([[0, 0], [0, 50]]), "M0 0 L0 50");
  assert.equal(roundedPath([[0, 0], [0, 50], [40, 50]]), "M0 0 L0 42 Q0 50 8 50 L40 50");
  assert.equal(roundedPath([[0, 0], [0, 0], [0, 10], [6, 10]]), "M0 0 L0 7 Q0 10 3 10 L6 10");
});

test("SVG map: accessible, keyboard reachable, status by label and style, hostile text escaped", () => {
  const svg = renderMapSvg(MODEL);
  assert.match(svg, /^<svg class="map-svg" viewBox="0 0 1120 \d+"/);
  assert.match(svg, /role="group" aria-labelledby="map-h" aria-describedby="map-desc"/);
  assert.equal((svg.match(/<a class="node /g) || []).length, MODEL.components.length);
  assert.match(svg, /<a class="node s-live" href="#c-front-desk" data-id="front-desk" aria-label="Telegram front desk, Live">/);
  const pending = renderMapSvg(asInReview(MODEL));
  assert.match(pending, /<a class="node s-in-review" href="#c-front-desk" data-id="front-desk" aria-label="Telegram front desk, In review">/);
  assert.match(pending, />In review<\/text>/);
  assert.match(svg, />Planned<\/text>/);
  assert.match(svg, /class="zone k-machine"/);
  assert.match(svg, />THE STUDIO MACHINE</);
  assert.match(svg, /<title>You, on your phone \u2194 Telegram: you read pings and reply<\/title>/);
  assert.ok(!/ style=| on[a-z]+=/.test(svg), "no inline styles or handlers (CSP)");
  const m = clone(MODEL);
  m.components[0].name = HOSTILE;
  m.components[0].short = HOSTILE;
  m.layers[0].name = HOSTILE;
  m.links[0].label = HOSTILE;
  const bad = renderMapSvg(m) + renderStackMap(m);
  assert.ok(!bad.includes("<script>"));
  assert.ok(bad.includes("&lt;script&gt;"));
});

test("stack map for narrow screens and the text description", () => {
  const html = renderStackMap(MODEL);
  assert.match(html, /^<ol class="stack" aria-label="System map, by layer">/);
  assert.equal((html.match(/class="chip node /g) || []).length, MODEL.components.length);
  assert.match(html, /<li class="szone k-machine"><p class="szone-name">The Studio machine<\/p>/);
  assert.ok(!html.includes('<p class="slayer-name">You</p>'), "a layer named like its zone is not repeated");
  assert.match(html, /<p class="slayer-name">Ways in<\/p>/);
  const desc = mapDescription(MODEL);
  assert.match(desc, /^The map is drawn in layers from top to bottom\. You: You, on your phone \(Live\)/);
  assert.match(desc, /The layers Ways in, Foundations, Agent team sit inside a dashed box: the Studio machine\./);
});

test("unknown statuses render as planned, never as live", () => {
  assert.match(statusIcon("weird"), /#ob-icon-info"/);
  assert.match(statusBadge("weird"), /class="ob-badge arch-status" data-status="planned".*Planned/);
  assert.match(statusBadge("in-review", 44), /In review \(PR #44\)/);
  assert.match(statusBadge("live"), /<span class="ob-badge ob-badge--success arch-status" data-status="live"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-pass"\/>/);
  const m = clone(MODEL);
  m.components.find((c) => c.id === "dashboard").status = "weird";
  const layout = layoutMap(m);
  assert.ok(!layout.edges.some((e) => e.from === "dashboard" || e.to === "dashboard"));
});

test("a layer whose zone is missing still renders", () => {
  const m = clone(MODEL);
  m.layers[0].zone = "nowhere";
  const layout = layoutMap(m);
  assert.equal(layout.rows[0].zone.kind, "outside");
  assert.ok(renderMapSvg(m, layout).includes("You, on your"));
});

// Every coordinate of every routed link is a finite number inside the drawing, and every piece is straight.
function assertSaneLayout(layout, label) {
  for (const e of layout.edges) {
    assert.ok(Array.isArray(e.points) && e.points.length >= 2, `${label}: ${e.from}>${e.to} has no points`);
    for (const [x, y] of e.points) {
      assert.ok(Number.isFinite(x) && Number.isFinite(y), `${label}: ${e.from}>${e.to} has a non-finite point`);
      assert.ok(x >= 0 && x <= layout.width && y >= 0 && y <= layout.height, `${label}: ${e.from}>${e.to} leaves the drawing`);
    }
    const d = roundedPath(e.points);
    assert.ok(!/NaN|undefined|Infinity/.test(d), `${label}: ${e.from}>${e.to} path is ${d}`);
  }
  for (const s of segments(layout)) assert.ok(s.a[0] === s.b[0] || s.a[1] === s.b[1], `${label}: ${s.edge} has a diagonal piece`);
}

test("a loop between two parts of the last row gets its own channel (no NaN)", () => {
  const m = clone(MODEL);
  m.components = m.components.filter((c) => c.status !== "planned");
  m.layers = m.layers.filter((l) => l.id !== "planned");
  m.links.push({ from: "shared-workflows", to: "harness-repo", label: "same row, not neighbours" });
  const layout = layoutMap(m);
  const loop = layout.edges.find((e) => e.from === "shared-workflows" && e.to === "harness-repo");
  assert.equal(loop.kind, "below");
  assertSaneLayout(layout, "last-row loop");
  const last = layout.rows[layout.rows.length - 1];
  assert.ok(loop.points.some((p) => p[1] > last.y + GEOMETRY.nodeH), "the loop runs below the last row");
  const zone = layout.zones[layout.zones.length - 1];
  assert.ok(Math.max(...loop.points.map((p) => p[1])) < zone.bottom, "and stays inside its zone");
  assert.match(renderMapSvg(m, layout), /data-from="shared-workflows" data-to="harness-repo"/);
});

test("generated layouts: no NaN or undefined in any path, whatever the shape", () => {
  let seed = 7;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 60; round++) {
    const zones = [{ id: "a", name: "A", kind: "outside" }, { id: "m", name: "M", kind: "machine" }, { id: "b", name: "B", kind: "outside" }];
    const layerCount = 1 + rand(6);
    const layers = Array.from({ length: layerCount }, (_, i) => ({ id: `l${i}`, zone: zones[Math.min(2, Math.floor((i * 3) / layerCount))].id, name: `Layer ${i}`, purpose: "p" }));
    const components = [];
    for (const l of layers) {
      const n = 1 + rand(8); // more than six wraps into a second row
      const useCols = rand(2) === 0 && n <= 6;
      const cols = [0, 1, 2, 3, 4, 5].sort(() => rand(3) - 1).slice(0, n);
      for (let i = 0; i < n; i++) {
        components.push({ id: `${l.id}-c${i}`, layer: l.id, name: `Part ${i}`, short: `Part ${i}`, status: ["live", "in-review", "live"][rand(3)], ...(useCols ? { col: cols[i] } : {}) });
      }
    }
    const links = [];
    const seen = new Set();
    for (let k = 0; k < rand(30); k++) {
      const a = components[rand(components.length)].id;
      const b = components[rand(components.length)].id;
      const key = [a, b].sort().join("|");
      if (a === b || seen.has(key)) continue;
      seen.add(key);
      links.push({ from: a, to: b, label: "x", both: rand(4) === 0 });
    }
    const model = { zones, layers, components, links };
    const layout = layoutMap(model);
    assert.equal(layout.edges.length, links.length, `round ${round}: every link is drawn`);
    assertSaneLayout(layout, `round ${round}`);
    assert.ok(!/NaN|undefined/.test(renderMapSvg(model, layout)), `round ${round}: SVG`);
  }
});

test("the Software Factory is a group that crosses zones: outlined where its parts are, never a zone of its own", () => {
  assert.ok(!MODEL.zones.some((z) => z.name === "Software Factory" || z.id === "factory"), "zones are places");
  assert.ok(!MODEL.layers.some((l) => l.id === "factory"));
  assert.deepEqual(MODEL.groups.map((g) => [g.id, g.name]), [["software-factory", "Software Factory"]]);
  const members = MODEL.components.filter((c) => c.group === "software-factory");
  assert.deepEqual(members.map((c) => `${c.id}@${c.layer}`).sort(), ["architecture-reviewer@team", "branch-rules@repos", "ci-gates@repos", "code-reviewer@team", "engineers@team", "security-reviewer@team"]);
  assert.deepEqual(["engineers", "code-reviewer", "security-reviewer", "architecture-reviewer"].map((id) => MODEL.components.find((c) => c.id === id).name), ["Senior Engineer and Engineer", "Code Reviewer", "Security Reviewer", "Architecture Reviewer"]);
  const zoneOf = (c) => MODEL.layers.find((l) => l.id === c.layer).zone;
  assert.deepEqual([...new Set(members.map(zoneOf))].sort(), ["github", "machine"], "agents on the machine, checks and branch rules on GitHub");
  const layout = layoutMap(MODEL);
  const grp = layout.groups.find((g) => g.id === "software-factory");
  // One outline per run of neighbours: the three reviewers, the engineers (the lead agent sits between), the checks and branch rules.
  assert.deepEqual(grp.boxes.map((b) => b.ids), [["security-reviewer", "architecture-reviewer", "code-reviewer"], ["engineers"], ["branch-rules", "ci-gates"]]);
  for (const b of grp.boxes) {
    for (const id of b.ids) {
      const n = nodesOf(layout).find((x) => x.id === id);
      assert.ok(b.x < n.x && b.y < n.y && b.x + b.w > n.x + n.w && b.y + b.h > n.y + n.h, `${id} sits inside its outline`);
    }
    for (const n of nodesOf(layout).filter((x) => !b.ids.includes(x.id))) assert.ok(n.x + n.w <= b.x || n.x >= b.x + b.w || n.y + n.h <= b.y || n.y >= b.y + b.h, `${n.id} is outside the outline`);
  }
  // Every tab is clear of every link and every part, so the label is never crossed out.
  for (const b of grp.boxes) {
    const t = b.tab;
    const hit = (x1, x2, y1, y2) => x1 < t.x + t.w && x2 > t.x && y1 < t.y + 16 && y2 > t.y;
    for (const sg of segments(layout)) assert.ok(!hit(Math.min(sg.a[0], sg.b[0]), Math.max(sg.a[0], sg.b[0]), Math.min(sg.a[1], sg.b[1]), Math.max(sg.a[1], sg.b[1])), `tab of ${b.ids[0]} is clear of ${sg.edge}`);
    for (const n of nodesOf(layout)) assert.ok(!hit(n.x, n.x + n.w, n.y, n.y + n.h), `tab of ${b.ids[0]} is clear of ${n.id}`);
    assert.ok(t.x < b.x + b.w - 29 && t.x + t.w > b.x + 29, "the tab sits on its outline");
  }
  const svg = renderMapSvg(MODEL, layout);
  assert.equal((svg.match(/<g class="grp" data-group="software-factory" aria-hidden="true">/g) ?? []).length, 3);
  assert.equal((svg.match(/>SOFTWARE FACTORY<\/text>/g) ?? []).length, 3, "every outline is labelled");
  assert.match(svg, /aria-label="Code Reviewer, Live, part of the Software Factory"/);
  assert.ok(!/aria-label="Lead agent, Live, part of/.test(svg));
  const stack = renderStackMap(MODEL);
  assert.equal((stack.match(/<span class="chip-group">Software Factory<\/span>/g) ?? []).length, 6, "a badge on each member");
  assert.ok(!stack.includes("szone-name\">Software Factory"), "not a zone");
  assert.match(mapDescription(MODEL), /The Software Factory crosses layers and is outlined on the map: [^.]*Senior Engineer and Engineer[^.]*Automatic checks \(CI\)/);
  // A hostile group name is escaped.
  const m = clone(MODEL);
  m.groups[0].name = "<img src=x>";
  assert.ok(!renderMapSvg(m).includes("<img") && !renderStackMap(m).includes("<img"));
});

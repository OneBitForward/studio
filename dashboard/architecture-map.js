// System map for the Architecture page: layout, orthogonal edge routing and rendering.
// Pure functions of the model. The wide map is inline SVG; narrow screens get the same
// parts as a stacked HTML list (see renderStackMap). Icons come from the design system's sprite; no inline styles.
import { esc, icon } from "./ui.js";

export const GEOMETRY = {
  width: 1120,
  labelWidth: 132, // left column with layer names
  left: 150, // first node column starts here
  right: 1080, // last node column ends here (a gutter for routing stays to its right)
  cols: 6,
  nodeW: 140,
  nodeH: 70,
  top: 18,
  zonePad: 16,
  lane: 8,
  port: 14,
  radius: 8,
  maxPerRow: 6,
};

const list = (v) => (Array.isArray(v) ? v : []);
export const STATUS_TEXT = { live: "Live", "in-review": "In review", planned: "Planned" };
const statusOf = (s) => (Object.hasOwn(STATUS_TEXT, s) ? s : "planned");

// textWidth: estimated width in px of text in a semibold system sans-serif (no font metrics on the server).
export function textWidth(text, px = 14) {
  let em = 0;
  for (const ch of String(text)) {
    if ("iljtf.,;:'|!() ".includes(ch)) em += 0.31;
    else if ("rI".includes(ch)) em += 0.4;
    else if ("mwMW".includes(ch)) em += 0.86;
    else if (ch >= "A" && ch <= "Z") em += 0.68;
    else em += 0.58;
  }
  return em * px;
}

// wrap: split text into at most `lines` lines no wider than `max` px; the last line is cut with an ellipsis.
export function wrap(text, max = 122, lines = 2, px = 14) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const out = [];
  let cur = "";
  for (const w of words) {
    if (cur && textWidth(`${cur} ${w}`, px) > max) {
      out.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) out.push(cur);
  const kept = out.length > lines ? [...out.slice(0, lines - 1), out.slice(lines - 1).join(" ")] : out;
  return kept.map((l) => {
    if (textWidth(l, px) <= max) return l;
    let cut = l;
    while (cut.length > 1 && textWidth(`${cut}\u2026`, px) > max) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}\u2026`;
  });
}

// rows: one entry per map row (a layer, split when it has more than maxPerRow parts).
export function mapRows(model, g = GEOMETRY) {
  const zones = Object.fromEntries(list(model.zones).map((z) => [z.id, z]));
  const rows = [];
  for (const layer of list(model.layers)) {
    const parts = list(model.components).filter((c) => c.layer === layer.id);
    for (let i = 0; i < parts.length; i += g.maxPerRow) {
      rows.push({ layer, zone: zones[layer.zone] ?? { id: layer.zone, name: layer.zone, kind: "outside" }, parts: parts.slice(i, i + g.maxPerRow), first: i === 0 });
    }
  }
  return rows;
}

// placeRow: x centres. Columns from the model when every part has one, otherwise spread evenly.
function placeRow(parts, g) {
  const span = g.right - g.left;
  const slot = span / g.cols;
  const cols = parts.map((p) => p.col);
  const useCols = parts.length <= g.cols && cols.every((c) => Number.isInteger(c)) && new Set(cols).size === cols.length;
  const xs = parts.map((p, i) => (useCols ? g.left + slot * (p.col + 0.5) : g.left + (span * (i + 0.5)) / parts.length));
  return parts.map((p, i) => ({ id: p.id, part: p, cx: xs[i] })).sort((a, b) => a.cx - b.cx);
}

// gutters: free x positions in a row where a vertical line can pass between parts.
function gutters(row, g) {
  const out = [];
  const half = g.nodeW / 2;
  const nodes = row.nodes;
  if (nodes.length === 0) return [(g.left + g.right) / 2];
  const firstLeft = nodes[0].cx - half;
  if (firstLeft - g.left >= 40) out.push((g.left + firstLeft) / 2);
  for (let i = 0; i + 1 < nodes.length; i++) out.push((nodes[i].cx + half + nodes[i + 1].cx - half) / 2);
  out.push(g.right + 18);
  return out;
}

const free = (row, x, g, margin = 8) => row.nodes.every((n) => Math.abs(n.cx - x) > g.nodeW / 2 + margin);

// crossings: how many vertical stubs cross other segments' horizontals in one channel, for a lane order.
export function channelCrossings(segs, order) {
  const lane = new Map(order.map((s, i) => [s, i]));
  let n = 0;
  for (const a of segs) {
    if (a.x1 === a.x2) continue;
    const lo = Math.min(a.x1, a.x2);
    const hi = Math.max(a.x1, a.x2);
    for (const b of segs) {
      if (a === b) continue;
      for (const stub of b.stubs) {
        if (stub.x <= lo + 0.5 || stub.x >= hi - 0.5) continue;
        if (b.x1 === b.x2) {
          n++; // a pass-through vertical crosses every horizontal around it
          continue;
        }
        const la = lane.get(a);
        const lb = lane.get(b);
        if ((stub.to === "top" && la < lb) || (stub.to === "bottom" && la > lb)) n++;
      }
    }
  }
  return n;
}

function permutations(arr) {
  if (arr.length <= 1) return [arr];
  const out = [];
  arr.forEach((x, i) => {
    for (const rest of permutations([...arr.slice(0, i), ...arr.slice(i + 1)])) out.push([x, ...rest]);
  });
  return out;
}

// orderLanes: lane order (top to bottom) with the fewest crossings; exhaustive for small channels.
export function orderLanes(segs) {
  const moving = segs.filter((s) => s.x1 !== s.x2);
  const score = (o) => channelCrossings(segs, o) * 1000 + o.reduce((t, s, i) => t + i * Math.abs(s.x2 - s.x1) * (s.prefer === "top" ? 1 : 0), 0);
  if (moving.length <= 6) {
    let best = moving;
    let bestScore = Infinity;
    for (const p of permutations(moving)) {
      const sc = score(p);
      if (sc < bestScore) {
        best = p;
        bestScore = sc;
      }
    }
    return best;
  }
  return [...moving].sort((a, b) => Math.min(a.x1, a.x2) - Math.min(b.x1, b.x2));
}

// layoutMap: positions of rows, parts, zones and routed links.
export function layoutMap(model, g = GEOMETRY) {
  const rows = mapRows(model, g).map((r) => ({ ...r, nodes: placeRow(r.parts, g) }));
  const where = new Map();
  rows.forEach((r, ri) => r.nodes.forEach((n) => where.set(n.id, { ri, node: n })));
  const status = (id) => statusOf(where.get(id)?.node.part.status);

  // 1. Which links are drawn, and how.
  const edges = [];
  for (const l of list(model.links)) {
    const a = where.get(l.from);
    const b = where.get(l.to);
    if (!a || !b || status(l.from) === "planned" || status(l.to) === "planned") continue;
    const e = { from: l.from, to: l.to, label: l.label, both: l.both === true, a, b };
    if (a.ri === b.ri) {
      const row = rows[a.ri];
      const ia = row.nodes.indexOf(a.node);
      const ib = row.nodes.indexOf(b.node);
      e.kind = Math.abs(ia - ib) === 1 ? "side" : "below";
    } else e.kind = b.ri > a.ri ? "down" : "up";
    edges.push(e);
  }

  // 2 and 3, twice: ports spread the links on each side of a part, ordered by where each
  // link heads; then every link gets vertical runs (start port, a gutter in each row it
  // passes, end port). The second pass orders ports by the first pass's gutters.
  const drawn = edges.filter((e) => e.kind !== "side");
  for (let pass = 0; pass < 2; pass++) {
    const sides = new Map();
    const addSide = (id, side, e, towards) => {
      const k = `${id}:${side}`;
      if (!sides.has(k)) sides.set(k, []);
      sides.get(k).push({ e, towards });
    };
    for (const e of drawn) {
      // Same-row loops nest: the farther the other end, the farther out the port.
      const near = (end) => {
        const self = (end === "a" ? e.a : e.b).node.cx;
        const other = (end === "a" ? e.b : e.a).node.cx;
        if (e.kind === "below") return self + (self - other) / 1000;
        return e.runs ? (end === "a" ? e.runs[1] : e.runs[e.runs.length - 2]) : other;
      };
      const aSide = e.kind === "up" ? "top" : "bottom";
      const bSide = e.kind === "down" ? "top" : "bottom";
      addSide(e.from, aSide, e, near("a"));
      addSide(e.to, bSide, e, near("b"));
    }
    const ports = new Map();
    for (const [k, entries] of sides) {
      const [id] = k.split(":");
      const cx = where.get(id).node.cx;
      entries.sort((p, q) => p.towards - q.towards || (p.e.from < q.e.from ? -1 : 1));
      entries.forEach(({ e }, i) => ports.set(`${k}:${e.from}>${e.to}`, cx + (i - (entries.length - 1) / 2) * g.port));
    }
    const port = (id, side, e) => ports.get(`${id}:${side}:${e.from}>${e.to}`);
    const alone = (id, side) => sides.get(`${id}:${side}`).length === 1;
    const gutterUse = new Map();
    for (const e of drawn) {
      const { a, b } = e;
      if (e.kind === "below") {
        e.runs = [port(e.from, "bottom", e), port(e.to, "bottom", e)];
        e.channels = [a.ri];
        continue;
      }
      const step = e.kind === "down" ? 1 : -1;
      const start = port(e.from, e.kind === "down" ? "bottom" : "top", e);
      const end = port(e.to, e.kind === "down" ? "top" : "bottom", e);
      const runs = [start];
      const channels = [];
      let x = start;
      for (let r = a.ri + step; r !== b.ri; r += step) {
        channels.push(step > 0 ? r - 1 : r);
        const row = rows[r];
        let gx;
        if (free(row, x, g)) gx = x;
        else if (free(row, end, g)) gx = end;
        else {
          const cands = gutters(row, g);
          gx = cands.reduce((best, c) => (Math.abs(c - x) + Math.abs(c - end) < Math.abs(best - x) + Math.abs(best - end) ? c : best), cands[0]);
          const key = `${r}:${gx}`;
          const used = gutterUse.get(key) ?? 0;
          gutterUse.set(key, used + 1);
          gx += used === 0 ? 0 : (used % 2 ? 1 : -1) * Math.ceil(used / 2) * 6;
        }
        runs.push(gx);
        x = gx;
      }
      channels.push(step > 0 ? b.ri - 1 : b.ri);
      runs.push(end);
      // Straighten: an end that is the only link on its side moves to meet the run next to it.
      const inside = (n, x) => x >= n.cx - g.nodeW / 2 + 18 && x <= n.cx + g.nodeW / 2 - 18;
      const last = runs.length - 1;
      if (alone(e.to, e.kind === "down" ? "top" : "bottom") && inside(b.node, runs[last - 1])) runs[last] = runs[last - 1];
      else if (alone(e.from, e.kind === "down" ? "bottom" : "top") && inside(a.node, runs[1])) runs[0] = runs[1];
      e.runs = runs;
      e.channels = channels;
    }
  }

  // 4. Lanes in each channel (the space below a row), ordered to avoid crossings.
  const chans = new Map();
  for (const e of edges) {
    if (e.kind === "side") continue;
    e.lanes = [];
    e.channels.forEach((c, i) => {
      const x1 = e.runs[i];
      const x2 = e.runs[i + 1];
      const into = e.kind === "up" ? "top" : "bottom"; // where the path continues after the channel
      const from = e.kind === "up" ? "bottom" : "top";
      const seg = e.kind === "below"
        ? { e, i, x1, x2, stubs: [{ x: x1, to: "top" }, { x: x2, to: "top" }] }
        : { e, i, x1, x2, stubs: [{ x: x1, to: from }, { x: x2, to: into }] };
      if (!chans.has(c)) chans.set(c, []);
      chans.get(c).push(seg);
    });
  }
  const laneCount = new Map();
  for (const [c, segs] of chans) {
    const order = orderLanes(segs);
    order.forEach((s, i) => (s.e.lanes[s.i] = { c, lane: i }));
    for (const s of segs) if (s.x1 === s.x2) s.e.lanes[s.i] = { c, lane: -1 };
    laneCount.set(c, order.length);
  }

  // 5. Vertical positions: rows, channels and zone boxes.
  let y = g.top;
  const zoneBoxes = [];
  let open = null;
  const channelTop = new Map();
  const channelSize = new Map();
  rows.forEach((row, ri) => {
    if (!open || open.zone.id !== row.zone.id) {
      open = { zone: row.zone, top: y, rows: [] };
      zoneBoxes.push(open);
      y += g.zonePad + 10;
    }
    row.y = y;
    open.rows.push(ri);
    for (const n of row.nodes) {
      n.x = n.cx - g.nodeW / 2;
      n.y = y;
      n.w = g.nodeW;
      n.h = g.nodeH;
    }
    y += g.nodeH;
    const lanes = laneCount.get(ri) ?? 0;
    if (ri === rows.length - 1) {
      // The last row has no row below it, but a loop between two of its parts still needs a channel.
      if (lanes > 0) {
        channelTop.set(ri, y);
        channelSize.set(ri, lanes * g.lane + 16);
        y += lanes * g.lane + 16;
      }
      return;
    }
    const change = rows[ri + 1].zone.id !== row.zone.id;
    const room = Math.max(change ? 18 : 30, lanes * g.lane + 16);
    if (change) {
      y += g.zonePad;
      open.bottom = y;
      y += 6;
    }
    channelTop.set(ri, y);
    channelSize.set(ri, room);
    y += room;
    if (change) y += 6;
  });
  if (open) {
    y += g.zonePad;
    open.bottom = y;
  }
  const height = Math.ceil(y + g.top);
  const laneY = (c, lane) => {
    const n = laneCount.get(c) ?? 0;
    const top = channelTop.get(c);
    const size = channelSize.get(c);
    return top + size / 2 + (lane - (n - 1) / 2) * g.lane;
  };

  // 6. Points.
  for (const e of edges) {
    const an = e.a.node;
    const bn = e.b.node;
    if (e.kind === "side") {
      const leftToRight = an.cx < bn.cx;
      const midY = an.y + g.nodeH / 2;
      e.points = leftToRight
        ? [[an.x + an.w, midY], [bn.x, midY]]
        : [[an.x, midY], [bn.x + bn.w, midY]];
      continue;
    }
    const pts = [];
    const startY = e.kind === "up" ? an.y : an.y + an.h;
    const endY = e.kind === "down" ? bn.y : bn.y + bn.h;
    pts.push([e.runs[0], startY]);
    e.channels.forEach((c, i) => {
      const lane = e.lanes[i].lane;
      const ly = lane < 0 ? null : laneY(c, lane);
      if (ly === null) return;
      pts.push([e.runs[i], ly], [e.runs[i + 1], ly]);
    });
    pts.push([e.runs[e.runs.length - 1], endY]);
    e.points = pts;
  }

  const zones = zoneBoxes.map((z) => ({ id: z.zone.id, name: z.zone.name, kind: z.zone.kind, top: z.top, bottom: z.bottom }));
  return {
    width: g.width,
    height,
    rows: rows.map((r) => ({ layer: r.layer, zone: r.zone, first: r.first, y: r.y, nodes: r.nodes })),
    zones,
    groups: groupBoxes(model, rows, g, edges),
    edges: edges.map((e) => ({ from: e.from, to: e.to, label: e.label, both: e.both, kind: e.kind, points: e.points })),
  };
}

// groupBoxes: one outline per run of neighbouring parts of a group in a row (a group crosses zones, so it is
// drawn around its parts where they are, never as a zone of its own). Each outline carries the group's name on
// a tab on its bottom edge, or its top edge, placed where no link runs through it.
export const GROUP_PAD = 6;
export const groupTabWidth = (name) => Math.round(String(name).length * 6.6 + 16);
function placeTab(box, w, edges, nodes) {
  const segs = [];
  for (const e of edges) {
    for (let i = 0; i + 1 < e.points.length; i++) {
      const [a, b] = [e.points[i], e.points[i + 1]];
      segs.push({ x1: Math.min(a[0], b[0]), x2: Math.max(a[0], b[0]), y1: Math.min(a[1], b[1]), y2: Math.max(a[1], b[1]) });
    }
  }
  const hit = (r, x, y, m) => r.x1 < x + w + m && r.x2 > x - m && r.y1 < y + 16 + m && r.y2 > y - m;
  const clear = (x, y) => segs.every((r) => !hit(r, x, y, 3)) && nodes.every((n) => !hit({ x1: n.x, x2: n.x + n.w, y1: n.y, y2: n.y + n.h }, x, y, 0));
  // Positions on the bottom edge, then the top edge; the tab may overhang the outline but keeps 30px on it.
  const xs = [];
  for (let x = box.x - w + 30; x <= box.x + box.w - 30; x += 2) xs.push(x);
  // Inside the outline first, nearest its left end; then overhanging as little as possible.
  const cost = (x) => Math.max(0, box.x + 6 - x, x + w - (box.x + box.w - 6)) * 10 + Math.abs(x - box.x - 10);
  xs.sort((a, b) => cost(a) - cost(b));
  for (const y of [box.y + box.h - 6, box.y - 10]) for (const x of xs) if (clear(x, y)) return { x, y, w };
  return { x: box.x + 10, y: box.y + box.h - 6, w };
}
function groupBoxes(model, rows, g, edges = []) {
  return list(model.groups).map((gr) => {
    const boxes = [];
    for (const r of rows) {
      let run = null;
      for (const n of r.nodes) {
        if (n.part.group !== gr.id) {
          run = null;
          continue;
        }
        if (!run) {
          run = { x: n.x - GROUP_PAD, y: n.y - GROUP_PAD, w: 0, h: g.nodeH + 2 * GROUP_PAD, ids: [] };
          boxes.push(run);
        }
        run.w = n.x + n.w + GROUP_PAD - run.x;
        run.ids.push(n.id);
      }
    }
    const w = groupTabWidth(String(gr.name).toUpperCase());
    const nodes = rows.flatMap((r) => r.nodes);
    for (const b of boxes) b.tab = placeTab(b, w, edges, nodes);
    return { id: gr.id, name: gr.name, boxes };
  });
}

// roundedPath: an orthogonal polyline with softened corners.
export function roundedPath(points, r = GEOMETRY.radius) {
  const pts = points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
  const f = (n) => Math.round(n * 10) / 10;
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) {
    const [x, y] = pts[i];
    if (i === pts.length - 1) {
      d += ` L${f(x)} ${f(y)}`;
      break;
    }
    const [px, py] = pts[i - 1];
    const [nx, ny] = pts[i + 1];
    const inLen = Math.hypot(x - px, y - py);
    const outLen = Math.hypot(nx - x, ny - y);
    const rr = Math.min(r, inLen / 2, outLen / 2);
    const bx = x - ((x - px) / (inLen || 1)) * rr;
    const by = y - ((y - py) / (inLen || 1)) * rr;
    const ax = x + ((nx - x) / (outLen || 1)) * rr;
    const ay = y + ((ny - y) / (outLen || 1)) * rr;
    d += ` L${f(bx)} ${f(by)} Q${f(x)} ${f(y)} ${f(ax)} ${f(ay)}`;
  }
  return d;
}

// segments: the straight pieces of every routed link (for overlap and crossing checks).
export function segments(layout) {
  const out = [];
  for (const e of layout.edges) {
    for (let i = 0; i + 1 < e.points.length; i++) out.push({ edge: `${e.from}>${e.to}`, a: e.points[i], b: e.points[i + 1] });
  }
  return out;
}

// ---------- icons and rendering ----------

// Sprite icon and badge style per status (live is done, in review is pending, planned is neutral).
const STATUS_ICON = { live: "pass", "in-review": "warn", planned: "info" };
const STATUS_BADGE = { live: "ob-badge ob-badge--success", "in-review": "ob-badge ob-badge--warning", planned: "ob-badge" };

// statusIcon: a decorative sprite icon (the text label always sits next to it).
export function statusIcon(status) {
  return icon(STATUS_ICON[statusOf(status)]);
}

export function statusBadge(status, pr) {
  const s = statusOf(status);
  const extra = s === "in-review" && Number.isInteger(pr) ? ` (PR #${pr})` : "";
  return `<span class="${STATUS_BADGE[s]} arch-status" data-status="${s}">${statusIcon(s)}${STATUS_TEXT[s]}${extra}</span>`;
}

function nodeSvg(n, g, groupName = {}) {
  const p = n.part;
  const inGroup = groupName[p.group] ? `, part of the ${groupName[p.group]}` : "";
  const s = statusOf(p.status);
  const lines = wrap(p.short ?? p.name);
  const cx = n.cx;
  const nameY = lines.length === 1 ? n.y + 29 : n.y + 23;
  const statusY = n.y + n.h - (lines.length === 1 ? 16 : 11);
  const label = STATUS_TEXT[s];
  const iconX = cx - (label.length * 6.1 + 18) / 2;
  const tspans = lines
    .map((l, i) => `<tspan x="${cx}"${i ? ' dy="16"' : ""}>${esc(l)}</tspan>`)
    .join("");
  return `<a class="node s-${s}" href="#c-${esc(p.id)}" data-id="${esc(p.id)}" aria-label="${esc(p.name)}, ${label}${esc(inGroup)}">
<rect class="box" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="10"/>
<text class="name" x="${cx}" y="${nameY}" text-anchor="middle">${tspans}</text>
<g class="st" transform="translate(${Math.round(iconX)} ${statusY - 11})"><svg class="map-icon" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ob-icon-${STATUS_ICON[s]}"/></svg><text x="18" y="10.5">${label}</text></g>
<g class="badge" aria-hidden="true"><circle cx="${n.x + n.w - 4}" cy="${n.y + 4}" r="11"/><text x="${n.x + n.w - 4}" y="${n.y + 8}" text-anchor="middle"></text></g>
</a>`;
}

// mapDescription: the diagram in words (for screen readers and as a caption).
export function mapDescription(model) {
  const names = Object.fromEntries(list(model.components).map((c) => [c.id, c.name]));
  const layers = list(model.layers).map((l) => {
    const parts = list(model.components).filter((c) => c.layer === l.id).map((c) => `${c.name} (${STATUS_TEXT[statusOf(c.status)]})`);
    return `${l.name}: ${parts.join(", ")}.`;
  });
  const machine = list(model.layers).filter((l) => list(model.zones).find((z) => z.id === l.zone)?.kind === "machine").map((l) => l.name);
  const groups = list(model.groups).map((gr) => `The ${gr.name} crosses layers and is outlined on the map: ${list(model.components).filter((c) => c.group === gr.id).map((c) => c.name).join(", ")}.`);
  return `The map is drawn in layers from top to bottom. ${layers.join(" ")} The layers ${machine.join(", ")} sit inside a dashed box: the Studio machine. ${groups.join(" ")} ${list(model.links).length} arrows show who talks to whom; they are listed under Connections. ${names ? "" : ""}`.replace(/  +/g, " ").trim();
}

export function renderMapSvg(model, layout = layoutMap(model)) {
  const g = GEOMETRY;
  const zones = layout.zones
    .filter((z) => z.kind !== "outside" || z.id !== "you")
    .map((z) => {
      const tabW = Math.round(z.name.length * 7.4 + 22);
      return `<g class="zone k-${esc(z.kind)}" data-zone="${esc(z.id)}"><rect x="8" y="${z.top}" width="${g.width - 16}" height="${z.bottom - z.top}" rx="16"/>
<rect class="tab" x="20" y="${z.top - 10}" width="${tabW}" height="20" rx="10"/><text class="tab-text" x="${20 + tabW / 2}" y="${z.top + 4}" text-anchor="middle">${esc(z.name.toUpperCase())}</text></g>`;
    })
    .join("\n");
  const labels = layout.rows
    .filter((r) => r.first)
    .map((r) => {
      const lines = wrap(r.layer.name, 100, 2, 13.5);
      const y0 = r.y + g.nodeH / 2 - (lines.length - 1) * 8 + 4;
      return `<text class="layer-name" x="28" y="${y0}">${lines.map((l, i) => `<tspan x="28"${i ? ' dy="16"' : ""}>${esc(l)}</tspan>`).join("")}</text>`;
    })
    .join("\n");
  const names = Object.fromEntries(list(model.components).map((c) => [c.id, c.name]));
  const edges = layout.edges
    .map((e) => `<path class="edge k-${e.kind}" d="${roundedPath(e.points)}" data-from="${esc(e.from)}" data-to="${esc(e.to)}"${e.both ? ' data-both="1"' : ""}><title>${esc(names[e.from])} ${e.both ? "\u2194" : "\u2192"} ${esc(names[e.to])}: ${esc(e.label)}</title></path>`)
    .join("\n");
  const groupName = Object.fromEntries(list(model.groups).map((gr) => [gr.id, gr.name]));
  const nodes = layout.rows.flatMap((r) => r.nodes.map((n) => nodeSvg(n, g, groupName))).join("\n");
  const groups = list(layout.groups)
    .flatMap((gr) =>
      gr.boxes.map((b) => {
        const t = b.tab;
        return `<g class="grp" data-group="${esc(gr.id)}" aria-hidden="true"><rect class="grp-box" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="14"/>
<rect class="grp-tab" x="${t.x}" y="${t.y}" width="${t.w}" height="16" rx="8"/><text class="grp-text" x="${t.x + t.w / 2}" y="${t.y + 11.5}" text-anchor="middle">${esc(gr.name.toUpperCase())}</text></g>`;
      }),
    )
    .join("\n");
  return `<svg class="map-svg" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" role="group" aria-labelledby="map-h" aria-describedby="map-desc">
<defs>
<marker id="arrow" class="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0 0.5L10 5L0 9.5z"/></marker>
<marker id="arrow-on" class="arrow on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0 0.5L10 5L0 9.5z"/></marker>
</defs>
<g class="zones">${zones}</g>
<g class="layer-names">${labels}</g>
<g class="groups">${groups}</g>
<g class="edges">${edges}</g>
<g class="nodes">${nodes}</g>
</svg>`;
}

// renderStackMap: the same map as stacked zones and chips, for narrow screens.
export function renderStackMap(model) {
  const groupName = Object.fromEntries(list(model.groups).map((gr) => [gr.id, gr.name]));
  const zones = list(model.zones)
    .map((z) => {
      const layers = list(model.layers).filter((l) => l.zone === z.id);
      if (layers.length === 0) return "";
      const body = layers
        .map((l) => {
          const chips = list(model.components)
            .filter((c) => c.layer === l.id)
            .map((c) => {
              const s = statusOf(c.status);
              const gr = groupName[c.group] ? `<span class="chip-group">${esc(groupName[c.group])}</span>` : "";
              return `<li><a class="chip node s-${s}${gr ? " in-group" : ""}" href="#c-${esc(c.id)}" data-id="${esc(c.id)}"><span class="chip-name">${esc(c.short ?? c.name)}</span><span class="st">${statusIcon(s)}${STATUS_TEXT[s]}</span>${gr}<span class="badge" aria-hidden="true"></span></a></li>`;
            })
            .join("");
          const label = l.name === z.name ? "" : `<p class="slayer-name">${esc(l.name)}</p>`;
          return `<div class="slayer">${label}<ul class="chips">${chips}</ul></div>`;
        })
        .join("");
      return `<li class="szone k-${esc(z.kind)}"><p class="szone-name">${esc(z.name)}</p>${body}</li>`;
    })
    .join("");
  return `<ol class="stack" aria-label="System map, by layer">${zones}</ol>`;
}

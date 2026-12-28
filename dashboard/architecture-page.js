// The Architecture page: server-rendered from architecture/model.json.
// Everything is readable without JavaScript. dashboard/app.js (with architecture-client.js)
// only adds the details panel, flow highlighting, playback and the guided tour.
import { esc, layout } from "./pages.js";
import { enforcementText } from "../lib/architecture.js";
import { layoutMap, renderMapSvg, renderStackMap, mapDescription, statusBadge, statusIcon, STATUS_TEXT } from "./architecture-map.js";

const list = (v) => (Array.isArray(v) ? v : []);
const REPO_URL = "https://github.com/OneBitForward/studio";
const EVIDENCE_LABEL = { command: "Command", file: "File", config: "Setting", route: "Dashboard page" };

// cmd: a command as code, with a copy button added by app.js (class "fix").
const cmd = (c) => `<div class="fix cmd"><pre><code>${esc(c)}</code></pre></div>`;

function evidenceItem(e) {
  const v = e.type === "command" ? `studio ${e.value}` : e.value;
  return `<li><span class="ev-type">${EVIDENCE_LABEL[e.type] ?? esc(e.type)}</span> <code>${esc(v)}</code></li>`;
}

function prLink(pr) {
  return Number.isInteger(pr) ? `<a href="${REPO_URL}/pull/${pr}" rel="noreferrer">pull request #${pr}</a>` : "a pull request";
}

function componentCard(c, model) {
  const names = Object.fromEntries(list(model.components).map((x) => [x.id, x.name]));
  const talks = list(model.links)
    .filter((l) => l.from === c.id || l.to === c.id)
    .map((l) => {
      const other = l.from === c.id ? l.to : l.from;
      const arrow = l.both ? "\u2194" : l.from === c.id ? "\u2192" : "\u2190";
      return `<li><span aria-hidden="true">${arrow}</span> <a href="#c-${esc(other)}" data-select="${esc(other)}">${esc(names[other])}</a>: ${esc(l.label)}</li>`;
    })
    .join("");
  const tries = list(c.try).map(cmd).join("");
  const evidence = list(c.evidence);
  const wouldBe = list(c.wouldBe);
  const groundwork = list(c.groundwork);
  let where = "";
  if (evidence.length) where += `<h4>In the repository</h4><ul class="evidence">${evidence.map(evidenceItem).join("")}</ul>`;
  if (c.status === "in-review" && wouldBe.length) {
    where += `<h4>Arrives with ${prLink(c.pr)}</h4><ul class="evidence">${wouldBe.map(evidenceItem).join("")}</ul>`;
  }
  if (c.status === "planned") {
    where += `<p class="planned-note">Not built yet.${groundwork.length ? " Groundwork already in the repository:" : ""}</p>`;
    if (groundwork.length) where += `<ul class="evidence">${groundwork.map(evidenceItem).join("")}</ul>`;
  }
  return `<article class="card s-${esc(c.status)}" id="c-${esc(c.id)}" tabindex="-1" aria-labelledby="c-${esc(c.id)}-h">
<div class="card-head"><h3 id="c-${esc(c.id)}-h">${esc(c.name)}</h3>${statusBadge(c.status, c.pr)}</div>
<p class="purpose">${esc(c.purpose)}</p>
<p>${esc(c.description)}</p>
${tries ? `<h4>See it yourself</h4>${tries}` : ""}
${where}
${talks ? `<h4>Talks to</h4><ul class="talks">${talks}</ul>` : ""}
</article>`;
}

// enforced: a plain label saying how a rule is enforced ("Enforced by GitHub", "By working agreement", ...).
export function enforced(enforcedBy, status, pr) {
  const text = enforcementText(enforcedBy, status, pr);
  if (!text) return "";
  const kind = Array.isArray(enforcedBy) && enforcedBy.length === 1 ? enforcedBy[0] : "mixed";
  return `<span class="enforced e-${esc(kind)}">${esc(text)}</span>`;
}

// stepTag: how a flow step is enforced, or its status when it has no enforcement but is not live.
function stepTag(f, s) {
  const status = s.status ?? f.status ?? "live";
  const pr = s.pr ?? f.pr;
  return enforced(s.enforcedBy, status, pr) || (status === "live" ? "" : statusBadge(status, pr));
}

function flowHead(f) {
  return f.status && f.status !== "live" ? statusBadge(f.status, f.pr) : "";
}

function flowArticle(f, names) {
  const steps = f.steps
    .map((s) => `<li>${esc(s.text)} ${stepTag(f, s)}<span class="step-parts">${s.nodes.map((n) => `<a href="#c-${esc(n)}" data-select="${esc(n)}">${esc(names[n] ?? n)}</a>`).join(", ")}</span></li>`)
    .join("");
  return `<article class="flow" id="f-${esc(f.id)}" aria-labelledby="f-${esc(f.id)}-h">
<div class="card-head"><h3 id="f-${esc(f.id)}-h">${esc(f.name)}</h3>${flowHead(f)}</div>
<p>${esc(f.purpose)}</p>
<ol class="flow-steps">${steps}</ol>
<p class="js-only"><button type="button" class="ghost" data-show-flow="${esc(f.id)}">Show on the map</button></p>
</article>`;
}

// Panes shown in the side panel when JavaScript runs (hidden otherwise).
function panel(model) {
  const flows = list(model.flows);
  const options = flows.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join("");
  const flowPanes = flows
    .map((f) => `<div class="pane" data-pane="flow:${esc(f.id)}" hidden>
<h2 class="pane-title">${esc(f.name)}</h2>${flowHead(f)}<p class="muted">${esc(f.purpose)}</p>
<ol class="steps">${f.steps.map((s, i) => `<li data-step="${i}"><button type="button" data-goto="${i}"><span class="num">${i + 1}</span><span>${esc(s.text)} ${stepTag(f, s)}</span></button></li>`).join("")}</ol>
</div>`)
    .join("\n");
  const tour = list(model.tour);
  const tourPanes = tour
    .map((t, i) => `<div class="pane tour-pane" data-pane="tour:${i}" hidden>
<p class="eyebrow">Start here &middot; step ${i + 1} of ${tour.length}</p>
<h2 class="pane-title">${esc(t.title)}</h2><p>${esc(t.text)}</p>
<div class="tour-nav"><button type="button" data-tour="prev"${i === 0 ? " disabled" : ""}>Back</button>
${i === tour.length - 1 ? '<button type="button" class="primary" data-tour="close">Finish</button>' : '<button type="button" class="primary" data-tour="next">Next</button>'}
<button type="button" class="ghost" data-tour="close">Close tour</button></div>
<ol class="dots" aria-hidden="true">${tour.map((_, j) => `<li${j === i ? ' class="on"' : ""}></li>`).join("")}</ol>
</div>`)
    .join("\n");
  return `<aside class="arch-panel" id="arch-panel" aria-label="Details" hidden>
<div class="flow-controls">
<label for="flow-pick">Show a flow</label>
<span class="select"><select id="flow-pick"><option value="">Choose a flow</option>${options}</select></span>
<div class="player" hidden>
<button type="button" data-player="prev" aria-label="Previous step">${icon("prev")}</button>
<button type="button" data-player="play" class="primary">${icon("play", "ic i-play")}${icon("pause", "ic i-pause")}<span class="play-label">Play</span></button>
<button type="button" data-player="next" aria-label="Next step">${icon("next")}</button>
<span class="step-count" aria-live="polite"></span>
</div>
</div>
<div class="pane" data-pane="intro">
<h2 class="pane-title">Pick a part or a flow</h2>
<p class="muted">Select any box on the map to see what it is, why it exists and how to see it yourself. Or choose a flow above to watch how the parts work together.</p>
</div>
<div class="pane" data-pane="component" hidden><div class="pane-body"></div><p><button type="button" class="ghost" data-clear>Close</button></p></div>
${flowPanes}
${tourPanes}
</aside>`;
}

function icon(name, cls = "ic") {
  const d = {
    play: '<path d="M5 3.5l8 4.5-8 4.5z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M5 3.5v9M11 3.5v9"/>',
    prev: '<path d="M10 3.5L5.5 8l4.5 4.5"/>',
    next: '<path d="M6 3.5L10.5 8 6 12.5"/>',
  }[name];
  return `<svg class="${cls}" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
}

// clientData: what the browser script needs (ids and steps only). Safe inside <script>.
export function clientData(model) {
  const data = {
    flows: list(model.flows).map((f) => ({ id: f.id, steps: f.steps.map((s) => ({ nodes: s.nodes })) })),
    tour: list(model.tour).map((t) => ({ nodes: t.nodes })),
    links: list(model.links).map((l) => ({ from: l.from, to: l.to })),
  };
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function counts(model) {
  const n = { live: 0, "in-review": 0, planned: 0 };
  for (const c of list(model.components)) if (Object.hasOwn(n, c.status)) n[c.status]++;
  return n;
}

export function architecturePage(model, { tour = false } = {}) {
  const names = Object.fromEntries(list(model.components).map((c) => [c.id, c.name]));
  const n = counts(model);
  const map = layoutMap(model);
  const legend = ["live", "in-review", "planned"]
    .map((s) => `<li class="lg s-${s}"><span class="swatch" aria-hidden="true"></span>${statusBadge(s)}<span class="lg-text">${{ live: "in the repository now", "in-review": "in an open pull request", planned: "agreed, not built yet" }[s]}</span></li>`)
    .join("");
  const connections = list(model.links)
    .map((l) => `<li><a href="#c-${esc(l.from)}">${esc(names[l.from])}</a> <span aria-label="${l.both ? "and" : "to"}">${l.both ? "\u2194" : "\u2192"}</span> <a href="#c-${esc(l.to)}">${esc(names[l.to])}</a>: ${esc(l.label)}</li>`)
    .join("");
  const parts = list(model.zones)
    .map((z) => {
      const layers = list(model.layers).filter((l) => l.zone === z.id);
      const blocks = layers
        .map((l) => {
          const cards = list(model.components).filter((c) => c.layer === l.id);
          if (!cards.length) return "";
          return `<section class="layer" aria-labelledby="l-${esc(l.id)}"><h3 class="layer-h" id="l-${esc(l.id)}">${esc(l.name)} <span class="muted">${esc(l.purpose)}</span></h3>
<div class="cards">${cards.map((c) => componentCard(c, model)).join("\n")}</div></section>`;
        })
        .join("\n");
      return blocks ? `<div class="zone-block k-${esc(z.kind)}"><h2 class="zone-h">${esc(z.name)}</h2>${blocks}</div>` : "";
    })
    .join("\n");
  const boundaries = list(model.boundaries)
    .map((b) => {
      const stays = list(b.stays);
      const leaves = list(b.leaves);
      return `<article class="boundary" aria-labelledby="b-${esc(b.id)}"><div class="card-head"><h3 id="b-${esc(b.id)}">${esc(b.name)}</h3>${statusBadge(b.status, b.pr)}</div><p>${esc(b.description)}</p><p>${enforced(b.enforcedBy, b.status, b.pr)}</p>
${stays.length || leaves.length ? `<div class="two">
<div class="stays"><h4>${trustIcon("lock")} Stays on the machine</h4><ul>${stays.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
<div class="leaves"><h4>${trustIcon("out")} Leaves the machine</h4><ul>${leaves.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
</div>` : ""}</article>`;
    })
    .join("\n");
  const decisions = list(model.decisions)
    .map((d) => `<tr><th scope="row">${esc(d.name)}<span class="desc">${esc(d.description)}</span></th><td>${esc(d.who)}</td><td>${esc(d.where)}</td><td>${enforced(d.enforcedBy)}</td><td>${statusBadge(d.status, d.pr)}</td></tr>`)
    .join("");
  const tourSteps = list(model.tour).map((t) => `<li><strong>${esc(t.title)}.</strong> ${esc(t.text)}</li>`).join("");

  const body = `<link rel="stylesheet" href="/architecture.css">
<div class="arch" data-arch${tour ? ' data-tour-start="1"' : ""}>
<header class="arch-hero">
<div class="hero-text"><p class="eyebrow">Architecture</p><h1>${esc(model.title)}</h1><p class="lede">${esc(model.intro)}</p></div>
<div class="hero-side"><a class="button primary big" id="tour-start" href="/architecture?tour=1#tour">${icon("play")}<span>Start here: a short tour</span></a>
<p class="muted small">${n.live} live &middot; ${n["in-review"]} in review &middot; ${n.planned} planned</p></div>
</header>
<details class="tour" id="tour"${tour ? " open" : ""}><summary>Start here: the studio in ${list(model.tour).length} steps</summary><ol>${tourSteps}</ol></details>
<ul class="legend" aria-label="What the styles mean">${legend}<li class="lg boundary-lg"><span class="swatch machine" aria-hidden="true"></span><span><strong>Dashed box</strong> the Studio machine</span></li></ul>
<div class="arch-main">
<section class="map" aria-labelledby="map-h">
<h2 id="map-h" class="sr">System map</h2>
<p id="map-desc" class="sr">${esc(mapDescription(model))}</p>
<div class="map-frame"><div class="map-wide">${renderMapSvg(model, map)}</div><div class="map-narrow">${renderStackMap(model)}</div></div>
<details class="connections"><summary>Connections: who talks to whom (${list(model.links).length})</summary><ul>${connections}</ul></details>
</section>
${panel(model)}
</div>
<section class="flows" id="flows" aria-labelledby="flows-h"><h2 id="flows-h">How things happen</h2>
<div class="flow-grid">${list(model.flows).map((f) => flowArticle(f, names)).join("\n")}</div></section>
<section class="trust" id="trust" aria-labelledby="trust-h"><h2 id="trust-h">Trust: what leaves the machine, and who decides</h2>
${boundaries}
<div class="tablewrap"><table class="decisions"><caption>Decisions and where they are made</caption>
<thead><tr><th scope="col">Decision</th><th scope="col">Who</th><th scope="col">Where</th><th scope="col">How it is enforced</th><th scope="col">Status</th></tr></thead><tbody>${decisions}</tbody></table></div>
</section>
<section class="parts" id="parts" aria-labelledby="parts-h"><h2 id="parts-h">Every part, layer by layer</h2>
${parts}
</section>
<footer class="arch-foot"><p>${statusIcon("live")} This page is generated from <code>architecture/model.json</code>. When a change adds or removes a command, module, workflow, setting, page or agent, the tests fail until the model is updated in the same pull request. The same picture for GitHub readers: <a href="${REPO_URL}/blob/main/docs/architecture.md" rel="noreferrer">docs/architecture.md</a>.</p></footer>
<script type="application/json" id="arch-data">${clientData(model)}</script>
</div>`;
  return layout({ title: "Architecture", current: "architecture", body });
}

function trustIcon(kind) {
  const d = kind === "lock"
    ? '<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2"/>'
    : '<path d="M9 3.5h3.5V7M12.5 3.5L7 9"/><path d="M11 9.5v2.5a1 1 0 01-1 1H4.5a1 1 0 01-1-1V6a1 1 0 011-1H7"/>';
  return `<svg class="ic" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
}

export { STATUS_TEXT };

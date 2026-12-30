// The Architecture page: server-rendered from architecture/model.json.
// Everything is readable without JavaScript. dashboard/app.js (with architecture-client.js)
// only adds the details panel, flow highlighting, playback and the guided tour.
import { layout, cliCommand } from "./pages.js";
import { esc, icon, codeBlock, tableScroll } from "./ui.js";
import { enforcementText, groupMembers } from "../lib/architecture.js";
import { layoutMap, renderMapSvg, renderStackMap, mapDescription, statusBadge, statusIcon, STATUS_TEXT } from "./architecture-map.js";

const list = (v) => (Array.isArray(v) ? v : []);
const REPO_URL = "https://github.com/OneBitForward/studio";
const EVIDENCE_LABEL = { command: "Command", file: "File", config: "Setting", route: "Dashboard page" };

// cmd: a command with a Copy button; bin/studio becomes the command that works from any folder.
const cmd = (c, ctx) => codeBlock(String(c).replace(/^bin\/studio(?=\s|$)/, ctx.cli ?? "bin/studio"), { label: "Try it" });

function evidenceItem(e, ctx) {
  if (e.type === "command") return `<li class="arch-ev-command"><span class="ev-type">${EVIDENCE_LABEL.command}</span>${codeBlock(cliCommand(ctx, e.value), { label: "Command" })}</li>`;
  return `<li><span class="ev-type">${EVIDENCE_LABEL[e.type] ?? esc(e.type)}</span> <code>${esc(e.value)}</code></li>`;
}

function prLink(pr) {
  return Number.isInteger(pr) ? `<a href="${REPO_URL}/pull/${pr}" rel="noreferrer">pull request #${pr}</a>` : "a pull request";
}

function componentCard(c, model, ctx) {
  const names = Object.fromEntries(list(model.components).map((x) => [x.id, x.name]));
  const talks = list(model.links)
    .filter((l) => l.from === c.id || l.to === c.id)
    .map((l) => {
      const other = l.from === c.id ? l.to : l.from;
      const arrow = l.both ? "\u2194" : l.from === c.id ? "\u2192" : "\u2190";
      return `<li><span aria-hidden="true">${arrow}</span> <a href="#c-${esc(other)}" data-select="${esc(other)}">${esc(names[other])}</a>: ${esc(l.label)}</li>`;
    })
    .join("");
  const tries = list(c.try).map((t) => cmd(t, ctx)).join("");
  const ev = (e) => evidenceItem(e, ctx);
  const evidence = list(c.evidence);
  const wouldBe = list(c.wouldBe);
  const groundwork = list(c.groundwork);
  let where = "";
  if (evidence.length) where += `<h4>In the repository</h4><ul class="evidence">${evidence.map(ev).join("")}</ul>`;
  if (c.status === "in-review" && wouldBe.length) {
    where += `<h4>Arrives with ${prLink(c.pr)}</h4><ul class="evidence">${wouldBe.map(ev).join("")}</ul>`;
  }
  if (c.status === "planned") {
    where += `<p class="planned-note">Not built yet.${groundwork.length ? " Groundwork already in the repository:" : ""}</p>`;
    if (groundwork.length) where += `<ul class="evidence">${groundwork.map(ev).join("")}</ul>`;
  }
  return `<article class="ob-card ob-card__body card s-${esc(c.status)}" id="c-${esc(c.id)}" tabindex="-1" aria-labelledby="c-${esc(c.id)}-h">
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
  return `<article class="ob-card ob-card__body flow" id="f-${esc(f.id)}" aria-labelledby="f-${esc(f.id)}-h">
<div class="card-head"><h3 id="f-${esc(f.id)}-h">${esc(f.name)}</h3>${flowHead(f)}</div>
<p>${esc(f.purpose)}</p>
<ol class="flow-steps">${steps}</ol>
<p class="js-only"><button type="button" class="ob-button ob-button--secondary ob-button--sm" data-show-flow="${esc(f.id)}">Show on the map</button></p>
</article>`;
}

// groupMemberLinks: a group's parts as links that select them on the map.
function groupMemberLinks(model, gr) {
  const layerName = Object.fromEntries(list(model.layers).map((l) => [l.id, l.name]));
  return groupMembers(model, gr.id)
    .map((c) => `<li><a href="#c-${esc(c.id)}" data-select="${esc(c.id)}">${esc(c.name)}</a> <span class="muted">${esc(layerName[c.layer] ?? c.layer)}</span></li>`)
    .join("");
}

// Panes shown in the side panel when JavaScript runs (hidden otherwise).
function panel(model) {
  const flows = list(model.flows);
  const groups = list(model.groups);
  const options = `<optgroup label="Flows">${flows.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join("")}</optgroup>${
    groups.length ? `<optgroup label="Groups">${groups.map((gr) => `<option value="group:${esc(gr.id)}">${esc(gr.name)}</option>`).join("")}</optgroup>` : ""
  }`;
  const groupPanes = groups
    .map((gr) => `<div class="pane" data-pane="group:${esc(gr.id)}" hidden>
<h2 class="pane-title">${esc(gr.name)}</h2><p class="muted">${esc(gr.summary)}</p>
<ul class="group-members">${groupMemberLinks(model, gr)}</ul>
</div>`)
    .join("\n");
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
<div class="tour-nav"><button type="button" class="ob-button ob-button--secondary" data-tour="prev"${i === 0 ? " disabled" : ""}>Back</button>
${i === tour.length - 1 ? '<button type="button" class="ob-button ob-button--primary" data-tour="close">Finish</button>' : '<button type="button" class="ob-button ob-button--primary" data-tour="next">Next</button>'}
<button type="button" class="ob-button ob-button--ghost" data-tour="close">Close tour</button></div>
<ol class="dots" aria-hidden="true">${tour.map((_, j) => `<li${j === i ? ' class="on"' : ""}></li>`).join("")}</ol>
</div>`)
    .join("\n");
  return `<aside class="arch-panel" id="arch-panel" aria-label="Details" hidden>
<div class="flow-controls">
<label for="flow-pick">Show a flow or a group</label>
<span class="ob-select"><select id="flow-pick"><option value="">Choose a flow or a group</option>${options}</select></span>
<div class="player" hidden>
<button type="button" class="ob-button ob-button--secondary ob-button--icon arch-prev" data-player="prev" aria-label="Previous step">${icon("chevron")}</button>
<button type="button" class="ob-button ob-button--primary" data-player="play"><span class="play-label">Play</span></button>
<button type="button" class="ob-button ob-button--secondary ob-button--icon arch-next" data-player="next" aria-label="Next step">${icon("chevron")}</button>
<span class="step-count" aria-live="polite"></span>
</div>
</div>
<div class="pane" data-pane="intro">
<h2 class="pane-title">Pick a part or a flow</h2>
<p class="muted">Select any box on the map to see what it is, why it exists and how to see it yourself. Or choose a flow above to watch how the parts work together.</p>
</div>
<div class="pane" data-pane="component" hidden><div class="pane-body"></div><p><button type="button" class="ob-button ob-button--ghost" data-clear>Close</button></p></div>
${flowPanes}
${groupPanes}
${tourPanes}
</aside>`;
}

// clientData: what the browser script needs (ids and steps only). Carried in a data attribute
// (escaped again there), never in a <script> element.
export function clientData(model) {
  const data = {
    flows: list(model.flows).map((f) => ({ id: f.id, steps: f.steps.map((s) => ({ nodes: s.nodes })) })),
    tour: list(model.tour).map((t) => ({ nodes: t.nodes })),
    links: list(model.links).map((l) => ({ from: l.from, to: l.to })),
    groups: list(model.groups).map((gr) => ({ id: gr.id, nodes: groupMembers(model, gr.id).map((c) => c.id) })),
  };
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function counts(model) {
  const n = { live: 0, "in-review": 0, planned: 0 };
  for (const c of list(model.components)) if (Object.hasOwn(n, c.status)) n[c.status]++;
  return n;
}

export function architecturePage(model, { tour = false } = {}, ctx = {}) {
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
<div class="cards">${cards.map((c) => componentCard(c, model, ctx)).join("\n")}</div></section>`;
        })
        .join("\n");
      return blocks ? `<div class="zone-block k-${esc(z.kind)}"><h2 class="zone-h">${esc(z.name)}</h2>${blocks}</div>` : "";
    })
    .join("\n");
  const boundaries = list(model.boundaries)
    .map((b) => {
      const stays = list(b.stays);
      const leaves = list(b.leaves);
      return `<article class="ob-card ob-card__body boundary" aria-labelledby="b-${esc(b.id)}"><div class="card-head"><h3 id="b-${esc(b.id)}">${esc(b.name)}</h3>${statusBadge(b.status, b.pr)}</div><p>${esc(b.description)}</p><p>${enforced(b.enforcedBy, b.status, b.pr)}</p>
${stays.length || leaves.length ? `<div class="two">
<div class="stays"><h4>${icon("check")} Stays on the machine</h4><ul>${stays.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
<div class="leaves"><h4>${icon("external")} Leaves the machine</h4><ul>${leaves.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
</div>` : ""}</article>`;
    })
    .join("\n");
  const decisions = list(model.decisions)
    .map((d) => `<tr><th scope="row">${esc(d.name)}<span class="studio-desc">${esc(d.description)}</span></th><td>${esc(d.who)}</td><td>${esc(d.where)}</td><td>${enforced(d.enforcedBy)}</td><td>${statusBadge(d.status, d.pr)}</td></tr>`)
    .join("");
  const groupLegend = list(model.groups)
    .map((gr) => `<li class="lg group-lg"><span class="swatch grp" aria-hidden="true"></span><span><strong>Outlined, labelled ${esc(gr.name)}</strong> <a href="#g-${esc(gr.id)}">its parts</a>, on the machine and on GitHub</span></li>`)
    .join("");
  const groupBlocks = list(model.groups)
    .map((gr) => `<section class="layer group-block" id="g-${esc(gr.id)}" aria-labelledby="g-${esc(gr.id)}-h"><h3 class="layer-h" id="g-${esc(gr.id)}-h">${esc(gr.name)} <span class="muted">${esc(gr.summary)}</span></h3>
<ul class="group-members">${groupMemberLinks(model, gr)}</ul>
<p class="js-only"><button type="button" class="ob-button ob-button--secondary ob-button--sm" data-show-group="${esc(gr.id)}">Show on the map</button></p></section>`)
    .join("\n");
  const tourSteps = list(model.tour).map((t) => `<li><strong>${esc(t.title)}.</strong> ${esc(t.text)}</li>`).join("");

  const body = `<div class="arch" data-arch${tour ? ' data-tour-start="1"' : ""} data-arch-data="${esc(clientData(model))}">
<header class="arch-hero">
<div class="hero-text"><p class="eyebrow">Architecture</p><h1>${esc(model.title)}</h1><p class="lede">${esc(model.intro)}</p></div>
<div class="hero-side"><a class="ob-button ob-button--primary ob-button--lg" id="tour-start" href="/architecture?tour=1#tour">Start here: a short tour</a>
<p class="muted small">${n.live} live &middot; ${n["in-review"]} in review &middot; ${n.planned} planned</p></div>
</header>
<details class="tour" id="tour"${tour ? " open" : ""}><summary>Start here: the studio in ${list(model.tour).length} steps</summary><ol>${tourSteps}</ol></details>
<ul class="legend" aria-label="What the styles mean">${legend}<li class="lg boundary-lg"><span class="swatch machine" aria-hidden="true"></span><span><strong>Dashed box</strong> the Studio machine</span></li>${groupLegend}</ul>
<div class="arch-main">
<section class="map" aria-labelledby="map-h">
<h2 id="map-h" class="ob-visually-hidden">System map</h2>
<p id="map-desc" class="ob-visually-hidden">${esc(mapDescription(model))}</p>
<div class="map-frame"><div class="map-wide">${renderMapSvg(model, map)}</div><div class="map-narrow">${renderStackMap(model)}</div></div>
<details class="connections"><summary>Connections: who talks to whom (${list(model.links).length})</summary><ul>${connections}</ul></details>
</section>
${panel(model)}
</div>
<section class="flows" id="flows" aria-labelledby="flows-h"><h2 id="flows-h">How things happen</h2>
<div class="flow-grid">${list(model.flows).map((f) => flowArticle(f, names)).join("\n")}</div></section>
<section class="trust" id="trust" aria-labelledby="trust-h"><h2 id="trust-h">Trust: what leaves the machine, and who decides</h2>
${boundaries}
${tableScroll("Decisions and where they are made", `<table class="ob-table decisions"><caption>Decisions and where they are made</caption>
<thead><tr><th scope="col">Decision</th><th scope="col">Who</th><th scope="col">Where</th><th scope="col">How it is enforced</th><th scope="col">Status</th></tr></thead><tbody>${decisions}</tbody></table>`)}
</section>
<section class="parts" id="parts" aria-labelledby="parts-h"><h2 id="parts-h">Every part, layer by layer</h2>
${groupBlocks ? `<div class="zone-block k-group"><h2 class="zone-h">Across layers</h2>${groupBlocks}</div>` : ""}
${parts}
</section>
<footer class="arch-foot"><p>${statusIcon("live")}<span>This page is generated from <code>architecture/model.json</code>. When a change adds or removes a command, module, workflow, setting, page or agent, the tests fail until the model is updated in the same pull request. The same picture for GitHub readers: <a class="ob-link" href="${REPO_URL}/blob/main/docs/architecture.md" rel="noreferrer">docs/architecture.md</a>.</span></p></footer>
</div>`;
  return layout({ title: "Architecture", current: "architecture", body, ctx, css: ["/architecture.css"] });
}

export { STATUS_TEXT };

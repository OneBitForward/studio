// Architecture model: the single source of truth for the Architecture page and docs/architecture.md.
//
// - loadModel(root): read architecture/model.json.
// - validateModel(model): schema rules (unique ids, known statuses, references).
// - inventory(root): what the harness really has (studio commands, lib modules, workflows,
//   config keys, dashboard routes, agent definitions), parsed from the repository.
// - checkModel(root, model): everything above, plus "every inventory item is referenced",
//   "live evidence exists" and "planned or in-review work that now exists must be promoted".
// - renderDocs(model): the generated Markdown (overview, Mermaid diagram, flows).
//
// Run: node lib/architecture.js --check | --write-docs
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, isAbsolute, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MODEL_PATH = "architecture/model.json";
export const DOCS_PATH = "docs/architecture.md";
export const STATUSES = ["live", "in-review", "planned"];
export const STATUS_LABEL = { live: "Live", "in-review": "In review", planned: "Planned" };
export const EVIDENCE_TYPES = ["command", "file", "config", "route"];
export const INVENTORY_KINDS = ["commands", "modules", "workflows", "config", "routes", "agents"];
export const ENFORCERS = ["code", "github", "agreement"];
const ENFORCED_LABEL = { code: "Enforced in code", github: "Enforced by GitHub", agreement: "By working agreement" };
const ZONE_KINDS = ["outside", "machine", "next"];
const ID = /^[a-z][a-z0-9-]*$/;
// Single-line fields (names, labels) become headings, table cells and diagram labels: no markup characters.
const LINE_BAD = /[\r\n<>[\]`|]/;
// `try` commands are shown with a Copy button: `bin/studio <subcommand>` with plain arguments, or an allowlisted command
// (exact text; the design system refresh writes only the vendored folder and refuses anything else).
const TRY_STUDIO = /^bin\/studio ([a-z][a-z0-9-]*)(?: [A-Za-z0-9_.:=\/-]+)*$/;
export const TRY_OTHER = ["ollama list", "node scripts/vendor-design-system.mjs PLATFORM-DIR"];

// filePath: the repository path of file evidence (a `#fragment` names a place inside the file).
export const filePath = (value) => String(value).split("#")[0];

// enforcementText: how a rule is enforced, in plain words, e.g. "Enforced in code \u2014 in review (PR #44)".
export function enforcementText(enforcedBy, status = "live", pr) {
  const how = list(enforcedBy).filter((e) => Object.hasOwn(ENFORCED_LABEL, e)).map((e, i) => (i === 0 ? ENFORCED_LABEL[e] : ENFORCED_LABEL[e].replace(/^./, (c) => c.toLowerCase())))
    .join(" and ");
  if (!how) return "";
  if (status === "in-review") return `${how} \u2014 in review${Number.isInteger(pr) ? ` (PR #${pr})` : ""}`;
  if (status === "planned") return `${how} \u2014 planned`;
  return how;
}

// tryCommand: the studio subcommand of a `try` entry, "" for an allowlisted command, null when not allowed.
export function tryCommand(cmd) {
  if (typeof cmd !== "string") return null;
  if (TRY_OTHER.includes(cmd)) return "";
  const m = TRY_STUDIO.exec(cmd);
  return m && !cmd.includes("..") ? m[1] : null;
}

export function loadModel(root) {
  return JSON.parse(readFileSync(join(root, MODEL_PATH), "utf8"));
}

const isText = (v) => typeof v === "string" && v.trim() !== "";
function list(v) {
  return Array.isArray(v) ? v : [];
}

// line: record a problem when a single-line field holds line breaks or markup characters.
function line(errors, where, field, value) {
  if (isText(value) && LINE_BAD.test(value)) errors.push(`${where}: ${field} must be one line without < > [ ] | or backticks`);
}

function validateEnforced(errors, where, value, required) {
  if (value === undefined && !required) return;
  if (!Array.isArray(value) || value.length === 0 || !value.every((e) => ENFORCERS.includes(e)) || new Set(value).size !== value.length) {
    errors.push(`${where}: enforcedBy must list how it is enforced (${ENFORCERS.join(", ")})`);
  }
}

// items: every entry that carries a status (components, boundaries, decisions).
export function items(model) {
  return [...list(model.components), ...list(model.boundaries), ...list(model.decisions)];
}

function validateEvidence(where, field, entries, errors) {
  if (entries === undefined) return;
  if (!Array.isArray(entries)) return errors.push(`${where}: ${field} must be a list`);
  for (const e of entries) {
    if (!e || !EVIDENCE_TYPES.includes(e.type) || !isText(e.value)) {
      errors.push(`${where}: ${field} entries need a type (${EVIDENCE_TYPES.join(", ")}) and a value`);
    } else line(errors, where, `${field} value`, e.value);
  }
}

// groupMembers: the components of a group (a grouping that crosses zones, such as the Software Factory), in model order.
export const groupMembers = (model, id) => list(model.components).filter((c) => c && c.group === id);

// validateModel: schema errors as plain sentences (empty when valid).
export function validateModel(model) {
  const errors = [];
  if (!model || typeof model !== "object") return ["model must be a JSON object"];
  for (const f of ["title", "intro"]) if (!isText(model[f])) errors.push(`model needs a ${f}`);
  line(errors, "model", "title", model.title);

  const zones = new Set();
  for (const z of list(model.zones)) {
    if (!z || !ID.test(z.id ?? "") || !isText(z.name) || !ZONE_KINDS.includes(z.kind)) {
      errors.push(`zone ${z?.id ?? "?"}: needs an id, a name and a kind (${ZONE_KINDS.join(", ")})`);
    } else if (zones.has(z.id)) errors.push(`duplicate zone id: ${z.id}`);
    else zones.add(z.id);
    line(errors, `zone ${z?.id}`, "name", z?.name);
  }
  const layers = new Set();
  for (const l of list(model.layers)) {
    if (!l || !ID.test(l.id ?? "") || !isText(l.name) || !isText(l.purpose)) {
      errors.push(`layer ${l?.id ?? "?"}: needs an id, a name and a purpose`);
      continue;
    }
    if (layers.has(l.id)) errors.push(`duplicate layer id: ${l.id}`);
    line(errors, `layer ${l.id}`, "name", l.name);
    layers.add(l.id);
    if (!zones.has(l.zone)) errors.push(`layer ${l.id}: unknown zone ${l.zone}`);
  }

  const groups = new Set();
  if (model.groups !== undefined && !Array.isArray(model.groups)) errors.push("groups must be a list");
  for (const gr of list(model.groups)) {
    if (!gr || typeof gr !== "object" || !ID.test(gr.id ?? "") || !isText(gr.name) || !isText(gr.summary)) {
      errors.push(`group ${gr?.id ?? "?"}: needs an id, a name and a summary`);
      continue;
    }
    for (const k of Object.keys(gr)) if (!["id", "name", "summary"].includes(k)) errors.push(`group ${gr.id}: unknown field ${k}`);
    if (groups.has(gr.id)) errors.push(`duplicate group id: ${gr.id}`);
    groups.add(gr.id);
    line(errors, `group ${gr.id}`, "name", gr.name);
    line(errors, `group ${gr.id}`, "summary", gr.summary);
  }

  const ids = new Set();
  const components = new Set();
  for (const it of items(model)) {
    const where = `item ${it?.id ?? "?"}`;
    if (!it || !ID.test(it.id ?? "")) {
      errors.push(`${where}: id must be lowercase letters, digits and dashes`);
      continue;
    }
    if (ids.has(it.id)) errors.push(`duplicate id: ${it.id}`);
    ids.add(it.id);
    for (const f of ["name", "purpose", "description"]) if (!isText(it[f])) errors.push(`${where}: needs a ${f}`);
    if (!STATUSES.includes(it.status)) errors.push(`${where}: status must be one of ${STATUSES.join(", ")}`);
    validateEvidence(where, "evidence", it.evidence, errors);
    validateEvidence(where, "wouldBe", it.wouldBe, errors);
    validateEvidence(where, "groundwork", it.groundwork, errors);
    const evidence = list(it.evidence);
    if (it.status === "live" && evidence.length === 0) errors.push(`${where}: a live item needs evidence in the repo`);
    if (it.status === "planned" && evidence.length > 0) {
      errors.push(`${where}: a planned item cannot claim evidence; use groundwork for related existing pieces`);
    }
    if (it.status === "in-review" && !(Number.isInteger(it.pr) && it.pr > 0)) errors.push(`${where}: an in-review item needs its pull request number (pr)`);
    if (it.status === "live" && list(it.wouldBe).length > 0) errors.push(`${where}: a live item has no wouldBe; move it to evidence`);
    if (it.try !== undefined && !(Array.isArray(it.try) && it.try.every(isText))) errors.push(`${where}: try must be a list of commands`);
    for (const c of list(it.try)) {
      if (isText(c) && tryCommand(c) === null) errors.push(`${where}: try command "${c}" must be bin/studio <subcommand> with plain arguments, or one of: ${TRY_OTHER.join(", ")}`);
    }
    line(errors, where, "name", it.name);
  }
  for (const b of list(model.boundaries)) validateEnforced(errors, `item ${b?.id}`, b?.enforcedBy, true);
  for (const d of list(model.decisions)) {
    validateEnforced(errors, `item ${d?.id}`, d?.enforcedBy, true);
    for (const f of ["who", "where"]) {
      if (!isText(d?.[f])) errors.push(`item ${d?.id}: needs a ${f}`);
      line(errors, `item ${d?.id}`, f, d?.[f]);
    }
  }
  for (const c of list(model.components)) {
    if (!c || !ID.test(c.id ?? "")) continue;
    components.add(c.id);
    if (!layers.has(c.layer)) errors.push(`component ${c.id}: unknown layer ${c.layer}`);
    if (!isText(c.short)) errors.push(`component ${c.id}: needs a short name for the map`);
    else if (c.short.length > 34) errors.push(`component ${c.id}: short name is longer than 34 characters`);
    line(errors, `component ${c.id}`, "short name", c.short);
    if (c.col !== undefined && !(Number.isInteger(c.col) && c.col >= 0 && c.col <= 5)) errors.push(`component ${c.id}: col must be 0 to 5`);
    if (c.group !== undefined && !groups.has(c.group)) errors.push(`component ${c.id}: unknown group ${c.group}`);
  }
  if (components.size === 0) errors.push("model needs components");
  for (const id of groups) {
    if (list(model.components).filter((c) => c?.group === id).length < 2) errors.push(`group ${id}: needs at least two components`);
  }

  const pairs = new Set();
  for (const l of list(model.links)) {
    if (!l || !components.has(l.from) || !components.has(l.to)) {
      errors.push(`link ${l?.from ?? "?"} -> ${l?.to ?? "?"}: both ends must be components`);
      continue;
    }
    if (l.from === l.to) errors.push(`link ${l.from} -> ${l.to}: a link needs two different components`);
    if (!isText(l.label)) errors.push(`link ${l.from} -> ${l.to}: needs a label`);
    line(errors, `link ${l.from} -> ${l.to}`, "label", l.label);
    const key = [l.from, l.to].sort().join("|");
    if (pairs.has(key)) errors.push(`duplicate link between ${l.from} and ${l.to}`);
    pairs.add(key);
  }

  const statusOk = (where, status, pr) => {
    if (status === undefined) return;
    if (!STATUSES.includes(status)) errors.push(`${where}: status must be one of ${STATUSES.join(", ")}`);
    if (status === "in-review" && !(Number.isInteger(pr) && pr > 0)) errors.push(`${where}: an in-review item needs its pull request number (pr)`);
  };
  const steps = (owner, entries, needTitle, flow) => {
    if (!Array.isArray(entries) || entries.length === 0) return errors.push(`${owner}: needs steps`);
    entries.forEach((s, i) => {
      if (!s || !isText(s.text) || (needTitle && !isText(s.title))) errors.push(`${owner} step ${i + 1}: needs ${needTitle ? "a title and " : ""}text`);
      if (needTitle) line(errors, `${owner} step ${i + 1}`, "title", s?.title);
      if (flow) {
        validateEnforced(errors, `${owner} step ${i + 1}`, s?.enforcedBy, false);
        statusOk(`${owner} step ${i + 1}`, s?.status, s?.pr ?? flow.pr);
      }
      const nodes = list(s?.nodes);
      if (nodes.length === 0) errors.push(`${owner} step ${i + 1}: needs at least one component`);
      for (const n of nodes) if (!components.has(n)) errors.push(`${owner} step ${i + 1}: unknown component ${n}`);
    });
  };
  const flows = new Set();
  for (const f of list(model.flows)) {
    if (!f || !ID.test(f.id ?? "") || !isText(f.name) || !isText(f.purpose)) {
      errors.push(`flow ${f?.id ?? "?"}: needs an id, a name and a purpose`);
      continue;
    }
    if (flows.has(f.id) || ids.has(f.id)) errors.push(`duplicate id: ${f.id}`);
    flows.add(f.id);
    line(errors, `flow ${f.id}`, "name", f.name);
    statusOk(`flow ${f.id}`, f.status, f.pr);
    steps(`flow ${f.id}`, f.steps, false, f);
  }
  if (flows.size === 0) errors.push("model needs flows");
  const tour = list(model.tour);
  if (tour.length < 5 || tour.length > 7) errors.push("the tour needs 5 to 7 steps");
  steps("tour", tour, true);

  const ignored = model.ignored ?? {};
  for (const kind of Object.keys(ignored)) {
    if (!INVENTORY_KINDS.includes(kind)) {
      errors.push(`ignored.${kind}: unknown kind (use ${INVENTORY_KINDS.join(", ")})`);
      continue;
    }
    for (const e of list(ignored[kind])) {
      if (!e || !isText(e.value) || !isText(e.why)) errors.push(`ignored.${kind}: every entry needs a value and a why`);
    }
  }
  return errors;
}

// ---------- inventory: what the repository really contains ----------

const NAME = /^[a-z_][a-z0-9_-]*$/;

// studioCommands: command names from the dispatch `case "$CMD" in` and from the help text.
export function studioCommands(script) {
  const names = new Set();
  const dispatch = /case "\$CMD" in\n([\s\S]*?)\n\s*esac/.exec(script);
  if (dispatch) {
    for (const line of dispatch[1].split("\n")) {
      const m = /^ {2}([^\s(][^)]*)\)/.exec(line);
      if (!m) continue;
      for (const token of m[1].split("|")) {
        const t = token.trim();
        if (NAME.test(t)) names.add(t);
      }
    }
  }
  const help = /\nCommands:\n([\s\S]*?)\n\n/.exec(script);
  if (help) {
    for (const line of help[1].split("\n")) {
      const m = /^ {2}([a-z][a-z0-9-]*)\s{2,}\S/.exec(line);
      if (m) names.add(m[1]);
    }
  }
  return [...names].sort();
}

// dashboardRoutes: paths in the server's method table ("/x": "GET") and in pathname comparisons.
export function dashboardRoutes(source) {
  const routes = new Set();
  for (const m of source.matchAll(/"(\/[A-Za-z0-9/_-]*)"\s*:\s*"(?:GET|POST)/g)) routes.add(m[1]);
  for (const m of source.matchAll(/pathname\s*===\s*"(\/[A-Za-z0-9/_-]*)"/g)) routes.add(m[1]);
  return [...routes].sort();
}

export function schemaKeys(schema) {
  return schema
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(";")[0].trim())
    .filter(Boolean)
    .sort();
}

const filesIn = (root, dir, test) => {
  const full = join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full)
    .filter((f) => test.test(f) && statSync(join(full, f)).isFile())
    .map((f) => `${dir}/${f}`)
    .sort();
};

// workflowDirs: .github/workflows plus every template's .github/workflows.
function workflowFiles(root) {
  const found = filesIn(root, ".github/workflows", /\.ya?ml$/);
  const templates = join(root, "templates");
  if (existsSync(templates)) {
    for (const t of readdirSync(templates).sort()) {
      found.push(...filesIn(root, `templates/${t}/.github/workflows`, /\.ya?ml$/));
    }
  }
  return found;
}

export function inventory(root) {
  const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : "");
  return {
    commands: studioCommands(read("bin/studio")),
    modules: filesIn(root, "lib", /\.(sh|js|mjs)$/),
    workflows: workflowFiles(root),
    config: schemaKeys(read("config/schema.txt")),
    routes: dashboardRoutes(read("dashboard/server.js")),
    agents: filesIn(root, "claude/agents", /\.md$/),
  };
}

// ---------- checks against the repository ----------

// safeRepoPath: a repository-relative path that cannot leave the repository.
export function safeRepoPath(p) {
  if (!isText(p) || isAbsolute(p) || p.includes("\0")) return false;
  const n = normalize(p);
  return n !== ".." && !n.startsWith(`..${sep}`) && !n.startsWith("../");
}

// exists: does this evidence entry exist in the repository?
export function exists(root, inv, e) {
  switch (e.type) {
    case "command":
      return inv.commands.includes(e.value);
    case "config":
      return inv.config.includes(e.value);
    case "route":
      return inv.routes.includes(e.value);
    case "file": {
      const path = filePath(e.value);
      return safeRepoPath(path) && existsSync(join(root, path));
    }
    default:
      return false;
  }
}

const describe = (e) => `${e.type} ${e.value}`;

// referenced: inventory values named by any item (evidence, wouldBe) or justified in `ignored`.
function referencedValues(model) {
  const byType = { command: new Set(), file: new Set(), config: new Set(), route: new Set() };
  for (const it of items(model)) {
    for (const e of [...list(it.evidence), ...list(it.wouldBe)]) {
      if (byType[e?.type]) byType[e.type].add(e.type === "file" ? normalize(filePath(e.value)) : e.value);
    }
  }
  return byType;
}

const KIND_TYPE = { commands: "command", modules: "file", workflows: "file", config: "config", routes: "route", agents: "file" };
const KIND_LABEL = {
  commands: "studio command",
  modules: "lib module",
  workflows: "workflow",
  config: "config key",
  routes: "dashboard route",
  agents: "agent definition",
};

// checkModel: every problem as one sentence; an empty list means the model is current.
export function checkModel(root, model) {
  const errors = validateModel(model);
  if (errors.length > 0) return errors;
  const inv = inventory(root);
  const refs = referencedValues(model);
  for (const kind of INVENTORY_KINDS) {
    const ignored = new Set(list(model.ignored?.[kind]).map((e) => e.value));
    for (const value of inv[kind]) {
      if (!refs[KIND_TYPE[kind]].has(value) && !ignored.has(value)) {
        errors.push(`${KIND_LABEL[kind]} ${value} is not in ${MODEL_PATH}: add it to a component's evidence (or to ignored.${kind} with a reason)`);
      }
    }
    for (const value of ignored) {
      if (!inv[kind].includes(value)) errors.push(`ignored.${kind} lists ${value}, which no longer exists: remove it`);
    }
  }
  for (const it of items(model)) {
    for (const e of list(it.evidence)) {
      if (!exists(root, inv, e)) errors.push(`${it.id}: evidence ${describe(e)} does not exist in the repo`);
    }
    for (const c of list(it.try)) {
      const sub = tryCommand(c);
      if (sub && !inv.commands.includes(sub)) errors.push(`${it.id}: try command "${c}" uses studio ${sub}, which does not exist`);
    }
    for (const e of list(it.groundwork)) {
      if (!exists(root, inv, e)) errors.push(`${it.id}: groundwork ${describe(e)} does not exist in the repo`);
    }
    if (it.status !== "live") {
      for (const e of list(it.wouldBe)) {
        if (exists(root, inv, e)) {
          errors.push(`${it.id} is ${it.status} but ${describe(e)} now exists: move it to evidence and set the status to live`);
        }
      }
    }
  }
  return errors;
}

// ---------- generated docs ----------

const mid = (id) => id.replace(/-/g, "_");
// mtext: a Mermaid label (one line, no quotes, angle brackets or backticks).
export const mtext = (s) => String(s).replace(/[\r\n]+/g, " ").replace(/"/g, "#quot;").replace(/[<>`]/g, "");
// md: model text in Markdown, as plain text (markup characters escaped, line breaks become spaces).
export const md = (s) => String(s).replace(/\\/g, "\\\\").replace(/([`*_[\]<>|#])/g, "\\$1").replace(/[\r\n]+/g, " ");

export function mermaid(model) {
  const out = ["flowchart TB"];
  const layersOf = (zone) => list(model.layers).filter((l) => l.zone === zone.id);
  for (const zone of list(model.zones)) {
    const layers = layersOf(zone);
    if (layers.length === 0) continue;
    const zoneLabel = zone.kind === "machine" ? `${zone.name} (stays local)` : zone.name;
    out.push(`  subgraph ${mid(`zone-${zone.id}`)}["${mtext(zoneLabel)}"]`);
    for (const layer of layers) {
      out.push(`    subgraph ${mid(`layer-${layer.id}`)}["${mtext(layer.name)}"]`);
      for (const c of list(model.components).filter((x) => x.layer === layer.id)) {
        const tag = c.status === "live" ? "" : ` (${STATUS_LABEL[c.status]})`;
        out.push(`      ${mid(c.id)}["${mtext(c.short + tag)}"]`);
      }
      out.push("    end");
    }
    out.push("  end");
  }
  for (const l of list(model.links)) {
    out.push(`  ${mid(l.from)} ${l.both ? "<-->" : "-->"}|"${mtext(l.label)}"| ${mid(l.to)}`);
  }
  out.push("  classDef inreview stroke-dasharray: 6 3");
  out.push("  classDef planned stroke-dasharray: 2 3,opacity:0.8");
  list(model.groups).forEach((gr, i) => {
    const ids = groupMembers(model, gr.id).map((c) => mid(c.id));
    if (ids.length) out.push(`  classDef group${i} stroke-width:3px`, `  class ${ids.join(",")} group${i}`);
  });
  for (const status of ["in-review", "planned"]) {
    const ids = list(model.components).filter((c) => c.status === status).map((c) => mid(c.id));
    if (ids.length) out.push(`  class ${ids.join(",")} ${status === "planned" ? "planned" : "inreview"}`);
  }
  return out.join("\n");
}

const statusText = (it) => (it.status === "in-review" ? `In review (PR #${it.pr})` : STATUS_LABEL[it.status]);

export function renderDocs(model) {
  const names = Object.fromEntries(list(model.components).map((c) => [c.id, c.name]));
  const lines = [
    `# ${md(model.title)}`,
    "",
    `<!-- Generated from ${MODEL_PATH} by \`npm run architecture:docs\`. Do not edit by hand. -->`,
    "",
    md(model.intro),
    "",
    "The same model drives the Architecture page of Studio Console (`bin/studio console`, then Architecture). Tests fail when the harness gains or loses a command, module, workflow, setting, page or agent and this model is not updated.",
    "",
    "Status: **Live** is in the repository now. **In review** is in an open pull request. **Planned** is agreed but not built.",
    "",
    "Enforcement: **Enforced in code** means the harness itself refuses otherwise. **Enforced by GitHub** means branch rules and required checks. **By working agreement** means agents are instructed to follow the rule; nothing technical stops them.",
    "",
    "## System map",
    "",
    "```mermaid",
    mermaid(model),
    "```",
    "",
    "## Parts, layer by layer",
    "",
  ];
  for (const layer of list(model.layers)) {
    lines.push(`### ${md(layer.name)}`, "", md(layer.purpose), "", "| Part | What it does | Status |", "| --- | --- | --- |");
    for (const c of list(model.components).filter((x) => x.layer === layer.id)) {
      lines.push(`| ${md(c.name)} | ${md(c.purpose)} | ${statusText(c)} |`);
    }
    lines.push("");
  }
  if (list(model.groups).length) {
    const layerName = Object.fromEntries(list(model.layers).map((l) => [l.id, l.name]));
    lines.push("## Groups across layers", "", "A group gathers parts that work together but live in different places. On the map its parts have a thick outline.", "");
    for (const gr of list(model.groups)) {
      lines.push(`### ${md(gr.name)}`, "", md(gr.summary), "", ...groupMembers(model, gr.id).map((c) => `- ${md(c.name)} (${md(layerName[c.layer] ?? c.layer)})`), "");
    }
  }
  lines.push("## What leaves the machine", "");
  for (const b of list(model.boundaries)) {
    lines.push(`### ${md(b.name)}`, "", `${md(b.description)} _${enforcementText(b.enforcedBy, b.status, b.pr)}._`, "");
    if (list(b.stays).length) lines.push("Stays on the machine:", "", ...b.stays.map((s) => `- ${md(s)}`), "");
    if (list(b.leaves).length) lines.push("Leaves the machine:", "", ...b.leaves.map((s) => `- ${md(s)}`), "");
  }
  lines.push("## Decisions and where they are made", "", "| Decision | Who | Where | How it is enforced | Status |", "| --- | --- | --- | --- | --- |");
  for (const d of list(model.decisions)) {
    lines.push(`| ${md(d.name)} | ${md(d.who)} | ${md(d.where)} | ${enforcementText(d.enforcedBy)} | ${statusText(d)} |`);
  }
  lines.push("", "## Flows", "");
  for (const f of list(model.flows)) {
    lines.push(`### ${md(f.name)}`, "", `${md(f.purpose)}${f.status && f.status !== "live" ? ` **${statusText(f)}.**` : ""}`, "");
    f.steps.forEach((s, i) => {
      const status = s.status ?? f.status ?? "live";
      const how = enforcementText(s.enforcedBy, status, s.pr ?? f.pr);
      const tag = how ? ` **${how}.**` : status !== "live" ? ` **${statusText({ status, pr: s.pr ?? f.pr })}.**` : "";
      lines.push(`${i + 1}. ${md(s.text)}${tag} _(${s.nodes.map((n) => md(names[n])).join(", ")})_`);
    });
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

// main: --check prints problems (exit 1); --write-docs regenerates docs/architecture.md.
export function main(argv, { root = resolve(dirname(fileURLToPath(import.meta.url)), ".."), log = console.log } = {}) {
  const model = loadModel(root);
  if (argv[0] === "--write-docs") {
    const errors = validateModel(model);
    if (errors.length) {
      for (const e of errors) log(e);
      return 1;
    }
    writeFileSync(join(root, DOCS_PATH), renderDocs(model));
    log(`wrote ${DOCS_PATH}`);
    return 0;
  }
  if (argv[0] === "--check") {
    const errors = checkModel(root, model);
    if (readFileSync(join(root, DOCS_PATH), "utf8") !== renderDocs(model)) errors.push(`${DOCS_PATH} is out of date: run npm run architecture:docs`);
    for (const e of errors) log(e);
    if (!errors.length) log("architecture model is current");
    return errors.length ? 1 : 0;
  }
  log("usage: node lib/architecture.js --check | --write-docs");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

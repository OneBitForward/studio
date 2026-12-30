// Product lifecycle model: the single source of truth for the Console's Product lifecycle page and
// docs/product-lifecycle.md. Mirrors lib/architecture.js.
//
// - loadModel(root): read lifecycle/model.json.
// - validateModel(model): schema rules (fixed stages in a fixed order, known roles and statuses, honest status).
// - checkModel(root, model): the schema, plus checks against the code: every command is a real studio command
//   (planned ones must not exist yet), every piece of evidence exists, the Director approvals equal
//   APPROVAL_ACTIONS in lib/product.js and the tiers in lib/director.js, and every artefact path is one the
//   kickoff docs or the Product Lead skill name.
// - renderDocs(model): the generated Markdown (Mermaid flow, stages, loops, channels, planned work).
//
// Run: node lib/lifecycle.js --check | --write-docs
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { studioCommands, dashboardRoutes, safeRepoPath, filePath, md, mtext } from "./architecture.js";
import { APPROVAL_ACTIONS } from "./product.js";
import { STAGES as STATUS_STAGES, DIRECTOR_GATES } from "./product-check.js";
import { ACTIONS, DASHBOARD_ACTIONS } from "./director.js";

export const MODEL_PATH = "lifecycle/model.json";
export const DOCS_PATH = "docs/product-lifecycle.md";
export const STATUSES = ["live", "partly", "planned"];
export const STATUS_LABEL = { live: "Live", partly: "Partly built", planned: "Planned" };
// The stages, in their fixed order: the rows of a product's STATUS.md (lib/product-check.js), then Maintain.
export const STAGE_IDS = ["brief", "validation", "spec", "architecture", "build", "launch", "maintain"];
export const STAGE_TITLES = [...STATUS_STAGES, "Maintain"];
export const ROLES = ["Product Director", "Product Lead", "Market Analyst", "Senior Engineer", "Engineer", "Code Reviewer", "Security Reviewer", "Architecture Reviewer", "CI"];
export const GATE_KINDS = ["approval", "product-lead", "none"];
export const EVIDENCE_TYPES = ["command", "file", "route"];
export const LOOP_IDS = ["review", "question"];
export const CHANNEL_IDS = ["telegram", "console", "terminal"];
// Where the artefact paths must come from: the kickoff docs and the Product Lead's working method.
export const PATH_SOURCES = ["docs/product-kickoff.md", "claude/skills/product-lead/SKILL.md"];

const ID = /^[a-z][a-z0-9-]*$/;
// Single-line fields become headings, diagram labels and table cells: no markup characters.
const LINE_BAD = /[\r\n<>[\]`|]/;
// A command shown with a Copy button: `studio <subcommand>` and plain arguments (placeholders in capitals).
const COMMAND = /^studio ([a-z][a-z0-9-]*)((?: [A-Za-z0-9_.:=/~-]+)*)$/;
// An artefact path: plain path characters and the <name> placeholder; on the machine it starts with ~/.
const PATH = /^~?(?:[A-Za-z0-9_./-]|<name>)+$/;

const isText = (v) => typeof v === "string" && v.trim() !== "";
const list = (v) => (Array.isArray(v) ? v : []);

export function loadModel(root) {
  return JSON.parse(readFileSync(join(root, MODEL_PATH), "utf8"));
}

// parseCommand: { sub, args } for a well-formed `studio ...` command, otherwise null.
export function parseCommand(cmd) {
  if (typeof cmd !== "string" || cmd.includes("..")) return null;
  const m = COMMAND.exec(cmd);
  return m ? { sub: m[1], args: m[2].split(" ").filter(Boolean) } : null;
}

// tierOf: the tier a set of `studio ask --action` values is asked in (lib/director.js resolveTier).
export const tierOf = (actions) => (list(actions).some((a) => DASHBOARD_ACTIONS.includes(a)) ? "dashboard" : "chat");

// safeArtefactPath: a product-monorepo path (relative, never leaving the repository) or a ~/ path on the machine.
export function safeArtefactPath(path, on) {
  if (!isText(path) || !PATH.test(path) || path.includes("..")) return false;
  if (on === "machine") return path.startsWith("~/");
  return on === "repo" && !path.startsWith("/") && !path.startsWith("~") && safeRepoPath(path);
}

function line(errors, where, field, value) {
  if (isText(value) && LINE_BAD.test(value)) errors.push(`${where}: ${field} must be one line without < > [ ] | or backticks`);
}

function texts(errors, where, field, value, { min = 1, max = Infinity } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max || !value.every(isText)) {
    errors.push(`${where}: ${field} must be a list of ${max === Infinity ? `at least ${min}` : `${min} to ${max}`} sentences`);
  }
}

function roles(errors, where, value) {
  if (!Array.isArray(value) || value.length === 0 || !value.every((r) => ROLES.includes(r)) || new Set(value).size !== value.length) {
    errors.push(`${where}: who must list roles from: ${ROLES.join(", ")}`);
  }
}

function evidence(errors, where, value) {
  if (value === undefined) return;
  if (!Array.isArray(value)) return errors.push(`${where}: evidence must be a list`);
  for (const e of value) {
    if (!e || !EVIDENCE_TYPES.includes(e.type) || !isText(e.value)) errors.push(`${where}: evidence entries need a type (${EVIDENCE_TYPES.join(", ")}) and a value`);
    else if (e.type === "command" && !parseCommand(e.value)) errors.push(`${where}: evidence command "${e.value}" must be studio <subcommand> with plain arguments`);
    else line(errors, where, "evidence value", e.value);
  }
}

// status: live has evidence and nothing missing; partly has both; planned has no evidence, only what is missing.
function status(errors, where, it) {
  if (!STATUSES.includes(it.status)) return errors.push(`${where}: status must be one of ${STATUSES.join(", ")}`);
  evidence(errors, where, it.evidence);
  if (it.wouldBe !== undefined) texts(errors, where, "wouldBe", it.wouldBe);
  const has = list(it.evidence).length > 0;
  const missing = list(it.wouldBe).length > 0;
  if (it.status === "live" && !has) errors.push(`${where}: a live item needs evidence in the repo`);
  if (it.status === "live" && missing) errors.push(`${where}: a live item has no wouldBe; it is partly built`);
  if (it.status === "partly" && !(has && missing)) errors.push(`${where}: a partly built item needs evidence (what exists) and wouldBe (what is missing)`);
  if (it.status === "planned" && has) errors.push(`${where}: a planned item cannot claim evidence`);
  if (it.status === "planned" && !missing) errors.push(`${where}: a planned item needs wouldBe (what it would be)`);
}

function commands(errors, where, value, required) {
  if (value === undefined && !required) return;
  if (!Array.isArray(value) || (required && value.length === 0)) return errors.push(`${where}: commands must be a list of studio commands`);
  for (const c of value) {
    if (!parseCommand(c)) errors.push(`${where}: command "${c}" must be studio <subcommand> with plain arguments (placeholders in capitals)`);
  }
}

function artefacts(errors, where, field, value, required) {
  if (!Array.isArray(value) || (required && value.length === 0)) return errors.push(`${where}: ${field} must be a list${required ? " with at least one entry" : ""}`);
  for (const a of value) {
    if (!a || !isText(a.name)) {
      errors.push(`${where}: every ${field} entry needs a name`);
      continue;
    }
    line(errors, where, `${field} name`, a.name);
    if (a.path === undefined && a.on === undefined) continue;
    if (!safeArtefactPath(a.path, a.on)) errors.push(`${where}: ${field} path "${a.path}" must be a product-monorepo path (on: repo) or a ~/ path (on: machine)`);
  }
}

// factory: a stage's own steps through the Software Factory (the build machinery), shown with its name in the title.
function factory(errors, where, f) {
  if (f === undefined) return;
  if (!f || typeof f !== "object" || Array.isArray(f) || !isText(f.name) || !isText(f.summary)) return errors.push(`${where}: factory needs a name and a summary`);
  for (const k of Object.keys(f)) if (!["name", "summary", "steps"].includes(k)) errors.push(`${where}: factory has an unknown field ${k}`);
  line(errors, where, "factory name", f.name);
  line(errors, where, "factory summary", f.summary);
  if (!Array.isArray(f.steps) || f.steps.length < 2 || f.steps.length > 10) return errors.push(`${where}: factory needs 2 to 10 steps`);
  f.steps.forEach((st, i) => {
    const at = `${where} factory step ${i + 1}`;
    if (!st || typeof st !== "object" || !isText(st.text)) return errors.push(`${at}: needs a text`);
    for (const k of Object.keys(st)) if (!["text", "who", "status"].includes(k)) errors.push(`${at}: unknown field ${k}`);
    line(errors, at, "text", st.text);
    roles(errors, at, st.who);
    if (st.status !== undefined && !FACTORY_STEP_STATUSES.includes(st.status)) errors.push(`${at}: status must be one of ${FACTORY_STEP_STATUSES.join(", ")}`);
  });
}

// A factory step is live (it works today) unless it says planned: no working mechanism yet.
export const FACTORY_STEP_STATUSES = ["live", "planned"];
export const factoryStepStatus = (st) => (st?.status === "planned" ? "planned" : "live");

// stageTitle: the stage's title as shown, "Build (Software Factory)" for a stage the factory runs.
export const stageTitle = (s) => (s?.factory && isText(s.factory.name) ? `${s.title} (${s.factory.name})` : s?.title);

function gate(errors, where, g) {
  if (!g || !GATE_KINDS.includes(g.kind) || !isText(g.text)) return errors.push(`${where}: gate needs a kind (${GATE_KINDS.join(", ")}) and a text`);
  if (g.kind !== "approval") {
    for (const f of ["actions", "tier", "telegram", "where"]) if (g[f] !== undefined) errors.push(`${where}: gate ${f} is only for a Director approval`);
    return;
  }
  if (!Array.isArray(g.actions) || g.actions.length === 0 || !g.actions.every((a) => ACTIONS.includes(a)) || new Set(g.actions).size !== g.actions.length) {
    return errors.push(`${where}: gate actions must list studio ask actions from: ${ACTIONS.join(", ")}`);
  }
  if (g.tier !== tierOf(g.actions)) errors.push(`${where}: gate tier must be ${tierOf(g.actions)} for --action ${g.actions.join(" or ")}`);
  if (g.telegram !== (tierOf(g.actions) === "chat")) errors.push(`${where}: gate telegram must be ${tierOf(g.actions) === "chat"}: a Telegram answer counts only for chat-tier questions`);
  texts(errors, where, "gate where", g.where);
}

// validateModel: schema errors as plain sentences (empty when valid).
export function validateModel(model) {
  const errors = [];
  if (!model || typeof model !== "object" || Array.isArray(model)) return ["model must be a JSON object"];
  for (const f of ["title", "intro"]) if (!isText(model[f])) errors.push(`model needs a ${f}`);
  line(errors, "model", "title", model.title);

  const r = model.roles;
  if (!r || typeof r !== "object" || Array.isArray(r)) errors.push("model needs roles");
  else {
    for (const role of ROLES) if (!isText(r[role])) errors.push(`roles: ${role} needs a description`);
    for (const k of Object.keys(r)) if (!ROLES.includes(k)) errors.push(`roles: unknown role ${k}`);
  }

  const stages = list(model.stages);
  const ids = stages.map((s) => s?.id);
  if (ids.length !== STAGE_IDS.length || ids.some((id, i) => id !== STAGE_IDS[i])) errors.push(`the stages must be ${STAGE_IDS.join(", ")}, once each, in that order`);
  stages.forEach((s, i) => {
    const where = `stage ${s?.id ?? i + 1}`;
    if (!s || typeof s !== "object") return errors.push(`${where}: must be an object`);
    if (STAGE_TITLES[i] !== undefined && s.title !== STAGE_TITLES[i]) errors.push(`${where}: title must be ${STAGE_TITLES[i]} (the STATUS.md stage names)`);
    for (const f of ["short", "summary"]) if (!isText(s[f])) errors.push(`${where}: needs a ${f}`);
    line(errors, where, "title", s.title);
    line(errors, where, "short", s.short);
    if (isText(s.short) && s.short.length > 22) errors.push(`${where}: short is longer than 22 characters`);
    roles(errors, where, s.who);
    texts(errors, where, "whatYouDo", s.whatYouDo, { max: 3 });
    artefacts(errors, where, "inputs", s.inputs, false);
    artefacts(errors, where, "outputs", s.outputs, true);
    gate(errors, where, s.gate);
    factory(errors, where, s.factory);
    if (s.status === "live" && list(s.factory?.steps).some((st) => factoryStepStatus(st) !== "live")) errors.push(`${where}: a stage with a planned factory step is not live (make it partly)`);
    commands(errors, where, s.commands, true);
    status(errors, where, s);
  });

  const loops = list(model.loops);
  const loopIds = loops.map((l) => l?.id);
  if (loopIds.length !== LOOP_IDS.length || loopIds.some((id, i) => id !== LOOP_IDS[i])) errors.push(`the loops must be ${LOOP_IDS.join(", ")}, in that order`);
  for (const l of loops) {
    const where = `loop ${l?.id ?? "?"}`;
    if (!l || typeof l !== "object") {
      errors.push(`${where}: must be an object`);
      continue;
    }
    for (const f of ["name", "where", "purpose"]) if (!isText(l[f])) errors.push(`${where}: needs a ${f}`);
    line(errors, where, "name", l.name);
    if (!Array.isArray(l.stages) || l.stages.length === 0 || !l.stages.every((s) => STAGE_IDS.includes(s))) errors.push(`${where}: stages must list stage ids`);
    if (!Array.isArray(l.steps) || l.steps.length === 0) errors.push(`${where}: needs steps`);
    list(l.steps).forEach((st, i) => {
      if (!st || !isText(st.text)) errors.push(`${where} step ${i + 1}: needs a text`);
      roles(errors, `${where} step ${i + 1}`, st?.who);
    });
    status(errors, where, l);
  }

  const ch = model.channels;
  if (!ch || typeof ch !== "object" || !isText(ch.whyNotChat)) errors.push("channels need whyNotChat: why Telegram is not a chat with the Product Lead");
  const chIds = list(ch?.list).map((c) => c?.id);
  if (chIds.length !== CHANNEL_IDS.length || chIds.some((id, i) => id !== CHANNEL_IDS[i])) errors.push(`the channels must be ${CHANNEL_IDS.join(", ")}, in that order`);
  for (const c of list(ch?.list)) {
    for (const f of ["name", "use", "text"]) if (!isText(c?.[f])) errors.push(`channel ${c?.id ?? "?"}: needs a ${f}`);
    line(errors, `channel ${c?.id}`, "name", c?.name);
  }

  const seen = new Set();
  for (const p of list(model.planned)) {
    const where = `planned ${p?.id ?? "?"}`;
    if (!p || !ID.test(p.id ?? "")) {
      errors.push(`${where}: id must be lowercase letters, digits and dashes`);
      continue;
    }
    if (seen.has(p.id)) errors.push(`duplicate planned id: ${p.id}`);
    seen.add(p.id);
    for (const f of ["title", "text"]) if (!isText(p[f])) errors.push(`${where}: needs a ${f}`);
    line(errors, where, "title", p.title);
    if (!Array.isArray(p.stages) || p.stages.length === 0 || !p.stages.every((s) => STAGE_IDS.includes(s))) errors.push(`${where}: stages must list stage ids`);
    commands(errors, where, p.commands, false);
  }
  return errors;
}

// ---------- checks against the code ----------

// productSubcommands: the subcommands lib/product.js main() dispatches.
export function productSubcommands(source) {
  const body = /export async function main\([\s\S]*?switch \(sub\) \{([\s\S]*?)\n\s*default:/.exec(source);
  return body ? [...body[1].matchAll(/case "([a-z][a-z0-9-]*)":/g)].map((m) => m[1]).sort() : [];
}

// commandInventory: what bin/studio and studio product really have.
export function commandInventory(root) {
  const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : "");
  return { commands: studioCommands(read("bin/studio")), product: productSubcommands(read("lib/product.js")), routes: dashboardRoutes(read("dashboard/server.js")) };
}

// commandExists: is this `studio ...` command real? For studio product the subcommand is checked too.
export function commandExists(cmd, inv) {
  const c = parseCommand(cmd);
  if (!c || !inv.commands.includes(c.sub)) return false;
  return c.sub !== "product" || inv.product.includes(c.args[0]);
}

export function evidenceExists(root, inv, e) {
  if (e.type === "command") return commandExists(e.value, inv);
  if (e.type === "route") return inv.routes.includes(e.value);
  const p = filePath(e.value);
  return e.type === "file" && safeRepoPath(p) && existsSync(join(root, p));
}

// documented: the path appears in the kickoff docs or the Product Lead skill, whole, or as its folder plus
// its file name in backticks ("docs/products/<name>/" and "`spec.md`").
export function documented(path, text) {
  const p = path.replace(/\/$/, "");
  if (text.includes(p)) return true;
  const cut = p.lastIndexOf("/");
  return cut > 0 && text.includes(`${p.slice(0, cut)}/`) && text.includes(`\`${p.slice(cut + 1)}\``);
}

// checkModel: every problem as one sentence; an empty list means the model matches the code.
export function checkModel(root, model) {
  const errors = validateModel(model);
  if (errors.length) return errors;
  const inv = commandInventory(root);
  const sources = PATH_SOURCES.map((p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : "")).join("\n");
  const things = [...model.stages.map((s) => [`stage ${s.id}`, s]), ...model.loops.map((l) => [`loop ${l.id}`, l])];
  for (const [where, it] of things) {
    if (it.status !== "planned") {
      for (const c of list(it.commands)) if (!commandExists(c, inv)) errors.push(`${where}: command "${c}" is not a studio command (bin/studio, studio product)`);
    }
    for (const e of list(it.evidence)) if (!evidenceExists(root, inv, e)) errors.push(`${where}: evidence ${e.type} ${e.value} does not exist in the repo`);
  }
  for (const p of model.planned ?? []) {
    for (const c of list(p.commands)) if (commandExists(c, inv)) errors.push(`planned ${p.id}: command "${c}" now exists: describe it in its stage and remove it from planned`);
  }
  for (const s of model.stages) {
    for (const a of [...s.inputs, ...s.outputs]) {
      if (a.path !== undefined && !documented(a.path, sources)) errors.push(`stage ${s.id}: path ${a.path} is not named in ${PATH_SOURCES.join(" or ")}`);
    }
  }
  // The Director approvals: exactly the stages lib/product.js gives an approval, with the same actions.
  const approvals = model.stages.filter((s) => s.gate.kind === "approval");
  for (const s of approvals) {
    const want = APPROVAL_ACTIONS[s.title];
    if (!want) errors.push(`stage ${s.id}: lib/product.js APPROVAL_ACTIONS gives ${s.title} no Director approval`);
    else if (want.join(" ") !== s.gate.actions.join(" ")) errors.push(`stage ${s.id}: gate actions must be ${want.join(", ")} (lib/product.js APPROVAL_ACTIONS)`);
    if (!DIRECTOR_GATES.has(s.title)) errors.push(`stage ${s.id}: lib/product-check.js does not treat ${s.title} as a Director gate`);
  }
  for (const title of Object.keys(APPROVAL_ACTIONS)) {
    if (!approvals.some((s) => s.title === title)) errors.push(`stage ${title}: lib/product.js APPROVAL_ACTIONS needs a Director approval, but the model's gate is not an approval`);
  }
  return errors;
}

// ---------- generated docs ----------

const mid = (id) => `s_${id.replace(/-/g, "_")}`;

export function mermaid(model) {
  const out = ["flowchart LR"];
  for (const s of model.stages) {
    const tag = s.status === "live" ? "" : ` (${STATUS_LABEL[s.status]})`;
    out.push(`  ${mid(s.id)}["${mtext(`${model.stages.indexOf(s) + 1}. ${s.short}${tag}`)}"]`);
  }
  for (let i = 0; i + 1 < model.stages.length; i++) out.push(`  ${mid(model.stages[i].id)} --> ${mid(model.stages[i + 1].id)}`);
  const review = model.loops.find((l) => l.id === "review");
  for (const id of review.stages) out.push(`  ${mid(id)} -->|"${mtext(review.name)}"| ${mid(id)}`);
  out.push(`  director(["${mtext("You, the Product Director")}"])`);
  for (const s of model.stages.filter((x) => x.gate.kind === "approval")) {
    out.push(`  ${mid(s.id)} -.->|"${mtext(s.gate.telegram ? "asks you to approve: Telegram, Console or terminal" : "asks you to approve: Console or terminal")}"| director`);
  }
  out.push("  classDef partly stroke-dasharray: 6 3");
  out.push("  classDef planned stroke-dasharray: 2 3,opacity:0.8");
  for (const st of ["partly", "planned"]) {
    const ids = model.stages.filter((s) => s.status === st).map((s) => mid(s.id));
    if (ids.length) out.push(`  class ${ids.join(",")} ${st}`);
  }
  return out.join("\n");
}

const EVIDENCE_WORD = { command: "Command", file: "File", route: "Console page" };
const evidenceLine = (e) => `- ${EVIDENCE_WORD[e.type]} \`${e.value.replace(/`/g, "")}\``;
const code = (s) => `\`${String(s).replace(/`/g, "")}\``;

// gateLines: what ends a stage, and for an approval where the answer counts.
export function gateFacts(g) {
  if (g.kind !== "approval") return [];
  return [
    `Asked with ${g.actions.map((a) => `--action ${a}`).join(" or ")}.`,
    g.tier === "chat"
      ? "Routine question (chat tier): a Telegram answer counts. If the wording looks high-stakes, the studio raises it, and then only the Console or the terminal counts."
      : "High-stakes question (dashboard tier): only an answer you give in the Console (with its extra Confirm) or at the terminal counts. A Telegram answer never counts.",
  ];
}

export function renderDocs(model) {
  const roleName = (r) => (r === "Product Director" ? "you" : r);
  const lines = [
    `# ${md(model.title)}`,
    "",
    `<!-- Generated from ${MODEL_PATH} by \`npm run lifecycle:docs\`. Do not edit by hand. -->`,
    "",
    md(model.intro),
    "",
    "The same model drives the Product lifecycle page of Studio Console (`studio console`, then Product lifecycle); the Products page shows where each of your products is. Tests fail when a command or file named here stops existing, or when the approvals here differ from the code.",
    "",
    "Status: **Live** works today. **Partly built** works, with the missing pieces named. **Planned** is agreed but not built.",
    "",
    "## The flow",
    "",
    "```mermaid",
    mermaid(model),
    "```",
    "",
    "## Who takes part",
    "",
    "| Role | What they do |",
    "| --- | --- |",
    ...ROLES.map((r) => `| ${md(r)} | ${md(model.roles[r])} |`),
    "",
    "## The stages",
    "",
  ];
  model.stages.forEach((s, i) => {
    lines.push(`### ${i + 1}. ${md(stageTitle(s))}`, "", `${md(s.summary)} **${STATUS_LABEL[s.status]}.**`, "");
    lines.push(`Who: ${s.who.map((r) => md(roleName(r))).join(", ")}.`, "");
    if (s.factory) {
      lines.push(`The ${md(s.factory.name)}: ${md(s.factory.summary)}`, "");
      s.factory.steps.forEach((st, n) => lines.push(`${n + 1}. ${md(st.text)}${factoryStepStatus(st) === "planned" ? " **Planned.**" : ""} _(${st.who.map((r) => md(roleName(r))).join(", ")})_`));
      lines.push("");
    }
    lines.push("What you do:", "", ...s.whatYouDo.map((w) => `- ${md(w)}`), "");
    const art = (a) => `- ${md(a.name)}${a.path ? `: ${code(a.path)}${a.on === "machine" ? " (on the Studio machine)" : ""}` : ""}`;
    if (s.inputs.length) lines.push("Goes in:", "", ...s.inputs.map(art), "");
    lines.push("Comes out:", "", ...s.outputs.map(art), "");
    lines.push(`What ends it: ${md(s.gate.text)}`, "");
    const facts = gateFacts(s.gate);
    if (facts.length) lines.push(...facts.map((f) => `- ${md(f)}`), ...s.gate.where.map((w) => `- ${md(w)}`), "");
    lines.push("Commands:", "", ...s.commands.map((c) => `- ${code(c)}`), "");
    if (list(s.evidence).length) lines.push("In the studio now:", "", ...s.evidence.map(evidenceLine), "");
    if (list(s.wouldBe).length) lines.push("Not built yet:", "", ...s.wouldBe.map((w) => `- ${md(w)}`), "");
    const planned = list(model.planned).filter((p) => p.stages.includes(s.id));
    if (planned.length) lines.push("Planned for this stage:", "", ...planned.map((p) => `- **${md(p.title)}.** ${md(p.text)}`), "");
  });
  lines.push("## The two loops", "");
  for (const l of model.loops) {
    lines.push(`### ${md(l.name)}`, "", `${md(l.where)}. ${md(l.purpose)} **${STATUS_LABEL[l.status]}.**`, "");
    l.steps.forEach((st, i) => lines.push(`${i + 1}. ${md(st.text)} _(${st.who.map((r) => md(roleName(r))).join(", ")})_`));
    lines.push("");
  }
  lines.push("## Where you answer", "", "| Channel | Used for | How it works |", "| --- | --- | --- |");
  for (const c of model.channels.list) lines.push(`| ${md(c.name)} | ${md(c.use)} | ${md(c.text)} |`);
  lines.push("", "### Why Telegram is not a chat with the Product Lead", "", md(model.channels.whyNotChat), "");
  if (list(model.planned).length) {
    lines.push("## Agreed, not built yet", "");
    for (const p of model.planned) {
      const at = p.stages.map((id) => md(stageTitle(model.stages.find((s) => s.id === id)))).join(", ");
      lines.push(`- **${md(p.title)}** (${at}). ${md(p.text)}${list(p.commands).length ? ` Command: ${p.commands.map(code).join(", ")}.` : ""}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

// main: --check prints problems (exit 1); --write-docs regenerates docs/product-lifecycle.md.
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
    if (!errors.length) {
      const committed = existsSync(join(root, DOCS_PATH)) ? readFileSync(join(root, DOCS_PATH), "utf8") : "";
      if (committed !== renderDocs(model)) errors.push(`${DOCS_PATH} is out of date: run npm run lifecycle:docs`);
    }
    for (const e of errors) log(e);
    if (!errors.length) log("lifecycle model is current");
    return errors.length ? 1 : 0;
  }
  log("usage: node lib/lifecycle.js --check | --write-docs");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

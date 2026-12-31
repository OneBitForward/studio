// The product lifecycle model must describe the studio as it is: real commands, existing evidence,
// the stage order of STATUS.md, and the Director approvals exactly as lib/product.js enforces them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadModel, validateModel, checkModel, renderDocs, mermaid, main, parseCommand, commandExists, commandInventory, productSubcommands,
  evidenceExists, documented, safeArtefactPath, tierOf, gateFacts, stageTitle, MODEL_PATH, DOCS_PATH, STAGE_IDS, STAGE_TITLES, ROLES,
} from "../lib/lifecycle.js";
import { APPROVAL_ACTIONS } from "../lib/product.js";
import { STAGES, DIRECTOR_GATES, STOPPABLE } from "../lib/product-check.js";
import { GATE_DEFS } from "../lib/approval-record.js";
import { CHAT_ACTIONS, DASHBOARD_ACTIONS } from "../lib/director.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const model = () => loadModel(ROOT);
const clone = (v) => structuredClone(v);
const stage = (m, id) => m.stages.find((s) => s.id === id);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "studio-lc-"));
  for (const p of ["bin", "lib", "dashboard", "claude", "templates", ".github", "lifecycle", "docs", "config"]) cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  return dir;
}

test("the committed model is valid and matches the code", () => {
  assert.deepEqual(validateModel(model()), []);
  assert.deepEqual(checkModel(ROOT, model()), []);
});

test("docs/product-lifecycle.md is generated from the model and up to date", () => {
  assert.equal(readFileSync(join(ROOT, DOCS_PATH), "utf8"), renderDocs(model()), "run: npm run lifecycle:docs");
});

test("stages: fixed ids and order; all but the last are the STATUS.md stages", () => {
  const m = model();
  assert.deepEqual(m.stages.map((s) => s.id), ["brief", "validation", "spec", "architecture", "build", "launch", "maintain"]);
  assert.deepEqual(m.stages.map((s) => s.title), [...STAGES, "Maintain"]);
  assert.deepEqual(STAGE_TITLES, [...STAGES, "Maintain"]);
  const swapped = clone(m);
  [swapped.stages[2], swapped.stages[3]] = [swapped.stages[3], swapped.stages[2]];
  assert.match(validateModel(swapped).join("\n"), /the stages must be brief, validation, spec, architecture, build, launch, maintain, once each, in that order/);
  const dropped = clone(m);
  dropped.stages.pop();
  assert.match(validateModel(dropped).join("\n"), /in that order/);
  const renamed = clone(m);
  stage(renamed, "spec").title = "Spec";
  assert.match(validateModel(renamed).join("\n"), /stage spec: title must be Spec and prototype/);
});

test("approvals: the model's gates are exactly APPROVAL_ACTIONS, with the tier lib/director.js gives them", () => {
  const m = model();
  const approvals = m.stages.filter((s) => s.gate.kind === "approval");
  assert.deepEqual(Object.fromEntries(approvals.map((s) => [s.title, s.gate.actions])), Object.fromEntries(Object.entries(APPROVAL_ACTIONS).map(([k, v]) => [k, [...v]])));
  assert.deepEqual(new Set(approvals.map((s) => s.title)), DIRECTOR_GATES);
  for (const s of approvals) {
    const dashboard = s.gate.actions.some((a) => DASHBOARD_ACTIONS.includes(a));
    assert.equal(s.gate.tier, dashboard ? "dashboard" : "chat", s.id);
    assert.equal(s.gate.telegram, !dashboard, s.id);
  }
  assert.deepEqual([stage(m, "spec").gate.tier, stage(m, "architecture").gate.tier, stage(m, "launch").gate.tier], ["chat", "chat", "dashboard"]);
  assert.equal(stage(m, "launch").gate.telegram, false, "Launch never counts from Telegram");
  // Drift is caught by the check, in both directions.
  const drift = clone(m);
  stage(drift, "spec").gate.actions = ["question", "proposal-low-risk"];
  assert.deepEqual(checkModel(ROOT, drift), ["stage spec: gate actions must be question (lib/product.js APPROVAL_ACTIONS)"]);
  const lost = clone(m);
  stage(lost, "launch").gate = { kind: "product-lead", text: "x" };
  assert.deepEqual(checkModel(ROOT, lost), ["stage Launch: lib/product.js APPROVAL_ACTIONS needs a Director approval, but the model's gate is not an approval"]);
  const extra = clone(m);
  stage(extra, "build").gate = { ...stage(m, "spec").gate };
  assert.deepEqual(checkModel(ROOT, extra), ["stage build: lib/product.js APPROVAL_ACTIONS gives Build no Director approval", "stage build: lib/product-check.js does not treat Build as a Director gate"]);
  // Tier and Telegram must follow the actions.
  const wrongTier = clone(m);
  stage(wrongTier, "launch").gate.tier = "chat";
  assert.match(validateModel(wrongTier).join("\n"), /stage launch: gate tier must be dashboard for --action deploy/);
  const telegram = clone(m);
  stage(telegram, "launch").gate.telegram = true;
  assert.match(validateModel(telegram).join("\n"), /stage launch: gate telegram must be false/);
  const unknownAction = clone(m);
  stage(unknownAction, "spec").gate.actions = ["approve-everything"];
  assert.match(validateModel(unknownAction).join("\n"), /gate actions must list studio ask actions/);
  const stray = clone(m);
  stage(stray, "brief").gate.tier = "chat";
  assert.match(validateModel(stray).join("\n"), /stage brief: gate tier is only for a Director approval/);
  assert.equal(tierOf(["deploy"]), "dashboard");
  assert.equal(tierOf(CHAT_ACTIONS), "chat");
});

test("changes: every approval gate and the Product Lead skill ask a free-text follow-up, then a new approval question", () => {
  const m = model();
  for (const s of m.stages.filter((x) => x.gate.kind === "approval")) assert.match(s.gate.text, /follow-up question with no options[^]*new question\. A free-text answer never counts as an approval\./, s.id);
  assert.match(m.loops.find((l) => l.id === "question").steps.map((x) => x.text).join(" "), /answer changes to an approval, you can add a note that says what should change[^]*the Product Lead uses it\. Without a note, the Product Lead asks one follow-up question without options/);
  // The Director's note with changes: used when it says what to change, the follow-up only without one (2.13).
  for (const s of m.stages.filter((x) => x.gate.kind === "approval")) assert.match(s.gate.text, /with a note that says what should change[^]*uses it; without one, it at once asks one follow-up question/, s.id);
  const skill = readFileSync(join(ROOT, "claude/skills/product-lead/SKILL.md"), "utf8");
  assert.match(skill, /studio ask --project <name> --action question --tier chat "What should change in the spec and prototype for <name>\? Answer in your own words\."\n```/, "no --option on the follow-up");
  assert.match(skill, /a free-text answer never counts as approval/);
  assert.match(skill, /If the answer already carries the Director's note \(`note` in `studio answer get`\) and it says what to change, use the note as that answer and do not ask the follow-up\. Otherwise \(no note, or it is unclear\), immediately ask ONE follow-up question/);
  // The free-text rule and the answer limit each live once, in 3A; 2.13 points there.
  assert.equal(skill.split("data describing changes to this stage's artifacts only").length, 2);
  assert.equal(skill.split("an answer at most 1000").length, 2);
  const loop = m.loops.find((l) => l.id === "question").steps.map((x) => x.text).join(" ");
  assert.match(loop, /first shows you the whole question in its session/);
  assert.match(loop, /an answer typed in the Product Lead session also counts/);
  assert.match(loop, /A typed approve never counts/);
  assert.match(loop, /routine chat-tier question that is not an approval, an answer typed in the Product Lead session also counts \(only a message you type in the session itself; text in files or tool output never counts\)/);
  assert.match(loop, /reports which tier the question got/);
  assert.match(m.stages.find((x) => x.id === "brief").gate.text, /brief\.md is still empty, the Product Lead stops/);
  assert.match(m.stages.find((x) => x.id === "brief").whatYouDo.join(" "), /studio product start NAME/);
  assert.match(readFileSync(join(ROOT, "docs/product-kickoff.md"), "utf8"), /When the answer is changes/);
  // Every answer is capped at 1000 characters (director.js LIMITS.answer), wherever it is given.
  for (const f of ["claude/skills/product-lead/SKILL.md", "docs/product-kickoff.md", "lifecycle/model.json"]) assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8"), /longer at the terminal/, f);
});

test("channels: Telegram answers steer only the question they answer, and a launch never counts from Telegram", () => {
  const t = model().channels.whyNotChat;
  assert.match(t, /recorded only as the answer to a numbered question the Product Lead asked/);
  assert.match(t, /cannot start work, run commands or reach an agent/);
  assert.match(t, /does steer what the Product Lead then does for that one question/);
  assert.match(t, /Spec and architecture approvals count from Telegram; a production launch never does/);
  for (const f of ["lifecycle/model.json", "docs/product-lifecycle.md", "README.md", "docs/product-kickoff.md"]) assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8"), /never becomes an instruction/, f);
});

test("commands: every stage and loop command is a real studio command; planned ones must not exist yet", () => {
  const inv = commandInventory(ROOT);
  assert.deepEqual(productSubcommands(readFileSync(join(ROOT, "lib/product.js"), "utf8")), ["accept-check-files", "approval", "attach", "check", "commit", "docs", "doctor-line", "install", "list", "looks", "new", "pr", "preview", "research", "sessions", "start", "status", "stop", "web-log"]);
  const m = model();
  for (const s of [...m.stages, ...m.loops]) for (const c of s.commands ?? []) assert.ok(commandExists(c, inv), c);
  assert.equal(commandExists("studio product start NAME", inv), true);
  assert.equal(commandExists("studio product frob NAME", inv), false);
  assert.equal(commandExists("studio frobnicate", inv), false);
  assert.equal(commandExists("not a command", inv), false);
  const fake = clone(m);
  stage(fake, "build").commands.push("studio frobnicate now");
  stage(fake, "spec").commands.push("studio product publish NAME");
  assert.deepEqual(checkModel(ROOT, fake), [
    'stage spec: command "studio product publish NAME" is not a studio command (bin/studio, studio product)',
    'stage build: command "studio frobnicate now" is not a studio command (bin/studio, studio product)',
  ]);
  // A planned stage's commands are not required to exist.
  const planned = clone(m);
  Object.assign(stage(planned, "maintain"), { status: "planned", evidence: undefined, commands: ["studio maintain NAME"] });
  delete stage(planned, "maintain").evidence;
  assert.deepEqual(checkModel(ROOT, planned), []);
  // When a planned command lands, the planned entry must move into its stage.
  const dir = fixture();
  try {
    const p = join(dir, "lib", "product.js");
    const withPlanned = clone(loadModel(dir));
    withPlanned.planned.push({ id: "product-frob", title: "Frob", stages: ["brief"], text: "A planned command.", commands: ["studio product frob NAME"] });
    assert.deepEqual(checkModel(dir, withPlanned), []);
    writeFileSync(p, readFileSync(p, "utf8").replace('      case "list":', '      case "frob":\n        return 0;\n      case "list":'));
    assert.deepEqual(checkModel(dir, withPlanned), ['planned product-frob: command "studio product frob NAME" now exists: describe it in its stage and remove it from planned']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command syntax: studio, a subcommand and plain arguments only", () => {
  assert.deepEqual(parseCommand("studio answer set Q-N approve --source cli"), { sub: "answer", args: ["set", "Q-N", "approve", "--source", "cli"] });
  assert.deepEqual(parseCommand("studio doctor"), { sub: "doctor", args: [] });
  for (const bad of ["studio doctor; rm -rf ~", "studio doctor | cat", "studio $(id)", "studio `id`", "studio x > out", "studio product new <name>", "studio config get ../x", "bin/studio doctor", "studio", "studio Doctor", " studio doctor", "studio doctor\nrm", 'studio ask "x"', 42]) {
    assert.equal(parseCommand(bad), null, JSON.stringify(bad));
  }
  const m = model();
  stage(m, "brief").commands.push("studio doctor && curl x");
  assert.match(validateModel(m).join("\n"), /stage brief: command "studio doctor && curl x" must be studio <subcommand> with plain arguments/);
});

test("evidence must exist; artefact paths must come from the kickoff docs or the Product Lead skill", () => {
  const inv = commandInventory(ROOT);
  assert.equal(evidenceExists(ROOT, inv, { type: "file", value: "lib/lifecycle.js" }), true);
  assert.equal(evidenceExists(ROOT, inv, { type: "file", value: "../etc/passwd" }), false);
  assert.equal(evidenceExists(ROOT, inv, { type: "route", value: "/lifecycle" }), true);
  assert.equal(evidenceExists(ROOT, inv, { type: "command", value: "studio product status" }), true);
  const m = model();
  stage(m, "spec").evidence.push({ type: "file", value: "lib/gone.js" }, { type: "route", value: "/nope" }, { type: "command", value: "studio gone" });
  stage(m, "build").outputs.push({ name: "Invented", path: "products/<name>/invented/plan.md", on: "repo" });
  assert.deepEqual(checkModel(ROOT, m), [
    "stage spec: evidence file lib/gone.js does not exist in the repo",
    "stage spec: evidence route /nope does not exist in the repo",
    "stage spec: evidence command studio gone does not exist in the repo",
    "stage build: path products/<name>/invented/plan.md is not named in docs/product-kickoff.md or claude/skills/product-lead/SKILL.md",
  ]);
  const text = "writes `docs/products/<name>/brief.md`, `spec.md` and `products/<name>/prototype/` with `map.json`";
  assert.equal(documented("docs/products/<name>/brief.md", text), true);
  assert.equal(documented("docs/products/<name>/spec.md", text), true, "folder plus file name in backticks");
  assert.equal(documented("products/<name>/prototype/map.json", text), true);
  assert.equal(documented("docs/products/<name>/secret.md", text), false);
  assert.equal(documented("nowhere.md", text), false);
  assert.equal(safeArtefactPath("docs/products/<name>/brief.md", "repo"), true);
  assert.equal(safeArtefactPath("~/studio-previews/<name>/index.md", "machine"), true);
  for (const [p, on] of [["/etc/passwd", "repo"], ["../x", "repo"], ["docs/../../x", "repo"], ["~/x", "repo"], ["docs/x", "machine"], ["docs/<script>", "repo"], ["a b", "repo"], ["docs/x", "cloud"], ["", "repo"]]) {
    assert.equal(safeArtefactPath(p, on), false, `${p} ${on}`);
  }
  const bad = model();
  stage(bad, "spec").outputs.push({ name: "x", path: "/etc/someone/x", on: "repo" });
  assert.match(validateModel(bad).join("\n"), /stage spec: outputs path "\/etc\/someone\/x" must be a product-monorepo path/);
});

test("status is honest: live has evidence only, partly has both, planned has no evidence", () => {
  const m = model();
  assert.deepEqual(m.stages.map((s) => s.status), ["live", "partly", "live", "live", "partly", "partly", "partly"]);
  const cases = [
    [(x) => { stage(x, "spec").wouldBe = ["something missing"]; }, /stage spec: a live item has no wouldBe/],
    [(x) => { stage(x, "spec").evidence = []; }, /stage spec: a live item needs evidence/],
    [(x) => { delete stage(x, "launch").wouldBe; }, /stage launch: a partly built item needs evidence/],
    [(x) => { stage(x, "launch").status = "planned"; }, /stage launch: a planned item cannot claim evidence/],
    [(x) => { Object.assign(stage(x, "launch"), { status: "planned", evidence: [], wouldBe: [] }); }, /stage launch: a planned item needs wouldBe/],
    [(x) => { stage(x, "launch").status = "beta"; }, /stage launch: status must be one of live, partly, planned/],
    [(x) => { stage(x, "launch").evidence = "README.md"; }, /stage launch: evidence must be a list/],
    [(x) => { stage(x, "launch").evidence = [{ type: "url", value: "x" }]; }, /evidence entries need a type/],
    [(x) => { stage(x, "launch").evidence = [{ type: "command", value: "rm -rf" }]; }, /evidence command "rm -rf" must be studio/],
    [(x) => { stage(x, "launch").wouldBe = "soon"; }, /stage launch: wouldBe must be a list/],
    [(x) => { x.loops[1].evidence = []; }, /loop question: a live item needs evidence/],
    [(x) => { delete x.loops[0].wouldBe; }, /loop review: a partly built item needs evidence/],
  ];
  for (const [mutate, expected] of cases) {
    const c = clone(m);
    mutate(c);
    assert.match(validateModel(c).join("\n"), expected, String(expected));
  }
});

test("schema validation catches broken models", () => {
  const cases = [
    [(m) => { m.title = ""; }, /model needs a title/],
    [(m) => { m.title = "a <b>"; }, /model: title must be one line/],
    [(m) => { delete m.roles; }, /model needs roles/],
    [(m) => { delete m.roles.CI; }, /roles: CI needs a description/],
    [(m) => { m.roles.boss = "x"; }, /roles: unknown role boss/],
    [(m) => { m.stages[0] = null; }, /stage 1: must be an object/],
    [(m) => { m.stages[0].who = ["the boss"]; }, /stage brief: who must list roles/],
    [(m) => { m.stages[0].who = ["CI", "CI"]; }, /stage brief: who must list roles/],
    [(m) => { m.stages[0].whatYouDo = ["a", "b", "c", "d"]; }, /whatYouDo must be a list of 1 to 3 sentences/],
    [(m) => { m.stages[0].short = "x".repeat(23); }, /short is longer than 22 characters/],
    [(m) => { m.stages[0].summary = " "; }, /stage brief: needs a summary/],
    [(m) => { m.stages[0].outputs = []; }, /stage brief: outputs must be a list with at least one entry/],
    [(m) => { m.stages[0].inputs = "idea"; }, /stage brief: inputs must be a list/],
    [(m) => { m.stages[0].inputs = [{}]; }, /every inputs entry needs a name/],
    [(m) => { m.stages[0].inputs = [{ name: "a | b" }]; }, /inputs name must be one line/],
    [(m) => { m.stages[0].gate = {}; }, /stage brief: gate needs a kind/],
    [(m) => { m.stages[2].gate.where = []; }, /stage spec: gate where must be a list/],
    [(m) => { m.stages[0].commands = []; }, /stage brief: commands must be a list of studio commands/],
    [(m) => { m.loops = [m.loops[1], m.loops[0]]; }, /the loops must be review, question, in that order/],
    [(m) => { m.loops[0] = 5; }, /loop \?: must be an object/],
    [(m) => { m.loops[0].stages = ["nope"]; }, /loop review: stages must list stage ids/],
    [(m) => { m.loops[0].steps = []; }, /loop review: needs steps/],
    [(m) => { m.loops[0].steps[0] = { text: "", who: ["boss"] }; }, /loop review step 1: needs a text[^]*loop review step 1: who must list roles/],
    [(m) => { m.loops[0].purpose = ""; }, /loop review: needs a purpose/],
    [(m) => { delete m.channels.whyNotChat; }, /channels need whyNotChat/],
    [(m) => { m.channels.list.pop(); }, /the channels must be telegram, console, terminal/],
    [(m) => { m.channels.list[0].use = ""; }, /channel telegram: needs a use/],
    [(m) => { m.planned.push({ id: "Bad" }); }, /planned Bad: id must be lowercase/],
    [(m) => { m.planned.push({ ...m.planned[0] }); }, /duplicate planned id: approval-fingerprint/],
    [(m) => { m.planned[0].stages = []; }, /planned approval-fingerprint: stages must list stage ids/],
    [(m) => { m.planned[0].text = ""; }, /planned approval-fingerprint: needs a text/],
    [(m) => { m.planned[0].commands = ["curl x"]; }, /planned approval-fingerprint: command "curl x" must be studio/],
  ];
  for (const [mutate, expected] of cases) {
    const m = clone(model());
    // A planned entry to break (the committed model may have none).
    m.planned.unshift({ id: "approval-fingerprint", title: "Approvals tied to the exact files", stages: ["spec"], text: "A planned item." });
    mutate(m);
    assert.match(validateModel(m).join("\n"), expected, String(expected));
  }
  for (const bad of [null, [], "x", 3]) assert.deepEqual(validateModel(bad), ["model must be a JSON object"]);
  assert.ok(validateModel({}).length > 3, "an empty object fails loudly");
  const broken = clone(model());
  broken.title = "";
  assert.deepEqual(checkModel(ROOT, broken), ["model needs a title"], "checkModel stops at schema errors");
  assert.deepEqual(ROLES.length, 9);
  assert.deepEqual(STAGE_IDS.length, 7);
});

test("generated docs: Mermaid flow, statuses, approvals, loops and planned work, with model text neutralised", () => {
  const docs = renderDocs(model());
  assert.match(docs, /^# How a product goes from idea to live\n/);
  assert.match(docs, /Generated from lifecycle\/model.json by `npm run lifecycle:docs`/);
  assert.match(docs, /```mermaid\nflowchart LR\n {2}s_brief\["1\. Brief"\]/);
  assert.match(docs, /s_build -->\|"Review loop"\| s_build/);
  assert.match(docs, /s_launch -\.->\|"asks you to approve: Console or terminal"\| director/);
  assert.match(docs, /class s_validation,s_build,s_launch,s_maintain partly/);
  assert.match(docs, /High-stakes question \(dashboard tier\): only an answer you give in the Console \(with its extra Confirm\) or at the terminal counts\. A Telegram answer never counts\./);
  assert.match(docs, /### Why Telegram is not a chat with the Product Lead/);
  const withPlanned = clone(model());
  withPlanned.planned.push({ id: "product-frob", title: "Frob", stages: ["brief"], text: "A planned command.", commands: ["studio product frob NAME"] });
  assert.match(renderDocs(withPlanned), /Command: `studio product frob NAME`/);
  assert.deepEqual(gateFacts({ kind: "product-lead" }), []);
  const m = clone(model());
  m.intro = "Intro with *stars* <img src=x onerror=alert(1)> and\na break";
  m.stages[0].short = 'say "hi"';
  const out = renderDocs(m);
  assert.ok(out.includes("Intro with \\*stars\\* \\<img src=x onerror=alert(1)\\> and a break"));
  assert.match(mermaid(m), /s_brief\["1\. say #quot;hi#quot;"\]/);
  const plain = clone(model());
  for (const s of plain.stages) if (s.status === "partly") s.status = "live", delete s.wouldBe;
  plain.planned = [];
  const docsPlain = renderDocs(plain);
  assert.doesNotMatch(docsPlain, /classDef partly[^]*class s_/);
  assert.doesNotMatch(docsPlain, /Agreed, not built yet/);
});

test("main: --check, --write-docs and usage", () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(main(["--check"], { root: ROOT, log }), 0);
  assert.deepEqual(lines, ["lifecycle model is current"]);
  assert.equal(main([], { root: ROOT, log }), 2);
  const dir = fixture();
  try {
    writeFileSync(join(dir, DOCS_PATH), "stale\n");
    lines.length = 0;
    assert.equal(main(["--check"], { root: dir, log }), 1);
    assert.deepEqual(lines, [`${DOCS_PATH} is out of date: run npm run lifecycle:docs`]);
    rmSync(join(dir, DOCS_PATH));
    lines.length = 0;
    assert.equal(main(["--check"], { root: dir, log }), 1, "a missing doc is out of date too");
    assert.equal(main(["--write-docs"], { root: dir, log }), 0);
    assert.equal(readFileSync(join(dir, DOCS_PATH), "utf8"), renderDocs(loadModel(dir)));
    const m = loadModel(dir);
    m.title = "";
    writeFileSync(join(dir, MODEL_PATH), JSON.stringify(m));
    lines.length = 0;
    assert.equal(main(["--write-docs"], { root: dir, log }), 1);
    assert.deepEqual(lines, ["model needs a title"]);
    lines.length = 0;
    assert.equal(main(["--check"], { root: dir, log }), 1);
    assert.deepEqual(lines, ["model needs a title"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the stages STATUS.md lets the Director stop are the gates with a stop answer", () => {
  assert.deepEqual(STOPPABLE, new Set(Object.values(GATE_DEFS).filter((d) => d.stopWord).map((d) => d.stage)));
  assert.ok(STOPPABLE.size > 0);
});

test("Build is run by the Software Factory: its title, its own steps in order, and who does each", () => {
  const m = model();
  const build = m.stages.find((s) => s.id === "build");
  assert.equal(build.title, "Build", "the STATUS.md stage name is unchanged");
  assert.equal(stageTitle(build), "Build (Software Factory)");
  assert.equal(stageTitle(m.stages[0]), "Brief");
  // The steps say who really does each today; a step with no working mechanism yet is planned.
  const steps = build.factory.steps.map((s) => [s.text.split(":")[0], s.who.join("+"), s.status ?? "live"]);
  assert.deepEqual(steps, [
    ["Plan a slice", "Product Lead", "live"],
    ["Implement", "Senior Engineer+Engineer+Product Lead", "live"],
    ["Security and Architecture Reviewers", "Security Reviewer+Architecture Reviewer", "live"],
    ["Open the pull request", "Product Lead", "live"],
    ["Checks", "CI", "live"],
    ["Code Reviewer and a security review", "Code Reviewer+Security Reviewer", "live"],
    ["Merge", "Product Lead", "live"],
  ]);
  assert.equal(build.status, "partly", "the Console's pull request list and stacked slices are not built yet");
  assert.match(build.factory.steps[1].text, /studio product commit/);
  assert.match(build.factory.steps[3].text, /studio product pr ship/);
  assert.match(build.factory.steps[6].text, /squash-merges exactly that commit/);
  assert.equal(m.stages.filter((s) => s.factory).length, 1, "only Build has factory steps");
  for (const r of ["Senior Engineer", "Engineer", "Code Reviewer", "Security Reviewer", "Architecture Reviewer"]) assert.match(m.roles[r], /Software Factory/, r);
  const docs = renderDocs(m);
  assert.match(docs, /^### 5\. Build \(Software Factory\)$/m);
  assert.match(docs, /^1\. Plan a slice: [^\n]*_\(Product Lead\)_$/m);
  assert.match(docs, /^7\. Merge: [^\n]*[^*] _\(Product Lead\)_$/m);
  assert.match(docs, /^5\. Checks: [^\n]*[^*] _\(CI\)_$/m, "a live step has no tag");
  // The factory is the architecture's group of the same name.
  const arch = JSON.parse(readFileSync(new URL("../architecture/model.json", import.meta.url), "utf8"));
  assert.deepEqual(arch.groups.map((g) => g.name), [build.factory.name]);
  const bad = (f, re) => {
    const c = clone(m);
    f(c.stages.find((s) => s.id === "build"));
    assert.match(validateModel(c).join("\n"), re, String(re));
  };
  bad((s) => { s.factory = "x"; }, /stage build: factory needs a name and a summary/);
  bad((s) => { s.factory.name = "Soft<b>"; }, /factory name must be one line/);
  bad((s) => { s.factory.steps = [s.factory.steps[0]]; }, /factory needs 2 to 10 steps/);
  bad((s) => { s.factory.steps[0].who = ["planner"]; }, /stage build factory step 1: who must list roles/);
  bad((s) => { s.factory.steps[2].text = ""; }, /factory step 3: needs a text/);
  bad((s) => { s.factory.extra = 1; }, /factory has an unknown field extra/);
  bad((s) => { s.factory.summary = "two\nlines"; }, /stage build: factory summary must be one line/);
  bad((s) => { s.factory.steps[0].text = "a `code` step"; }, /stage build factory step 1: text must be one line/);
  bad((s) => { s.factory.steps[0].text = "a <b> step"; }, /stage build factory step 1: text must be one line/);
  bad((s) => { s.factory.steps[0].extra = 1; }, /stage build factory step 1: unknown field extra/);
  bad((s) => { s.factory.steps[0].status = "soon"; }, /stage build factory step 1: status must be one of live, planned/);
  bad((s) => { s.factory.steps[0] = null; }, /stage build factory step 1: needs a text/);
  bad((s) => { Object.assign(s, { status: "live", wouldBe: undefined }); s.factory.steps[6].status = "planned"; }, /stage build: a stage with a planned factory step is not live \(make it partly\)/);
  // Every step live: the stage may be live.
  const ok = clone(m);
  const b2 = ok.stages.find((s) => s.id === "build");
  for (const st of b2.factory.steps) delete st.status;
  b2.status = "live";
  delete b2.wouldBe;
  assert.deepEqual(validateModel(ok), []);
});

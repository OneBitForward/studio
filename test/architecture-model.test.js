// The architecture model must describe the harness as it is. These tests fail CI when a
// command, lib module, workflow, config key, dashboard route or agent appears or disappears
// without architecture/model.json changing in the same pull request.
import { asInReview } from "./architecture-in-review.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadModel, validateModel, checkModel, inventory, renderDocs, mermaid, main,
  studioCommands, dashboardRoutes, schemaKeys, safeRepoPath, exists, DOCS_PATH, MODEL_PATH,
  enforcementText, tryCommand, filePath, TRY_OTHER,
} from "../lib/architecture.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const clone = (v) => structuredClone(v);
const model = () => loadModel(ROOT);

// fixture: a throwaway copy of the repository files the inventory reads.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "studio-arch-"));
  for (const p of ["bin", "lib", "config", "dashboard", "claude", "channel", "templates", ".github", "architecture", "lifecycle", "docs", "models", "review", "benchmarks", "scripts", "selftest",
    "README.md", "AGENTS.md", "Brewfile", "machine.local.env.example", "package.json", "package-lock.json", ".npmrc"]) {
    cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  }
  return dir;
}
const saveModel = (dir, m) => writeFileSync(join(dir, MODEL_PATH), JSON.stringify(m, null, 2));

test("the committed model is valid and matches the repository", () => {
  assert.deepEqual(validateModel(model()), []);
  assert.deepEqual(checkModel(ROOT, model()), []);
});

test("docs/architecture.md is generated from the model and up to date", () => {
  const committed = readFileSync(join(ROOT, DOCS_PATH), "utf8");
  assert.equal(committed, renderDocs(model()), "run: npm run architecture:docs");
});

test("inventory finds every kind of harness piece", () => {
  const inv = inventory(ROOT);
  for (const c of ["bootstrap", "update", "doctor", "config", "review", "secrets", "dashboard", "version", "help", "_apply"]) assert.ok(inv.commands.includes(c), c);
  assert.ok(inv.modules.includes("lib/architecture.js"));
  assert.ok(inv.modules.includes("lib/doctor.sh"));
  assert.ok(inv.workflows.includes(".github/workflows/tests.yml"));
  assert.ok(inv.workflows.includes("templates/product-repo/.github/workflows/studio-quality.yml"));
  assert.ok(inv.config.includes("STUDIO_REVIEWER"));
  for (const r of ["/health", "/health/machine", "/architecture", "/health/machine/recheck", "/settings"]) assert.ok(inv.routes.includes(r), r);
  assert.ok(inv.agents.includes("claude/agents/security-reviewer.md"));
});

test("an unlisted studio command fails the check (fake command added to bin/studio)", () => {
  const dir = fixture();
  try {
    const bin = join(dir, "bin", "studio");
    writeFileSync(bin, readFileSync(bin, "utf8").replace("  version) version_string ;;", "  version) version_string ;;\n  frobnicate) cmd_frobnicate ;;"));
    const errors = checkModel(dir, loadModel(dir));
    assert.deepEqual(errors, [`studio command frobnicate is not in ${MODEL_PATH}: add it to a component's evidence (or to ignored.commands with a reason)`]);
    // Listing it with a reason, or as evidence, makes the check pass again.
    const m = loadModel(dir);
    m.ignored.commands.push({ value: "frobnicate", why: "test" });
    assert.deepEqual(checkModel(dir, m), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unlisted module, workflow, config key, route or agent fails the check", () => {
  const dir = fixture();
  try {
    writeFileSync(join(dir, "lib", "extra.sh"), "# extra\n");
    writeFileSync(join(dir, ".github", "workflows", "extra.yml"), "name: extra\n");
    appendFileSync(join(dir, "config", "schema.txt"), "STUDIO_EXTRA;text;;;Extra;\n");
    const server = join(dir, "dashboard", "server.js");
    writeFileSync(server, readFileSync(server, "utf8").replace('"/health/machine/recheck": "POST"', '"/health/machine/recheck": "POST", "/extra": "GET"'));
    writeFileSync(join(dir, "claude", "agents", "extra-agent.md"), "---\nname: extra\n---\n");
    mkdirSync(join(dir, "templates", "other", ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, "templates", "other", ".github", "workflows", "w.yaml"), "name: w\n");
    const text = checkModel(dir, loadModel(dir)).join("\n");
    for (const s of ["lib module lib/extra.sh", "workflow .github/workflows/extra.yml", "workflow templates/other/.github/workflows/w.yaml",
      "config key STUDIO_EXTRA", "dashboard route /extra", "agent definition claude/agents/extra-agent.md"]) {
      assert.match(text, new RegExp(`${s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} is not in`), s);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live evidence must exist; planned or in-review work that now exists must be promoted", () => {
  const dir = fixture();
  try {
    rmSync(join(dir, "review", "prompt.md"));
    // PR #44 lands: lib/director.js exists while the model still says in-review.
    const m = asInReview(loadModel(dir));
    m.components.find((c) => c.id === "setup-wizard").wouldBe = [{ type: "file", value: "Brewfile" }];
    m.components.find((c) => c.id === "remote-access").groundwork = [{ type: "file", value: "lib/gone.sh" }];
    m.ignored.commands.push({ value: "retired", why: "was removed" });
    const errors = checkModel(dir, m);
    assert.ok(errors.includes("code-reviewer: evidence file review/prompt.md does not exist in the repo"));
    assert.ok(errors.includes("director-inbox is in-review but file lib/director.js now exists: move it to evidence and set the status to live"));
    assert.ok(errors.includes("setup-wizard is planned but file Brewfile now exists: move it to evidence and set the status to live"));
    assert.ok(errors.includes("remote-access: groundwork file lib/gone.sh does not exist in the repo"));
    assert.ok(errors.includes("ignored.commands lists retired, which no longer exists: remove it"));
    // lib/director.js is referenced by a wouldBe, so it is not reported as unlisted too.
    assert.ok(!errors.some((e) => e.startsWith("lib module lib/director.js")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema validation catches broken models", () => {
  const cases = [
    [(m) => { m.components[1].id = m.components[0].id; }, /duplicate id: director-phone/],
    [(m) => { m.components[0].status = "beta"; }, /status must be one of live, in-review, planned/],
    [(m) => { m.flows[0].steps[0].nodes.push("ghost"); }, /flow change step 1: unknown component ghost/],
    [(m) => { m.flows[0].steps[0].nodes = []; }, /flow change step 1: needs at least one component/],
    [(m) => { m.flows[0].steps = []; }, /flow change: needs steps/],
    [(m) => { m.flows.push({ id: "change", name: "x", purpose: "y", steps: [{ text: "t", nodes: ["brain"] }] }); }, /duplicate id: change/],
    [(m) => { m.flows.push({ id: "Bad" }); }, /flow Bad: needs an id/],
    [(m) => { m.flows = []; }, /model needs flows/],
    [(m) => { m.tour = m.tour.slice(0, 3); }, /the tour needs 5 to 7 steps/],
    [(m) => { m.tour[0].title = ""; }, /tour step 1: needs a title and text/],
    [(m) => { m.links.push({ from: "brain", to: "ghost", label: "x" }); }, /link brain -> ghost: both ends must be components/],
    [(m) => { m.links.push({ from: "brain", to: "brain", label: "x" }); }, /a link needs two different components/],
    [(m) => { m.links.push({ from: "engineers", to: "brain", label: "x" }); }, /duplicate link between engineers and brain/],
    [(m) => { m.links[0].label = ""; }, /needs a label/],
    [(m) => { m.components[0].evidence = []; }, /director-phone: a live item needs evidence/],
    [(m) => { m.components.find((c) => c.status === "planned").evidence = [{ type: "file", value: "README.md" }]; }, /a planned item cannot claim evidence/],
    [(m) => { const r = asInReview(m); m.components = r.components; delete m.components.find((c) => c.status === "in-review").pr; }, /an in-review item needs its pull request number/],
    [(m) => { m.components[0].wouldBe = [{ type: "file", value: "x" }]; }, /a live item has no wouldBe/],
    [(m) => { m.components[0].evidence = [{ type: "url", value: "x" }]; }, /evidence entries need a type/],
    [(m) => { m.components[0].evidence = "README.md"; }, /evidence must be a list/],
    [(m) => { m.components[0].try = "studio help"; }, /try must be a list of commands/],
    [(m) => { m.components[0].short = "x".repeat(35); }, /short name is longer than 34/],
    [(m) => { delete m.components[0].short; }, /needs a short name/],
    [(m) => { m.components[0].col = 6; }, /col must be 0 to 5/],
    [(m) => { m.components[0].layer = "attic"; }, /unknown layer attic/],
    [(m) => { m.components[0].id = "Bad Id"; }, /id must be lowercase/],
    [(m) => { m.components[0].purpose = " "; }, /needs a purpose/],
    [(m) => { m.components = []; }, /model needs components/],
    [(m) => { m.layers[0].zone = "moon"; }, /layer people: unknown zone moon/],
    [(m) => { m.layers.push({ ...m.layers[0] }); }, /duplicate layer id: people/],
    [(m) => { m.layers.push({ id: "x" }); }, /layer x: needs an id, a name and a purpose/],
    [(m) => { m.zones.push({ ...m.zones[0] }); }, /duplicate zone id: you/],
    [(m) => { m.zones.push({ id: "z", name: "Z", kind: "space" }); }, /zone z: needs an id, a name and a kind/],
    [(m) => { m.ignored.secrets = []; }, /ignored.secrets: unknown kind/],
    [(m) => { m.ignored.commands.push({ value: "x" }); }, /ignored.commands: every entry needs a value and a why/],
    [(m) => { m.title = ""; }, /model needs a title/],
    [(m) => { m.groups = "x"; }, /groups must be a list/],
    [(m) => { m.groups.push({ id: "g" }); }, /group g: needs an id, a name and a summary/],
    [(m) => { m.groups.push({ ...m.groups[0] }); }, /duplicate group id: software-factory/],
    [(m) => { m.groups[0].extra = 1; }, /group software-factory: unknown field extra/],
    [(m) => { m.groups[0].name = "Soft<b>"; }, /group software-factory: name must be one line/],
    [(m) => { m.groups[0].summary = "two\nlines"; }, /group software-factory: summary must be one line/],
    [(m) => { m.components[0].group = "attic"; }, /component director-phone: unknown group attic/],
    [(m) => { m.groups.push({ id: "solo", name: "Solo", summary: "One part." }); m.components[0].group = "solo"; }, /group solo: needs at least two components/],
  ];
  for (const [mutate, expected] of cases) {
    const m = clone(model());
    mutate(m);
    assert.match(validateModel(m).join("\n"), expected, String(expected));
  }
  assert.deepEqual(validateModel(null), ["model must be a JSON object"]);
  // checkModel stops at schema errors.
  const broken = clone(model());
  broken.title = "";
  assert.deepEqual(checkModel(ROOT, broken), ["model needs a title"]);
});

test("command parsing reads the dispatch table and the help text, including future commands", () => {
  const script = `x
case "$CMD" in
  bootstrap) cmd_bootstrap ;;
  _apply) apply_all ;;
  review)
    cmd_review
    ;;
  help | "" | -h | --help) cmd_help ;;
  *) say "Unknown" ;;
esac
cmd_help() {
Commands:
  doctor      Read-only health check
  ask         Ask the Director and print the ref (Q-n):
                ask --project P --action ACTION
              ACTION: question | feedback
  answer      answer get REF

Environment:
  STUDIO_X   not a command
`;
  assert.deepEqual(studioCommands(script), ["_apply", "answer", "ask", "bootstrap", "doctor", "help", "review"]);
  assert.deepEqual(studioCommands("no dispatch here"), []);
});

test("route and schema parsing", () => {
  const src = `const known = { "/": "GET", "/settings": "GET, POST", "/recheck": "POST" };
if (url.pathname === "/architecture") x();
if (url.pathname === "/questions") return y;`;
  assert.deepEqual(dashboardRoutes(src), ["/", "/architecture", "/questions", "/recheck", "/settings"]);
  assert.deepEqual(schemaKeys("# c\n\nB;enum;;;x;\nA;text;;;y;\n"), ["A", "B"]);
});

test("file evidence cannot point outside the repository", () => {
  assert.equal(safeRepoPath("../package.json"), false);
  assert.equal(safeRepoPath("/etc/passwd"), false);
  assert.equal(safeRepoPath("a\0b"), false);
  assert.equal(safeRepoPath(".."), false);
  assert.equal(safeRepoPath(""), false);
  assert.equal(safeRepoPath("docs/../README.md"), true);
  const inv = inventory(ROOT);
  assert.equal(exists(ROOT, inv, { type: "file", value: "../studio/README.md" }), false);
  assert.equal(exists(ROOT, inv, { type: "file", value: "README.md#secrets" }), true);
  assert.equal(exists(ROOT, inv, { type: "nope", value: "x" }), false);
  assert.equal(exists(ROOT, inv, { type: "route", value: "/architecture" }), true);
});

test("generated docs: Mermaid diagram, statuses and flows", () => {
  const m = asInReview(model());
  const docs = renderDocs(m);
  assert.match(docs, /^# How the studio is built\n/);
  assert.match(docs, /Generated from architecture\/model.json by `npm run architecture:docs`/);
  assert.match(docs, /```mermaid\nflowchart TB\n/);
  assert.match(docs, /subgraph zone_machine\["The Studio machine \(stays local\)"\]/);
  assert.match(docs, /director_phone <-->\|"you read pings and reply"\| telegram/);
  assert.match(docs, /front_desk\["Telegram front desk \(In review\)"\]/);
  assert.match(docs, /\| Telegram front desk \| .* \| In review \(PR #44\) \|/);
  assert.match(docs, /### How a secret is used\n/);
  assert.match(docs, /1\. A program needs a secret/);
  assert.match(docs, /class .*setup_wizard.* planned/);
  // Text that would break Mermaid or a table is neutralised.
  const odd = clone(m);
  odd.components[0].short = 'say "hi" <b>';
  odd.components[0].purpose = "a | b \\| c\nd";
  const out = renderDocs(odd);
  assert.match(mermaid(odd), /director_phone\["say #quot;hi#quot; b"\]/);
  assert.ok(out.includes("| a \\| b \\\\\\| c d |"), "pipes, backslashes and line breaks are neutralised");
});

test("main: --check, --write-docs and usage", () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(main(["--check"], { root: ROOT, log }), 0);
  assert.deepEqual(lines, ["architecture model is current"]);
  assert.equal(main([], { root: ROOT, log }), 2);

  const dir = fixture();
  try {
    writeFileSync(join(dir, DOCS_PATH), "stale\n");
    lines.length = 0;
    assert.equal(main(["--check"], { root: dir, log }), 1);
    assert.deepEqual(lines, [`${DOCS_PATH} is out of date: run npm run architecture:docs`]);
    assert.equal(main(["--write-docs"], { root: dir, log }), 0);
    assert.equal(readFileSync(join(dir, DOCS_PATH), "utf8"), renderDocs(loadModel(dir)));
    const m = loadModel(dir);
    m.title = "";
    saveModel(dir, m);
    lines.length = 0;
    assert.equal(main(["--write-docs"], { root: dir, log }), 1);
    assert.deepEqual(lines, ["model needs a title"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file evidence with a #fragment or ./ still counts as a reference to the file", () => {
  const m = clone(model());
  const hc = m.components.find((c) => c.id === "health-check");
  hc.evidence = hc.evidence.map((e) => (e.value === "lib/doctor.sh" ? { type: "file", value: "lib/doctor.sh#doctor_collect" } : e));
  const sr = m.components.find((c) => c.id === "code-reviewer");
  sr.evidence = sr.evidence.map((e) => (e.value === "lib/review.sh" ? { type: "file", value: "./lib/review.sh" } : e));
  assert.deepEqual(checkModel(ROOT, m), []);
  assert.equal(filePath("lib/x.js#fn"), "lib/x.js");
  // A fragment on a missing file is still missing.
  hc.evidence.push({ type: "file", value: "lib/gone.sh#fn" });
  assert.deepEqual(checkModel(ROOT, m), ["health-check: evidence file lib/gone.sh#fn does not exist in the repo"]);
});

test("enforcement: boundaries, decisions and flow steps say how they are enforced, truthfully", () => {
  assert.equal(enforcementText(["github"]), "Enforced by GitHub");
  assert.equal(enforcementText(["agreement"]), "By working agreement");
  assert.equal(enforcementText(["code"], "in-review", 44), "Enforced in code \u2014 in review (PR #44)");
  assert.equal(enforcementText(["code"], "in-review"), "Enforced in code \u2014 in review");
  assert.equal(enforcementText(["code"], "planned"), "Enforced in code \u2014 planned");
  assert.equal(enforcementText(["github", "agreement"]), "Enforced by GitHub and by working agreement");
  assert.equal(enforcementText(undefined), "");
  const m = model();
  const d = Object.fromEntries(m.decisions.map((x) => [x.id, x]));
  assert.deepEqual(d["decide-merge"].enforcedBy, ["github", "agreement"], "required checks: GitHub; agent reviews: agreement");
  assert.deepEqual([d["decide-high-stakes"].status, d["decide-high-stakes"].enforcedBy], ["live", ["agreement"]], "needing the Director is an agreement today");
  assert.deepEqual([d["refuse-telegram-approval"].status, d["refuse-telegram-approval"].enforcedBy], ["live", ["code"]]);
  assert.match(d["refuse-telegram-approval"].description, /same-user process could still forge .*out of scope/, "honest about what the refusals do");
  assert.equal(d["passkey-signed-approval"], undefined, "no passkeys on this machine (docs/threat-model.md)");
  assert.deepEqual(m.boundaries.find((b) => b.id === "director-boundary").enforcedBy, ["code", "agreement"]);
  const q = m.flows.find((f) => f.id === "question");
  assert.deepEqual([q.status, q.pr], [undefined, undefined], "the question flow is live");
  assert.deepEqual(m.flows.find((f) => f.id === "change").steps[3].enforcedBy, ["github"]);
  // The local-model claim is conditional on the health check.
  const lm = m.components.find((c) => c.id === "local-models");
  assert.match(lm.description, /health check confirms/);
  assert.match(m.boundaries[0].stays[0], /while the health check confirms/);
  const docs = renderDocs(m);
  assert.match(docs, /\| Telegram answers never count for high-stakes questions \| You \| Studio Console or the machine's terminal \| Enforced in code \| Live \|/);
  assert.match(docs, /The automatic checks run: .* \*\*Enforced by GitHub\.\*\*/);
  // The same model with PR #44 still in review says so.
  const pending = renderDocs(asInReview(m));
  assert.match(pending, /\| Telegram answers never count for high-stakes questions \| You \| Studio Console or the machine's terminal \| Enforced in code \| In review \(PR #44\) \|/);
  assert.match(pending, /\*\*Enforced in code \u2014 in review \(PR #44\)\.\*\*/);
  assert.match(pending, /Agents ask only through the studio.* \*\*In review \(PR #44\)\.\*\*/);
});

test("enforcement and status fields are validated", () => {
  const cases = [
    [(m) => { delete m.boundaries[0].enforcedBy; }, /item machine-boundary: enforcedBy must list how it is enforced/],
    [(m) => { m.decisions[0].enforcedBy = []; }, /item decide-merge: enforcedBy must list/],
    [(m) => { m.decisions[0].enforcedBy = ["hope"]; }, /item decide-merge: enforcedBy must list/],
    [(m) => { m.decisions[0].enforcedBy = ["code", "code"]; }, /item decide-merge: enforcedBy must list/],
    [(m) => { delete m.decisions[0].who; }, /item decide-merge: needs a who/],
    [(m) => { m.flows[0].steps[0].enforcedBy = "github"; }, /flow change step 1: enforcedBy must list/],
    [(m) => { m.flows[0].steps[0].status = "soon"; }, /flow change step 1: status must be one of/],
    [(m) => { m.flows[0].steps[0].status = "in-review"; }, /flow change step 1: an in-review item needs its pull request number/],
    [(m) => { const q = m.flows.find((f) => f.id === "question"); q.status = "in-review"; }, /flow question: an in-review item needs its pull request number/],
    [(m) => { m.flows[0].status = "beta"; }, /flow change: status must be one of/],
  ];
  for (const [mutate, expected] of cases) {
    const m = clone(model());
    mutate(m);
    assert.match(validateModel(m).join("\n"), expected, String(expected));
  }
  // A step inherits the flow's pull request number.
  const m = asInReview(model());
  m.flows.find((f) => f.id === "question").steps[0].status = "in-review";
  assert.deepEqual(validateModel(m), []);
});

test("single-line fields refuse line breaks and markup characters", () => {
  const bad = ["two\nlines", "a <b>", "a [link]", "a `code`", "a | b", "cr\rhere"];
  const fields = [
    (m, v) => { m.components[0].name = v; },
    (m, v) => { m.components[0].short = v; },
    (m, v) => { m.links[0].label = v; },
    (m, v) => { m.flows[0].name = v; },
    (m, v) => { m.tour[0].title = v; },
    (m, v) => { m.decisions[0].who = v; },
    (m, v) => { m.decisions[0].where = v; },
    (m, v) => { m.title = v; },
    (m, v) => { m.zones[0].name = v; },
    (m, v) => { m.layers[0].name = v; },
    (m, v) => { m.components[0].evidence[0].value = v; },
  ];
  for (const set of fields) {
    for (const v of bad) {
      const m = clone(model());
      set(m, v);
      assert.match(validateModel(m).join("\n"), /must be one line without < > \[ \] \| or backticks/, `${set} ${JSON.stringify(v)}`);
    }
  }
});

test("generated Markdown and Mermaid neutralise markup in model text", () => {
  const m = clone(model());
  m.intro = "Intro with *stars*, _under_, `ticks`, [link](x), <b>, # hash \\ and\na break";
  m.components[0].purpose = "<img src=x onerror=alert(1)>";
  m.flows[0].steps[0].text = "Step with `code` and\r\nbreak";
  m.links[0].label = "label";
  const docs = renderDocs(m);
  assert.ok(docs.includes("Intro with \\*stars\\*, \\_under\\_, \\`ticks\\`, \\[link\\](x), \\<b\\>, \\# hash \\\\ and a break"));
  assert.ok(docs.includes("\\<img src=x onerror=alert(1)\\>"));
  assert.ok(docs.includes("1. Step with \\`code\\` and break"));
  assert.ok(!/(^|[^\\])<(img|b>)/m.test(docs), "no unescaped HTML from the model");
  // Mermaid labels: one line, no backticks, no angle brackets, no quotes.
  const mm = clone(model());
  mm.components[0].short = "multi\nline `tick` <x> \"q\"";
  mm.links[0].label = "l1\r\nl2`";
  const chart = mermaid(mm);
  assert.match(chart, /director_phone\["multi line tick x #quot;q#quot;"\]/);
  assert.match(chart, /\|"l1 l2"\|/);
});

test("try commands: bin/studio with a real subcommand and plain arguments, or an allowlisted command", () => {
  assert.equal(tryCommand("bin/studio doctor"), "doctor");
  assert.equal(tryCommand("bin/studio review PR-NUMBER --no-post"), "review");
  assert.equal(tryCommand("bin/studio config get STUDIO_CHANNEL"), "config");
  assert.equal(tryCommand("ollama list"), "");
  assert.deepEqual(TRY_OTHER, ["ollama list", "node scripts/vendor-design-system.mjs PLATFORM-DIR"]);
  assert.equal(tryCommand("node scripts/vendor-design-system.mjs PLATFORM-DIR"), "");
  assert.equal(tryCommand("node scripts/vendor-design-system.mjs /tmp/x"), null, "exact text only");
  for (const bad of ["bin/studio doctor; rm -rf ~", "bin/studio doctor | cat", "bin/studio doctor && x", "bin/studio $(id)", "bin/studio `id`",
    "bin/studio doctor > out", "bin/studio review <pr-number>", "bin/studio config get ../x", "curl https://example.com", "ollama run x",
    "bin/studio", "bin/studio Doctor", " bin/studio doctor", "bin/studio doctor\nrm x", "bin/studio secrets get \"x\"", 42]) {
    assert.equal(tryCommand(bad), null, JSON.stringify(bad));
  }
  const m = clone(model());
  m.components[0].try = ["bin/studio doctor; rm -rf ~"];
  assert.match(validateModel(m).join("\n"), /director-phone: try command "bin\/studio doctor; rm -rf ~" must be bin\/studio <subcommand> with plain arguments/);
  const unknown = clone(model());
  unknown.components[0].try = ["bin/studio frobnicate"];
  assert.deepEqual(checkModel(ROOT, unknown), ['director-phone: try command "bin/studio frobnicate" uses studio frobnicate, which does not exist']);
});

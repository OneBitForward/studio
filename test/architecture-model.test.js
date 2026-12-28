// The architecture model must describe the harness as it is. These tests fail CI when a
// command, lib module, workflow, config key, dashboard route or agent appears or disappears
// without architecture/model.json changing in the same pull request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadModel, validateModel, checkModel, inventory, renderDocs, mermaid, main,
  studioCommands, dashboardRoutes, schemaKeys, safeRepoPath, exists, DOCS_PATH, MODEL_PATH,
} from "../lib/architecture.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const clone = (v) => structuredClone(v);
const model = () => loadModel(ROOT);

// fixture: a throwaway copy of the repository files the inventory reads.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "studio-arch-"));
  for (const p of ["bin", "lib", "config", "dashboard", "claude", "templates", ".github", "architecture", "docs", "models", "review",
    "README.md", "AGENTS.md", "Brewfile", "machine.local.env.example", "package.json"]) {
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
  for (const r of ["/", "/architecture", "/recheck", "/settings"]) assert.ok(inv.routes.includes(r), r);
  assert.ok(inv.agents.includes("claude/agents/security-gate.md"));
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
    writeFileSync(server, readFileSync(server, "utf8").replace('"/recheck": "POST"', '"/recheck": "POST", "/extra": "GET"'));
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
    // PR #44 lands: lib/director.js appears while the model still says in-review.
    writeFileSync(join(dir, "lib", "director.js"), "export {};\n");
    const m = loadModel(dir);
    m.components.find((c) => c.id === "setup-wizard").wouldBe = [{ type: "file", value: "Brewfile" }];
    m.components.find((c) => c.id === "remote-access").groundwork = [{ type: "file", value: "lib/gone.sh" }];
    m.ignored.commands.push({ value: "retired", why: "was removed" });
    const errors = checkModel(dir, m);
    assert.ok(errors.includes("second-reviewer: evidence file review/prompt.md does not exist in the repo"));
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
    [(m) => { m.links.push({ from: "implementers", to: "brain", label: "x" }); }, /duplicate link between implementers and brain/],
    [(m) => { m.links[0].label = ""; }, /needs a label/],
    [(m) => { m.components[0].evidence = []; }, /director-phone: a live item needs evidence/],
    [(m) => { m.components.find((c) => c.status === "planned").evidence = [{ type: "file", value: "README.md" }]; }, /a planned item cannot claim evidence/],
    [(m) => { delete m.components.find((c) => c.status === "in-review").pr; }, /an in-review item needs its pull request number/],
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
  const m = model();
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

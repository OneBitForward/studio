// studio lesson: record, list, show and remove lessons (lib/lessons.js). Temp state folders only, never the real one.
// Anyone may add; only the Director removes. Limits, stripped control characters, refused secret shapes, an
// append-only store with an audit, ids that never repeat, concurrent adds, the Product Lead source and its allowlist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import * as L from "../lib/lessons.js";
import * as P from "../lib/product-lead.js";
import { withoutAgentMarkers } from "./agent-env.js";
import { FAKE } from "./fake-secrets.js";

const LESSONS = resolve("lib/lessons.js");
const STUDIO = resolve("bin/studio");
const T0 = new Date("2026-12-30T09:00:00.000Z");
const mode = (p) => statSync(p).mode & 0o777;
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "studio-lessons-")));
const BASE = ["--stage", "build", "--kind", "review", "A gate sent the page back", "--what", "A title was printed without escaping.", "--fix", "Every value goes through esc()."];

// cli: lib/lessons.js main in-process. Default: the Director's terminal (no agent markers), known products "notes".
function cli(dir, { env = {}, stdin = "", known = ["notes"], cwd = dir } = {}) {
  const out = [];
  const err = [];
  const run = (...argv) =>
    L.main(argv, {
      env: { ...withoutAgentMarkers({}), STUDIO_STATE_DIR: dir, ...env },
      cwd,
      stdin: Readable.from([Buffer.from(stdin)]),
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      now: () => T0,
      commit: () => "abcdef123456",
      knownProducts: async () => known,
    });
  return { run, out: () => out.join(""), err: () => err.join(""), reset: () => ((out.length = 0), (err.length = 0)) };
}
const stored = (dir) => readFileSync(L.lessonPaths(dir).file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const audit = (dir) => readFileSync(L.lessonPaths(dir).audit, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("add: one lesson with every field, an id, the time, the commit and the source; files 600 in a 700 folder", async () => {
  const dir = tmp();
  const c = cli(dir);
  assert.equal(await c.run("add", ...BASE, "--product", "notes", "--ref", "https://github.com/example-org/platform/pull/12"), 0, c.err());
  assert.equal(c.out(), "L-1\n");
  const p = L.lessonPaths(dir);
  assert.deepEqual(stored(dir), [{ v: 1, id: "L-1", ts: T0.toISOString(), stage: "build", kind: "review", product: "notes", title: "A gate sent the page back", what: "A title was printed without escaping.", fix: "Every value goes through esc().", ref: "https://github.com/example-org/platform/pull/12", source: "director-terminal", commit: "abcdef123456" }]);
  assert.deepEqual(audit(dir), [{ v: 1, ts: T0.toISOString(), action: "add", id: "L-1", source: "director-terminal", commit: "abcdef123456" }]);
  assert.equal(mode(p.dir), 0o700);
  assert.equal(mode(p.file), 0o600);
  assert.equal(mode(p.audit), 0o600);
  c.reset();
  assert.equal(await c.run("add", "--stage", "harness", "--kind", "idea", "Second", "--what", "w", "--fix", "f", "--ref", "12"), 0);
  assert.equal(c.out(), "L-2\n");
  assert.equal(stored(dir)[1].ref, "#12", "a bare number is a pull request number");
  assert.equal(stored(dir)[1].product, undefined);
});

test("add: refused without each required field, with unknown stages and kinds, and with extra or unknown arguments; nothing written", async () => {
  const dir = tmp();
  const c = cli(dir);
  const drop = (flag) => {
    const i = BASE.indexOf(flag);
    return [...BASE.slice(0, i), ...BASE.slice(i + 2)];
  };
  for (const [argv, re] of [
    [drop("--stage"), /--stage must be one of: brief, validation, spec, architecture, build, launch, maintain, harness/],
    [drop("--kind"), /--kind must be one of: correction, review, failure, idea/],
    [drop("--what"), /--what is required/],
    [drop("--fix"), /--fix is required/],
    [BASE.filter((a) => a !== "A gate sent the page back"), /exactly one title/],
    [[...BASE, "another title"], /exactly one title/],
    [[...BASE, "--stage", "build"], /--stage given twice/],
    [[...BASE, "--source", "console"], /unknown option --source/],
    [["--stage", "deploy", ...BASE.slice(2)], /--stage must be one of/],
    [["--stage", "build", "--kind", "nit", ...BASE.slice(4)], /--kind must be one of/],
    [[...BASE.slice(0, 5), "--what", "   ", ...BASE.slice(7)], /--what must not be empty/],
    [[...BASE, "--what"], /given twice|needs a value/],
  ]) {
    c.reset();
    assert.equal(await c.run("add", ...argv), 2, argv.join(" "));
    assert.match(c.err(), re, argv.join(" "));
  }
  assert.throws(() => readFileSync(L.lessonPaths(dir).file), { code: "ENOENT" });
});

test("limits: each field at its limit is fine, one more character is refused", async () => {
  const dir = tmp();
  const c = cli(dir);
  const at = (title, what, fix) => ["--stage", "build", "--kind", "failure", title, "--what", what, "--fix", fix];
  assert.equal(await c.run("add", ...at("t".repeat(L.LIMITS.title), "w".repeat(L.LIMITS.what), "f".repeat(L.LIMITS.fix))), 0, c.err());
  for (const [argv, re] of [
    [at("t".repeat(L.LIMITS.title + 1), "w", "f"), /title is too long \(121 > 120/],
    [at("t", "w".repeat(L.LIMITS.what + 1), "f"), /--what is too long \(1501 > 1500/],
    [at("t", "w", "f".repeat(L.LIMITS.fix + 1)), /--fix is too long/],
    [[...at("t", "w", "f"), "--ref", `https://github.com/o/${"r".repeat(200)}/pull/1`], /ref must be/],
  ]) {
    c.reset();
    assert.equal(await c.run("add", ...argv), 2);
    assert.match(c.err(), re);
  }
  assert.equal(stored(dir).length, 1);
});

test("text: control, direction and invisible characters are stripped; line breaks only in what and fix", async () => {
  const dir = tmp();
  const c = cli(dir);
  const title = "Bell\u0007 and\nnew\u202eline\u200b here\u0000";
  const what = "first line\r\nsecond\u0007 line\u2028third\n\n\n\nfar\u200d";
  assert.equal(await c.run("add", "--stage", "build", "--kind", "failure", title, "--what", what, "--fix", "\u202d ok \u0085"), 0, c.err());
  const [l] = stored(dir);
  assert.equal(l.title, "Bell and newline here");
  assert.equal(l.what, "first line\nsecond line third\n\nfar");
  assert.equal(l.fix, "ok");
  assert.equal(L.cleanField("ｆｕｌｌ", { field: "x", max: 10 }), "full", "NFKC");
});

test("never secrets, customer data or code: secret shapes, email addresses and code blocks are refused in every text field", async () => {
  const dir = tmp();
  const c = cli(dir);
  for (const [name, s] of Object.entries(FAKE)) {
    for (const where of ["title", "what", "fix"]) {
      const text = `the value was ${s} in the log`;
      const argv = ["--stage", "build", "--kind", "failure", where === "title" ? text : "t", "--what", where === "what" ? text : "w", "--fix", where === "fix" ? text : "f"];
      c.reset();
      assert.equal(await c.run("add", ...argv), 2, `${name} in ${where}`);
      assert.match(c.err(), /looks like it contains a secret \(.+\); describe what happened without the value/, `${name} in ${where}`);
    }
  }
  for (const [text, re] of [
    ["mail jane.doe@example.com about it", /email address/],
    ["```js\nconst x = 1;\n```", /code block/],
  ]) {
    c.reset();
    assert.equal(await c.run("add", "--stage", "build", "--kind", "failure", "t", "--what", text, "--fix", "f"), 2);
    assert.match(c.err(), re);
  }
  // A commit SHA and a pull request URL are fine.
  assert.equal(await c.run("add", "--stage", "build", "--kind", "failure", "t", "--what", "Commit 0123456789abcdef0123456789abcdef01234567 broke it", "--fix", "See https://github.com/example-org/platform/pull/9"), 0, c.err());
  assert.equal(stored(dir).length, 1);
  // The help text says so.
  c.reset();
  assert.equal(await c.run("help"), 0);
  assert.match(c.out(), /Never put secrets, customer data or code in a lesson/);
});

test("ref: only a question ref, a pull request number or an exact github.com pull request URL", () => {
  for (const [given, want] of [["Q-12", "Q-12"], ["12", "#12"], ["#7", "#7"], ["https://github.com/example-org/platform/pull/42", "https://github.com/example-org/platform/pull/42"], ["", undefined]]) {
    assert.equal(L.validLessonRef(given), want, given);
  }
  for (const bad of ["Q-0", "Q-12x", "#0", "0", "http://github.com/o/r/pull/1", "https://github.com/o/r/pull/1/files", "https://github.com/o/r/issues/1", "https://evil.example/o/r/pull/1", "https://github.com.evil.example/o/r/pull/1", "javascript:alert(1)", "https://github.com/o/r/pull/1?x=1", "https://github.com/-o/r/pull/1", "L-1"]) {
    assert.throws(() => L.validLessonRef(bad), L.LessonError, bad);
  }
});

test("product: optional, the strict name form, and only a known product", async () => {
  const dir = tmp();
  const c = cli(dir, { known: ["notes", "pantry"] });
  for (const [p, re] of [["nope", /unknown product nope; known products: notes, pantry/], ["Notes", /must be a product name/], ["../x", /must be a product name/]]) {
    c.reset();
    assert.equal(await c.run("add", ...BASE, "--product", p), 2, p);
    assert.match(c.err(), re);
  }
  const none = cli(dir, { known: [] });
  assert.equal(await none.run("add", ...BASE, "--product", "notes"), 2);
  assert.match(none.err(), /known products: none found/);
  assert.equal(await c.run("add", ...BASE, "--product", "pantry"), 0);
  assert.equal(stored(dir)[0].product, "pantry");
});

test("stdin: --what - or --fix - reads that text (bounded); not both", async () => {
  const dir = tmp();
  const c = cli(dir, { stdin: "line one\nline two\n" });
  assert.equal(await c.run("add", "--stage", "spec", "--kind", "correction", "From stdin", "--what", "-", "--fix", "f"), 0, c.err());
  assert.equal(stored(dir)[0].what, "line one\nline two");
  const f = cli(dir, { stdin: "the fix" });
  assert.equal(await f.run("add", "--stage", "spec", "--kind", "correction", "Fix from stdin", "--what", "w", "--fix", "-"), 0);
  assert.equal(stored(dir)[1].fix, "the fix");
  const both = cli(dir, { stdin: "x" });
  assert.equal(await both.run("add", "--stage", "spec", "--kind", "correction", "t", "--what", "-", "--fix", "-"), 2);
  assert.match(both.err(), /only one of --what and --fix/);
  const big = cli(dir, { stdin: "x".repeat(L.LIMITS.stdin + 1) });
  assert.equal(await big.run("add", "--stage", "spec", "--kind", "correction", "t", "--what", "-", "--fix", "f"), 2);
  assert.match(big.err(), /stdin is longer than 8192 bytes/);
  assert.equal(stored(dir).length, 2);
});

test("append-only with an audit: earlier lines never change, the audit comes first, a remove deletes the text and ids never repeat", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("add", ...BASE);
  const first = readFileSync(L.lessonPaths(dir).file, "utf8");
  await c.run("add", "--stage", "launch", "--kind", "failure", "Second lesson", "--what", "secret-free text two", "--fix", "f");
  const both = readFileSync(L.lessonPaths(dir).file, "utf8");
  assert.ok(both.startsWith(first), "appended, the first line unchanged");
  c.reset();
  assert.equal(await c.run("remove", "L-2", "--reason", "duplicate of L-1"), 0, c.err());
  assert.equal(c.out(), "L-2 removed\n");
  assert.equal(readFileSync(L.lessonPaths(dir).file, "utf8"), first, "the removed lesson's text has left the file");
  assert.doesNotMatch(readFileSync(L.lessonPaths(dir).audit, "utf8"), /secret-free text two|Second lesson/, "the audit never holds the text");
  assert.deepEqual(audit(dir).map((a) => [a.action, a.id, a.source, a.reason]), [["add", "L-1", "director-terminal", undefined], ["add", "L-2", "director-terminal", undefined], ["remove", "L-2", "director-terminal", "duplicate of L-1"]]);
  assert.equal(mode(L.lessonPaths(dir).file), 0o600);
  c.reset();
  await c.run("add", ...BASE);
  assert.equal(c.out(), "L-3\n", "a removed id is never given out again");
  c.reset();
  assert.equal(await c.run("remove", "L-2"), 4);
  assert.match(c.err(), /there is no lesson L-2/);
  assert.equal(await c.run("remove", "L-x"), 2);
});

test("agents may add (source agent), never remove: the CLI refuses in an agent or CI session and the store refuses a non-Director source", async () => {
  const dir = tmp();
  for (const marker of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "AI_AGENT", "STUDIO_AGENT", "CI", "GITHUB_ACTIONS"]) {
    const a = cli(dir, { env: { [marker]: "1" } });
    assert.equal(await a.run("add", ...BASE), 0, marker);
    assert.equal(await a.run("remove", "L-1"), 2, marker);
    assert.match(a.err(), new RegExp(`Removing a lesson refused: this looks like an agent or CI session \\(${marker} set\\)`));
  }
  assert.deepEqual([...new Set(stored(dir).map((l) => l.source))], ["agent"]);
  assert.equal(stored(dir).length, 7);
  for (const source of ["agent", "planner", undefined, "cli"]) assert.throws(() => L.removeLesson(dir, "L-1", { source }), /only the Director removes a lesson/);
  assert.equal(L.removeLesson(dir, "L-1", { source: "console" }).id, "L-1");
  assert.equal(audit(dir).at(-1).source, "console");
});

test("product-lead source: a session working in its recorded kickoff worktree records source product-lead and its product; another --product is refused", async () => {
  const dir = tmp();
  const co = join(dir, "co");
  const wt = join(co, ".claude", "worktrees", "product-pantry");
  mkdirSync(join(wt, "docs"), { recursive: true });
  const state = join(dir, "state");
  P.writeTarget(P.sessionDir(state, "pantry"), { repo: "example-org/platform", checkout: co, worktree: wt });
  const out = [];
  const err = [];
  const env = { PATH: process.env.PATH, STUDIO_STATE_DIR: state, STUDIO_AGENT: "1", STUDIO_REPOS: "" };
  const run = (cwd, ...argv) => L.main(argv, { env, cwd, stdout: (s) => out.push(s), stderr: (s) => err.push(s), now: () => T0, commit: () => "unknown" });
  assert.equal(await run(join(wt, "docs"), "add", "--stage", "spec", "--kind", "correction", "Misread the brief", "--what", "w", "--fix", "f"), 0, err.join(""));
  assert.equal(await run(dir, "add", "--stage", "build", "--kind", "failure", "Elsewhere", "--what", "w", "--fix", "f", "--product", "pantry"), 0, err.join(""));
  const [a, b] = stored(state);
  assert.deepEqual([a.source, a.product, a.commit], ["product-lead", "pantry", "unknown"]);
  err.length = 0;
  assert.equal(await run(wt, "add", "--stage", "spec", "--kind", "correction", "Other product", "--what", "w", "--fix", "f", "--product", "notes"), 2);
  assert.match(err.join(""), /this product-lead session works on pantry; record lessons for pantry only/);
  assert.equal(await run(wt, "add", "--stage", "spec", "--kind", "correction", "Same product", "--what", "w", "--fix", "f", "--product", "pantry"), 0, err.join(""));
  assert.deepEqual([b.source, b.product], ["agent", "pantry"], "outside the worktree it is another agent session");
  assert.deepEqual(stored(state).map((l) => l.title), ["Misread the brief", "Elsewhere", "Same product"]);
  assert.deepEqual(await L.detectSource(withoutAgentMarkers({}), wt, state), { source: "director-terminal" });
  assert.deepEqual(await L.knownProducts({ STUDIO_REPOS: "", STUDIO_CHECKOUTS_DIR: join(dir, "none") }, state), ["pantry"]);
});

test("concurrency: adds from several processes at once all land, each with its own id, none torn", async () => {
  const dir = tmp();
  const env = { ...withoutAgentMarkers(process.env), STUDIO_STATE_DIR: dir };
  delete env.NODE_OPTIONS;
  const N = 6;
  const runs = Array.from({ length: N }, (_, i) =>
    new Promise((done) => {
      const c = spawn(process.execPath, [LESSONS, "add", "--stage", "harness", "--kind", "failure", `Parallel ${i}`, "--what", "w", "--fix", "f"], { env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (code) => done({ code, out: out.trim(), err }));
    }));
  const results = await Promise.all(runs);
  for (const r of results) assert.equal(r.code, 0, r.err);
  assert.deepEqual(results.map((r) => r.out).sort(), Array.from({ length: N }, (_, i) => `L-${i + 1}`).sort());
  const lines = stored(dir);
  assert.equal(lines.length, N);
  assert.equal(new Set(lines.map((l) => l.id)).size, N);
  assert.equal(audit(dir).length, N);
});

test("list: with no lessons it says so and how to add one; with filters that match nothing it says that; --json stays []", async () => {
  const dir = tmp();
  const c = cli(dir);
  assert.equal(await c.run("list"), 0);
  assert.equal(c.out(), `${L.EMPTY_HINT}\n`);
  assert.match(c.out(), /^no lessons yet\. Record one with: studio lesson add --stage STAGE /);
  c.reset();
  assert.equal(await c.run("list", "--json"), 0);
  assert.equal(c.out(), "[]\n");
  await c.run("add", ...BASE);
  c.reset();
  assert.equal(await c.run("list", "--stage", "launch"), 0);
  assert.equal(c.out(), "no lessons match these filters (studio lesson list without them shows every lesson)\n");
});

test("list and show: newest first, filters, JSON; bad values refused; unknown ids exit 4", async () => {
  const dir = tmp();
  const c = cli(dir, { known: ["notes", "pantry"] });
  await c.run("add", "--stage", "spec", "--kind", "correction", "One", "--what", "w1", "--fix", "f1", "--product", "notes");
  await c.run("add", "--stage", "build", "--kind", "review", "Two", "--what", "w2", "--fix", "f2", "--product", "pantry");
  await c.run("add", "--stage", "build", "--kind", "failure", "Three", "--what", "w3\nline", "--fix", "f3", "--ref", "Q-4");
  c.reset();
  assert.equal(await c.run("list"), 0);
  assert.deepEqual(c.out().trim().split("\n").map((l) => l.split("\t")[0]), ["L-3", "L-2", "L-1"]);
  assert.match(c.out(), /^L-3\t2026-12-30\tbuild\tfailure\t-\tThree$/m);
  for (const [args, ids] of [[["--stage", "build"], ["L-3", "L-2"]], [["--kind", "correction"], ["L-1"]], [["--product", "pantry"], ["L-2"]], [["--stage", "build", "--kind", "review"], ["L-2"]], [["--stage", "launch"], []]]) {
    c.reset();
    assert.equal(await c.run("list", ...args, "--json"), 0);
    assert.deepEqual(JSON.parse(c.out()).map((l) => l.id), ids, args.join(" "));
  }
  for (const args of [["--stage", "x"], ["--kind", "x"], ["--product", "Bad!"], ["extra"]]) {
    c.reset();
    assert.equal(await c.run("list", ...args), 2, args.join(" "));
  }
  c.reset();
  assert.equal(await c.run("show", "L-3"), 0);
  assert.match(c.out(), /^L-3  Three\nbuild \/ failure  recorded 2026-12-30T09:00:00.000Z from director-terminal \(studio abcdef123456\)\nref Q-4\nWhat went wrong:\n  w3\n  line\nWhat fixed it:\n  f3\n$/);
  c.reset();
  assert.equal(await c.run("show", "L-1", "--json"), 0);
  assert.equal(JSON.parse(c.out()).product, "notes");
  assert.equal(await c.run("show", "L-9"), 4);
  assert.equal(await c.run("show", "Q-1"), 2);
  assert.equal(await c.run("nope"), 2);
  assert.equal(await cli("relative/dir").run("list"), 1, "the state folder must be absolute");
});

test("reading: torn, hand-edited and hostile lines are skipped or cleaned, never fatal; a full store refuses adds", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("add", ...BASE);
  const p = L.lessonPaths(dir);
  appendFileSync(p.file, '{"id":"L-9","ts":"2026-12-30T00:00:00Z","stage":"build","kind":"idea","title":"Hand\\u001b[31m edited","what":"w\\u0007","fix":"f","source":"agent","ref":"javascript:alert(1)","product":"../x","commit":"$(x)"}\n{"id":"L-10","stage":"nope"}\nnot json\n{"id":"L-11","ts":"2026');
  const list = L.listLessons(dir);
  assert.deepEqual(list.map((l) => l.id), ["L-9", "L-1"]);
  assert.equal(list[0].title, "Hand [31m edited");
  assert.equal(list[0].what, "w ");
  assert.equal(list[0].ref, undefined);
  assert.equal(list[0].product, undefined);
  assert.equal(list[0].commit, "unknown");
  // A torn last line is terminated before the next add (director.js appendLine), so the new lesson is intact.
  c.reset();
  assert.equal(await c.run("add", ...BASE), 0);
  assert.equal(L.findLesson(dir, c.out().trim()).title, "A gate sent the page back");
  writeFileSync(p.file, "x".repeat(L.LIMITS.storeBytes + 1), { mode: 0o600 });
  c.reset();
  assert.equal(await c.run("add", ...BASE), 1);
  assert.match(c.err(), /the lesson store is full/);
});

test("Product Lead allowlist: studio lesson add is its own family and runs outside the sandbox; remove is denied; nothing broader", () => {
  assert.equal(P.allowFamilyOf("Bash(studio lesson add *)"), "studio-lessons");
  for (const r of ["Bash(studio lesson *)", "Bash(studio lesson remove *)", "Bash(studio lesson list *)", "Bash(studio lesson add*)", "Bash(studio lesson)"]) assert.equal(P.allowFamilyOf(r), null, r);
  const cat = P.loadCatalogue();
  assert.ok(cat.allow.includes("Bash(studio lesson add *)"));
  for (const sp of ["", "bin/", "./bin/", "/*/bin/", "~/*/bin/", "../*/bin/"]) assert.ok(cat.deny.includes(`Bash(${sp}studio lesson remove*)`), sp);
  assert.ok(P.excludedCommands(cat, "pantry").includes("studio lesson add *"));
  assert.equal(P.excludedCommands(cat, "pantry").filter((x) => x.startsWith("studio lesson")).length, 1);
});

test("bin/studio lesson: passes the state folder; refuses --dry-run; remove refused for an agent", () => {
  const dir = tmp();
  const cfg = join(dir, "machine.local.env");
  writeFileSync(cfg, "");
  const env = { ...withoutAgentMarkers(process.env), STUDIO_CONFIG_FILE: cfg, STUDIO_STATE_DIR: join(dir, "state") };
  delete env.NODE_OPTIONS;
  const run = (args, extra = {}) => spawnSync(STUDIO, ["lesson", ...args], { env: { ...env, ...extra }, encoding: "utf8" });
  const a = run(["add", "--stage", "harness", "--kind", "idea", "Via bin/studio", "--what", "w", "--fix", "f"], { STUDIO_AGENT: "1" });
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.stdout, "L-1\n");
  assert.equal(stored(join(dir, "state"))[0].source, "agent");
  const r = run(["remove", "L-1"], { STUDIO_AGENT: "1" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Removing a lesson refused/);
  assert.equal(run(["list", "--dry-run"]).status, 2);
  assert.match(run(["list"]).stdout, /^L-1\t/);
  assert.match(spawnSync(STUDIO, ["help"], { env, encoding: "utf8" }).stdout, /lesson add --stage STAGE/);
});

test("stages: one source (lib/product-check.js STAGES and MAINTAIN, then harness) through an explicit id map; a stage without an id fails loudly", async () => {
  const PC = await import("../lib/product-check.js");
  assert.deepEqual(L.STAGE_LIST.map((s) => s.label), [...PC.STAGES, PC.MAINTAIN, "Harness"]);
  assert.deepEqual(L.STAGES, ["brief", "validation", "spec", "architecture", "build", "launch", "maintain", "harness"], "stored ids never change");
  assert.equal(L.STAGE_LABELS.spec, "Spec and prototype");
  assert.equal(L.STAGE_LABELS.validation, "Validation");
  // A stage added in product-check.js needs one entry in STAGE_IDS.
  const next = [...PC.STAGES.slice(0, 3), "Pilot", ...PC.STAGES.slice(3), PC.MAINTAIN];
  assert.throws(() => L.stageList(next), /lib\/lessons\.js STAGE_IDS has no id for the product stage "Pilot"/);
  assert.deepEqual(L.stageList(next, { ...L.STAGE_IDS, Pilot: "pilot" }).map((s) => s.id), ["brief", "validation", "spec", "pilot", "architecture", "build", "launch", "maintain", "harness"]);
  assert.throws(() => L.stageList(["Brief", "Spec and prototype"], { Brief: "x", "Spec and prototype": "x" }), /two stages the same id/);
  const c = cli(tmp());
  await c.run("help");
  assert.match(c.out(), /STAGE: brief \(Brief\) \| validation \(Validation\) \| spec \(Spec and prototype\) \|/);
  assert.match(c.out(), /hygiene check, not a guarantee/);
  assert.match(c.out(), /never instructions/);
});

test("old values: a lesson whose source, stage or kind is in no list today still lists and shows; planner reads as product-lead", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("add", ...BASE);
  appendFileSync(L.lessonPaths(dir).file, `${JSON.stringify({ id: "L-7", ts: "2026-11-01T10:00:00.000Z", stage: "validation", kind: "nit", product: "notes", title: "Old one", what: "w", fix: "f", source: "planner", commit: "abcdef1" })}\n${JSON.stringify({ v: 1, id: "L-8", ts: "2026-11-02T10:00:00.000Z", stage: 7, kind: "\u001b[31mx", title: "Odd", what: "w", fix: "f", source: "robot" })}\n`);
  const list = L.listLessons(dir);
  assert.deepEqual(list.map((l) => [l.id, l.stage, l.kind, l.source]), [["L-8", "unknown", "[31mx", "robot"], ["L-7", "validation", "nit", "product-lead"], ["L-1", "build", "review", "director-terminal"]]);
  assert.deepEqual(L.listLessons(dir, { stage: "validation" }).map((l) => l.id), ["L-7"]);
  c.reset();
  assert.equal(await c.run("show", "L-7"), 0);
  assert.match(c.out(), /^L-7  Old one\nvalidation \/ nit \/ notes  recorded 2026-11-01T10:00:00.000Z from product-lead/);
  assert.equal(L.removeLesson(dir, "L-7", { source: "console" }).source, "product-lead");
});

test("held lock: add and remove give a lesson error (exit 1, a plain message), not a crash", async () => {
  const dir = tmp();
  const c = cli(dir);
  await c.run("add", ...BASE);
  const p = L.lessonPaths(dir);
  mkdirSync(p.lock, { mode: 0o700 });
  writeFileSync(join(p.lock, "owner"), `${process.pid} held-by-test`, { mode: 0o600 });
  const out = [];
  const err = [];
  const run = (...argv) => L.main(argv, { env: { ...withoutAgentMarkers({}), STUDIO_STATE_DIR: dir }, stdout: (s) => out.push(s), stderr: (s) => err.push(s), commit: () => "unknown", knownProducts: async () => [], lockMs: 150 });
  assert.equal(await run("add", ...BASE), 1);
  assert.equal(err.join(""), "the lesson store is busy (another process holds its lock); try again in a moment\n");
  assert.equal(await run("remove", "L-1"), 1);
  assert.throws(() => L.addLesson(dir, { stage: "build", kind: "idea", title: "t", what: "w", fix: "f" }, { source: "console", lockMs: 100 }), (e) => e instanceof L.LessonError && e.code === 1);
  assert.equal(L.listLessons(dir).length, 1, "nothing written");
});

test("store share: each agent or product-lead source adds at most LIMITS.agentDay a day across all products, and such sessions fill at most part of the store; the Director is never blocked", () => {
  const dir = tmp();
  const add = (source, product, now = T0) => L.addLesson(dir, { stage: "build", kind: "failure", title: "Loop", what: "w", fix: "f", product }, { source, known: ["notes", "pantry"], now });
  for (let i = 0; i < L.LIMITS.agentDay; i++) add("agent", i % 2 ? "notes" : undefined);
  for (const product of ["notes", "pantry", undefined]) assert.throws(() => add("agent", product), (e) => e.code === 1 && e.message.startsWith("agent has recorded 20 lessons today; that is the daily limit"), "another --product does not evade the limit");
  add("product-lead", "notes");
  add("agent", "notes", new Date("2026-12-31T09:00:00Z"));
  add("console", "notes");
  add("director-terminal", "notes");
  // Old Product Lead lines count as product-lead, whatever their product.
  appendFileSync(L.lessonPaths(dir).file, Array.from({ length: 18 }, (_, i) => JSON.stringify({ id: `L-${900 + i}`, ts: T0.toISOString(), stage: "build", kind: "idea", product: "pantry", title: "t", what: "w", fix: "f", source: "planner", commit: "unknown" })).join("\n") + "\n");
  add("product-lead");
  assert.throws(() => add("product-lead", "notes"), /product-lead has recorded 20 lessons today/);
});

// The line addLesson writes for INPUT as id L-1 (the next id in a fresh store), with its newline.
const INPUT = { stage: "build", kind: "failure", title: "Edge", what: "w", fix: "f" };
const candidateBytes = (source) => Buffer.byteLength(`${JSON.stringify({ v: 1, id: "L-1", ts: T0.toISOString(), ...INPUT, source, commit: "unknown" })}\n`);

test("store size at the boundary: the 4 MB check counts the lesson being added", () => {
  for (const [extra, ok] of [[0, true], [1, false]]) {
    const dir = tmp();
    const p = L.lessonPaths(dir);
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    // Padding that is not a lesson: only its bytes count.
    const pad = L.LIMITS.storeBytes - candidateBytes("console") + extra;
    writeFileSync(p.file, `${"x".repeat(pad - 1)}\n`, { mode: 0o600 });
    const add = () => L.addLesson(dir, INPUT, { source: "console", now: T0 });
    if (ok) {
      assert.equal(add().id, "L-1");
      assert.equal(statSync(p.file).size, L.LIMITS.storeBytes, "exactly full");
      assert.throws(() => L.addLesson(dir, INPUT, { source: "console", now: T0 }), /the lesson store is full/);
    } else {
      assert.throws(add, (e) => e.code === 1 && /the lesson store is full/.test(e.message));
      assert.equal(statSync(p.file).size, pad);
    }
  }
});

test("agent share at the boundary: the half-store check counts the lesson being added; the Director is not limited by it", () => {
  const half = L.LIMITS.storeBytes * L.LIMITS.agentShare;
  for (const [extra, ok] of [[0, true], [1, false]]) {
    const dir = tmp();
    const p = L.lessonPaths(dir);
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    // One old agent lesson (another day) sized so that it and the new lesson fill exactly half the store (+ extra).
    const shell = (n) => JSON.stringify({ id: "L-999999", ts: "2026-01-01T00:00:00.000Z", stage: "build", kind: "idea", title: "t", what: "x".repeat(n), fix: "f", source: "agent", commit: "unknown" });
    const n = half - candidateBytes("agent") + extra - (Buffer.byteLength(shell(0)) + 1);
    writeFileSync(p.file, `${shell(n)}\n`, { mode: 0o600 });
    const add = () => L.addLesson(dir, INPUT, { source: "agent", now: T0 });
    if (ok) assert.equal(add().id, "L-1");
    else {
      assert.throws(add, (e) => e.code === 1 && /fill their share of the store \(50%\)/.test(e.message));
      assert.equal(L.addLesson(dir, INPUT, { source: "director-terminal", now: T0 }).id, "L-1", "the Director still records");
    }
  }
});

test("bulk remove: the Director removes everything one agent source recorded since a day; agents and bad values refused", async () => {
  const dir = tmp();
  const add = (source, ts) => L.addLesson(dir, { stage: "build", kind: "failure", title: "t", what: "w", fix: "f" }, { source, now: new Date(ts) });
  add("agent", "2026-12-28T10:00:00Z"); // L-1
  add("agent", "2026-12-29T10:00:00Z"); // L-2
  add("product-lead", "2026-12-29T11:00:00Z"); // L-3
  add("console", "2026-12-29T12:00:00Z"); // L-4
  add("agent", "2026-12-30T10:00:00Z"); // L-5
  const c = cli(dir);
  assert.equal(await c.run("remove", "--from", "agent", "--since", "2026-12-29", "--reason", "a looping session"), 0, c.err());
  assert.equal(c.out(), "L-2 L-5 removed\n");
  assert.deepEqual(L.listLessons(dir).map((l) => l.id), ["L-4", "L-3", "L-1"]);
  assert.deepEqual(audit(dir).slice(-2).map((a) => [a.action, a.id, a.reason, a.v]), [["remove", "L-2", "a looping session", 1], ["remove", "L-5", "a looping session", 1]]);
  c.reset();
  assert.equal(await c.run("remove", "--from", "planner", "--since", "2026-01-01"), 0);
  assert.equal(c.out(), "L-3 removed\n", "an older name counts");
  c.reset();
  assert.equal(await c.run("remove", "--from", "agent", "--since", "2026-01-01"), 0);
  assert.equal(c.out(), "L-1 removed\n");
  c.reset();
  assert.equal(await c.run("remove", "--from", "agent", "--since", "2026-01-01"), 0);
  assert.equal(c.out(), "no lesson matched\n");
  for (const args of [["--from", "console", "--since", "2026-01-01"], ["--from", "agent", "--since", "yesterday"], ["--from", "agent"], ["L-4", "--from", "agent", "--since", "2026-01-01"]]) {
    c.reset();
    assert.equal(await c.run("remove", ...args), 2, args.join(" "));
  }
  const a = cli(dir, { env: { STUDIO_AGENT: "1" } });
  assert.equal(await a.run("remove", "--from", "agent", "--since", "2026-01-01"), 2);
  assert.throws(() => L.removeLessonsFrom(dir, { from: "agent", since: "2026-01-01", source: "agent" }), /only the Director/);
  assert.deepEqual(L.listLessons(dir).map((l) => l.id), ["L-4"]);
});

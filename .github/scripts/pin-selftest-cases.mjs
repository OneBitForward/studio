// Cases for the pinned-actions check, run by check-pinned-actions.selftest.mjs in CI and by
// test/workflow-pins.test.js under node:test. Each function returns how many cases it ran.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCheck } from "./check-pinned-actions.mjs";
import * as F from "./pin-fixtures.mjs";

const CLI = fileURLToPath(new URL("./check-pinned-actions.mjs", import.meta.url));
const { SHA } = F;
const good = `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@${SHA}\n`;
const bad = `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@v4\n`;
const usesLocal = (p) => `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ${p}\n`;
const composite = (inner) => `name: x\nruns:\n  using: composite\n  steps:\n${inner}\n`;

function codes(r) {
  return r.problems.map((p) => p.code);
}

export function selftestText(pins) {
  for (const f of F.pass) assert.deepEqual(pins.scanText(f.text, { kind: f.kind }).problems, [], `should pass: ${f.name}`);
  for (const f of F.passBytes) assert.deepEqual(pins.scanText(f.bytes).problems, [], `should pass: ${f.name}`);
  for (const f of [...F.fail, ...F.failBytes]) {
    const c = codes(pins.scanText(f.text ?? f.bytes, { kind: f.kind }));
    assert.ok(c.length > 0, `should fail: ${f.name}`);
    if (f.code) assert.ok(c.includes(f.code), `should fail with ${f.code}: ${f.name} (got ${c.join(", ")})`);
  }
  return F.pass.length + F.passBytes.length + F.fail.length + F.failBytes.length;
}

// Directory cases: each builds a small repository and expects the listed problem codes (empty = clean).
export function selftestTree(pins) {
  const root = mkdtempSync(join(tmpdir(), "pinned-"));
  let n = 0;
  try {
    const repo = (name, files, links = {}) => {
      const r = join(root, name);
      mkdirSync(r, { recursive: true });
      for (const [rel, text] of Object.entries(files)) {
        const p = join(r, rel);
        mkdirSync(dirname(p), { recursive: true });
        if (text !== null) writeFileSync(p, text);
      }
      for (const [rel, target] of Object.entries(links)) {
        mkdirSync(dirname(join(r, rel)), { recursive: true });
        symlinkSync(target, join(r, rel));
      }
      return r;
    };
    const expect = (r, want, why, opts) => {
      const got = [...new Set(codes(pins.scanRepo(r, opts)))].sort();
      assert.deepEqual(got, [...want].sort(), why);
      n++;
    };
    expect(repo("clean", { ".github/workflows/a.yml": good, ".github/workflows/b.yaml": good, ".github/workflows/README.md": "uses: x@v1" }), [], "clean repository");
    expect(repo("nested", { ".github/workflows/a.yml": good, ".github/workflows/sub/deeper/b.yaml": bad }), ["unpinned"], "nested workflow is scanned");
    const notes = pins.scanRepo(join(root, "nested")).notes.map((x) => x.code);
    assert.deepEqual(notes, ["nested-workflow"], "nested workflow is reported as a note");
    expect(repo("comp", { ".github/workflows/a.yml": good, ".github/actions/x/action.yml": composite(`    - uses: actions/checkout@v4`) }), ["unpinned"], "action under .github/actions is scanned");
    expect(repo("local-ok", { ".github/workflows/a.yml": usesLocal("./tools/act"), "tools/act/action.yaml": composite(`    - uses: actions/checkout@${SHA}`) }), [], "local action inside the repository");
    expect(repo("local-bad-inner", { ".github/workflows/a.yml": usesLocal("./tools/act"), "tools/act/action.yml": composite(`    - uses: actions/checkout@main`) }), ["unpinned"], "local action with an unpinned inner step");
    expect(repo("local-missing", { ".github/workflows/a.yml": usesLocal("./tools/none") }), ["local-target"], "missing local action");
    expect(repo("local-no-meta", { ".github/workflows/a.yml": usesLocal("./tools/act"), "tools/act/index.js": "" }), ["local-target"], "local directory without action.yml");
    expect(repo("local-file", { ".github/workflows/a.yml": usesLocal("./tools/act"), "tools/act": "x" }), ["local-target"], "local reference to a file");
    expect(repo("local-meta-dir", { ".github/workflows/a.yml": usesLocal("./tools/act"), "tools/act/action.yml/x": "" }), ["local-target"], "action.yml that is a directory");
    expect(repo("local-bad-bytes", { ".github/workflows/a.yml": usesLocal("./tools/act"), "tools/act/action.yml": "name: x\0" }), ["nul-byte"], "unscannable local action");
    expect(repo("local-escape", { ".github/workflows/a.yml": usesLocal("./../x") }), ["unpinned"], "local reference escaping the repository");
    expect(repo("cycle", {
      ".github/workflows/a.yml": usesLocal("./a"),
      "a/action.yml": composite("    - uses: ./b"),
      "b/action.yml": composite(`    - uses: ./a\n    - uses: actions/checkout@${SHA}`),
    }), [], "local action cycle terminates");
    expect(repo("cycle-bad", {
      ".github/workflows/a.yml": usesLocal("./a"),
      "a/action.yml": composite("    - uses: ./b"),
      "b/action.yml": composite("    - uses: ./a\n    - uses: actions/checkout@v4"),
    }), ["unpinned"], "local action cycle still reports an unpinned step");
    expect(repo("local-wf", {
      ".github/workflows/a.yml": "on: push\njobs:\n  a:\n    uses: ./.github/workflows/b.yml\n",
      ".github/workflows/b.yml": "on: workflow_call\njobs:\n  b:\n    runs-on: x\n    steps:\n      - run: true\n",
    }), [], "local reusable workflow");
    expect(repo("local-wf-missing", { ".github/workflows/a.yml": "on: push\njobs:\n  a:\n    uses: ./.github/workflows/none.yml\n" }), ["local-target"], "missing local reusable workflow");
    expect(repo("local-wf-dir", { ".github/workflows/a.yml": "on: push\njobs:\n  a:\n    uses: ./.github/workflows/d.yml\n", ".github/workflows/d.yml/x": "" }), ["local-target"], "local reusable workflow that is a directory");
    // Docker actions that build from a Dockerfile are refused whatever the Dockerfile holds or where it is
    // (the shapes and Dockerfile bodies the security gate used to get past the old Dockerfile parser).
    const dockerAction = (image) => `name: x\nruns:\n  using: docker\n  image: ${image}\n`;
    const D0 = "0".repeat(64);
    const bodies = [
      `FROM alpine@sha256:${D0}\n`,
      "FROM scratch\nRUN <<EOF\nFROM scratch AS alpine:latest\nEOF\nFROM alpine:latest\n",
      "#!/usr/bin/env buildctl\n# syntax=evil/frontend:latest\nFROM scratch\n",
      "// syntax=evil/frontend:latest\nFROM scratch\n",
      "FROM \\\n alpine:latest\n",
      `FROM alpine@sha256:${D0}\nRUN --mount=type=bind,FROM=alpine:latest true\n`,
      `FROM alpine@sha256:${D0}\nRUN --mount=type=bind,"from=alpine:latest" true\n`,
    ];
    bodies.forEach((body, i) => {
      expect(repo(`df-body-${i}`, { ".github/workflows/a.yml": good, ".github/actions/d/action.yml": dockerAction("Dockerfile"), ".github/actions/d/Dockerfile": body }), ["dockerfile-action"], `Dockerfile action refused (body ${i})`);
    });
    const shapes = {
      dotslash: [{ "act/action.yml": dockerAction("./Dockerfile"), "act/Dockerfile": bodies[0] }],
      sub: [{ "act/action.yml": dockerAction("sub/x.Dockerfile"), "act/sub/x.Dockerfile": bodies[0] }],
      upper: [{ "act/action.yml": dockerAction("DOCKERFILE"), "act/DOCKERFILE": bodies[0] }],
      dd: [{ "act/action.yml": dockerAction("../Dockerfile"), "Dockerfile": bodies[0] }],
      dir: [{ "act/action.yml": dockerAction("Dockerfile"), "act/Dockerfile/x": "" }],
      missing: [{ "act/action.yml": dockerAction("Dockerfile") }],
      noimage: [{ "act/action.yml": "name: x\nruns:\n  using: docker\n", "act/Dockerfile": bodies[0] }],
      link: [{ "act/action.yml": dockerAction("Dockerfile"), "real": bodies[0] }, { "act/Dockerfile": "real" }],
      linkdir: [{ "act/action.yml": dockerAction("sub/Dockerfile"), "real/Dockerfile": bodies[0] }, { "act/sub": "real" }],
    };
    for (const [name, [files, links = {}]] of Object.entries(shapes)) {
      const r = repo(`df-${name}`, { ".github/workflows/a.yml": usesLocal("./act"), ...files });
      for (const [rel, target] of Object.entries(links)) symlinkSync(join(r, target), join(r, rel));
      const got = codes(pins.scanRepo(r));
      assert.ok(got.includes("dockerfile-action"), `Dockerfile action refused (${name}): ${got.join(", ")}`);
      n++;
    }
    expect(repo("df-pinned", { ".github/workflows/a.yml": good, ".github/actions/d/action.yml": dockerAction(`docker://alpine@sha256:${D0}`) }), [], "Docker action from a digest-pinned image");
    // names that a case-insensitive or width-folding checkout stores as one file: the twin that is not
    // referenced could replace the one that was scanned, so any collision in a listed directory fails
    const okAct = composite(`    - uses: actions/checkout@${SHA}`);
    const badAct = composite("    - uses: actions/checkout@v4");
    expect(repo("nc-fullwidth", { ".github/workflows/a.yml": usesLocal("./tools/foo"), "tools/foo/action.yml": okAct, "tools/\uff46oo/action.yml": badAct }), ["name-collision"], "fullwidth twin of a local action directory");
    expect(repo("nc-above", { ".github/workflows/a.yml": usesLocal("./x/tools/act"), "x/tools/act/action.yml": okAct, "x/\uff54ools/act/action.yml": badAct }), ["name-collision"], "collision one level above the referenced directory");
    expect(repo("nc-wf", { ".github/workflows/a.yml": good, ".github/workflows/\uff41.yml": good }), ["name-collision"], "fullwidth twin of a workflow file");
    // An ASCII case twin or the Kelvin sign can only be created on a case-sensitive file system (Linux CI).
    const probe = repo("nc-probe", { "a": "", "A": "" });
    if (readdirSync(probe).length === 2) {
      expect(repo("nc-case", { ".github/workflows/a.yml": usesLocal("./tools/Foo"), "tools/Foo/action.yml": okAct, "tools/foo/action.yml": badAct }), ["name-collision"], "ASCII case twin of a local action directory");
      expect(repo("nc-kelvin", { ".github/workflows/a.yml": usesLocal("./tools/key"), "tools/key/action.yml": okAct, "tools/\u212aey/action.yml": badAct }), ["name-collision"], "Kelvin sign twin");
      expect(repo("nc-workflows", { ".github/workflows/a.yml": good, ".github/Workflows/a.yml": bad }), ["name-collision"], "two workflows directories");
    }
    // symbolic links and odd directories
    const linked = repo("link-file", { ".github/workflows/a.yml": good });
    symlinkSync(join(linked, ".github/workflows/a.yml"), join(linked, ".github/workflows/b.yml"));
    expect(linked, ["symlink"], "symlinked workflow file");
    const realActions = repo("elsewhere", { "x/action.yml": composite("    - uses: actions/checkout@v4") });
    expect(repo("link-actions", { ".github/workflows/a.yml": good }, { ".github/actions": join(realActions, "") }), ["not-a-directory"], "symlinked .github/actions");
    expect(repo("link-workflows", {}, { ".github/workflows": join(root, "clean/.github/workflows") }), ["not-a-directory"], "symlinked .github/workflows");
    expect(repo("link-github", {}, { ".github": join(root, "clean/.github") }), ["not-a-directory"], "symlinked .github");
    expect(repo("file-actions", { ".github/workflows/a.yml": good, ".github/actions": "x" }), ["not-a-directory"], "a .github/actions that is a file");
    expect(repo("link-local", { ".github/workflows/a.yml": usesLocal("./tools/act") }, { "tools/act": join(root, "local-ok/tools/act") }), ["local-target"], "local action through a symlinked directory");
    expect(repo("link-local-meta", { ".github/workflows/a.yml": usesLocal("./tools/act") }, { "tools/act/action.yml": join(root, "local-ok/tools/act/action.yaml") }), ["local-target"], "symlinked action.yml");
    expect(repo("no-workflows", { "README.md": "" }), ["missing"], "repository without .github");
    expect(repo("big", { ".github/workflows/a.yml": "# " + "x".repeat(1024 * 1024 + 1) }), ["too-large"], "oversized file");
    expect(repo("deep", { [".github/workflows/" + "d/".repeat(pins.LIMITS.maxDepth + 1) + "a.yml"]: good }), ["too-deep"], "nesting limit fails closed");
    const many = {};
    for (let i = 0; i <= pins.LIMITS.maxFiles; i++) many[`.github/workflows/w${i}.yml`] = good;
    expect(repo("many", many), ["too-many-files"], "file count limit fails closed");
    // workflowsDir override (rendered templates outside the repository)
    const out = repo("render", { "a.yml": good });
    expect(join(root, "clean"), [], "workflowsDir override", { workflowsDir: out });
    expect(join(root, "clean"), ["missing"], "missing workflowsDir", { workflowsDir: join(root, "none") });
    // the command: exit codes and argument forms
    const exit = (args, cwd) => {
      try {
        execFileSync(process.execPath, [CLI, ...args], { stdio: "pipe", cwd });
        return 0;
      } catch (e) {
        return e.status;
      }
    };
    assert.equal(exit([join(root, "clean/.github/workflows")]), 0, "cli: clean repository");
    assert.equal(exit([join(root, "comp/.github/workflows")]), 1, "cli: bad composite action");
    assert.equal(exit([join(root, "nested/.github/workflows")]), 1, "cli: bad nested workflow");
    assert.equal(exit([], join(root, "clean")), 0, "cli: no argument scans the current directory");
    assert.equal(exit([], join(root, "cycle-bad")), 1, "cli: no argument, bad repository");
    assert.equal(exit([out], join(root, "clean")), 0, "cli: other directory");
    assert.equal(runCheck(pins, ".github/workflows", join(root, "local-missing")).code, 1);
    assert.match(runCheck(pins, undefined, join(root, "nested")).out[0], /^note: /);
    n += 8;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return n;
}


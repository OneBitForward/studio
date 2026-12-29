import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as pins from "../lib/workflow-pins.js";
import { HarnessDependencyError, loadWorkflowPins, yamlLocation } from "../lib/workflow-pins-loader.js";
import { selftestText, selftestTree } from "../.github/scripts/pin-selftest-cases.mjs";
import { SHA, DIGEST } from "../.github/scripts/pin-fixtures.mjs";

const CLI = resolve(".github/scripts/check-pinned-actions.mjs");

test("every file fixture passes or fails as declared", () => {
  assert.ok(selftestText(pins) > 100);
});

test("repository, local action, symlink, limit and command cases", () => {
  assert.ok(selftestTree(pins) > 30);
});

test("this repository and the rendered templates pass with no false failures", () => {
  const own = pins.scanRepo(resolve("."));
  assert.deepEqual(own.problems, []);
  assert.ok(own.uses.length > 20);
  assert.ok(own.uses.every((u) => u.pinned));
  assert.ok(own.uses.some((u) => u.kind === "local-workflow"));
  const dir = mkdtempSync(join(tmpdir(), "pins-render-"));
  try {
    for (const name of ["studio-quality.yml", "studio-security.yml"]) {
      const src = spawnSync("sed", ["-e", `s/__STUDIO_SHA__/${SHA}/`, "-e", "s/__STUDIO_VERSION__/v0.0.0/", `templates/product-repo/.github/workflows/${name}`], { encoding: "utf8" }).stdout;
      writeFileSync(join(dir, name), src);
    }
    assert.deepEqual(pins.scanRepo(resolve("."), { workflowsDir: dir }).problems, []);
    const raw = pins.scanRepo(resolve("templates/product-repo"));
    assert.equal(raw.problems.length, 2, "unrendered placeholders fail");
    assert.ok(raw.problems.every((p) => p.code === "unpinned" && /__STUDIO_SHA__/.test(p.message)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scanText reports value, kind, file and line for each reference", () => {
  const text = `on: push\njobs:\n  a:\n    uses: o/r/.github/workflows/w.yml@${SHA}\n  b:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@v4\n      - uses: docker://alpine@sha256:${DIGEST}\n`;
  const r = pins.scanText(text, { file: "w.yml" });
  assert.deepEqual(r.uses, [
    { value: `o/r/.github/workflows/w.yml@${SHA}`, kind: "reusable-workflow", file: "w.yml", line: 4, pinned: true },
    { value: "actions/checkout@v4", kind: "action", file: "w.yml", line: 8, pinned: false },
    { value: `docker://alpine@sha256:${DIGEST}`, kind: "docker", file: "w.yml", line: 9, pinned: true },
  ]);
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].line, 8);
  assert.equal(pins.formatProblem(r.problems[0]), `w.yml:8: ${r.problems[0].message}`);
  assert.equal(pins.formatProblem({ file: "x", line: 0, message: "m" }), "x: m");
});

test("classifyUses explains each kind of failure", () => {
  assert.match(pins.classifyUses(null).why, /not a text value/);
  assert.match(pins.classifyUses(`a/b@${SHA.toUpperCase()}`).why, /lowercase/);
  assert.match(pins.classifyUses("a/b@abc1234").why, /short/);
  assert.match(pins.classifyUses("a/b@v1").why, /tag or branch/);
  assert.match(pins.classifyUses("${{ x }}", "job").why, /expression/);
  assert.equal(pins.classifyUses(`a/b/.github/workflows/w.yml@${SHA}`, "job").kind, "reusable-workflow");
  assert.equal(pins.classifyUses("./.github/workflows/w.yml", "job").local, ".github/workflows/w.yml");
  assert.equal(pins.classifyUses("./x/").local, "x");
  assert.equal(pins.classifyUses("./a b").local, undefined);
});

test("decodeSource rejects what a loader may read differently", () => {
  assert.equal(pins.decodeSource(42).problem.code, "bad-input");
  assert.equal(pins.decodeSource("a\rb").problem.code, "unusual-character");
  assert.match(pins.decodeSource("a\rb").problem.message, /carriage return/);
  assert.equal(pins.decodeSource("x\n\0").problem.line, 2);
  assert.equal(pins.decodeSource("x".repeat(pins.LIMITS.maxBytes + 1)).problem.code, "too-large");
  assert.equal(pins.decodeSource("\uFEFFa: 1").text, "a: 1");
  assert.throws(() => pins.scanText("a: 1", { kind: "other" }), /unknown kind/);
});

test("alias expansion is bounded and fails closed", () => {
  // Each level doubles the work; 20 levels would be a million nodes.
  let text = "a0: &a0 {k: v}\n";
  for (let i = 1; i <= 20; i++) text += `a${i}: &a${i} [*a${i - 1}, *a${i - 1}]\n`;
  const r = pins.scanText(text);
  assert.ok(r.problems.some((p) => p.code === "too-complex"));
});

test("the command refuses to run when yaml is not the harness's own copy", () => {
  const root = mkdtempSync(join(tmpdir(), "pins-guard-"));
  try {
    const h = join(root, "harness");
    mkdirSync(join(h, ".github/scripts"), { recursive: true });
    mkdirSync(join(h, "lib"), { recursive: true });
    copyFileSync(CLI, join(h, ".github/scripts/check-pinned-actions.mjs"));
    copyFileSync("lib/workflow-pins.js", join(h, "lib/workflow-pins.js"));
    copyFileSync("lib/workflow-pins-loader.js", join(h, "lib/workflow-pins-loader.js"));
    writeFileSync(join(h, "package.json"), '{"type":"module"}');
    const run = () => spawnSync(process.execPath, [join(h, ".github/scripts/check-pinned-actions.mjs")], { cwd: root, encoding: "utf8" });
    let r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /harness dependencies missing; run `npm ci`/);
    // A yaml package further up (for example committed to a product repository) is refused.
    mkdirSync(join(root, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(root, "node_modules/yaml/package.json"), '{"name":"yaml","version":"9.9.9","main":"index.js"}');
    writeFileSync(join(root, "node_modules/yaml/index.js"), "throw new Error('foreign yaml was loaded')");
    r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /resolves outside the harness folder/);
    assert.doesNotMatch(r.stderr, /foreign yaml was loaded/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the loader proves yaml is the harness's own copy and reports a missing install as a catchable error", async () => {
  const mod = await loadWorkflowPins();
  assert.equal(typeof mod.scanRepo, "function");
  assert.match(yamlLocation(), /node_modules[\\/]yaml[\\/]/);
  const root = mkdtempSync(join(tmpdir(), "pins-loader-"));
  try {
    mkdirSync(join(root, "h/lib"), { recursive: true });
    assert.throws(() => yamlLocation(join(root, "h")), (e) => e instanceof HarnessDependencyError && e.code === "HARNESS_DEPS_MISSING" && /not verified/.test(e.message));
    mkdirSync(join(root, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(root, "node_modules/yaml/package.json"), '{"name":"yaml","main":"index.js"}');
    writeFileSync(join(root, "node_modules/yaml/index.js"), "");
    assert.throws(() => yamlLocation(join(root, "h")), (e) => e.code === "HARNESS_DEPS_FOREIGN");
    // A symbolic link inside the harness that points at a copy elsewhere is refused, both for the
    // package folder and for node_modules itself, even though the real paths would line up.
    // (Fresh harness folders each time: Node caches module resolution per path.)
    rmSync(join(root, "node_modules"), { recursive: true });
    const fake = join(root, "elsewhere/yaml");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, "package.json"), '{"name":"yaml","main":"index.js"}');
    writeFileSync(join(fake, "index.js"), "");
    const harnessAt = (name) => {
      mkdirSync(join(root, name, "lib"), { recursive: true });
      return join(root, name);
    };
    const h2 = harnessAt("h2");
    mkdirSync(join(h2, "node_modules"));
    symlinkSync(fake, join(h2, "node_modules/yaml"));
    assert.throws(() => yamlLocation(h2), (e) => e.code === "HARNESS_DEPS_FOREIGN" && /node_modules[\\/]yaml is a symbolic link/.test(e.message));
    const h3 = harnessAt("h3");
    symlinkSync(join(root, "elsewhere"), join(h3, "node_modules"));
    assert.throws(() => yamlLocation(h3), (e) => e.code === "HARNESS_DEPS_FOREIGN" && /node_modules is a symbolic link/.test(e.message));
    const h4 = harnessAt("h4");
    mkdirSync(join(h4, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(h4, "node_modules/yaml/package.json"), '{"name":"yaml","main":"index.js"}');
    symlinkSync(join(fake, "index.js"), join(h4, "node_modules/yaml/index.js"));
    assert.throws(() => yamlLocation(h4), (e) => e.code === "HARNESS_DEPS_FOREIGN");
    // The installed copy must be the package and version the lockfile names.
    const h5 = harnessAt("h5");
    mkdirSync(join(h5, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(h5, "node_modules/yaml/index.js"), "");
    writeFileSync(join(h5, "package-lock.json"), JSON.stringify({ packages: { "node_modules/yaml": { version: "2.9.1" } } }));
    writeFileSync(join(h5, "node_modules/yaml/package.json"), '{"name":"evil","version":"2.9.1","main":"index.js"}');
    assert.throws(() => yamlLocation(h5), (e) => e.code === "HARNESS_DEPS_MISMATCH");
    const h6 = harnessAt("h6");
    mkdirSync(join(h6, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(h6, "node_modules/yaml/index.js"), "");
    writeFileSync(join(h6, "package-lock.json"), JSON.stringify({ packages: { "node_modules/yaml": { version: "2.9.1" } } }));
    writeFileSync(join(h6, "node_modules/yaml/package.json"), '{"name":"yaml","version":"2.9.0","main":"index.js"}');
    assert.throws(() => yamlLocation(h6), (e) => e.code === "HARNESS_DEPS_MISMATCH" && /yaml 2.9.1/.test(e.message));
    const h7 = harnessAt("h7");
    mkdirSync(join(h7, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(h7, "node_modules/yaml/index.js"), "");
    writeFileSync(join(h7, "node_modules/yaml/package.json"), '{"name":"yaml","version":"2.9.1","main":"index.js"}');
    assert.throws(() => yamlLocation(h7), (e) => e.code === "HARNESS_DEPS_MISMATCH" && /unknown version/.test(e.message));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nothing the dashboard or the CLI loads at startup imports the scan module statically", () => {
  const files = [...readdirSync("lib").map((f) => `lib/${f}`), ...readdirSync("dashboard").map((f) => `dashboard/${f}`)].filter((f) => /\.(m?js)$/.test(f) && f !== "lib/workflow-pins.js");
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /^\s*import\s[^;]*["'][^"']*workflow-pins\.js["']/m, `${f} must load workflow-pins.js through the loader`);
    assert.doesNotMatch(src, /^\s*import\s[^;]*["']yaml["']/m, `${f} must not import yaml statically`);
  }
  assert.match(readFileSync(".github/scripts/check-pinned-actions.mjs", "utf8"), /workflow-pins-loader\.js/);
});

test("the self-test fails unless cases ran, and runs from a path reached through a symbolic link", () => {
  const r = spawnSync(process.execPath, [".github/scripts/check-pinned-actions.selftest.mjs"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ok: [1-9]\d* file fixtures and [1-9]\d* repository/);
  const root = mkdtempSync(join(tmpdir(), "pins-link-"));
  try {
    symlinkSync(resolve("."), join(root, "h"));
    const l = spawnSync(process.execPath, [join(root, "h/.github/scripts/check-pinned-actions.mjs"), join(root, "h/.github/workflows")], { encoding: "utf8" });
    assert.equal(l.status, 0, l.stderr);
    assert.match(l.stdout, /all pinned/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// An in-memory adapter: { path: contents | { symlink } | { type } }; every operation is asynchronous.
function memoryAdapter(files, { failList = [], failRead = [] } = {}) {
  const dirs = new Map([["", new Map()]]);
  for (const [path, value] of Object.entries(files)) {
    const parts = path.split("/");
    let cur = "";
    for (const part of parts.slice(0, -1)) {
      const next = cur ? `${cur}/${part}` : part;
      if (!dirs.has(next)) {
        dirs.set(next, new Map());
        dirs.get(cur).set(part, { name: part, type: "dir" });
      }
      cur = next;
    }
    const name = parts.at(-1);
    const type = typeof value === "string" ? "file" : value.symlink ? "symlink" : value.type;
    dirs.get(cur).set(name, { name, type, size: typeof value === "string" ? Buffer.byteLength(value) : 0 });
  }
  return {
    async list(p) {
      if (failList.includes(p)) throw Object.assign(new Error("x"), { code: "HTTP 502" });
      return dirs.has(p) ? [...dirs.get(p).values()] : null;
    },
    async read(p) {
      if (failRead.includes(p)) throw Object.assign(new Error("x"), { code: "HTTP 502" });
      return Buffer.from(files[p]);
    },
  };
}

test("scanTree gives the same result as scanRepo over the local disk", async () => {
  const sync = pins.scanRepo(resolve("."));
  const viaTree = await pins.scanTree(pins.localAdapter(resolve(".")));
  assert.deepEqual(viaTree, sync);
  await assert.rejects(pins.scanTree({ list() {} }), /needs an adapter/);
});

test("scanTree resolves local actions and workflows through the adapter and fails closed", async () => {
  const wf = (uses) => `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ${uses}\n`;
  const act = (uses) => `runs:\n  using: composite\n  steps:\n    - uses: ${uses}\n`;
  const codes = async (files, opts) => [...new Set((await pins.scanTree(memoryAdapter(files, opts))).problems.map((p) => p.code))].sort();
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act/action.yml": act(`actions/checkout@${SHA}`) }), []);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act/action.yml": act("actions/checkout@v4") }), ["unpinned"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": "on: push\njobs:\n  a:\n    uses: ./.github/workflows/b.yml\n", ".github/workflows/b.yml": wf(`a/b@${SHA}`) }), []);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act": { symlink: "x" } }), ["local-target"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act/action.yml": { symlink: "x" } }), ["local-target"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act/action.yml": { type: "submodule" } }), ["local-target"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf(`a/b@${SHA}`), ".github/workflows/c.yml": { type: "submodule" } }), ["not-a-file"]);
  // a failed read anywhere is `unreadable`, never silently skipped
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act/action.yml": act(`a/b@${SHA}`) }, { failList: ["tools/act"] }), ["unreadable"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act/action.yml": act(`a/b@${SHA}`) }, { failList: ["tools"] }), ["unreadable"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf("./tools/act"), "tools/act/action.yml": act(`a/b@${SHA}`) }, { failRead: ["tools/act/action.yml"] }), ["unreadable"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf(`a/b@${SHA}`) }, { failList: [".github/workflows"] }), ["unreadable"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf(`a/b@${SHA}`) }, { failList: [""] }), ["unreadable"]);
  assert.deepEqual(await codes({ ".github/workflows/a.yml": wf(`a/b@${SHA}`) }, { failRead: [".github/workflows/a.yml"] }), ["unreadable"]);
  // a listing that is not a list, or holds a name with a slash, is unreadable
  const bad = (value) => ({ list: async (p) => (p === ".github/workflows" ? value : [{ name: p === "" ? ".github" : "workflows", type: "dir" }]), read: async () => "" });
  assert.deepEqual((await pins.scanTree(bad({ x: 1 }))).problems.map((p) => p.code), ["unreadable"]);
  assert.deepEqual((await pins.scanTree(bad([{ name: "../a.yml", type: "file" }]))).problems.map((p) => p.code), ["unreadable"]);
  // a directory that vanishes between the stat and the listing
  const gone = { list: async (p) => (p === "" ? [{ name: ".github", type: "dir" }] : p === ".github" ? [{ name: "workflows", type: "dir" }] : null), read: async () => "" };
  assert.match((await pins.scanTree(gone)).problems[0].message, /cannot be read \(gone\)/);
});

test("tree scan limits and local read errors fail closed", async () => {
  // more directory entries than LIMITS.maxEntries
  const many = { ".github/workflows/a.yml": `on: push\njobs: {}\n` };
  for (let i = 0; i <= pins.LIMITS.maxEntries; i++) many[`.github/workflows/n${i}.md`] = "x";
  const r = await pins.scanTree(memoryAdapter(many));
  assert.ok(r.problems.some((p) => p.code === "too-many-files" && /directory entries/.test(p.message)));
  // a directory the local adapter cannot list is unreadable (skipped when running as root)
  if (process.getuid && process.getuid() !== 0) {
    const root = mkdtempSync(join(tmpdir(), "pins-perm-"));
    try {
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      writeFileSync(join(root, ".github/workflows/a.yml"), "on: push\njobs: {}\n");
      chmodSync(join(root, ".github/workflows"), 0o000);
      const res = pins.scanRepo(root);
      assert.ok(res.problems.some((p) => p.code === "unreadable" && /EACCES/.test(p.message)), JSON.stringify(res.problems));
      chmodSync(join(root, ".github/workflows"), 0o700);
      assert.throws(() => pins.localAdapter(root).read(".github"), /not a regular file/);
    } finally {
      chmodSync(join(root, ".github/workflows"), 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("name collisions fail through the adapter: case, Kelvin sign, fullwidth, exact duplicates, one level up", async () => {
  const okAct = `runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@${SHA}\n`;
  const badAct = okAct.replace(`@${SHA}`, "@v4");
  const wf = (uses) => `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ${uses}\n`;
  const scan = async (files) => pins.scanTree(memoryAdapter(files));
  const cases = [
    ["case", { ".github/workflows/a.yml": wf("./tools/Foo"), "tools/Foo/action.yml": okAct, "tools/foo/action.yml": badAct }, "tools", /"Foo" and "foo"/],
    ["kelvin", { ".github/workflows/a.yml": wf("./tools/key"), "tools/key/action.yml": okAct, "tools/\u212Aey/action.yml": badAct }, "tools", /"key" and "\u212Aey"/],
    ["fullwidth", { ".github/workflows/a.yml": wf("./tools/foo"), "tools/foo/action.yml": okAct, "tools/\uFF46oo/action.yml": badAct }, "tools", /"foo" and "\uFF46oo"/],
    ["one level up", { ".github/workflows/a.yml": wf("./x/tools/act"), "x/tools/act/action.yml": okAct, "x/Tools/act/action.yml": badAct }, "x", /"tools" and "Tools"/],
    ["root", { ".github/workflows/a.yml": wf("./Tools/act"), "Tools/act/action.yml": okAct, "tools/act/action.yml": badAct }, ".", /directory "\." holds/],
    ["workflows dirs", { ".github/workflows/a.yml": wf(`a/b@${SHA}`), ".github/Workflows/a.yml": wf("a/b@v1") }, ".github", /"workflows" and "Workflows"/],
    ["action.yml twins", { ".github/workflows/a.yml": wf("./act"), "act/action.yml": okAct, "act/Action.yml": badAct }, "act", /"action\.yml" and "Action\.yml"/],
  ];
  for (const [name, files, dir, want] of cases) {
    const r = await scan(files);
    const hits = r.problems.filter((p) => p.code === "name-collision");
    assert.equal(hits.length, 1, `${name}: ${JSON.stringify(r.problems)}`);
    assert.equal(hits[0].file, dir, name);
    assert.match(hits[0].message, want, name);
  }
  // exact duplicate entries, including two `workflows` directories, and names shown with invisible characters escaped
  const dup = (entries) => ({
    list: async (p) => (p === "" ? [{ name: ".github", type: "dir" }] : p === ".github" ? entries : p.endsWith("workflows") ? [{ name: "a.yml", type: "file", size: 1 }] : null),
    read: async () => "on: push\njobs: {}\n",
  });
  const twice = await pins.scanTree(dup([{ name: "workflows", type: "dir" }, { name: "workflows", type: "dir" }]));
  assert.deepEqual(twice.problems.map((p) => p.code), ["name-collision"]);
  assert.match(twice.problems[0].message, /"workflows" and "workflows"/);
  const hidden = await pins.scanTree(dup([{ name: "workflows", type: "dir" }, { name: "Workflows\u202e", type: "dir" }, { name: "WORKFLOWS", type: "dir" }]));
  assert.deepEqual(hidden.problems.map((p) => p.code), ["name-collision"]);
  assert.match(hidden.problems[0].message, /"workflows" and "WORKFLOWS"/);
  const bidi = await pins.scanTree(dup([{ name: "w\u202ex", type: "dir" }, { name: "W\u202eX", type: "dir" }, { name: "workflows", type: "dir" }]));
  assert.match(bidi.problems[0].message, /"w\\u202ex" and "W\\u202eX"/);
  assert.doesNotMatch(bidi.problems[0].message, /\u202e/);
  // the same tree without the twin is clean
  assert.deepEqual((await scan({ ".github/workflows/a.yml": wf("./tools/Foo"), "tools/Foo/action.yml": okAct })).problems, []);
});

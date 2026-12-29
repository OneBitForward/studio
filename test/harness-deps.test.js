import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkInstalled, checkNode, checkPolicy, tarballUrl } from "../lib/harness-deps.js";

function harness({ dep = "1.2.3", lockDep = "1.2.3", installed = "1.2.3", extra = false, integrity = true } = {}) {
  const d = mkdtempSync(join(tmpdir(), "harness-deps-"));
  writeFileSync(join(d, "package.json"), JSON.stringify({ name: "h", dependencies: { yaml: dep } }));
  const entry = { version: lockDep, ...(integrity ? { integrity: "sha512-x" } : {}) };
  const lock = { lockfileVersion: 3, packages: { "": { dependencies: { yaml: lockDep } }, "node_modules/yaml": entry, "node_modules/@s/opt": { version: "1.0.0", integrity: "sha512-y", optional: true } } };
  writeFileSync(join(d, "package-lock.json"), JSON.stringify(lock));
  if (installed) {
    mkdirSync(join(d, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(d, "node_modules/yaml/package.json"), JSON.stringify({ name: "yaml", version: installed }));
    writeFileSync(join(d, "node_modules/.package-lock.json"), "{}");
  }
  if (extra) {
    mkdirSync(join(d, "node_modules/@evil/pkg"), { recursive: true });
    mkdirSync(join(d, "node_modules/left-pad"), { recursive: true });
  }
  return d;
}

test("a clean install from the lockfile passes", () => {
  const d = harness();
  try {
    assert.deepEqual(checkInstalled(d), { ok: true, count: 2, problems: [] });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("missing, wrong-version, extra, unpinned and symlinked packages fail", () => {
  const cases = [
    [{ installed: null }, /yaml is missing/],
    [{ installed: "1.2.4" }, /yaml is 1.2.4, the lockfile wants 1.2.3/],
    [{ extra: true }, /@evil\/pkg is installed but not in package-lock.json/],
    [{ dep: "^1.2.3", lockDep: "^1.2.3" }, /not pinned to an exact version/],
    [{ dep: "1.2.3", lockDep: "1.2.4", installed: "1.2.4" }, /does not match package-lock.json/],
    [{ integrity: false }, /no integrity hash/],
  ];
  for (const [opts, re] of cases) {
    const d = harness(opts);
    try {
      const r = checkInstalled(d);
      assert.equal(r.ok, false);
      assert.ok(r.problems.some((p) => re.test(p)), `${re}: ${r.problems.join(" | ")}`);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }
  const d = harness({ installed: null });
  try {
    mkdirSync(join(d, "elsewhere/yaml"), { recursive: true });
    writeFileSync(join(d, "elsewhere/yaml/package.json"), '{"name":"yaml","version":"1.2.3"}');
    mkdirSync(join(d, "node_modules"));
    symlinkSync(join(d, "elsewhere/yaml"), join(d, "node_modules/yaml"));
    assert.match(checkInstalled(d).problems.join(" "), /symbolic link/);
    writeFileSync(join(d, "package.json"), JSON.stringify({ dependencies: {} }));
    assert.match(checkInstalled(d).problems.join(" "), /in package-lock.json but not package.json/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
  const empty = mkdtempSync(join(tmpdir(), "harness-deps-"));
  try {
    assert.match(checkInstalled(empty).problems[0], /cannot read/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("the command prints one line and exits by result", () => {
  const ok = spawnSync(process.execPath, ["lib/harness-deps.js"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /match package-lock.json/);
  const d = harness({ installed: "0.0.1", extra: true, integrity: false, dep: "^1" });
  try {
    const bad = spawnSync(process.execPath, [resolve("lib/harness-deps.js"), d], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /and \d+ more/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("canonical tarball URLs, plain and scoped", () => {
  assert.equal(tarballUrl("yaml", "2.9.1"), "https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz");
  assert.equal(tarballUrl("@s/n", "1.0.0"), "https://registry.npmjs.org/@s/n/-/n-1.0.0.tgz");
});

test("an installed package with another name in its package.json fails", () => {
  const d = harness();
  try {
    writeFileSync(join(d, "node_modules/yaml/package.json"), JSON.stringify({ name: "evil", version: "1.2.3" }));
    assert.match(checkInstalled(d).problems.join(" "), /yaml holds a package named "evil"/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a package with its own nested node_modules fails", () => {
  const d = harness();
  try {
    mkdirSync(join(d, "node_modules/yaml/node_modules/hidden"), { recursive: true });
    assert.match(checkInstalled(d).problems.join(" "), /yaml has its own nested node_modules/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

const ENTRY = { version: "2.9.1", resolved: "https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz", integrity: `sha512-${"A".repeat(86)}==` };
const APPROVED = { name: "yaml", version: "2.9.1", reason: "parse workflow files", approvedBy: "Product Director", approved: "2026-12-28", integrity: ENTRY.integrity };
function policyDir(packages, allow = { packages: [APPROVED] }, lockfileVersion = 3) {
  const d = mkdtempSync(join(tmpdir(), "harness-policy-"));
  mkdirSync(join(d, "config"));
  writeFileSync(join(d, "package-lock.json"), JSON.stringify({ lockfileVersion, packages: { "": {}, ...packages } }));
  writeFileSync(join(d, "config/dependencies.json"), JSON.stringify(allow));
  return d;
}

test("the dependency policy accepts the repository's own lockfile and allowlist", () => {
  assert.deepEqual(checkPolicy(resolve(".")), { ok: true, count: 1, problems: [] });
  const d = policyDir({ "node_modules/yaml": ENTRY });
  try {
    assert.equal(checkPolicy(d).ok, true);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("the dependency policy refuses anything the installer does not support or nobody approved", () => {
  const cases = [
    [{ "node_modules/yaml": ENTRY, "node_modules/yaml/node_modules/x": ENTRY }, undefined, /only flat top-level packages/],
    [{ "node_modules/.bin-evil": ENTRY }, undefined, /only flat top-level packages/],
    [{ "node_modules/yaml": { ...ENTRY, resolved: "https://evil.example/yaml-2.9.1.tgz" } }, undefined, /must be resolved from https:\/\/registry.npmjs.org/],
    [{ "node_modules/yaml": { ...ENTRY, integrity: "sha1-abc" } }, undefined, /needs a sha512 integrity hash/],
    [{ "node_modules/yaml": { ...ENTRY, hasInstallScript: true } }, undefined, /has install scripts/],
    [{ "node_modules/yaml": { ...ENTRY, link: true } }, undefined, /linked packages/],
    [{ "node_modules/yaml": ENTRY, "node_modules/left-pad": { ...ENTRY, resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz" } }, undefined, /left-pad: not in config\/dependencies.json/],
    [{ "node_modules/yaml": { ...ENTRY, resolved: "https://registry.npmjs.org/evil/-/evil-2.9.1.tgz" } }, undefined, /resolved URL must be exactly https:\/\/registry.npmjs.org\/yaml\/-\/yaml-2.9.1.tgz/],
    [{ "node_modules/yaml": { ...ENTRY, resolved: "https://registry.npmjs.org/yaml/-/yaml-2.9.0.tgz" } }, undefined, /resolved URL must be exactly/],
    [{ "node_modules/yaml": { ...ENTRY, version: "latest" } }, { packages: [{ ...APPROVED, version: "2.9.1" }] }, /needs an exact version in package-lock.json/],
    [{ "node_modules/yaml": { ...ENTRY, integrity: `sha512-${"B".repeat(86)}==` } }, undefined, /integrity does not match the one approved/],
    [{ "node_modules/yaml": ENTRY }, { packages: [{ ...APPROVED, integrity: undefined }] }, /needs the approved sha512 integrity hash/],
    [{ "node_modules/yaml": { ...ENTRY, version: "2.9.2" } }, undefined, /lockfile has 2.9.2, config\/dependencies.json approves 2.9.1/],
    [{}, undefined, /listed in config\/dependencies.json but not in package-lock.json/],
    [{ "node_modules/yaml": ENTRY }, { packages: [{ ...APPROVED, approvedBy: "an agent" }] }, /approvedBy must be "Product Director"/],
    [{ "node_modules/yaml": ENTRY }, { packages: [{ ...APPROVED, reason: "" }] }, /needs a reason/],
    [{ "node_modules/yaml": ENTRY }, { packages: [{ ...APPROVED, version: "^2" }] }, /needs an exact version/],
    [{ "node_modules/yaml": ENTRY }, { packages: [{ ...APPROVED, approved: "soon" }] }, /approval date/],
    [{ "node_modules/yaml": ENTRY }, { packages: [{ ...APPROVED, name: ".x" }] }, /valid package name/],
    [{ "node_modules/yaml": ENTRY }, { packages: [APPROVED, APPROVED] }, /listed twice/],
    [{ "node_modules/yaml": ENTRY }, {}, /needs a packages list/],
  ];
  for (const [pkgs, allow, re] of cases) {
    const d = policyDir(pkgs, allow);
    try {
      const r = checkPolicy(d);
      assert.equal(r.ok, false, String(re));
      assert.ok(r.problems.some((p) => re.test(p)), `${re}: ${r.problems.join(" | ")}`);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }
  const old = policyDir({ "node_modules/yaml": ENTRY }, undefined, 2);
  try {
    assert.match(checkPolicy(old).problems.join(" "), /lockfileVersion 3/);
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
  const none = mkdtempSync(join(tmpdir(), "harness-policy-"));
  try {
    assert.match(checkPolicy(none).problems[0], /cannot read/);
  } finally {
    rmSync(none, { recursive: true, force: true });
  }
});

test("the Node check compares the running version with engines", () => {
  const d = mkdtempSync(join(tmpdir(), "harness-node-"));
  try {
    writeFileSync(join(d, "package.json"), JSON.stringify({ engines: { node: ">=24" } }));
    assert.equal(checkNode(d, "24.0.0").ok, true);
    assert.equal(checkNode(d, "26.15.1").ok, true);
    assert.match(checkNode(d, "22.11.0").message, /older than the harness needs/);
    writeFileSync(join(d, "package.json"), JSON.stringify({ engines: { node: ">=24.2.1" } }));
    assert.equal(checkNode(d, "24.2.0").ok, false);
    assert.equal(checkNode(d, "24.3.0").ok, true);
    writeFileSync(join(d, "package.json"), JSON.stringify({ engines: { node: "^24" } }));
    assert.match(checkNode(d).message, /must be ">=N"/);
    rmSync(join(d, "package.json"));
    assert.equal(checkNode(d).ok, false);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
  assert.equal(checkNode(resolve(".")).ok, true);
});

test("the command modes: --policy and --node, also through a symbolic link", () => {
  const p = spawnSync(process.execPath, ["lib/harness-deps.js", "--policy"], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /allowed by config\/dependencies.json/);
  const n = spawnSync(process.execPath, ["lib/harness-deps.js", "--node"], { encoding: "utf8" });
  assert.equal(n.status, 0);
  const d = policyDir({ "node_modules/yaml": { ...ENTRY, hasInstallScript: true } });
  const link = mkdtempSync(join(tmpdir(), "harness-link-"));
  try {
    writeFileSync(join(d, "package.json"), JSON.stringify({ dependencies: {} }));
    symlinkSync(resolve("."), join(link, "h"));
    const bad = spawnSync(process.execPath, [join(link, "h/lib/harness-deps.js"), "--policy", d], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /has install scripts/);
    const old = spawnSync(process.execPath, [join(link, "h/lib/harness-deps.js"), "--node", d], { encoding: "utf8" });
    assert.equal(old.status, 1);
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(link, { recursive: true, force: true });
  }
});

test("a node_modules that is a symbolic link or a file fails", () => {
  const d = harness({ installed: null });
  const real = harness();
  try {
    symlinkSync(join(real, "node_modules"), join(d, "node_modules"));
    assert.match(checkInstalled(d).problems[0], /node_modules is a symbolic link/);
    rmSync(join(d, "node_modules"));
    writeFileSync(join(d, "node_modules"), "");
    assert.match(checkInstalled(d).problems[0], /node_modules is not a directory/);
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

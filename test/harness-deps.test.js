import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkInstalled } from "../lib/harness-deps.js";

function harness({ dep = "1.2.3", lockDep = "1.2.3", installed = "1.2.3", extra = false, integrity = true } = {}) {
  const d = mkdtempSync(join(tmpdir(), "harness-deps-"));
  writeFileSync(join(d, "package.json"), JSON.stringify({ name: "h", dependencies: { yaml: dep } }));
  const entry = { version: lockDep, ...(integrity ? { integrity: "sha512-x" } : {}) };
  const lock = { lockfileVersion: 3, packages: { "": { dependencies: { yaml: lockDep } }, "node_modules/yaml": entry, "node_modules/@s/opt": { version: "1.0.0", integrity: "sha512-y", optional: true } } };
  writeFileSync(join(d, "package-lock.json"), JSON.stringify(lock));
  if (installed) {
    mkdirSync(join(d, "node_modules/yaml"), { recursive: true });
    writeFileSync(join(d, "node_modules/yaml/package.json"), JSON.stringify({ version: installed }));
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
    writeFileSync(join(d, "elsewhere/yaml/package.json"), '{"version":"1.2.3"}');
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

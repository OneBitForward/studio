import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");

// The real command links of this machine: Homebrew's and ~/.local/bin's. Missing ones (CI) are skipped.
function realLinks() {
  let prefix = "";
  try { prefix = execFileSync("brew", ["--prefix"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* no brew */ }
  const paths = [prefix && join(prefix, "bin", "studio"), join(homedir(), ".local", "bin", "studio")].filter(Boolean);
  return paths.filter((p) => { try { lstatSync(p); return true; } catch { return false; } });
}
const snapshot = (paths) => Object.fromEntries(paths.map((p) => [p, lstatSync(p).isSymbolicLink() ? readlinkSync(p) : "file"]));
const withoutContext = (env) => { const { NODE_TEST_CONTEXT, ...rest } = env; void NODE_TEST_CONTEXT; return rest; };

test("test runs never re-point the real studio command", { skip: realLinks().length === 0 }, () => {
  const paths = realLinks();
  const before = snapshot(paths);
  const claude = mkdtempSync(join(tmpdir(), "studio-guard-"));
  const base = { ...process.env, STUDIO_CLAUDE_HOME: claude, STUDIO_CONFIG_FILE: join(claude, "none.env"), STUDIO_SKIP_NETWORK_CHECK: "1" };
  // The inherited environment (what the old product-cli test passed), and a helper that only sets STUDIO_TEST.
  const runs = [
    [base, ["link"]],
    [base, ["product", "new", "pantry", "--dry-run"]],
    [{ ...withoutContext(base), STUDIO_TEST: "1" }, ["link"]],
    [{ ...withoutContext(base), STUDIO_TEST: "1" }, ["doctor"]],
  ];
  for (const [env, args] of runs) {
    const r = spawnSync(studio, args, { env, encoding: "utf8", timeout: 120000 });
    if (args[0] === "link") assert.match(r.stdout, /skip {4}the studio command link/, r.stdout + r.stderr);
    assert.deepEqual(snapshot(paths), before, `studio ${args.join(" ")} changed a real link`);
  }
});

test("a test run without STUDIO_BREW_PREFIX skips the command link", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-guard-"));
  const env = withoutContext({ ...process.env, HOME: dir, STUDIO_CLAUDE_HOME: join(dir, "c"), STUDIO_CONFIG_FILE: join(dir, "none.env"), STUDIO_TEST: "1" });
  const r = spawnSync(studio, ["link", "--dry-run"], { env, encoding: "utf8" });
  assert.match(r.stdout, /skip {4}the studio command link/);
  assert.doesNotMatch(r.stdout, /ln -s \S*bin\/studio/);
});

test("a valid prefix with a non-sandbox HOME never writes or removes under that HOME's ~/.local/bin", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-guard-"));
  const fakeRealHome = join(dir, "realhome");
  const prefix = join(dir, "brew");
  const fake = join(dir, "fakebin");
  mkdirSync(join(fakeRealHome, ".local", "bin"), { recursive: true });
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(fake);
  const own = join(fakeRealHome, ".local", "bin", "studio");
  symlinkSync(join(resolve("."), "bin", "studio"), own);
  const path = (process.env.PATH ?? "").split(":").filter((d) => d && !d.includes("homebrew") && !d.includes(".local/bin")).join(":");
  // Case 1: no usable Homebrew bin (not on PATH), so the old code fell back to ~/.local/bin.
  // Case 2: a usable fake Homebrew, so the old link in ~/.local/bin would have been removed.
  writeFileSync(join(fake, "brew"), `#!/bin/sh\n[ "$1" = --prefix ] && printf '%s\\n' '${prefix}'\nexit 0\n`);
  chmodSync(join(fake, "brew"), 0o755);
  const other = join(dir, "other");
  mkdirSync(other);
  symlinkSync(join(dir, "elsewhere"), join(fakeRealHome, ".local", "bin", "x"));
  for (const PATH of [`${fake}:${path}`, `${fake}:${join(prefix, "bin")}:${path}`]) {
    const env = withoutContext({ PATH, HOME: fakeRealHome, STUDIO_TEST: "1", STUDIO_BREW_PREFIX: prefix, STUDIO_CLAUDE_HOME: join(dir, "c"), STUDIO_CONFIG_FILE: join(dir, "none.env") });
    const r = spawnSync(studio, ["link"], { env, encoding: "utf8" });
    assert.equal(lstatSync(own).isSymbolicLink(), true, r.stdout);
    assert.doesNotMatch(r.stdout, /remove /);
    // Declaring a different home as the sandbox does not count either.
    const r2 = spawnSync(studio, ["link"], { env: { ...env, STUDIO_TEST_HOME: other }, encoding: "utf8" });
    assert.equal(lstatSync(own).isSymbolicLink(), true, r2.stdout);
  }
  assert.equal(readlinkSync(own), join(resolve("."), "bin", "studio"));
});

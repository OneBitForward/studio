import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readlinkSync } from "node:fs";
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

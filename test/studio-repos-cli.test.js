import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");
const hasJq = spawnSync("sh", ["-c", "command -v jq"]).status === 0;
const which = (cmd) => {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

// A sandbox: its own config file, a minimal PATH with the real basic tools and node, plus a fake gh.
function sandbox({ gh = "exit 1", env = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-repocli-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "sleep", "jq", "node"]) {
    const p = t === "node" ? process.execPath : which(t);
    if (p) symlinkSync(p, join(bin, t));
  }
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${gh}\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const cfg = join(dir, "machine.local.env");
  writeFileSync(cfg, env);
  const base = { PATH: bin, HOME: dir, STUDIO_CONFIG_FILE: cfg, STUDIO_CLAUDE_HOME: join(dir, "claude"), STUDIO_OS: "macos", STUDIO_HARNESS_REPO: "example-org/studio-example" };
  const run = (...args) => spawnSync(studio, args, { env: base, encoding: "utf8" });
  return { dir, cfg, run };
}

test("repo list, add, remove with validation", () => {
  const sb = sandbox();
  assert.equal(sb.run("repo", "list").stdout, "");
  assert.equal(sb.run("repo", "add", "example-org/example-repo").stdout.trim(), "added example-org/example-repo");
  assert.equal(sb.run("repo", "add", "example-org/second.repo").status, 0);
  assert.equal(sb.run("repo", "add", "example-org/example-repo").stdout.trim(), "already managed: example-org/example-repo");
  assert.equal(sb.run("repo", "list").stdout, "example-org/example-repo\nexample-org/second.repo\n");
  assert.match(readFileSync(sb.cfg, "utf8"), /^STUDIO_REPOS='example-org\/example-repo,example-org\/second\.repo'$/m);
  for (const bad of ["nope", "a/b/c", "a/b;ls", "a/b,c/d", "", "$(id)/x", "a b/c", "a/..", "a/.", "a/.x", "a/-x", "-a/b", "a_b/c", `${"x".repeat(40)}/r`, `a/${"y".repeat(101)}`]) {
    const r = sb.run("repo", "add", bad);
    assert.equal(r.status, 2, bad);
    assert.match(r.stdout, /invalid repository name/);
  }
  assert.equal(sb.run("repo", "remove", "example-org/missing").stdout.trim(), "not managed: example-org/missing");
  const removed = sb.run("repo", "remove", "example-org/example-repo").stdout;
  assert.match(removed, /^removed example-org\/example-repo\nexample-org\/example-repo is no longer monitored/);
  assert.equal(sb.run("repo", "remove", "example-org/second.repo").status, 0);
  assert.equal(sb.run("repo", "list").stdout, "");
  assert.equal(sb.run("repo", "bogus").status, 2);
  assert.equal(sb.run("repo", "add").status, 2);
  assert.equal(sb.run("repo", "list", "x").status, 2);
  assert.equal(sb.run("repo", "check", "a b").status, 2);
});

test("config validates STUDIO_REPOS strictly", () => {
  const sb = sandbox();
  assert.equal(sb.run("config", "set", "STUDIO_REPOS", "a/b,c/d").status, 0);
  assert.equal(sb.run("config", "get", "STUDIO_REPOS").stdout.trim(), "a/b,c/d");
  for (const bad of ["a", "a/b,", ",a/b", "a/b,,c/d", "a/b c/d", "a/b;x/y", "a/b/c", "a/..", "-a/b", "a/.x", Array.from({ length: 21 }, (_, i) => `o/r${i}`).join(",")]) {
    const r = sb.run("config", "set", "STUDIO_REPOS", bad);
    assert.equal(r.status, 2, bad);
    assert.match(r.stdout, /invalid value for STUDIO_REPOS/);
  }
  const twenty = Array.from({ length: 20 }, (_, i) => `o/r${i}`).join(",");
  assert.equal(sb.run("config", "set", "STUDIO_REPOS", twenty).status, 0);
  assert.equal(sb.run("repo", "add", "o/extra").status, 2);
  assert.match(sb.run("repo", "add", "o/extra").stdout, /at most 20/);
  assert.equal(sb.run("config", "set", "STUDIO_REPOS", "").status, 0);
  if (hasJq) {
    const row = JSON.parse(sb.run("config", "list", "--json").stdout).find((r) => r.key === "STUDIO_REPOS");
    assert.equal(row.cliOnly, true);
    assert.equal(row.allowed, null);
  }
});

test("repo check without repos says how to add one", () => {
  const r = sandbox().run("repo", "check");
  assert.equal(r.status, 0);
  assert.match(r.stderr, /studio repo add/);
});

test("repo check without a working gh fails clearly and read-only", () => {
  const sb = sandbox({ env: "STUDIO_REPOS=example-org/example-repo\n", gh: 'echo "gh: not logged in; run gh auth login" >&2; exit 4' });
  const r = sb.run("repo", "check", "--json");
  assert.equal(r.status, 1);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.repos[0].checks[0].id, "gh");
  assert.equal(rep.repos[0].checks[0].fix.command, "gh auth login");
});

test("repo check only issues GET requests through gh api and exits by result", () => {
  const log = (dirName) => join(dirName, "gh.log");
  const sb = sandbox({ env: "STUDIO_REPOS=example-org/example-repo\n" });
  writeFileSync(join(sb.dir, "bin", "gh"), `#!/bin/sh
echo "$*" >> "${log(sb.dir)}"
[ "$1" = api ] && [ "$2" = --method ] && [ "$3" = GET ] || exit 9
case "$4" in
  rate_limit) echo '{"resources":{"core":{"remaining":4000}}}' ;;
  repos/example-org/example-repo) echo '{"default_branch":"main","visibility":"public","private":false}' ;;
  *) echo '{"message":"Not Found","status":"404"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac
`);
  chmodSync(join(sb.dir, "bin", "gh"), 0o755);
  const r = sb.run("repo", "check");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /example-org\/example-repo \(product\): FAIL/);
  const calls = readFileSync(log(sb.dir), "utf8").trim().split("\n");
  assert.ok(calls.length > 5);
  assert.ok(calls.every((c) => c === "api --method GET rate_limit" || c.startsWith("api --method GET repos/example-org/example-repo")), "only reads of the named repository (and the free rate limit)");
  // The full run wrote the cache that doctor reads.
  const d = hasJq ? JSON.parse(sb.run("doctor", "--json").stdout).checks.find((c) => c.id === "repo-example-org-example-repo") : null;
  if (d) {
    assert.equal(d.status, "warn");
    assert.match(d.title, /needs attention/);
    assert.match(d.detail, /fails rules/);
    assert.equal(d.fix, "studio repo check example-org/example-repo");
  }
});

test("doctor: info without repos, not-checked line without a cache, no network", { skip: !hasJq }, () => {
  const none = JSON.parse(sandbox().run("doctor", "--json").stdout).checks.find((c) => c.id === "repos");
  assert.equal(none.status, "info");
  assert.match(none.title, /no managed repositories/);
  const sb = sandbox({ env: "STUDIO_REPOS=example-org/example-repo\n", gh: "exit 1" });
  const c = JSON.parse(sb.run("doctor", "--json").stdout).checks.find((x) => x.id === "repo-example-org-example-repo");
  assert.equal(c.status, "info");
  assert.match(c.detail, /studio repo check/);
});

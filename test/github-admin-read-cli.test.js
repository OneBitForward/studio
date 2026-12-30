// bin/studio plumbing for the read-only GitHub token: `studio repo check` reads github-admin-read from a stub
// secrets backend (keychain backend, fake `security`) and pipes it to node's stdin; gh never sees it, and it is
// in no output, cache or log. `studio doctor` reports it. Token values here are never GitHub-shaped
// fine-grained tokens, so nothing is ever sent over the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, symlinkSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");
const hasJq = spawnSync("sh", ["-c", "command -v jq"]).status === 0;
const which = (cmd) => {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
const INVALID = `studio-test-${"v".repeat(24)}-not-a-github-token`;
const CLASSIC = `ghp_${"T3".repeat(18)}`;

function sandbox({ store = {}, repos = "example-org/example-repo" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-adminread-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "sleep", "jq", "node", "ln", "printf"]) {
    const p = t === "node" ? process.execPath : which(t);
    if (p) symlinkSync(p, join(bin, t));
  }
  const log = join(dir, "calls.log");
  const storeDir = join(dir, "store");
  mkdirSync(storeDir);
  for (const [k, v] of Object.entries(store)) writeFileSync(join(storeDir, k), v);
  const sh = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  sh("security", `
echo "security $*" >> "${log}"
name=""; want=0
while [ $# -gt 0 ]; do case "$1" in -s) name="$2"; shift ;; -w) want=1 ;; esac; shift; done
[ -f "${storeDir}/$name" ] || exit 44
[ "$want" = 1 ] && cat "${storeDir}/$name"; exit 0`);
  // gh records its argv and environment, then fails like a signed-out gh.
  sh("gh", `echo "gh $*" >> "${log}"; env >> "${dir}/gh-env.log"; echo "HTTP 401: Bad credentials" >&2; exit 1`);
  const cfg = join(dir, "machine.local.env");
  writeFileSync(cfg, `STUDIO_SECRETS=keychain\n${repos ? `STUDIO_REPOS=${repos}\n` : ""}STUDIO_STATE_DIR=${join(dir, "state")}\n`);
  const base = { PATH: bin, HOME: dir, STUDIO_CONFIG_FILE: cfg, STUDIO_CLAUDE_HOME: join(dir, "claude"), STUDIO_OS: "macos", STUDIO_HARNESS_REPO: "example-org/studio-example", STUDIO_BIN_DIRS: "", STUDIO_SKIP_NETWORK_CHECK: "1" };
  const run = (...args) => spawnSync(studio, args, { env: base, encoding: "utf8", timeout: 120_000 });
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  return { dir, run, read, calls: () => read("calls.log") };
}

const leaks = (sb, r, value) => [r.stdout, r.stderr, sb.read("gh-env.log"), sb.read("calls.log"), sb.read(".repo-health.json")].filter((t) => t.includes(value));

test("repo check pipes the stored token to node only; it is not used when not fine-grained, and never leaks", () => {
  for (const [value, shape] of [[INVALID, "invalid"], [CLASSIC, "classic"]]) {
    const sb = sandbox({ store: { "studio-github-admin-read": value } });
    const r = sb.run("repo", "check", "--json");
    const report = JSON.parse(r.stdout);
    assert.equal(report.adminToken.shape, shape, r.stderr);
    assert.equal(report.adminToken.used, false);
    assert.match(sb.calls(), /security find-generic-password -s studio-github-admin-read/);
    assert.deepEqual(leaks(sb, r, value), [], shape);
    // gh ran without it: neither in its argv nor its environment
    assert.match(sb.read("gh-env.log"), /GH_PROMPT_DISABLED=1/);
    assert.equal(JSON.parse(sb.read(".repo-health.json")).adminToken.shape, shape);
  }
});

test("no token stored, or no managed repositories: no token, today's report", () => {
  const sb = sandbox();
  const r = sb.run("repo", "check", "--json");
  const report = JSON.parse(r.stdout);
  assert.equal(report.adminToken, undefined);
  assert.match(sb.calls(), /studio-github-admin-read/);
  const none = sandbox({ store: { "studio-github-admin-read": INVALID }, repos: "" });
  none.run("repo", "check", "--json");
  assert.ok(!/studio-github-admin-read/.test(none.calls()), "the secret is not read without managed repositories");
});

test("doctor: github-admin-read row from presence and the last check", { skip: !hasJq }, () => {
  const find = (sb) => JSON.parse(sb.run("doctor", "--json").stdout).checks.find((c) => c.id === "github-admin-read");
  const absent = sandbox();
  const a = find(absent);
  assert.equal(a.status, "info");
  assert.match(a.title, /no read-only GitHub token/);
  assert.match(a.fix, /item named github-admin-read with a credential field/);
  const classic = sandbox({ store: { "studio-github-admin-read": CLASSIC } });
  assert.equal(find(classic).status, "info"); // stored, not checked yet
  const r = classic.run("repo", "check");
  const c = find(classic);
  assert.equal(c.status, "fail");
  assert.match(c.title, /classic token, which can write; it is not used/);
  const d = classic.run("doctor");
  assert.deepEqual(leaks(classic, r, CLASSIC), []);
  assert.ok(!d.stdout.includes(CLASSIC) && !d.stderr.includes(CLASSIC));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync, symlinkSync, readdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");
const hasJq = spawnSync("sh", ["-c", "command -v jq"]).status === 0;
const TOKEN = "T".repeat(300);
const SECRET = "stub-secret-VALUE-5678";

function which(cmd) {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
function script(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

// A sandbox with a minimal PATH of real basic tools plus the stubs asked for.
function sandbox({ stubs = {}, store = { "studio-op-service-account": TOKEN }, env = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-doctor-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "sleep", "jq", "node", "ln"]) {
    const p = which(t);
    if (p) symlinkSync(p, join(bin, t));
  }
  const storeDir = join(dir, "store");
  mkdirSync(storeDir);
  for (const [k, v] of Object.entries(store)) writeFileSync(join(storeDir, k), v);
  script(join(bin, "security"), `
name=""; want=0
while [ $# -gt 0 ]; do case "$1" in -s) name="$2"; shift ;; -w) want=1 ;; esac; shift; done
[ -f "${storeDir}/$name" ] || exit 44
[ "$want" = 1 ] && cat "${storeDir}/$name"; exit 0`);
  script(join(bin, "op"), `
[ "$OP_SERVICE_ACCOUNT_TOKEN" = "${TOKEN}" ] || exit 1
case "$1" in
  whoami) exit 0 ;;
  read) [ -f "${dir}/no-telegram" ] && exit 1; printf '%s' "${SECRET}" ;;
esac`);
  for (const [name, body] of Object.entries(stubs)) script(join(bin, name), body);
  const cfg = join(dir, "machine.local.env");
  writeFileSync(cfg, env);
  const base = { PATH: bin, HOME: dir, STUDIO_CONFIG_FILE: cfg, STUDIO_CLAUDE_HOME: join(dir, "claude"), STUDIO_BIN_DIR: join(dir, "cli-bin"), STUDIO_OS: "macos", STUDIO_BIN_DIRS: "", STUDIO_SKIP_NETWORK_CHECK: "1" };
  const run = (extra, ...args) => spawnSync(studio, args, { env: { ...base, ...extra }, encoding: "utf8" });
  const json = (extra = {}) => {
    const r = run(extra, "doctor", "--json");
    return { ...r, checks: JSON.parse(r.stdout).checks, doc: JSON.parse(r.stdout) };
  };
  return { dir, bin, run, json };
}
const byId = (r, id) => r.checks.find((c) => c.id === id);
// rulesBody and classicBody are shell snippets for the ruleset and classic branch protection endpoints.
const GH_OK = (rulesBody, classicBody = "echo '{}' >&2; exit 1") => `
case "$1" in
  auth) exit 0 ;;
  repo) echo '{"nameWithOwner":"acme/widgets","visibility":"PUBLIC","defaultBranchRef":{"name":"main"}}' ;;
  api) case "$2" in
    */protection/required_status_checks) ${classicBody} ;;
    */rules/branches/*) ${rulesBody} ;;
  esac ;;
esac`;

test("doctor --json has the documented record shape", { skip: !hasJq }, () => {
  const sb = sandbox();
  const r = sb.json();
  assert.equal(typeof r.doc.version, "string");
  assert.equal(r.doc.os, "macos");
  const groups = ["machine", "agents", "local-models", "secrets", "channel", "github", "settings", "costs"];
  const ids = new Set();
  for (const c of r.checks) {
    assert.deepEqual(Object.keys(c).sort(), ["detail", "fix", "group", "id", "manual", "status", "title"]);
    assert.match(c.id, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(groups.includes(c.group), c.group);
    assert.ok(["pass", "warn", "fail", "info"].includes(c.status));
    assert.equal(typeof c.manual, "boolean");
    assert.ok(!ids.has(c.id), `duplicate id ${c.id}`);
    ids.add(c.id);
  }
  const fails = r.checks.filter((c) => c.status === "fail").length;
  assert.equal(r.status === 0, fails === 0, "exit code follows FAIL");
  assert.ok(!r.stdout.includes(SECRET) && !r.stdout.includes(TOKEN));
});

test("doctor text output keeps its format and matches the JSON records", { skip: !hasJq }, () => {
  const sb = sandbox();
  const text = sb.run({}, "doctor").stdout;
  assert.match(text, /^Studio doctor \(studio /);
  assert.match(text, /^INFO {2}os: macos$/m);
  assert.match(text, /^FAIL {2}Homebrew missing {2}-> install from https:\/\/brew\.sh$/m);
  assert.match(text, /^Result: \d+ FAIL$/m);
});

test("doctor --json without jq says so and exits non-zero", () => {
  const sb = sandbox();
  spawnSync("rm", ["-f", join(sb.bin, "jq")]);
  const out = sb.run({}, "doctor", "--json");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /jq is required/);
});

test("telegram-bot-token: readable passes, missing warns with a manual fix, no values leak", { skip: !hasJq }, () => {
  const ok = sandbox().json();
  assert.equal(byId(ok, "telegram-bot-token").status, "pass");
  const sb = sandbox();
  writeFileSync(join(sb.dir, "no-telegram"), "");
  const r = sb.json();
  const c = byId(r, "telegram-bot-token");
  assert.equal(c.status, "warn");
  assert.equal(c.manual, true);
  assert.match(c.fix, /telegram-bot-token/);
  assert.match(c.fix, /credential/);
  for (const out of [r.stdout, r.stderr, sb.run({}, "doctor").stdout]) {
    assert.ok(!out.includes(SECRET));
    assert.ok(!out.includes(TOKEN));
  }
});

test("token shape: a short stored token FAILs without printing it", { skip: !hasJq }, () => {
  const short = "S".repeat(128);
  const sb = sandbox({ store: { "studio-op-service-account": short } });
  const r = sb.json();
  const c = byId(r, "op-token-shape");
  assert.equal(c.status, "fail");
  assert.equal(c.manual, true);
  assert.match(c.detail, /128 characters/);
  assert.match(c.fix, /^printf 'add-generic-password -U -s studio-op-service-account -a %s -w %s\\n' "\$USER" "\$\(pbpaste\)" \| security -i; pbcopy <\/dev\/null$/);
  assert.ok(!/-w "/.test(c.fix), "token is not passed as an argv value to security");
  assert.match(c.detail, /without pressing Enter\. Then copy the token/);
  assert.notEqual(r.status, 0);
  assert.ok(!r.stdout.includes(short));
  assert.ok(!r.stderr.includes(short));
  assert.equal(byId(sandbox().json(), "op-token-shape").status, "pass");
  // Linux uses secret-tool, which reads the secret from stdin; no clipboard involved.
  const lin = sandbox({ store: { "studio-op-service-account": short }, stubs: { "secret-tool": `[ "$1" = lookup ] && printf '%s' "${short}"; exit 0` } }).json({ STUDIO_OS: "linux" });
  const lc = byId(lin, "op-token-shape");
  assert.equal(lc.status, "fail");
  assert.equal(lc.fix, "secret-tool store --label=studio-op-service-account service studio-op-service-account");
  assert.ok(!/pbpaste|pbcopy/.test(lc.fix + lc.detail));
});

test("channel: director id, bun and a real tmux", { skip: !hasJq }, () => {
  let r = sandbox().json();
  assert.equal(byId(r, "director-telegram-id").status, "warn");
  assert.equal(byId(r, "director-telegram-id").manual, true);
  assert.equal(byId(r, "bun").status, "warn");
  assert.equal(byId(r, "tmux").status, "warn");
  const sb = sandbox({ env: "STUDIO_DIRECTOR_TELEGRAM_ID=123456789\n", stubs: { bun: "exit 0", tmux: "exit 0" } });
  r = sb.json();
  assert.equal(byId(r, "director-telegram-id").status, "pass");
  assert.equal(byId(r, "bun").status, "pass");
  assert.equal(byId(r, "tmux").status, "pass");
  // A tmux that lives under a cmux path does not count.
  const sb2 = sandbox({ stubs: { bun: "exit 0" } });
  const shim = join(sb2.dir, "cmux-shims");
  mkdirSync(shim);
  script(join(shim, "tmux"), "exit 0");
  r = sb2.json({ PATH: `${sb2.bin}:${shim}` });
  assert.equal(byId(r, "tmux").status, "warn");
});

test("director id accepts digits only", () => {
  const sb = sandbox();
  assert.equal(sb.run({}, "config", "set", "STUDIO_DIRECTOR_TELEGRAM_ID", "12ab").status, 2);
  assert.equal(sb.run({}, "config", "set", "STUDIO_DIRECTOR_TELEGRAM_ID", "42").status, 0);
});

test("agent logins use claude auth status and codex login status", { skip: !hasJq }, () => {
  const logged = sandbox({ stubs: { claude: 'case "$*" in "auth status") exit 0;; esac; exit 9', codex: 'case "$*" in "login status") exit 0;; esac; exit 9' } });
  let r = logged.json();
  assert.equal(byId(r, "claude-login").status, "pass");
  assert.equal(byId(r, "codex-login").status, "pass");
  const out = sandbox({ stubs: { claude: "exit 1", codex: "exit 1" } }).json();
  for (const id of ["claude-login", "codex-login"]) {
    assert.equal(byId(out, id).status, "warn");
    assert.equal(byId(out, id).manual, true);
  }
  r = sandbox().json();
  assert.equal(byId(r, "claude-login").status, "info");
  assert.equal(byId(r, "codex-login").status, "info");
});

test("github: visibility, and required status checks on the default branch", { skip: !hasJq }, () => {
  const none = sandbox({ stubs: { gh: GH_OK("echo '[]'") } }).json();
  assert.equal(byId(none, "repo-visibility").status, "info");
  assert.match(byId(none, "repo-visibility").title, /acme\/widgets is public/);
  const w = byId(none, "branch-required-checks");
  assert.equal(w.status, "warn");
  assert.equal(w.manual, true);
  assert.match(w.fix, /test check as required/);
  const empty = sandbox({ stubs: { gh: GH_OK(`echo '[{"type":"required_status_checks","parameters":{"required_status_checks":[]}}]'`) } }).json();
  assert.equal(byId(empty, "branch-required-checks").status, "warn");
  const good = sandbox({ stubs: { gh: GH_OK(`echo '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"test"}]}}]'`) } }).json();
  assert.equal(byId(good, "branch-required-checks").status, "pass");
  // classic branch protection counts too (contexts or checks)
  const classic = sandbox({ stubs: { gh: GH_OK("echo '[]'", `echo '{"contexts":["test"],"checks":[{"context":"test"}]}'`) } }).json();
  assert.equal(byId(classic, "branch-required-checks").status, "pass");
  const classicEmpty = sandbox({ stubs: { gh: GH_OK("echo '[]'", `echo '{"contexts":[],"checks":[]}'`) } }).json();
  assert.equal(byId(classicEmpty, "branch-required-checks").status, "warn");
  // classic 404/403 with a clean ruleset answer: still a warning; both failing: could not check
  const classic404 = sandbox({ stubs: { gh: GH_OK("echo '[]'", "echo 'Not Found (HTTP 404)' >&2; exit 1") } }).json();
  assert.equal(byId(classic404, "branch-required-checks").status, "warn");
  const rulesFailClassicOk = sandbox({ stubs: { gh: GH_OK("exit 1", `echo '{"contexts":["test"]}'`) } }).json();
  assert.equal(byId(rulesFailClassicOk, "branch-required-checks").status, "pass");
  const bothFail = sandbox({ stubs: { gh: GH_OK("exit 1", "exit 1") } }).json();
  assert.equal(byId(bothFail, "branch-required-checks").status, "info");
  const err = sandbox({ stubs: { gh: GH_OK("echo boom >&2; exit 1") } }).json();
  assert.equal(byId(err, "branch-required-checks").status, "info");
  assert.match(byId(err, "branch-required-checks").title, /could not check/);
  const noauth = sandbox({ stubs: { gh: 'case "$1" in auth) exit 1;; esac' } }).json();
  assert.equal(byId(noauth, "repo-visibility"), undefined);
});

test("machine: automatic login is reported on macOS only", { skip: !hasJq }, () => {
  const off = sandbox({ stubs: { defaults: "exit 1" } }).json();
  const c = byId(off, "auto-login");
  assert.equal(c.status, "info");
  assert.equal(c.manual, true);
  assert.match(c.detail, /after someone logs in/);
  const on = sandbox({ stubs: { defaults: "echo someuser" } });
  const r = on.json();
  assert.match(byId(r, "auto-login").title, /is on/);
  assert.ok(!r.stdout.includes("someuser"));
  const linux = sandbox({ stubs: { defaults: "exit 1" } }).json({ STUDIO_OS: "linux" });
  assert.equal(byId(linux, "auto-login"), undefined);
});

const PMSET = (sleep, disk, extra = "") => `cat <<'EOT'
System-wide power settings:
 autorestart          ${extra || "1"}
 sleep                ${sleep}
 disksleep            ${disk}
 displaysleep         10
EOT`;

test("machine-sleep: macOS reads pmset and never runs sudo", { skip: !hasJq }, () => {
  const ok = sandbox({ stubs: { pmset: PMSET("0", "0") } }).json();
  assert.equal(byId(ok, "machine-sleep").status, "pass");
  const sleeps = sandbox({ stubs: { pmset: PMSET("10", "10") } }).json();
  const c = byId(sleeps, "machine-sleep");
  assert.equal(c.status, "warn");
  assert.equal(c.fix, "sudo pmset -a sleep 0 disksleep 0");
  assert.equal(c.manual, true);
  const disk = sandbox({ stubs: { pmset: PMSET("0", "10") } }).json();
  assert.equal(byId(disk, "machine-sleep").status, "warn");
  // a suffix is dropped; a value held only by a temporary assertion is still a warning
  const caf = sandbox({ stubs: { pmset: PMSET("10 (sleep prevented by caffeinate, powerd)", "0") } }).json();
  assert.equal(byId(caf, "machine-sleep").status, "warn");
  const cafZero = sandbox({ stubs: { pmset: PMSET("0 (sleep prevented by caffeinate)", "0") } }).json();
  assert.equal(byId(cafZero, "machine-sleep").status, "pass");
  const none = sandbox().json();
  assert.equal(byId(none, "machine-sleep").status, "info");
});

test("machine-sleep: Linux uses systemctl masks, WSL2 is not checked", { skip: !hasJq }, () => {
  const L = { STUDIO_OS: "linux", WSL_DISTRO_NAME: "" };
  const masked = sandbox({ stubs: { systemctl: "echo masked" } }).json(L);
  assert.equal(byId(masked, "machine-sleep").status, "pass");
  const on = sandbox({ stubs: { systemctl: 'case "$2" in sleep.target) echo masked;; *) echo static; exit 1;; esac' } }).json(L);
  const c = byId(on, "machine-sleep");
  assert.equal(c.status, "info");
  assert.match(c.fix, /systemctl mask sleep\.target suspend\.target/);
  const oneOnly = sandbox({ stubs: { systemctl: 'case "$2" in suspend.target) echo masked;; *) exit 1;; esac' } }).json(L);
  assert.equal(byId(oneOnly, "machine-sleep").status, "info");
  const doubled = sandbox({ stubs: { systemctl: "printf 'masked\\nmasked\\n'" } }).json(L);
  assert.equal(byId(doubled, "machine-sleep").status, "info");
  const nosys = sandbox().json(L);
  assert.match(byId(nosys, "machine-sleep").title, /not checked/);
  const wsl = sandbox({ stubs: { systemctl: "printf 'static\\n'" } }).json({ STUDIO_OS: "linux", WSL_DISTRO_NAME: "Ubuntu" });
  assert.match(byId(wsl, "machine-sleep").title, /not checked/);
});

test("machine-power: autorestart on macOS only", { skip: !hasJq }, () => {
  assert.equal(byId(sandbox({ stubs: { pmset: PMSET("0", "0", "1") } }).json(), "machine-power").status, "pass");
  const off = byId(sandbox({ stubs: { pmset: PMSET("0", "0", "0") } }).json(), "machine-power");
  assert.equal(off.status, "warn");
  assert.equal(off.fix, "sudo pmset -a autorestart 1");
  const absent = sandbox({ stubs: { pmset: "echo ' sleep 0'" } }).json();
  assert.equal(byId(absent, "machine-power").status, "info");
  const linux = sandbox({ stubs: { pmset: PMSET("0", "0") } }).json({ STUDIO_OS: "linux" });
  assert.match(byId(linux, "machine-power").title, /not checked/);
});

test("network-online: fixed HTTPS URLs, warns and names the failing host", { skip: !hasJq }, () => {
  const N = { STUDIO_SKIP_NETWORK_CHECK: "" };
  const calls = join(tmpdir(), `studio-curl-${process.pid}-${Date.now()}`);
  const ok = sandbox({ stubs: { curl: `echo "$@" >> ${calls}` } }).json(N);
  assert.equal(byId(ok, "network-online").status, "pass");
  const log = readFileSync(calls, "utf8");
  assert.match(log, /^-q --proto =https --connect-timeout 3 --max-time 5 --silent --output \/dev\/null https:\/\/api\.github\.com\/zen/);
  rmSync(calls, { force: true });
  const bad = sandbox({ stubs: { curl: 'case "$*" in *github*) exit 6;; esac' } }).json(N);
  const c = byId(bad, "network-online");
  assert.equal(c.status, "warn");
  assert.match(c.title, /api\.github\.com/);
  assert.doesNotMatch(c.title, /telegram/);
  const none = sandbox().json(N);
  assert.match(byId(none, "network-online").title, /curl is not installed/);
  assert.match(byId(sandbox().json(), "network-online").title, /skipped \(STUDIO_SKIP_NETWORK_CHECK=1\)/);
  // only the exact value 1 skips
  const yes = sandbox({ stubs: { curl: "exit 6" } }).json({ STUDIO_SKIP_NETWORK_CHECK: "yes" });
  assert.equal(byId(yes, "network-online").status, "warn");
});

test("agent-web-tools: duckduckgo and fetch must be configured and pinned", { skip: !hasJq }, () => {
  const servers = (o) => JSON.stringify({ mcpServers: o, other: "TOKEN-SECRET-9" });
  const sbWith = (files, home = "") => {
    const sb = sandbox();
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(sb.dir, home, name, ".."), { recursive: true });
      writeFileSync(join(sb.dir, home, name), body);
    }
    return sb;
  };
  const DDG = { command: "uvx", args: ["duckduckgo-mcp==1.2.3"], env: {} };
  const FETCH = { command: "npx", args: ["-y", "@scope/fetch-mcp@2.0.1"] };
  const check = (o) => byId(sbWith({ ".claude.json": servers(o) }).json(), "agent-web-tools");
  const none = sandbox().json();
  assert.equal(byId(none, "agent-web-tools").status, "info");
  const good = sbWith({ ".claude.json": servers({ duckduckgo: DDG }), ".claude/settings.json": servers({ fetch: FETCH }) }).run({}, "doctor");
  assert.match(good.stdout, /PASS {2}duckduckgo and fetch/);
  assert.ok(!good.stdout.includes("TOKEN-SECRET-9"));
  const withEnv = sbWith({ ".claude.json": servers({ duckduckgo: { ...DDG, env: { K: "TOKEN-SECRET-9" } }, fetch: FETCH }) }).run({}, "doctor");
  assert.match(withEnv.stdout, /could not verify how duckduckgo is started/);
  assert.ok(!withEnv.stdout.includes("TOKEN-SECRET-9"));
  const missing = check({ duckduckgo: { command: "node", args: ["x.js"] } });
  assert.equal(missing.status, "warn");
  assert.match(missing.title, /missing.*: fetch$/);
  // exact shape without an exact version
  const unpinned = check({ duckduckgo: { command: "uvx", args: ["duckduckgo-mcp"] }, fetch: { command: "npx", args: ["-y", "fetch-mcp@latest"] } });
  assert.equal(unpinned.status, "warn");
  assert.match(unpinned.title, /unpinned package: duckduckgo, fetch/);
  // anything else cannot be verified: never PASS, never "pinned"
  for (const bad of [
    { command: "docker", args: ["run", "-i", "img:1.0"] },
    { command: "sh", args: ["-c", "uvx duckduckgo-mcp==1.0.0"] },
    { command: "uv", args: ["tool", "run", "duckduckgo-mcp==1.0.0"] },
    { command: "pnpm", args: ["dlx", "fetch-mcp@1.0.0"] },
    { command: "npm", args: ["exec", "fetch-mcp@1.0.0"] },
    { command: "/usr/bin/npx", args: ["fetch-mcp@1.0.0"] },
    { command: "npx.cmd", args: ["fetch-mcp@1.0.0"] },
    { command: "npx", args: ["-y", "fetch-mcp@1.0.0", "--flag"] },
    { command: "npx", args: ["-y", "-y", "fetch-mcp@1.0.0"] },
    { command: "npx", args: ["-p", "other", "fetch-mcp@1.0.0"] },
    { command: "npx", args: ["https://example.com/pkg.tgz"] },
    { command: "npx", args: ["git+https://example.com/pkg.git"] },
    { command: "npx", args: ["fetch-mcp@1.0.0", "extra"] },
    { command: "npx", args: [] },
    { command: "npx" },
    { command: "uvx", args: ["--from", "duckduckgo-mcp==1.0.0", "tool"] },
    { command: "uvx", args: ["--with", "x", "duckduckgo-mcp==1.0.0"] },
    { command: "uvx", args: [5] },
    { command: "uvx", args: "duckduckgo-mcp==1.0.0" },
    { type: "http", url: "https://example.com/mcp" },
    { type: "sse", url: "https://example.com/sse" },
  ]) {
    const c = check({ duckduckgo: DDG, fetch: bad });
    assert.equal(c.status, "warn", JSON.stringify(bad));
    assert.match(c.title, /could not verify how fetch is started/, JSON.stringify(bad));
    assert.doesNotMatch(c.title, /pinned/);
  }
  // empty or command-less entries are not configured
  for (const empty of [{}, { args: ["x"] }, { command: "" }, { command: 5 }, null, "x"]) {
    const c = check({ duckduckgo: DDG, fetch: empty });
    assert.equal(c.status, "warn");
    assert.match(c.title, /missing.*: fetch$/);
  }
  // project-scoped servers count; every definition must be pinned
  const proj = (p) => JSON.stringify({ projects: p });
  const inProject = sbWith({ ".claude.json": proj({ "/work/a": { mcpServers: { duckduckgo: DDG, fetch: FETCH } } }) }).json();
  assert.equal(byId(inProject, "agent-web-tools").status, "pass");
  const mixed = sbWith({ ".claude.json": JSON.stringify({ mcpServers: { duckduckgo: DDG, fetch: FETCH }, projects: { "/work/b": { mcpServers: { fetch: { command: "sh", args: ["-c", "x"] } } }, "/work/c": null } }) }).json();
  assert.match(byId(mixed, "agent-web-tools").title, /could not verify how fetch/);
  const projUnpinned = sbWith({ ".claude.json": JSON.stringify({ mcpServers: { duckduckgo: DDG, fetch: FETCH }, projects: { "/w": { mcpServers: { duckduckgo: { command: "uvx", args: ["duckduckgo-mcp"] } } } } }) }).json();
  assert.match(byId(projUnpinned, "agent-web-tools").title, /unpinned package: duckduckgo/);
  const broken = sbWith({ ".claude.json": "{not json" }).json();
  assert.equal(byId(broken, "agent-web-tools").status, "info");
});

test("agent-web-tools: settings paths with a space are passed as separate arguments", { skip: !hasJq }, () => {
  const sb = sandbox();
  const home = join(sb.dir, "home with space");
  mkdirSync(home);
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { duckduckgo: { command: "uvx", args: ["duckduckgo-mcp==1.2.3"] }, fetch: { command: "npx", args: ["fetch-mcp@2.0.1"] } } }));
  const r = sb.json({ HOME: home });
  assert.equal(byId(r, "agent-web-tools").status, "pass");
});

test("agent-web-tools.js classifies exact shapes only", async () => {
  const { classify, isUnpinned, inspect } = await import("../lib/agent-web-tools.js");
  assert.equal(classify(null), "none");
  assert.equal(classify([]), "none");
  assert.equal(classify({ command: "node" }), "unverified");
  assert.equal(classify({ command: "npx" }), "unverified");
  assert.equal(classify({ command: "uvx", args: ["pkg==1.0"] }), "pinned");
  assert.equal(classify({ command: "bunx", args: ["--yes", "@a/b@1.2.3"] }), "pinned");
  assert.equal(classify({ command: "npx", args: ["pkg@1.2.3-beta.1"] }), "unpinned");
  assert.equal(classify({ command: "uvx", args: ["pkg==1"] }), "unpinned");
  assert.equal(classify({ command: "npx", args: ["pkg@https://x.example/y"] }), "unverified");
  assert.equal(classify({ command: "npx", args: ["pkg@^1.2.3"] }), "unpinned");
  assert.equal(isUnpinned({ command: "uvx", args: ["pkg"] }), true);
  const dir = mkdtempSync(join(tmpdir(), "studio-awt-"));
  writeFileSync(join(dir, "a.json"), JSON.stringify({ mcpServers: { duckduckgo: 5, fetch: { command: "npx", args: ["f"] } } }));
  writeFileSync(join(dir, "b.json"), "[]");
  assert.deepEqual(inspect([join(dir, "a.json"), join(dir, "b.json"), join(dir, "missing.json")]), ["files 2", "has fetch", "state fetch unpinned"]);
});

test("doctor removes its temp file when it is terminated", { skip: !hasJq }, () => {
  const sb = sandbox({ stubs: { gh: "sleep 3" } });
  const tmpd = join(sb.dir, "tmpd");
  mkdirSync(tmpd);
  // gh sleeps, so doctor is still running when it gets SIGTERM.
  const r = spawnSync("sh", ["-c", `"${studio}" doctor >/dev/null 2>&1 & p=$!; sleep 1; kill -TERM $p; wait $p`], {
    env: { PATH: sb.bin, HOME: sb.dir, STUDIO_CONFIG_FILE: join(sb.dir, "machine.local.env"), STUDIO_CLAUDE_HOME: join(sb.dir, "claude"), STUDIO_OS: "linux", STUDIO_BIN_DIRS: "", TMPDIR: tmpd },
    encoding: "utf8",
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(readdirSync(tmpd), []);
});

test("agent-web-tools.js: pinned requires a plain entry (no env, cwd, type or extra keys)", async () => {
  const { classify } = await import("../lib/agent-web-tools.js");
  const base = { command: "uvx", args: ["pkg==1.0.0"] };
  assert.equal(classify({ ...base, env: {} }), "pinned");
  assert.equal(classify({ ...base, type: "stdio", env: {} }), "pinned");
  for (const k of ["UV_INDEX_URL", "UV_EXTRA_INDEX_URL", "PATH", "npm_config_registry", "NODE_OPTIONS"]) {
    assert.equal(classify({ ...base, env: { [k]: "x" } }), "unverified", k);
  }
  assert.equal(classify({ ...base, cwd: "/tmp/x" }), "unverified");
  assert.equal(classify({ ...base, type: "weird" }), "unverified");
  assert.equal(classify({ ...base, shell: true }), "unverified");
  for (const env of ["x", null, [], 1]) assert.equal(classify({ ...base, env }), "unverified");
  assert.equal(classify({ command: "npx", args: ["-y", "a@1.2.3"], env: { PATH: "/x" } }), "unverified");
  const loose = { command: "uvx", args: ["pkg"] };
  assert.equal(classify(loose), "unpinned");
  assert.equal(classify({ ...loose, env: { PATH: "/x" } }), "unverified");
  assert.equal(classify({ ...loose, cwd: "/x" }), "unverified");
  assert.equal(classify({ ...loose, env: {} }), "unpinned");
});

test("agent-web-tools.js runs as a script from a path with #, ? and %", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-awt-#%?-"));
  mkdirSync(join(dir, "lib"));
  copyFileSync(resolve("lib/agent-web-tools.js"), join(dir, "lib", "agent-web-tools.js"));
  writeFileSync(join(dir, "s.json"), JSON.stringify({ mcpServers: { fetch: { command: "uvx", args: ["f==1.0.0"], env: {} } } }));
  const r = spawnSync("node", [join(dir, "lib", "agent-web-tools.js"), join(dir, "s.json")], { encoding: "utf8" });
  assert.equal(r.stdout, "files 1\nhas fetch\nstate fetch pinned\n");
  const link = join(dir, "link.js");
  symlinkSync(join(dir, "lib", "agent-web-tools.js"), link);
  assert.match(spawnSync("node", [link, join(dir, "s.json")], { encoding: "utf8" }).stdout, /state fetch pinned/);
});

test("STUDIO_SKIP_NETWORK_CHECK in machine.local.env does not skip the network check", { skip: !hasJq }, () => {
  const sb = sandbox({ env: "STUDIO_SKIP_NETWORK_CHECK=1\n", stubs: { curl: "exit 6" } });
  const r = sb.json({ STUDIO_SKIP_NETWORK_CHECK: "" });
  assert.equal(byId(r, "network-online").status, "warn");
  const fromEnv = sandbox({ env: "STUDIO_SKIP_NETWORK_CHECK=1\n" }).json();
  assert.match(byId(fromEnv, "network-online").title, /skipped/);
});

test("settings file cannot set a test-only variable: doctor fails it, readonly and unset overrides stop studio", { skip: !hasJq }, () => {
  const sb = sandbox({ env: "STUDIO_SKIP_NETWORK_CHECK=1\n" });
  const t = byId(sb.json({ STUDIO_SKIP_NETWORK_CHECK: "" }), "test-overrides");
  assert.equal(t.status, "fail");
  assert.match(t.title, /STUDIO_SKIP_NETWORK_CHECK/);
  for (const body of ["readonly STUDIO_SKIP_NETWORK_CHECK=1\n", "readonly STUDIO_TEST_MODE=1\n"]) {
    const bad = sandbox({ env: body });
    const r = bad.run({ STUDIO_SKIP_NETWORK_CHECK: "" }, "doctor", "--json");
    assert.notEqual(r.status, 0, body);
    assert.match(r.stderr, /error: STUDIO_[A-Z_]+ still has a value/, body);
  }
  // an unset override is removed first, so the variable is still dropped and doctor still flags it
  const shadow = sandbox({ env: "unset() { :; }\nSTUDIO_SKIP_NETWORK_CHECK=1\n", stubs: { curl: "exit 6" } });
  const sh = shadow.json({ STUDIO_SKIP_NETWORK_CHECK: "" });
  assert.equal(byId(sh, "network-online").status, "warn");
  assert.equal(byId(sh, "test-overrides").status, "fail");
  // a variable set in the environment keeps its value
  const ok = sandbox({ env: "# nothing\n" }).json();
  assert.match(byId(ok, "network-online").title, /skipped/);
});

test("web-guidance: fails until the skill is linked, then warns until fetched; an upstream plugin fails", { skip: !hasJq }, () => {
  const sb = sandbox();
  let c = byId(sb.json(), "web-guidance");
  assert.equal(c.status, "fail");
  assert.equal(c.group, "agents");
  assert.equal(c.fix, "bin/studio link");
  mkdirSync(join(sb.dir, "claude", "skills"), { recursive: true });
  symlinkSync(resolve("claude/skills/modern-web-guidance"), join(sb.dir, "claude", "skills", "modern-web-guidance"));
  c = byId(sb.json(), "web-guidance");
  assert.equal(c.status, "warn");
  assert.match(c.title, /not fetched yet/);
  assert.equal(c.fix, "bin/studio web-guidance fetch");
  writeFileSync(join(sb.dir, "claude", "settings.json"), JSON.stringify({ enabledPlugins: { "modern-web-guidance@googlechrome": true } }));
  c = byId(sb.json(), "web-guidance");
  assert.equal(c.status, "fail");
  assert.equal(c.manual, true);
  assert.match(c.title, /auto-updating/);
});

test("claude-deny-rules: fails with the fix studio link until every managed rule is in permissions.deny, then passes", { skip: !hasJq }, () => {
  const sb = sandbox();
  const managed = JSON.parse(readFileSync(resolve("config/claude-permissions.json"), "utf8")).deny;
  let c = byId(sb.json(), "claude-deny-rules");
  assert.equal(c.status, "fail");
  assert.equal(c.group, "agents");
  assert.equal(c.fix, "bin/studio link");
  assert.match(c.title, /does not exist/);
  mkdirSync(join(sb.dir, "claude"), { recursive: true });
  writeFileSync(join(sb.dir, "claude", "settings.json"), `${JSON.stringify({ permissions: { deny: managed.slice(1) } }, null, 2)}\n`);
  c = byId(sb.json(), "claude-deny-rules");
  assert.equal(c.status, "fail");
  assert.match(c.title, new RegExp(`^1 of ${managed.length} harness deny rules missing`));
  assert.ok(c.detail.includes(managed[0]));
  // studio link fixes it; doctor then passes.
  const linked = sb.run({}, "link");
  assert.equal(linked.status, 0, linked.stdout + linked.stderr);
  c = byId(sb.json(), "claude-deny-rules");
  assert.equal(c.status, "pass", c.title);
  assert.equal(c.fix, "");
  // Without node the check is not run.
  spawnSync("rm", ["-f", join(sb.bin, "node")]);
  assert.equal(byId(sb.json(), "claude-deny-rules").status, "info");
});

test("fonttools: warns (never fails) when pyftsubset is missing, with the brew command; passes when present", { skip: !hasJq }, () => {
  const sb = sandbox();
  let c = byId(sb.json(), "fonttools");
  assert.equal(c.status, "warn");
  assert.equal(c.group, "machine");
  assert.equal(c.fix, "brew install fonttools");
  const ok = sandbox({ stubs: { pyftsubset: "exit 0" } });
  c = byId(ok.json(), "fonttools");
  assert.equal(c.status, "pass");
});

test("turbo telemetry: only when turbo is installed; info (never a warning) while telemetry is enabled, silent once it is off", { skip: !hasJq }, () => {
  assert.equal(byId(sandbox().json(), "turbo-telemetry"), undefined, "no turbo, no check");
  const on = sandbox({ stubs: { turbo: `[ "$1 $2" = "telemetry status" ] && printf 'Status: Enabled\\nLearn more: https://turborepo.com/docs/telemetry\\n'; exit 0` } });
  const c = byId(on.json(), "turbo-telemetry");
  assert.equal(c.status, "info");
  assert.equal(c.fix, "turbo telemetry disable");
  const off = sandbox({ stubs: { turbo: `[ "$1 $2" = "telemetry status" ] && printf 'Status: Disabled\\n'; exit 0` } });
  assert.equal(byId(off.json(), "turbo-telemetry"), undefined);
  const hang = sandbox({ stubs: { turbo: "sleep 30" } });
  const t0 = Date.now();
  assert.equal(byId(hang.json(), "turbo-telemetry"), undefined, "a hanging turbo is given up on");
  assert.ok(Date.now() - t0 < 25_000);
  const broken = sandbox({ stubs: { turbo: "exit 1" } });
  assert.equal(byId(broken.json(), "turbo-telemetry"), undefined, "a turbo that cannot answer is not reported");
});

test("cost-renewals: information with an empty ledger, a warning (never manual, never a failure) when a recurring cost renews within 14 days", { skip: !hasJq }, async () => {
  const { addCost, localDay } = await import("../lib/costs.js");
  const sb = sandbox();
  const state = join(sb.dir, "state");
  mkdirSync(state, { mode: 0o700 });
  const empty = byId(sb.json({ STUDIO_STATE_DIR: state }), "cost-renewals");
  assert.deepEqual([empty.status, empty.group, empty.title], ["info", "costs", "no costs recorded"]);
  const today = localDay(new Date());
  const soon = new Date(Date.parse(`${today}T12:00:00Z`) + 3 * 86_400_000).toISOString().slice(0, 10);
  addCost(state, { product: "studio", category: "domain", what: "Studio domain", amount: "15", cadence: "yearly", starts: today, renews: soon }, { source: "console", known: [] });
  const r = sb.json({ STUDIO_STATE_DIR: state });
  const c = byId(r, "cost-renewals");
  assert.deepEqual([c.status, c.group, c.title], ["warn", "costs", "1 recurring cost renews within 14 days or is past due"]);
  assert.equal(c.manual, false);
  assert.match(JSON.stringify(c), /C-1 Studio domain on/);
});

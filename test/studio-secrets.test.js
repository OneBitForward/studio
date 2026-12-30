import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, chmodSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");
const GOOD = "stub-token-GOOD-1234";
const BAD = "stub-token-BAD-9999";
const SECRET = "stub-secret-VALUE-5678";
const ALL_VALUES = [GOOD, BAD, SECRET];

function which(cmd) {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

function script(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

// Build a sandbox: stubbed op/security/secret-tool and a minimal PATH of real basic tools.
function sandbox({ tools = ["op", "security", "secret-tool"], store = {}, envFile = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-secrets-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "printf", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "sleep"]) {
    const p = which(t);
    if (p) symlinkSync(p, join(bin, t));
  }
  const log = join(dir, "calls.log");
  const storeDir = join(dir, "store");
  mkdirSync(storeDir);
  for (const [k, v] of Object.entries(store)) writeFileSync(join(storeDir, k), v);
  if (tools.includes("op")) {
    script(join(bin, "op"), `
echo "op $*" >> "${log}"
case "$1" in
  whoami) [ "$OP_SERVICE_ACCOUNT_TOKEN" = "${GOOD}" ] && exit 0; echo "unauthorized" >&2; exit 1 ;;
  read) [ "$OP_SERVICE_ACCOUNT_TOKEN" = "${GOOD}" ] || { echo "unauthorized" >&2; exit 1; }
        echo "$2" >> "${log}.paths"; printf '%s' "${SECRET}" ;;
esac`);
  }
  if (tools.includes("security")) {
    script(join(bin, "security"), `
echo "security $*" >> "${log}"
name=""; want=0
while [ $# -gt 0 ]; do case "$1" in -s) name="$2"; shift ;; -w) want=1 ;; esac; shift; done
[ -f "${storeDir}/$name" ] || exit 44
[ "$want" = 1 ] && cat "${storeDir}/$name"; exit 0`);
  }
  if (tools.includes("secret-tool")) {
    script(join(bin, "secret-tool"), `
echo "secret-tool $*" >> "${log}"
[ "$1" = lookup ] && [ -f "${storeDir}/$3" ] && { cat "${storeDir}/$3"; exit 0; }; exit 1`);
  }
  const cfgFile = join(dir, "machine.local.env");
  writeFileSync(cfgFile, envFile);
  const env = { PATH: bin, HOME: dir, STUDIO_CONFIG_FILE: cfgFile, STUDIO_CLAUDE_HOME: join(dir, "claude"), STUDIO_BIN_DIR: join(dir, "cli-bin") };
  const studioRun = (extraEnv, ...args) =>
    spawnSync(studio, args, { env: { ...env, ...extraEnv }, encoding: "utf8" });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { dir, studioRun, calls, log };
}

function noLeak(r) {
  for (const v of ALL_VALUES) {
    assert.ok(!r.stdout.includes(v), `stdout leaks ${v}`);
    assert.ok(!r.stderr.includes(v), `stderr leaks ${v}`);
  }
}

test("1password backend on macOS reads the token from Keychain and calls op read", () => {
  const sb = sandbox({ store: { "studio-op-service-account": GOOD } });
  const r = sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "get", "telegram-bot-token");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, SECRET);
  assert.match(sb.calls(), /security find-generic-password -s studio-op-service-account/);
  assert.equal(readFileSync(sb.log + ".paths", "utf8").trim(), "op://Studio/telegram-bot-token/credential");
  assert.ok(!sb.calls().includes(GOOD), "token must not appear in argv");
  assert.ok(!sb.calls().includes(SECRET));
});

test("1password backend on Linux uses secret-tool and honours STUDIO_OP_VAULT", () => {
  const sb = sandbox({ store: { "studio-op-service-account": GOOD }, envFile: "STUDIO_OP_VAULT=Team-Vault\n" });
  const r = sb.studioRun({ STUDIO_OS: "linux" }, "secrets", "get", "api-key");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, SECRET);
  assert.match(sb.calls(), /secret-tool lookup service studio-op-service-account/);
  assert.ok(!/security /.test(sb.calls()));
  assert.equal(readFileSync(sb.log + ".paths", "utf8").trim(), "op://Team-Vault/api-key/credential");
});

test("keychain backend reads studio-<NAME> from the OS store without op", () => {
  const sb = sandbox({ store: { "studio-telegram-bot-token": SECRET }, envFile: "STUDIO_SECRETS=keychain\n" });
  for (const os of ["macos", "linux"]) {
    const r = sb.studioRun({ STUDIO_OS: os }, "secrets", "get", "telegram-bot-token");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, SECRET);
  }
  assert.ok(!/^op /m.test(sb.calls()));
});

test("get rejects invalid names and missing items without leaking", () => {
  const sb = sandbox({ store: { "studio-op-service-account": GOOD } });
  let r = sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "get", "../etc");
  assert.notEqual(r.status, 0);
  r = sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "get");
  assert.equal(r.status, 2);
  const kc = sandbox({ envFile: "STUDIO_SECRETS=keychain\n" });
  r = kc.studioRun({ STUDIO_OS: "macos" }, "secrets", "get", "nothing");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not found/);
  assert.equal(r.stdout, "");
});

test("missing token gives a clear message", () => {
  const sb = sandbox();
  const r = sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "get", "x");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no 1Password service-account token/);
  const s = sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "status");
  assert.notEqual(s.status, 0);
  assert.match(s.stdout, /token:\s+missing/);
  noLeak(s);
});

test("missing backend tool is reported per OS", () => {
  const linux = sandbox({ tools: ["op"] });
  let s = linux.studioRun({ STUDIO_OS: "linux" }, "secrets", "status");
  assert.notEqual(s.status, 0);
  assert.match(s.stdout, /secret-tool \(libsecret\) is missing/);
  const mac = sandbox({ tools: ["op"], envFile: "STUDIO_SECRETS=keychain\n" });
  s = mac.studioRun({ STUDIO_OS: "macos" }, "secrets", "status");
  assert.notEqual(s.status, 0);
  assert.match(s.stdout, /'security' tool is missing/);
  const noop = sandbox({ tools: ["security"] });
  s = noop.studioRun({ STUDIO_OS: "macos" }, "secrets", "status");
  assert.match(s.stdout, /op:\s+not installed/);
});

test("status distinguishes ready from rejected and prints no secret", () => {
  const good = sandbox({ store: { "studio-op-service-account": GOOD } });
  let s = good.studioRun({ STUDIO_OS: "macos" }, "secrets", "status");
  assert.equal(s.status, 0, s.stdout);
  assert.match(s.stdout, /backend:\s+1password-service-account/);
  assert.match(s.stdout, /op authenticated/);
  noLeak(s);
  const bad = sandbox({ store: { "studio-op-service-account": BAD } });
  s = bad.studioRun({ STUDIO_OS: "linux" }, "secrets", "status");
  assert.notEqual(s.status, 0);
  assert.match(s.stdout, /rejected/);
  noLeak(s);
  const kc = sandbox({ envFile: "STUDIO_SECRETS=keychain\n" });
  s = kc.studioRun({ STUDIO_OS: "linux" }, "secrets", "status");
  assert.equal(s.status, 0);
  assert.match(s.stdout, /backend:\s+keychain/);
});

test("the token is only set in the op child process", () => {
  const sb = sandbox({ store: { "studio-op-service-account": GOOD } });
  const out = join(sb.dir, "child-env.txt");
  const r = sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "run", "--", "sh", "-c", `env > "${out}"`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!readFileSync(out, "utf8").includes("OP_SERVICE_ACCOUNT_TOKEN"));
});

test("run injects variables from the map without argv or disk leaks", () => {
  const sb = sandbox({ store: { "studio-op-service-account": GOOD } });
  const map = join(sb.dir, "secrets.map");
  writeFileSync(map, "# comment\nTELEGRAM_BOT_TOKEN=telegram-bot-token\n\nOTHER = other-secret # trailing\n");
  const out = join(sb.dir, "child.txt");
  const r = sb.studioRun(
    { STUDIO_OS: "macos", STUDIO_SECRETS_MAP: map },
    "secrets", "run", "--",
    "sh", "-c", `printf '%s|%s' "$TELEGRAM_BOT_TOKEN" "$OTHER" > "${out}"; exit 3`, "--dry-run",
  );
  assert.equal(r.status, 3, "exit code of the command is kept");
  assert.equal(readFileSync(out, "utf8"), `${SECRET}|${SECRET}`);
  assert.ok(!sb.calls().includes(SECRET), "no secret in any stub argv");
  assert.ok(!sb.calls().includes(GOOD));
  noLeak(r);
  // Nothing was written to the temp dir except the child's own file.
  const leaked = spawnSync("grep", ["-rl", SECRET, sb.dir, "--exclude=child.txt", "--exclude=calls.log.paths", "--exclude-dir=bin"], { encoding: "utf8" });
  assert.equal(leaked.stdout.trim(), "");
});

test("run does not start the command when a secret cannot be read", () => {
  const sb = sandbox({ store: { "studio-op-service-account": BAD } });
  const marker = join(sb.dir, "ran");
  const r = sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "run", "--", "sh", "-c", `touch "${marker}"`);
  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(marker));
  noLeak(r);
});

test("run --only passes and reads only the named variables", () => {
  const sb = sandbox({ store: { "studio-op-service-account": GOOD } });
  const map = join(sb.dir, "secrets.map");
  writeFileSync(map, "TELEGRAM_BOT_TOKEN=telegram-bot-token\nOTHER=other-secret\nTHIRD=third-secret\n");
  const out = join(sb.dir, "child.txt");
  const env = { STUDIO_OS: "macos", STUDIO_SECRETS_MAP: map };
  const r = sb.studioRun(env, "secrets", "run", "--only", "TELEGRAM_BOT_TOKEN", "--", "sh", "-c", `printf '%s|%s|%s' "$TELEGRAM_BOT_TOKEN" "\${OTHER-unset}" "\${THIRD-unset}" > "${out}"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(out, "utf8"), `${SECRET}|unset|unset`);
  const paths = readFileSync(sb.log + ".paths", "utf8").trim().split("\n");
  assert.deepEqual(paths, ["op://Studio/telegram-bot-token/credential"], "other secrets are not even read");
  const two = sb.studioRun(env, "secrets", "run", "--only", "TELEGRAM_BOT_TOKEN,THIRD", "--", "sh", "-c", `printf '%s|%s' "\${OTHER-unset}" "$THIRD" > "${out}"`);
  assert.equal(two.status, 0, two.stderr);
  assert.equal(readFileSync(out, "utf8"), `unset|${SECRET}`);
  const missing = sb.studioRun(env, "secrets", "run", "--only", "NOPE", "--", "sh", "-c", `touch "${out}.ran"`);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /NOPE is not in the secrets map/);
  assert.ok(!existsSync(`${out}.ran`));
  for (const bad of ["", "A;B", ",A", "A,", "A,,B", "A B"]) {
    assert.equal(sb.studioRun(env, "secrets", "run", "--only", bad, "--", "true").status, 2, JSON.stringify(bad));
  }
  noLeak(r);
});

test("run requires -- and a command", () => {
  const sb = sandbox();
  assert.equal(sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "run").status, 2);
  assert.equal(sb.studioRun({ STUDIO_OS: "macos" }, "secrets", "run", "echo").status, 2);
});

test("the shipped secrets map starts with the Telegram token", () => {
  const map = readFileSync("config/secrets.map", "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  assert.equal(map[0], "TELEGRAM_BOT_TOKEN=telegram-bot-token");
});

test("config accepts a safe STUDIO_OP_VAULT and rejects unsafe ones", () => {
  const sb = sandbox();
  assert.equal(sb.studioRun({}, "config", "set", "STUDIO_OP_VAULT", "My-Vault_2").status, 0);
  for (const bad of ["a/b", "a b", "a;b", "$(x)"]) {
    assert.notEqual(sb.studioRun({}, "config", "set", "STUDIO_OP_VAULT", bad).status, 0, bad);
  }
  assert.match(sb.studioRun({}, "config", "get", "STUDIO_OP_VAULT").stdout, /My-Vault_2/);
});

test("doctor: token present but rejected is FAIL, missing is WARN", () => {
  const bad = sandbox({ store: { "studio-op-service-account": BAD } });
  let r = bad.studioRun({ STUDIO_OS: "macos" }, "doctor");
  assert.match(r.stdout, /FAIL  1Password rejected the service-account token/);
  noLeak(r);
  const none = sandbox();
  r = none.studioRun({ STUDIO_OS: "macos" }, "doctor");
  assert.match(r.stdout, /WARN  no 1Password service-account token found/);
  const good = sandbox({ store: { "studio-op-service-account": GOOD } });
  r = good.studioRun({ STUDIO_OS: "linux" }, "doctor");
  assert.match(r.stdout, /PASS  secrets backend 1password-service-account ready/);
  assert.match(r.stdout, /INFO  os: linux/);
});

test("doctor install hints use --cask only on macOS", () => {
  const sb = sandbox({ tools: [] });
  const mac = sb.studioRun({ STUDIO_OS: "macos" }, "doctor").stdout;
  const lin = sb.studioRun({ STUDIO_OS: "linux" }, "doctor").stdout;
  assert.match(mac, /brew install --cask claude-code/);
  assert.ok(!/--cask/.test(lin));
  assert.match(lin, /npm install -g @anthropic-ai\/claude-code/);
});

test("doctor loopback check falls back to ss when lsof is absent", () => {
  for (const [listen, expected] of [["127.0.0.1:11434", /PASS  Ollama listens on loopback only/], ["0.0.0.0:11434", /FAIL  Ollama listens beyond loopback/]]) {
    const sb = sandbox();
    const bin = join(sb.dir, "bin");
    script(join(bin, "ss"), `printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port\\nLISTEN 0 4096 ${listen} 0.0.0.0:*\\n'`);
    script(join(bin, "ollama"), `case "$1" in list) echo "NAME";; esac`);
    script(join(bin, "curl"), "exit 0");
    const r = sb.studioRun({ STUDIO_OS: "linux" }, "doctor");
    assert.match(r.stdout, expected);
  }
});

test("run strips a token that came from the environment fallback", () => {
  const sb = sandbox();
  const out = join(sb.dir, "child-env.txt");
  const map = join(sb.dir, "secrets.map");
  writeFileSync(map, "TELEGRAM_BOT_TOKEN=telegram-bot-token\n");
  const r = sb.studioRun(
    { STUDIO_OS: "linux", STUDIO_SECRETS_MAP: map, OP_SERVICE_ACCOUNT_TOKEN: GOOD },
    "secrets", "run", "--", "sh", "-c", `env > "${out}"`,
  );
  assert.equal(r.status, 0, r.stderr);
  const env = readFileSync(out, "utf8");
  assert.ok(!env.includes("OP_SERVICE_ACCOUNT_TOKEN"));
  assert.ok(!env.includes(GOOD));
  assert.ok(env.includes(`TELEGRAM_BOT_TOKEN=${SECRET}`));
});

test("doctor warns when listener inspection fails or finds nothing", () => {
  for (const body of ["exit 1", "echo 'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME'"]) {
    const sb = sandbox();
    const bin = join(sb.dir, "bin");
    script(join(bin, "lsof"), body);
    script(join(bin, "ollama"), `case "$1" in list) echo "NAME";; esac`);
    script(join(bin, "curl"), "exit 0");
    const r = sb.studioRun({ STUDIO_OS: "linux" }, "doctor");
    assert.match(r.stdout, /WARN  could not inspect listeners/);
    assert.ok(!/PASS  Ollama listens on loopback only/.test(r.stdout));
  }
});

test("bootstrap --dry-run on Linux plans npm installs for claude and codex", () => {
  const sb = sandbox({ tools: [] });
  const bin = join(sb.dir, "bin");
  script(join(bin, "brew"), "exit 0");
  const r = sb.studioRun({ STUDIO_OS: "linux" }, "bootstrap", "--dry-run");
  assert.match(r.stdout, /\[dry-run\] npm install -g @anthropic-ai\/claude-code/);
  assert.match(r.stdout, /\[dry-run\] npm install -g @openai\/codex/);
  const mac = sb.studioRun({ STUDIO_OS: "macos" }, "bootstrap", "--dry-run");
  assert.ok(!/npm install/.test(mac.stdout));
});

test("Brewfile has tmux and bun", () => {
  const b = readFileSync("Brewfile", "utf8");
  assert.match(b, /^brew "tmux"$/m);
  assert.match(b, /^brew "bun"$/m);
});

// studio console install|uninstall|start|stop|restart|status|logs|run: Studio Console as a launchd or systemd
// user service. Every test runs in a temp HOME and state folder with a minimal PATH of real basic tools and
// stubbed launchctl and systemctl (as test/studio-channel.test.js does): the real launchd, the channel
// service, Tailscale and the Director's ports are never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeBootstrap } from "../dashboard/console-session.js";

const studio = resolve("bin/studio");
const REPO = resolve(".");
const LABEL = "com.onebitstudio.console";
const hasJq = spawnSync("sh", ["-c", "command -v jq"]).status === 0;
const HEAD = spawnSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
const KEY = "b2".repeat(24);
const mode = (p) => (statSync(p).mode & 0o777).toString(8);

function which(cmd) {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
function script(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

// launchctl and systemctl stubs: every call is logged; `print` and `is-active` succeed while $HOME/loaded
// exists; `list` prints $HOME/launchctl-list.txt; `show` prints $HOME/systemctl-show.txt.
const LAUNCHCTL = `printf '%s\\n' "launchctl $*" >> "$HOME/calls.log"
case "$1" in print) [ -f "$HOME/loaded" ] ;; list) cat "$HOME/launchctl-list.txt" 2>/dev/null; exit 0 ;; *) exit 0 ;; esac`;
const SYSTEMCTL = `printf '%s\\n' "systemctl $*" >> "$HOME/calls.log"
case "$2" in is-active) [ -f "$HOME/loaded" ] ;; show) cat "$HOME/systemctl-show.txt" 2>/dev/null; exit 0 ;; *) exit 0 ;; esac`;

function sandbox({ os = "macos", node = true, env = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-console-service-"));
  chmodSync(dir, 0o700);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "jq", "find", "id", "wc", "touch"]) {
    const p = which(t);
    if (p) symlinkSync(p, join(bin, t));
  }
  if (node) symlinkSync(process.execPath, join(bin, "node"));
  script(join(bin, "launchctl"), LAUNCHCTL);
  script(join(bin, "systemctl"), SYSTEMCTL);
  const state = join(dir, "state");
  const cfg = join(dir, "machine.local.env");
  writeFileSync(cfg, `STUDIO_STATE_DIR=${state}\nSTUDIO_CHANNEL=none\n${env}`);
  const base = { PATH: bin, HOME: dir, STUDIO_CONFIG_FILE: cfg, STUDIO_CLAUDE_HOME: join(dir, "claude-home"), STUDIO_OS: os, STUDIO_BIN_DIRS: "" };
  const run = (extra, ...args) => spawnSync(studio, args, { env: { ...base, ...extra }, encoding: "utf8", timeout: 60_000 });
  const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "");
  const plist = join(dir, "Library", "LaunchAgents", `${LABEL}.plist`);
  const unit = join(dir, ".config", "systemd", "user", "studio-console.service");
  return { dir, bin, state, cfg, run, calls, plist, unit, base };
}
const uid = process.getuid();

test("install --dry-run on macOS: the launchd agent runs the Console headless with only PATH and the settings file; nothing is written", () => {
  const sb = sandbox();
  // Secrets and other variables in the installing shell never reach the plist.
  const r = sb.run({ OP_SERVICE_ACCOUNT_TOKEN: "ops_SECRETVALUE", GH_TOKEN: "ghp_SECRETVALUE", TELEGRAM_BOT_TOKEN: "1:SECRETVALUE", NODE_OPTIONS: "--require /tmp/x.js" }, "console", "install", "--dry-run");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = r.stdout;
  const body = out.slice(out.indexOf("<?xml"), out.indexOf("</plist>") + 8);
  assert.match(body, new RegExp(`<key>Label</key><string>${LABEL}</string>`));
  assert.match(body, new RegExp(`<array>\\n    <string>${REPO}/bin/studio</string>\\n    <string>console</string>\\n    <string>run</string>\\n  </array>`));
  assert.match(body, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(body, /<key>KeepAlive<\/key><true\/>/);
  assert.match(body, /<key>ThrottleInterval<\/key><integer>10<\/integer>/);
  assert.match(body, new RegExp(`<key>StandardOutPath</key><string>${sb.state}/console/service.log</string>`));
  assert.match(body, new RegExp(`<key>StandardErrorPath</key><string>${sb.state}/console/service.log</string>`));
  const envKeys = [...body.slice(body.indexOf("<key>EnvironmentVariables</key>"), body.indexOf("</dict>")).matchAll(/<key>([A-Z_]+)<\/key>/g)].map((m) => m[1]);
  assert.deepEqual(envKeys, ["PATH", "STUDIO_CONFIG_FILE"]);
  const path = /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(body)[1];
  assert.ok(path.split(":").every((d) => d.startsWith("/")), path);
  assert.ok(path.split(":").includes(sb.bin), "node's directory is on the service PATH");
  assert.ok(path.endsWith("/usr/bin:/bin:/usr/sbin:/sbin"));
  assert.doesNotMatch(out, /SECRETVALUE|NODE_OPTIONS|x\.js/);
  assert.match(out, new RegExp(`\\[dry-run\\] launchctl bootstrap gui/${uid} ${sb.plist}`));
  assert.ok(!existsSync(sb.plist) && !existsSync(sb.state), "nothing written");
  assert.equal(sb.calls(), "", "launchctl was not called");
});

test("install on macOS writes the agent (644), a private log (600 in 700) and loads it; a loaded agent is unloaded first", () => {
  const sb = sandbox();
  const r = sb.run({}, "console", "install");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(mode(sb.plist), "644");
  assert.equal(mode(join(sb.state, "console")), "700");
  assert.equal(mode(join(sb.state, "console", "service.log")), "600");
  assert.match(readFileSync(sb.plist, "utf8"), /<string>console<\/string>\n {4}<string>run<\/string>/);
  if (which("plutil")) assert.equal(spawnSync("plutil", ["-lint", sb.plist]).status, 0, "a valid property list");
  assert.deepEqual(sb.calls().trim().split("\n"), [`launchctl print gui/${uid}/${LABEL}`, `launchctl bootstrap gui/${uid} ${sb.plist}`]);
  assert.match(r.stdout, /console open {5}sign this machine's browser in/);
  writeFileSync(join(sb.dir, "loaded"), "");
  writeFileSync(join(sb.dir, "calls.log"), "");
  assert.equal(sb.run({}, "console", "install").status, 0);
  assert.deepEqual(sb.calls().trim().split("\n"), [`launchctl print gui/${uid}/${LABEL}`, `launchctl bootout gui/${uid}/${LABEL}`, `launchctl bootstrap gui/${uid} ${sb.plist}`]);
});

test("install on Linux: a systemd user unit with Restart=always, enabled and restarted; uninstall removes it", () => {
  const sb = sandbox({ os: "linux" });
  const dry = sb.run({}, "console", "install", "--dry-run");
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, new RegExp(`ExecStart=${REPO}/bin/studio console run\\n`));
  assert.match(dry.stdout, /Restart=always\nRestartSec=10\n/);
  assert.match(dry.stdout, new RegExp(`StandardOutput=append:${sb.state}/console/service.log`));
  assert.match(dry.stdout, /\[dry-run\] systemctl --user enable studio-console.service/);
  assert.match(dry.stdout, /loginctl enable-linger/);
  const r = sb.run({}, "console", "install");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(mode(sb.unit), "644");
  assert.deepEqual(sb.calls().trim().split("\n"), ["systemctl --user daemon-reload", "systemctl --user enable studio-console.service", "systemctl --user restart studio-console.service"]);
  const u = sb.run({}, "console", "uninstall");
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.ok(!existsSync(sb.unit));
  assert.match(sb.calls(), /systemctl --user disable --now studio-console.service/);
});

test("install, uninstall and stop are the Director's: refused in an agent or CI session before anything runs; start, restart, status and logs are not", () => {
  const sb = sandbox();
  assert.equal(sb.run({}, "console", "install").status, 0);
  writeFileSync(join(sb.dir, "calls.log"), "");
  for (const marker of [{ CLAUDECODE: "1" }, { CLAUDE_CODE_ENTRYPOINT: "cli" }, { CODEX_SANDBOX: "seatbelt" }, { CI: "true" }, { STUDIO_AGENT: "1" }]) {
    for (const sub of ["install", "uninstall", "stop"]) {
      const r = sb.run(marker, "console", sub);
      assert.equal(r.status, 1, `${sub} ${JSON.stringify(marker)}`);
      assert.match(r.stderr, new RegExp(`studio console ${sub} refused: this looks like an agent or CI session \\(${Object.keys(marker)[0]} set\\)`));
    }
  }
  const dry = sb.run({ CLAUDECODE: "1" }, "console", "install", "--dry-run");
  assert.equal(dry.status, 1, "a dry run is refused as well");
  assert.equal(sb.calls(), "", "launchctl was never called");
  assert.ok(existsSync(sb.plist), "the agent was not removed");
  for (const sub of ["start", "restart", "status", "logs"]) {
    const r = sb.run({ CLAUDECODE: "1" }, "console", sub);
    assert.doesNotMatch(r.stdout + r.stderr, /refused/, sub);
  }
  assert.match(sb.calls(), /launchctl bootstrap/);
  assert.equal(sb.run({}, "console", "stop").status, 0);
  assert.match(sb.calls(), new RegExp(`launchctl bootout gui/${uid}/${LABEL}`));
  // No deny rule and no planner allowlist entry was added for these commands.
  const perms = readFileSync(join(REPO, "config", "claude-permissions.json"), "utf8");
  assert.doesNotMatch(perms, /console (install|uninstall|start|stop|restart|status|logs)/);
  const planner = readFileSync(join(REPO, "lib", "planner-tools.js"), "utf8");
  assert.doesNotMatch(planner, /console (install|uninstall|start|stop|restart|status|logs)/);
});

test("start and restart: refuse when not installed; start leaves a running service alone; restart kicks it", () => {
  const sb = sandbox();
  for (const sub of ["start", "restart"]) {
    const r = sb.run({}, "console", sub);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /the Console service is not installed: the Director runs bin\/studio console install/);
  }
  assert.equal(sb.run({}, "console", "install").status, 0);
  writeFileSync(join(sb.dir, "calls.log"), "");
  assert.equal(sb.run({}, "console", "restart").status, 0, "not loaded: restart loads it");
  assert.match(sb.calls(), new RegExp(`launchctl bootstrap gui/${uid} `));
  writeFileSync(join(sb.dir, "loaded"), "");
  writeFileSync(join(sb.dir, "calls.log"), "");
  const s = sb.run({}, "console", "start");
  assert.equal(s.status, 0);
  assert.match(s.stdout, /already running \(to restart it: .*console restart\)/);
  assert.doesNotMatch(sb.calls(), /bootstrap|kickstart/);
  assert.equal(sb.run({}, "console", "restart").status, 0);
  assert.match(sb.calls(), new RegExp(`launchctl kickstart -k gui/${uid}/${LABEL}`));
  assert.equal(sb.run({}, "console", "start", "now").status, 2, "no extra arguments");
});

// record: the session file the running service writes (dashboard/console-session.js writeBootstrap).
const record = (sb, over = {}) => writeBootstrap(sb.state, { port: 49998, key: KEY, pid: process.pid, service: true, head: HEAD, started: Date.now() - 3 * 3600_000, ...over });

test("status: not installed, failing, stopped, starting, running on this checkout's code, running older code", { skip: !hasJq || !HEAD }, () => {
  const sb = sandbox();
  const status = () => sb.run({}, "console", "status");
  let r = status();
  assert.equal(r.status, 0);
  assert.match(r.stdout, /INFO {2}Console service not installed: the Console runs only while studio console runs in a terminal/);
  // Phone access on (its settings file exists) and no service: a warning.
  mkdirSync(join(sb.state, "console"), { recursive: true, mode: 0o700 });
  writeFileSync(join(sb.state, "console", "remote.json"), "{}", { mode: 0o600 });
  assert.match(status().stdout, /WARN {2}phone access is on, but the Console only runs while a terminal runs it {2}-> .*console install/);
  assert.equal(sb.run({}, "console", "install").status, 0);
  // Loaded by launchd but its last run failed.
  writeFileSync(join(sb.dir, "loaded"), "");
  writeFileSync(join(sb.dir, "launchctl-list.txt"), `PID\tStatus\tLabel\n-\t0\tcom.example.other\n-\t1\t${LABEL}\n`);
  writeFileSync(join(sb.state, "console", "service.log"), "== studio console service started 2026-12-30T10:00:00Z\nStudio Console could not start: port 49998 is already in use by another program.\n");
  r = status();
  assert.match(r.stdout, /WARN {2}Console service keeps failing \(last exit status 1\)/);
  assert.match(r.stdout, /== service log .*last 20 lines\)\n[^]*port 49998 is already in use/);
  // Installed, not loaded.
  writeFileSync(join(sb.dir, "launchctl-list.txt"), "PID\tStatus\tLabel\n");
  rmLoaded(sb);
  assert.match(status().stdout, /WARN {2}Console service installed but not running {2}-> .*console start/);
  // Loaded, no session file yet.
  writeFileSync(join(sb.dir, "loaded"), "");
  writeFileSync(join(sb.dir, "launchctl-list.txt"), `PID\tStatus\tLabel\n${process.pid}\t0\t${LABEL}\n`);
  assert.match(status().stdout, /WARN {2}Console service loaded but not answering yet/);
  // Running, on this checkout's code.
  record(sb);
  r = status();
  assert.match(r.stdout, /PASS {2}Console service running on port 49998, on this checkout's code/, r.stdout);
  // Running code from before the checkout's HEAD changed.
  record(sb, { head: "0".repeat(40) });
  assert.match(status().stdout, /WARN {2}the Console service runs older code than this checkout: restart to pick up changes {2}-> .*console restart/);
  // A record that is not the service's process, not the service, too open, or a link does not count.
  writeFileSync(join(sb.dir, "launchctl-list.txt"), `PID\tStatus\tLabel\n999999\t0\t${LABEL}\n`);
  record(sb);
  assert.match(status().stdout, /loaded but not answering yet/, "another pid than launchd's");
  writeFileSync(join(sb.dir, "launchctl-list.txt"), `PID\tStatus\tLabel\n${process.pid}\t0\t${LABEL}\n`);
  writeBootstrap(sb.state, { port: 49998, key: KEY, pid: process.pid, head: HEAD });
  assert.match(status().stdout, /loaded but not answering yet/, "a foreground Console's record");
  record(sb);
  chmodSync(join(sb.state, "console", "session.json"), 0o644);
  assert.match(status().stdout, /loaded but not answering yet/, "mode 644");
});

function rmLoaded(sb) {
  spawnSync("rm", ["-f", join(sb.dir, "loaded")]);
}

test("status on Linux reads systemd's MainPID", { skip: !hasJq || !HEAD }, () => {
  const sb = sandbox({ os: "linux" });
  assert.equal(sb.run({}, "console", "install").status, 0);
  writeFileSync(join(sb.dir, "loaded"), "");
  writeFileSync(join(sb.dir, "systemctl-show.txt"), `${process.pid}\n`);
  record(sb);
  assert.match(sb.run({}, "console", "status").stdout, /PASS {2}Console service running on port 49998/);
  writeFileSync(join(sb.dir, "systemctl-show.txt"), "4242\n");
  assert.match(sb.run({}, "console", "status").stdout, /loaded but not answering yet/);
});

test("studio doctor has the console-service row", { skip: !hasJq }, () => {
  const sb = sandbox();
  const r = sb.run({ STUDIO_SKIP_NETWORK_CHECK: "1", STUDIO_SKIP_MODELS: "1" }, "doctor", "--json");
  const row = JSON.parse(r.stdout).checks.find((c) => c.id === "console-service");
  assert.ok(row, r.stderr);
  assert.equal(row.status, "info");
  assert.equal(row.group, "machine");
  assert.equal(row.fix, "bin/studio console install");
  assert.equal(row.manual, true);
});

test("console run: rotates a log over 1 MiB, writes a start marker, runs the Console headless with the checkout's HEAD and no NODE_OPTIONS", () => {
  const sb = sandbox({ node: false, env: "STUDIO_DASHBOARD_PORT=49997\n" });
  // A stand-in node records how it was started.
  script(join(sb.bin, "node"), `env > "$HOME/node-env.txt"; printf '%s\\n' "$@" > "$HOME/node-argv.txt"; echo "stand-in Console"`);
  const log = join(sb.state, "console", "service.log");
  mkdirSync(join(sb.state, "console"), { recursive: true, mode: 0o700 });
  writeFileSync(log, "x".repeat(1024 * 1024 + 10));
  const r = sb.run({ NODE_OPTIONS: "--require /tmp/x.js" }, "console", "run");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, "", "everything goes to the log");
  assert.equal(statSync(`${log}.1`).size, 1024 * 1024 + 10, "the old log is kept once");
  assert.match(readFileSync(log, "utf8"), /^== studio console service started \d{4}-\d\d-\d\dT[\d:]+Z\nstand-in Console\n$/);
  assert.equal(mode(log), "600");
  assert.deepEqual(readFileSync(join(sb.dir, "node-argv.txt"), "utf8").trim().split("\n"), [join(REPO, "dashboard", "server.js")]);
  const env = Object.fromEntries(readFileSync(join(sb.dir, "node-env.txt"), "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  assert.equal(env.STUDIO_CONSOLE_SERVICE, "1");
  assert.equal(env.STUDIO_CONSOLE_OPEN, "0");
  assert.equal(env.STUDIO_DASHBOARD_PORT, "49997");
  assert.equal(env.STUDIO_STATE_DIR, sb.state);
  if (HEAD) assert.equal(env.STUDIO_CONSOLE_HEAD, HEAD);
  assert.equal(env.NODE_OPTIONS, undefined);
  // A small log is appended to, not rotated.
  sb.run({}, "console", "run");
  assert.equal((readFileSync(log, "utf8").match(/service started/g) ?? []).length, 2);
  // A bad port setting stops it before anything runs.
  writeFileSync(sb.cfg, `STUDIO_STATE_DIR=${sb.state}\nSTUDIO_DASHBOARD_PORT=abc\n`);
  const bad = sb.run({}, "console", "run");
  assert.notEqual(bad.status, 0);
});

test("console logs: only the current run (with the end of the previous one), control characters removed", () => {
  const sb = sandbox();
  assert.match(sb.run({}, "console", "logs").stdout, /no Console service log yet/);
  mkdirSync(join(sb.state, "console"), { recursive: true, mode: 0o700 });
  const old = Array.from({ length: 30 }, (_, i) => `old ${i}`).join("\n");
  writeFileSync(join(sb.state, "console", "service.log"), `== studio console service started A\n${old}\n== studio console service started B\nnew \u001b[31mred\u001b[0m line\n`);
  const out = sb.run({}, "console", "logs").stdout;
  assert.match(out, /since the last start/);
  assert.match(out, /-- previous run, last lines before this start:\n(old \d+\n){20}-- current run:\n== studio console service started B\nnew \[31mred\[0m line/);
  assert.doesNotMatch(out, /\u001b/);
  assert.doesNotMatch(out, /old 9\n/);
});

test("help and usage name the service commands; the foreground and open forms are unchanged", () => {
  const sb = sandbox();
  const help = sb.run({}, "help").stdout;
  assert.match(help, /As a service \(runs at login, restarts by itself\): console start \| restart \| status \| logs/);
  assert.match(help, /The Director only: console install \| uninstall \| stop/);
  const bad = sb.run({}, "console", "--bogus");
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /studio console install\|uninstall\|start\|stop\|restart\|status\|logs/);
});

test("node lib/agent-markers.js refuse: usage, refusal with the marker names, silence without markers", () => {
  const cli = (args, env) => spawnSync(process.execPath, [join(REPO, "lib", "agent-markers.js"), ...args], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" });
  for (const args of [[], ["refuse"], ["other", "x"], ["refuse", "x", "y"]]) assert.equal(cli(args, {}).status, 2, args.join(" "));
  const no = cli(["refuse", "studio console stop"], { CI: "1" });
  assert.equal(no.status, 1);
  assert.match(no.stderr, /^studio console stop refused: this looks like an agent or CI session \(CI set\)/);
  const ok = cli(["refuse", "studio console stop"], {});
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout + ok.stderr, "");
});

// The Product Lead's sandbox block (lib/product-lead.js productLeadSandbox): what it generates, what assertSafeLaunch refuses,
// the settings that would weaken it, the availability check and the doctor line. Never runs the real claude.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as P from "../lib/product-lead.js";
import { sandbox, hasTmux } from "./product-lead-fixtures.js";

const ROOT = resolve(import.meta.dirname, "..");
const skip = !hasTmux && "tmux is not installed";
const WT = "/work/co/.claude/worktrees/product-pantry";
const ST = "/state";
const GIT = { common: "/work/co/.git", admin: "/work/co/.git/worktrees/product-pantry", ref: "refs/heads/product/pantry-kickoff" };
const catalogue = P.loadCatalogue();
const block = (o = {}) => P.productLeadSandbox({ wt: WT, stateDir: ST, others: [], name: "pantry", git: GIT, home: "/home/dir", uid: 501, platform: "darwin", catalogue, entries: [], ...o });
const settings = (o) => P.productLeadSettings({ wt: WT, stateDir: ST, dir: `${ST}/product-lead/pantry`, name: "pantry", node: "/usr/bin/node", catalogue, sandbox: { git: GIT, home: "/home/dir", uid: 501, platform: "darwin", entries: [], ...o } });
const SETTINGS = `${ST}/product-lead/pantry/settings.json`;
const launch = (s) => ({ args: P.claudeArgs("pantry", SETTINGS), settings: s, name: "pantry", settingsFile: SETTINGS, wt: WT, catalogue });

test("sandbox: on, failing closed, no unsandboxed fallback, no auto-allow, credentials hidden, network closed", () => {
  const b = block();
  assert.equal(b.enabled, true);
  assert.equal(b.failIfUnavailable, true);
  assert.equal(b.allowUnsandboxedCommands, false);
  assert.equal(b.autoAllowBashIfSandboxed, false);
  assert.deepEqual(b.credentials, { preset: "standard" });
  assert.deepEqual(b.network, { allowedDomains: [], allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false });
  assert.equal(block({ localPorts: true }).network.allowLocalBinding, true);
  assert.equal(settings().sandbox.network.allowLocalBinding, false);
  assert.equal(settings({ localPorts: true }).sandbox.network.allowLocalBinding, true);
});

test("sandbox: only the harness's studio commands run outside it, as the catalogue spells them, commit and install for this product only", () => {
  assert.deepEqual(block().excludedCommands, [
    "studio ask *", "studio answer get *", "studio answer from-conversation *", "studio questions --open", "studio questions --open *", "studio questions --json", "studio questions --json *",
    "studio product status *", "studio product check *", "studio product preview *", "studio product approval status *", "studio product list", "studio product list *", "studio notify *",
    "studio product commit pantry -m *", "studio product install pantry", "studio product research pantry", "studio product research status pantry", "studio product research show pantry",
    "studio product pr ship pantry *", "studio product pr status pantry", "studio product pr status pantry --json", "studio product pr findings pantry", "studio product pr next pantry",
    "studio product approval request pantry *", "studio lesson add *", "studio costs list", "studio costs list *",
  ]);
  // Each is an allow rule of the session, so an exclusion never runs anything that would otherwise ask.
  const rules = P.sessionRules(catalogue, "pantry");
  for (const c of block().excludedCommands) assert.ok(rules.includes(`Bash(${c})`), c);
  for (const c of ["npm test", "npm run lint", "npm ci --ignore-scripts", "git commit -m *", "git status", "studio product commit <name> -m *"]) assert.ok(!block().excludedCommands.includes(c), c);
  assert.ok(!rules.some((r) => r.includes("<name>")));
  assert.ok(!catalogue.allow.some((r) => /^Bash\((?:git add|git commit|npm ci)/.test(r)), "no direct commit or install rule");
  assert.throws(() => P.sessionRules(catalogue, "Bad Name"), P.ProductLeadRefusal);
  assert.equal(P.allowFamilyOf("Bash(studio product commit <name> -m *)"), "studio-product-write");
  assert.equal(P.allowFamilyOf("Bash(studio product approval request <name> *)"), "studio-product-write");
  assert.equal(P.allowFamilyOf("Bash(studio product approval status *)"), "studio-product-read");
  for (const r of ["Bash(studio product approval request *)", "Bash(studio product approval *)", "Bash(studio product approval status)", "Bash(studio product approval request pantry *)"]) assert.equal(P.allowFamilyOf(r), null, r);
  for (const r of ["Bash(studio product commit *)", "Bash(studio product commit pantry -m *)", "Bash(studio product install *)", "Bash(studio product install <name> *)", "Bash(studio product commit <name> *)", "Bash(npm ci --ignore-scripts)", "Bash(git commit -m *)"]) assert.equal(P.allowFamilyOf(r), null, r);
  // Research: this product only, the three exact forms; never another product, never any arguments.
  for (const r of ["Bash(studio product research <name>)", "Bash(studio product research status <name>)", "Bash(studio product research show <name>)"]) assert.equal(P.allowFamilyOf(r), "studio-product-research", r);
  for (const r of ["Bash(studio product pr ship <name> *)", "Bash(studio product pr status <name>)", "Bash(studio product pr status <name> --json)", "Bash(studio product pr findings <name>)", "Bash(studio product pr next <name>)"]) assert.equal(P.allowFamilyOf(r), "studio-product-pr", r);
  for (const r of ["Bash(studio product pr merge <name>)", "Bash(studio product pr ship *)", "Bash(studio product pr status <name> *)", "Bash(studio product pr resolve <name>)", "Bash(studio product pr ship <name>*)"]) assert.equal(P.allowFamilyOf(r), null, r);
  for (const r of ["Bash(studio product research *)", "Bash(studio product research <name> *)", "Bash(studio product research pantry)", "Bash(studio product research login)", "Bash(studio product research stop <name>)", "Bash(studio product research stop *)", "Bash(studio product research status *)", "Bash(studio product research show <name> *)"]) assert.equal(P.allowFamilyOf(r), null, r);
});

test("sandbox: nothing under the checkout's .git is writable; only vitest's token folder is, besides the worktree", () => {
  const f = block().filesystem;
  assert.deepEqual(f.allowWrite, ["/home/dir/Library/Application Support/vitest"]);
  assert.equal(f.denyWrite[0], "/work/co/.git", "the whole .git, objects, refs, logs and the worktree's own folder");
  assert.ok(!f.allowWrite.some((p) => p.includes("/.git")));
  assert.deepEqual(block({ platform: "linux" }).filesystem.allowWrite, ["/home/dir/.local/share/vitest"]);
});

test("sandbox: the keychain files, browser profiles and the other sessions' temporary folders are neither readable nor writable", () => {
  const f = block({ others: ["/work/co/.claude/worktrees/product-meals"] }).filesystem;
  const tmp = "/private/tmp/claude-501";
  const expected = [`${tmp}/s`, `${tmp}/-home-dir`, `${tmp}/-state*`, `${tmp}/${P.tmpSlug(ROOT)}*`, `${tmp}/-work-co--claude-worktrees-product-meals*`];
  assert.deepEqual(f.denyRead, [...P.HOME_READ_DENY.map((p) => `/home/dir/${p}`), ...expected]);
  for (const p of ["Library/Keychains", "Library/Cookies", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox", "Library/Group Containers/2BUA8C4S2C.com.1password"]) assert.ok(f.denyRead.includes(`/home/dir/${p}`), p);
  assert.deepEqual(f.denyWrite, ["/work/co/.git", ...expected]);
  assert.deepEqual(f.allowRead, ["/state/cache/modern-web-guidance"], "only the web guidance cache of the state folder");
  // Linux: /tmp.
  const l = block({ platform: "linux", uid: 1000 }).filesystem;
  assert.ok(l.denyRead.includes("/tmp/claude-1000/s"));
  // The session's own folder stays usable; a wildcard that would match it becomes the exact name.
  const own = block({ others: ["/work/co/.claude/worktrees/product-pan"], home: "/work" }).filesystem.denyRead;
  assert.ok(!own.some((p) => p.includes("product-pan*")), "product-pan* would match product-pantry");
  assert.ok(own.includes(`${tmp}/-work-co--claude-worktrees-product-pan`), "pan is denied by its exact name");
  assert.ok(own.includes(`${tmp}/-work`), "the home folder's folder is denied by its exact name, never as a prefix of every folder below it");
  assert.ok(!own.includes(`${tmp}/-work*`));
  assert.ok(!block({ home: WT }).filesystem.denyRead.includes(`${tmp}/${P.tmpSlug(WT)}`), "never the session's own folder");
  assert.equal(P.tmpSlug("/home/x/.local/state/studio"), "-home-x--local-state-studio");
  assert.equal(P.claudeTmpRoot("darwin", 501), "/private/tmp/claude-501");
  assert.throws(() => block({ home: "/home/a b" }), /plain path/);
});

test("temporary folders: where a wildcard would match the session's own folder, exact names (pan and pantry, the studio checkout's prefix)", () => {
  const tmp = "/t";
  const slug = P.tmpSlug;
  // pantry's session; pan is another worktree, so pan's wildcard would match pantry: exact names, also of the
  // folders already there below pan (a session in pan/docs), never pantry's own.
  const own = slug("/co/.claude/worktrees/product-pantry");
  const pan = slug("/co/.claude/worktrees/product-pan");
  const d = P.tmpDenies({ tmp, own, home: "/h", stateDir: "/s", others: ["/co/.claude/worktrees/product-pan"], entries: [own, pan, `${pan}-docs`, `${own}-sub`, "-x"] });
  assert.ok(d.includes(`/t/${pan}`) && d.includes(`/t/${pan}-docs`));
  assert.ok(!d.includes(`/t/${own}`) && !d.some((p) => p.endsWith("*") && own.startsWith(p.slice(3, -1))), "nothing matches the own folder");
  assert.ok(d.includes(`/t/${own}-sub`), "a folder that only starts with the own name is another session's");
  // The other way round: pan's session, pantry another worktree: pantry's wildcard cannot match pan.
  const d2 = P.tmpDenies({ tmp, own: pan, home: "/h", stateDir: "/s", others: ["/co/.claude/worktrees/product-pantry"], entries: [] });
  assert.ok(d2.includes(`/t/${own}*`));
  // A product checkout whose path starts with the studio checkout's (studio and studio-products): the
  // studio checkout's folders are denied by exact name instead of being dropped.
  const studio = slug(ROOT);
  const product = `${studio}-products--claude-worktrees-product-pantry`;
  const d3 = P.tmpDenies({ tmp, own: product, home: "/h", stateDir: "/s", others: [], entries: [studio, `${studio}--claude-worktrees-agent-1`, product] });
  assert.ok(d3.includes(`/t/${studio}`) && d3.includes(`/t/${studio}--claude-worktrees-agent-1`));
  assert.ok(!d3.includes(`/t/${product}`) && !d3.includes(`/t/${studio}*`));
  // The state folder likewise.
  const d4 = P.tmpDenies({ tmp, own: "-s-x", home: "/h", stateDir: "/s", entries: ["-s", "-s-x", "-s-y"] });
  assert.deepEqual(d4.filter((p) => p.startsWith("/t/-s")), ["/t/-s", "/t/-s-y"]);
});

test("launch: the pinned sandbox passes; anything that weakens it refuses", () => {
  P.assertSafeLaunch(launch(settings()));
  P.assertSafeLaunch(launch(settings({ localPorts: true })));
  const bad = (change, why) => {
    const s = settings();
    change(s);
    assert.throws(() => P.assertSafeLaunch(launch(s)), P.ProductLeadRefusal, why);
  };
  bad((s) => delete s.sandbox, "no sandbox");
  bad((s) => (s.sandbox = []), "not an object");
  bad((s) => (s.sandbox.enabled = false), "off");
  bad((s) => (s.sandbox.failIfUnavailable = false), "fails open");
  bad((s) => (s.sandbox.allowUnsandboxedCommands = true), "fallback");
  bad((s) => (s.sandbox.autoAllowBashIfSandboxed = true), "auto-allow skips the allowlist");
  bad((s) => s.sandbox.excludedCommands.push("npm test"), "Product Lead code outside");
  bad((s) => s.sandbox.excludedCommands.push("node *"), "anything outside");
  bad((s) => (s.sandbox.excludedCommands = "studio ask *"), "not a list");
  bad((s) => (s.sandbox.credentials.preset = "none"), "credentials readable");
  bad((s) => (s.sandbox.credentials.files = []), "credentials key");
  bad((s) => s.sandbox.network.allowedDomains.push("registry.npmjs.org"), "a domain");
  bad((s) => s.sandbox.network.allowUnixSockets.push("/var/run/docker.sock"), "a socket");
  bad((s) => (s.sandbox.network.allowAllUnixSockets = true), "every socket");
  bad((s) => (s.sandbox.network.allowLocalBinding = "yes"), "not a boolean");
  bad((s) => (s.sandbox.network.allowLocalPorts = [11434]), "a local port");
  bad((s) => (s.sandbox.network.allowMachLookup = ["*"]), "mach lookup");
  bad((s) => delete s.sandbox.network, "no network block");
  bad((s) => (s.sandbox.filesystem.allowRead = ["/"]), "read back");
  bad((s) => s.sandbox.filesystem.allowRead.push("/state"), "the whole state folder");
  bad((s) => s.sandbox.filesystem.allowRead.push("/state/x/../cache/modern-web-guidance"), "dot-dot");
  bad((s) => delete s.sandbox.filesystem.allowRead, "no list");
  bad((s) => (s.sandbox.filesystem.disabled = true), "filesystem off");
  bad((s) => s.sandbox.filesystem.allowWrite.push("/"), "write anywhere");
  bad((s) => s.sandbox.filesystem.allowWrite.push("/work/co/.git/config"), "git config");
  bad((s) => s.sandbox.filesystem.allowWrite.push("/work/co/.git/hooks/pre-commit"), "git hooks");
  for (const p of ["/work/co/.git/objects", "/work/co/.git/refs/heads/product/pantry-kickoff", "/work/co/.git/logs/refs/heads/product/pantry-kickoff", "/work/co/.git/worktrees/product-pantry/index", "/work/co/.git/worktrees/product-pantry/logs/HEAD", "/work/co/.GIT/objects", "/x/.git/Library/Application Support/vitest", "/x/../Library/Application Support/vitest", "/x/Library/Application Support/vitest/../../.ssh", "/x/Library/Application Support/vitest*"]) bad((s) => s.sandbox.filesystem.allowWrite.push(p), p);
  bad((s) => s.sandbox.filesystem.denyWrite.shift(), "the .git write deny");
  bad((s) => s.sandbox.excludedCommands.push("studio product commit meals -m *"), "another product's commit");
  bad((s) => s.sandbox.excludedCommands.push("npm ci --ignore-scripts"), "npm ci outside");
  bad((s) => s.sandbox.filesystem.denyRead.push("relative"), "not absolute");
  bad((s) => (s.sandbox.enableWeakerNestedSandbox = true), "weaker");
  bad((s) => (s.sandbox.enableWeakerNetworkIsolation = true), "weaker network");
  bad((s) => (s.sandbox.allowAppleEvents = true), "apple events");
});

test("local ports: STUDIO_PRODUCT_LEAD_LOCAL_PORTS off (default) or on, nothing else; a cli-only setting", () => {
  assert.equal(P.localPorts({}), false);
  assert.equal(P.localPorts({ STUDIO_PRODUCT_LEAD_LOCAL_PORTS: "" }), false);
  assert.equal(P.localPorts({ STUDIO_PRODUCT_LEAD_LOCAL_PORTS: "off" }), false);
  assert.equal(P.localPorts({ STUDIO_PRODUCT_LEAD_LOCAL_PORTS: "on" }), true);
  for (const v of ["1", "true", "ON", "yes"]) assert.throws(() => P.localPorts({ STUDIO_PRODUCT_LEAD_LOCAL_PORTS: v }), /off or on/, v);
  assert.ok(readFileSync(join(ROOT, "config/schema.txt"), "utf8").includes("\nSTUDIO_PRODUCT_LEAD_LOCAL_PORTS;enum;off;off|on;"));
  assert.match(readFileSync(join(ROOT, "config/schema.txt"), "utf8"), /^STUDIO_PRODUCT_LEAD_LOCAL_PORTS;.*;cli-only$/m);
  assert.match(readFileSync(join(ROOT, "lib/product.sh"), "utf8"), /STUDIO_PRODUCT_LEAD_LOCAL_PORTS="\$\(config_effective STUDIO_PRODUCT_LEAD_LOCAL_PORTS\)"/);
});

// gitRepo(): a checkout with a kickoff worktree, as studio product new makes it.
function gitRepo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-sbgit-")));
  const co = join(base, "co");
  const g = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "ignore", env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: base, GIT_CONFIG_NOSYSTEM: "1" } });
  mkdirSync(co);
  g(co, "init", "-q", "-b", "main");
  writeFileSync(join(co, "README"), "x\n");
  g(co, "add", "-A");
  g(co, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qm", "init");
  g(co, "worktree", "add", "-q", "-b", "product/pantry-kickoff", ".claude/worktrees/product-pantry");
  return { base, co, wt: join(co, ".claude", "worktrees", "product-pantry") };
}

test("git paths: read from the worktree's .git file, which must point into the checkout's .git/worktrees and back", () => {
  const { base, co, wt } = gitRepo();
  try {
    assert.deepEqual(P.gitPaths(wt, co, "pantry"), { common: join(co, ".git"), admin: join(co, ".git", "worktrees", "product-pantry"), ref: "refs/heads/product/pantry-kickoff" });
    const dotgit = readFileSync(join(wt, ".git"), "utf8");
    const refuse = (why) => assert.throws(() => P.gitPaths(wt, co, "pantry"), (e) => e.code === "worktree-git", why);
    writeFileSync(join(wt, ".git"), "gitdir: relative/path\n");
    refuse("relative");
    writeFileSync(join(wt, ".git"), `gitdir: ${base}/nowhere\n`);
    refuse("missing");
    mkdirSync(join(base, "elsewhere"));
    writeFileSync(join(wt, ".git"), `gitdir: ${base}/elsewhere\n`);
    refuse("outside the checkout's worktrees folder");
    mkdirSync(join(co, ".git", "worktrees", "decoy"));
    writeFileSync(join(co, ".git", "worktrees", "decoy", "gitdir"), `${join(co, "README")}\n`);
    writeFileSync(join(wt, ".git"), `gitdir: ${join(co, ".git", "worktrees", "decoy")}\n`);
    refuse("another worktree's folder");
    rmSync(join(co, ".git", "worktrees", "decoy", "gitdir"));
    refuse("no back link");
    writeFileSync(join(wt, ".git"), dotgit);
    P.gitPaths(wt, co, "pantry");
    rmSync(join(wt, ".git"));
    symlinkSync(join(co, ".git"), join(wt, ".git"));
    refuse("a link");
    assert.throws(() => P.gitPaths(co, co, "pantry"), (e) => e.code === "worktree-git", "a main checkout's .git is a folder");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("user and managed settings: any user sandbox key refuses; managed sandbox settings may only tighten", () => {
  const home = mkdtempSync(join(tmpdir(), "studio-sbset-"));
  const sys = join(home, "managed");
  mkdirSync(join(home, ".claude"));
  mkdirSync(sys);
  const env = { HOME: home, STUDIO_TEST: "1", STUDIO_TEST_MANAGED_SETTINGS_DIR: sys };
  try {
    for (const sb of [{}, { excludedCommands: ["curl *"] }, { enabled: true }, { network: { allowedDomains: ["*"] } }]) {
      writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ sandbox: sb }));
      assert.throws(() => P.userSettingsCheck(env), (e) => e.code === "user-sandbox" && /Remove the sandbox key/.test(e.message), JSON.stringify(sb));
    }
    writeFileSync(join(home, ".claude/settings.json"), "{}");
    P.userSettingsCheck(env);
    const managed = (sb) => writeFileSync(join(sys, "managed-settings.json"), JSON.stringify({ sandbox: sb }));
    managed({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false });
    P.hooksCheck(env);
    for (const [sb, key] of [[{ enabled: false }, "enabled"], [{ excludedCommands: ["npm test"] }, "excludedCommands"], [{ allowUnsandboxedCommands: true }, "allowUnsandboxedCommands"], [{ network: {} }, "network"], [{ filesystem: { allowWrite: ["/"] } }, "filesystem"], [{ failIfUnavailable: false }, "failIfUnavailable"]]) {
      managed(sb);
      assert.throws(() => P.hooksCheck(env), (e) => e.code === "sandbox-managed" && e.message.includes(`sets sandbox.${key},`), key);
    }
    managed([]);
    assert.throws(() => P.hooksCheck(env), (e) => e.code === "sandbox-managed" && /not an object/.test(e.message));
    assert.equal(P.managedSandboxProblem(undefined), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// bins(names): a folder with stub programs on it, for findBin.
function bins(names) {
  const d = mkdtempSync(join(tmpdir(), "studio-sbbin-"));
  for (const n of names) {
    writeFileSync(join(d, n), "#!/bin/sh\nexit 0\n");
    chmodSync(join(d, n), 0o755);
  }
  return { d, env: { PATH: d, STUDIO_BIN_DIRS: "" } };
}

test("availability: macOS runs sandbox-exec; Linux needs bubblewrap and socat and a working bwrap; elsewhere none", () => {
  const calls = [];
  const ok = (bin, args) => calls.push([bin, ...args]);
  const fails = () => {
    throw new Error("no");
  };
  assert.equal(P.sandboxCheck({ platform: "darwin", run: ok }), null);
  assert.deepEqual(calls[0], ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]);
  assert.match(P.sandboxCheck({ platform: "darwin", run: fails }).why, /sandbox-exec/);
  const none = bins([]);
  const linuxMissing = P.sandboxCheck({ platform: "linux", env: none.env, run: ok });
  assert.match(linuxMissing.why, /bubblewrap \(bwrap\) and socat not installed/);
  assert.equal(linuxMissing.fix, "sudo apt install bubblewrap socat");
  const half = bins(["bwrap"]);
  assert.match(P.sandboxCheck({ platform: "linux", env: half.env, run: ok }).why, /^socat not installed/);
  const both = bins(["bwrap", "socat"]);
  assert.equal(P.sandboxCheck({ platform: "linux", env: both.env, run: ok }), null);
  assert.equal(calls.at(-1)[0], join(both.d, "bwrap"));
  assert.ok(calls.at(-1).includes("--unshare-net"));
  assert.match(P.sandboxCheck({ platform: "linux", env: both.env, run: fails }).why, /cannot start a sandbox/);
  assert.match(P.sandboxCheck({ platform: "win32", run: ok }).why, /no sandbox on win32/);
  for (const b of [none, half, both]) rmSync(b.d, { recursive: true, force: true });
});

test("doctor line: warns when unavailable; passes on the verified Claude Code version; informs on another", () => {
  const ok = () => "";
  const fails = () => {
    throw new Error("no");
  };
  const w = P.sandboxDoctor({ platform: "darwin", run: fails, version: P.SANDBOX_VERIFIED_WITH });
  assert.equal(w.status, "warn");
  assert.match(w.detail, /studio product start refuses/);
  assert.deepEqual(P.sandboxDoctor({ platform: "darwin", run: ok, version: P.SANDBOX_VERIFIED_WITH }), { status: "pass", title: `Product Lead sandbox available (verified with Claude Code ${P.SANDBOX_VERIFIED_WITH})`, detail: "", fix: "" });
  const i = P.sandboxDoctor({ platform: "darwin", run: ok, version: "9.9.9" });
  assert.equal(i.status, "info");
  assert.match(i.title, new RegExp(`last verified with Claude Code ${P.SANDBOX_VERIFIED_WITH.replaceAll(".", "\\.")}, this machine has 9\\.9\\.9`));
  assert.equal(i.fix, "STUDIO_SANDBOX_E2E=1 node --test test/product-lead-sandbox-e2e.test.js");
  // The version comes from claude --version when not given; none found reads as unknown.
  const c = bins(["claude"]);
  const run = (bin, args) => (bin.endsWith("/claude") && args[0] === "--version" ? "9.9.8 (Claude Code)\n" : "");
  assert.match(P.sandboxDoctor({ platform: "darwin", env: c.env, run }).title, /this machine has 9\.9\.8$/);
  assert.match(P.sandboxDoctor({ platform: "darwin", env: { PATH: "", STUDIO_BIN_DIRS: "" }, run: ok }).title, /an unknown version/);
  const broken = (bin) => {
    if (bin.endsWith("/claude")) throw new Error("x");
    return "";
  };
  assert.match(P.sandboxDoctor({ platform: "darwin", env: c.env, run: broken }).title, /an unknown version/);
  rmSync(c.d, { recursive: true, force: true });
  // The command studio doctor runs prints the four fields; anything else is a usage error.
  const r = spawnSync(process.execPath, [join(ROOT, "lib/product-lead.js"), "sandbox-doctor"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^status (pass|info|warn)\ntitle Product Lead sandbox .*\ndetail .*\nfix .*\n$/);
  assert.equal(spawnSync(process.execPath, [join(ROOT, "lib/product-lead.js"), "other"], { encoding: "utf8" }).status, 2);
  assert.match(readFileSync(join(ROOT, "lib/doctor.sh"), "utf8"), /\n  doctor_product_lead_sandbox\n/);
});

test("start: refuses where the sandbox cannot start, and launches with the sandbox block and the real git paths", { skip }, async () => {
  const sb = sandbox();
  try {
    const wt = await sb.product("pantry");
    const r = await sb.run(["start", "pantry", "--detach", "--json"], { sandboxCheck: () => ({ why: "bubblewrap (bwrap) not installed", fix: "sudo apt install bubblewrap socat" }) });
    assert.equal(r.code, 1);
    const j = JSON.parse(r.out);
    assert.equal(j.code, "no-sandbox");
    assert.match(j.message, /sandbox cannot start on this machine: bubblewrap \(bwrap\) not installed\. A Product Lead never runs its commands without it\. Fix: sudo apt install bubblewrap socat/);
    assert.equal(existsSync(join(sb.dump, "argv.txt")), false, "nothing was launched");
    assert.equal(JSON.parse((await sb.run(["start", "pantry", "--detach", "--json"], { env: { STUDIO_PRODUCT_LEAD_LOCAL_PORTS: "maybe" } })).out).message.includes("off or on"), true);
    const ok = await sb.run(["start", "pantry", "--detach"], { env: { STUDIO_PRODUCT_LEAD_LOCAL_PORTS: "on" } });
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /local ports are open to the Product Lead's commands \(STUDIO_PRODUCT_LEAD_LOCAL_PORTS on\)/);
    assert.match(ok.out, /Ollama, which can fetch from the internet and so send data out/);
    await sb.waitFor(join(sb.dump, "env.txt"));
    const s = JSON.parse(readFileSync(join(sb.state, "product-lead", "pantry", "settings.json"), "utf8"));
    const common = realpathSync(join(sb.m.dir, ".git"));
    assert.equal(s.sandbox.filesystem.denyWrite[0], common);
    assert.ok(!s.sandbox.filesystem.allowWrite.some((p) => p.startsWith(common)));
    assert.ok(s.permissions.allow.includes("Bash(studio product commit pantry -m *)") && s.permissions.allow.includes("Bash(studio product install pantry)"));
    assert.ok(s.sandbox.excludedCommands.includes("studio product commit pantry -m *"));
    // The checkout this session was started for, which studio product commit and install act on.
    assert.deepEqual(P.readTarget(sb.state, "pantry"), { repo: "acme/platform", checkout: realpathSync(sb.m.dir), worktree: realpathSync(wt) });
    assert.equal(s.sandbox.network.allowLocalBinding, true);
    assert.ok(s.permissions.allow.includes(`Edit(/${wt}/**)`), "the worktree is writable through its Edit rule");
  } finally {
    sb.kill();
  }
});

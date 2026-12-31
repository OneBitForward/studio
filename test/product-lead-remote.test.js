// Remote Control for Product Lead sessions (lib/product-lead.js remoteControl, remoteCheck, claudeArgs, assertSafeLaunch,
// remoteRequested): the setting, the per-start override, the pinned launch arguments, the refusals, what
// studio product sessions and the Console show, and the skill text. A stub claude, the real tmux on a private test
// socket, a temporary HOME and state folder: never a real Claude session, the real state folder, the channel,
// ports 4317/4318 or tailscale.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as P from "../lib/product-lead.js";
import { sandbox, hasTmux } from "./product-lead-fixtures.js";
import { productsPage, readProducts, readRemoteControl, readSessionList, readSessions } from "../dashboard/lifecycle-page.js";
import { homePage } from "../dashboard/home-page.js";

const ROOT = resolve(".");
const skip = !hasTmux && "tmux is not installed";
const read = (f) => readFileSync(join(ROOT, f), "utf8");

// ---------- the setting ----------

test("setting: STUDIO_PRODUCT_LEAD_REMOTE_CONTROL on (default) or off, nothing else; cli-only and passed by studio product", () => {
  assert.equal(P.remoteControl({}), true, "unset: on");
  assert.equal(P.remoteControl({ STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "" }), true);
  assert.equal(P.remoteIsDefault({}), true);
  assert.equal(P.remoteIsDefault({ STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "on" }), false);
  assert.equal(P.remoteControl({ STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "off" }), false);
  assert.equal(P.remoteControl({ STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "on" }), true);
  for (const v of ["1", "true", "ON", "yes", "on "]) assert.throws(() => P.remoteControl({ STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: v }), /off or on/, v);
  assert.match(read("config/schema.txt"), /^STUDIO_PRODUCT_LEAD_REMOTE_CONTROL;enum;on;on\|off;[^;\n]+;cli-only$/m);
  assert.match(read("lib/product.sh"), /STUDIO_PRODUCT_LEAD_REMOTE_CONTROL="\$\(config_explicit STUDIO_PRODUCT_LEAD_REMOTE_CONTROL\)"/);
  assert.ok(JSON.stringify(JSON.parse(read("architecture/model.json"))).includes('"value":"STUDIO_PRODUCT_LEAD_REMOTE_CONTROL"'), "the architecture model names the setting");
});

// ---------- the launch arguments ----------

const WT = "/work/co/.claude/worktrees/product-pantry";
const ST = "/state";
const SETTINGS = `${ST}/product-lead/pantry/settings.json`;
const MCP = `${ST}/product-lead/pantry/mcp.json`;
const GIT = { common: "/work/co/.git", admin: "/work/co/.git/worktrees/product-pantry", ref: "refs/heads/product/pantry-kickoff" };
const SB = { git: GIT, home: "/home/dir", uid: 501, platform: "darwin", localPorts: false, entries: [] };
const settings = () => P.productLeadSettings({ wt: WT, stateDir: ST, dir: `${ST}/product-lead/pantry`, name: "pantry", node: "/usr/bin/node", catalogue: P.loadCatalogue(), harnessDeny: [], sandbox: SB });

test("launch: --remote-control \"<name> Product Lead\" only when requested, before the prompt, everything else unchanged", () => {
  const off = P.claudeArgs("pantry", SETTINGS);
  assert.deepEqual(off, ["--permission-mode", "default", "--setting-sources", "user", "--settings", SETTINGS, "--name", "studio-product-pantry", "--strict-mcp-config", "--mcp-config", MCP, "--", "/product-lead pantry"]);
  assert.deepEqual(P.claudeArgs("pantry", SETTINGS, { remote: false }), off);
  const on = P.claudeArgs("pantry", SETTINGS, { remote: true });
  assert.deepEqual(on, ["--permission-mode", "default", "--setting-sources", "user", "--settings", SETTINGS, "--name", "studio-product-pantry", "--remote-control", "pantry Product Lead", "--strict-mcp-config", "--mcp-config", MCP, "--", "/product-lead pantry"]);
  assert.equal(P.remoteName("meal-plan2"), "meal-plan2 Product Lead");
  for (const bad of ["Pantry", "a b", "x;y", "../x", "", "pantry\nProduct Lead", 42, null]) assert.throws(() => P.remoteName(bad), /not a product name/, String(bad));
  assert.throws(() => P.claudeArgs("a b", SETTINGS, { remote: true }), /not a product name/);
});

test("assertSafeLaunch: pins --remote-control exactly when remote, refuses it otherwise; the settings checks still apply", () => {
  const catalogue = P.loadCatalogue();
  const base = (remote, args = P.claudeArgs("pantry", SETTINGS, { remote })) => ({ args, settings: settings(), name: "pantry", settingsFile: SETTINGS, wt: WT, catalogue, remote });
  P.assertSafeLaunch(base(true));
  P.assertSafeLaunch(base(false));
  P.assertSafeLaunch({ ...base(false), remote: undefined });
  const refuses = (c, why) => assert.throws(() => P.assertSafeLaunch(c), P.ProductLeadRefusal, why);
  refuses(base(false, P.claudeArgs("pantry", SETTINGS, { remote: true })), "remote arguments without remote requested");
  refuses({ ...base(false, P.claudeArgs("pantry", SETTINGS, { remote: true })), remote: undefined }, "the default is off");
  refuses({ ...base(true, P.claudeArgs("pantry", SETTINGS, { remote: false })) }, "remote requested but not passed");
  refuses({ ...base(true), remote: "yes" }, "only true pins it");
  const on = () => P.claudeArgs("pantry", SETTINGS, { remote: true });
  const edit = (f) => {
    const a = on();
    f(a);
    return base(true, a);
  };
  refuses(edit((a) => (a[9] = "meals Product Lead")), "another product's name");
  refuses(edit((a) => (a[9] = "pantry Product Lead; x")), "extra text");
  refuses(edit((a) => a.splice(9, 1)), "no name: the prompt would be taken as one");
  refuses(edit((a) => a.splice(8, 2, "--remote-control=pantry Product Lead")), "the = form");
  refuses(edit((a) => a.splice(8, 2, "--rc", "pantry Product Lead")), "the alias");
  refuses(edit((a) => a.splice(10, 0, "--remote-control", "pantry Product Lead")), "twice");
  refuses(edit((a) => a.splice(10, 0, "--remote-control-session-name-prefix", "x")), "the name prefix flag");
  refuses(edit((a) => a.unshift("--dangerously-skip-permissions")), "a bypass flag next to it");
  const weak = base(true);
  weak.settings.permissions.defaultMode = "bypassPermissions";
  refuses(weak, "bypass");
  const sb = base(true);
  sb.settings.sandbox.network.allowedDomains = ["*"];
  refuses(sb, "network");
  const env = base(true);
  env.settings.disableRemoteControl = false;
  refuses(env, "the settings never carry Remote Control keys");
});

// ---------- the refusals ----------

test("remoteCheck: variables and settings that switch Remote Control off refuse a remote start; remoteControlAtStartup refuses one without", () => {
  const home = mkdtempSync(join(tmpdir(), "studio-remote-"));
  const sys = join(home, "managed");
  mkdirSync(join(home, ".claude"));
  mkdirSync(sys);
  const user = join(home, ".claude", "settings.json");
  const env = { HOME: home, STUDIO_TEST: "1", STUDIO_TEST_MANAGED_SETTINGS_DIR: sys };
  const pane = P.paneEnv({ PATH: "/bin", HOME: home }, "/st", { remote: true });
  const check = (remote, p = pane) => P.remoteCheck({ remote, pane: p, env });
  const refusal = (remote, re, code = "remote-unavailable", p = pane) => assert.throws(() => check(remote, p), (e) => e instanceof P.ProductLeadRefusal && e.code === code && re.test(e.message), String(re));
  try {
    check(true);
    check(false);
    for (const k of P.REMOTE_OFF_VARS) {
      for (const v of ["1", "true", 1]) {
        writeFileSync(user, JSON.stringify({ env: { [k]: v } }));
        refusal(true, new RegExp(`env block of .*settings\\.json sets ${k}, which switches it off`));
        check(false);
      }
      refusal(true, new RegExp(`the Product Lead's environment sets ${k}`), "remote-unavailable", { ...pane, [k]: "1" });
    }
    writeFileSync(user, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" } }));
    refusal(true, /sets ANTHROPIC_BASE_URL/);
    for (const ok of ["https://api.anthropic.com", "https://api.anthropic.com/", ""]) {
      writeFileSync(user, JSON.stringify({ env: { ANTHROPIC_BASE_URL: ok, CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "" } }));
      check(true);
    }
    writeFileSync(user, JSON.stringify({ env: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1" }));
    check(true);
    writeFileSync(user, JSON.stringify({ disableRemoteControl: true }));
    refusal(true, /settings\.json sets disableRemoteControl\. Remove it, or start with --no-remote/);
    check(false);
    writeFileSync(user, JSON.stringify({ disableRemoteControl: false, remoteControlAtStartup: true }));
    check(true);
    refusal(false, /sets remoteControlAtStartup, so this Product Lead session would be reachable from your Claude apps/, "remote-at-startup");
    writeFileSync(user, JSON.stringify({ remoteControlAtStartup: "true" }));
    check(false);
    writeFileSync(user, "[]");
    check(true);
    rmSync(user);
    // Managed settings: their env block and disableRemoteControl; an unreadable or malformed file refuses.
    writeFileSync(join(sys, "managed-settings.json"), JSON.stringify({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }));
    refusal(true, /the managed settings file .*managed-settings\.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC/);
    check(false);
    writeFileSync(join(sys, "managed-settings.json"), "{}");
    mkdirSync(join(sys, "managed-settings.d"));
    writeFileSync(join(sys, "managed-settings.d", "20-rc.json"), JSON.stringify({ disableRemoteControl: true }));
    refusal(true, /20-rc\.json sets disableRemoteControl\. Start with --no-remote/);
    writeFileSync(join(sys, "managed-settings.d", "20-rc.json"), "{");
    assert.throws(() => check(true), (e) => e.code === "managed-settings" && /20-rc\.json is not valid JSON/.test(e.message));
    rmSync(join(sys, "managed-settings.d"), { recursive: true });
    // remoteControlAtStartup in managed settings: refused the same way when remote is not requested.
    writeFileSync(join(sys, "managed-settings.json"), JSON.stringify({ remoteControlAtStartup: true }));
    refusal(false, /the managed settings file .*managed-settings\.json sets remoteControlAtStartup, so this Product Lead session would be reachable/, "remote-at-startup");
    check(true);
    writeFileSync(join(sys, "managed-settings.json"), "{}");
    // Claude Code's global config (~/.claude.json, or CLAUDE_CONFIG_DIR/.claude.json): /config may keep the switch there.
    const global = join(home, ".claude.json");
    writeFileSync(global, JSON.stringify({ numStartups: 3, remoteControlAtStartup: true }));
    refusal(false, /\.claude\.json sets remoteControlAtStartup/, "remote-at-startup");
    check(true);
    writeFileSync(global, JSON.stringify({ remoteControlAtStartup: false }));
    assert.deepEqual(check(false), []);
    const alt = join(home, "alt");
    mkdirSync(alt);
    writeFileSync(join(alt, ".claude.json"), JSON.stringify({ remoteControlAtStartup: true }));
    assert.throws(() => P.remoteCheck({ remote: false, pane, env: { ...env, CLAUDE_CONFIG_DIR: alt } }), (e) => e.code === "remote-at-startup" && e.message.includes(join(alt, ".claude.json")), "CLAUDE_CONFIG_DIR's global config, not the home folder's");
    // Unreadable (mid-write, not JSON, an array): a note, never a refusal, and never its contents.
    for (const bad of ["{\"remoteControlAtStartup\": tr", "[]"]) {
      writeFileSync(global, bad);
      const notes = check(false);
      assert.equal(notes.length, 1);
      assert.match(notes[0], /could not read .*\.claude\.json to check remoteControlAtStartup/);
      assert.ok(!notes[0].includes("tr\""), "no file content in the note");
    }
    rmSync(global);
    assert.deepEqual(check(false), [], "no global config: nothing to say");
    assert.deepEqual(P.readGlobalConfig({}), {});
    assert.deepEqual(P.readGlobalConfig({ HOME: "relative" }), {});
    mkdirSync(global);
    assert.equal(P.readGlobalConfig(env).unreadable, true, "a folder is not a config file");
    rmSync(global, { recursive: true });
    // A user settings file that cannot be read refuses, as for every start.
    writeFileSync(user, "{");
    assert.throws(() => check(false), (e) => e.code === "user-settings");
  } finally {
    rmSync(home, { recursive: true });
  }
});

// ---------- the environment ----------

test("environment: STUDIO_PRODUCT_LEAD_REMOTE is 1 or 0 in the pane's variables, and clean-exec.sh passes only exactly 1", () => {
  assert.equal(P.paneEnv({ PATH: "/bin" }, "/st", { remote: true }).STUDIO_PRODUCT_LEAD_REMOTE, "1");
  assert.equal(P.paneEnv({ PATH: "/bin" }, "/st").STUDIO_PRODUCT_LEAD_REMOTE, "0");
  assert.equal(P.paneEnv({ PATH: "/bin", STUDIO_PRODUCT_LEAD_REMOTE: "1" }, "/st").STUDIO_PRODUCT_LEAD_REMOTE, "0", "the caller's value never decides");
  const run = (v) => execFileSync(join(ROOT, "lib/clean-exec.sh"), ["product-lead", "/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", ...(v === undefined ? {} : { STUDIO_PRODUCT_LEAD_REMOTE: v }) }, encoding: "utf8" });
  assert.match(run("1"), /^STUDIO_PRODUCT_LEAD_REMOTE=1$/m);
  for (const v of [undefined, "0", "", "11", "1 ", "yes"]) assert.doesNotMatch(run(v), /STUDIO_PRODUCT_LEAD_REMOTE/, String(v));
});

// ---------- the session record ----------

test("remoteRequested: from the start's record only, never older than the session; anything odd is unknown", () => {
  const st = mkdtempSync(join(tmpdir(), "studio-remote-st-"));
  const dir = join(st, "product-lead", "pantry");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, P.TARGET_FILE);
  try {
    assert.equal(P.remoteRequested(st, "pantry", 0), null, "no record");
    P.writeTarget(dir, { repo: "acme/platform", checkout: "/co", worktree: "/co/.claude/worktrees/product-pantry", remote: true });
    const ts = Date.parse(JSON.parse(readFileSync(file, "utf8")).ts);
    assert.equal(P.remoteRequested(st, "pantry", Math.floor(ts / 1000) * 1000), true);
    assert.equal(P.remoteRequested(st, "pantry", ts + 5000), null, "a record from an earlier session");
    P.writeTarget(dir, { repo: "acme/platform", checkout: "/co", worktree: "/co/.claude/worktrees/product-pantry" });
    assert.equal(P.remoteRequested(st, "pantry", 0), false);
    assert.equal(P.readTarget(st, "pantry").repo, "acme/platform", "the commit and install record still reads");
    for (const bad of ["{", "[]", JSON.stringify({ remote: "yes", ts: new Date().toISOString() }), JSON.stringify({ remote: true }), JSON.stringify({ remote: true, ts: "x" }), "x".repeat(5000)]) {
      writeFileSync(file, bad);
      assert.equal(P.remoteRequested(st, "pantry", 0), null, bad.slice(0, 40));
    }
    assert.equal(P.remoteRequested(st, "../x", 0), null);
  } finally {
    rmSync(st, { recursive: true });
  }
});

// ---------- start, sessions, status (real tmux, private socket, stub claude) ----------

const argvOf = (sb) => readFileSync(join(sb.dump, "argv.txt"), "utf8").trim().split("\n");
const fresh = (sb) => {
  for (const f of ["argv.txt", "env.txt"]) rmSync(join(sb.dump, f), { force: true });
};

test("start: the setting, --remote and --no-remote decide the launch, the pane's variable, the note and the listing", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    const file = join(sb.state, "product-lead", "pantry", "settings.json");
    // Setting on: launched with --remote-control "pantry Product Lead"; the note says what it means.
    let r = await sb.run(["start", "pantry", "--detach"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "on" } });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /note {4}Remote Control requested: this session will be reachable from your Claude apps \(claude\.ai\/code and the Claude app\) as "pantry Product Lead", and its conversation is stored on Anthropic's servers while it is connected\./);
    assert.equal(r.out.split("\n").filter((l) => l.includes("Remote Control requested")).length, 1, "one note");
    let env = await sb.waitFor(join(sb.dump, "env.txt"));
    assert.deepEqual(argvOf(sb), ["--permission-mode", "default", "--setting-sources", "user", "--settings", file, "--name", "studio-product-pantry", "--remote-control", "pantry Product Lead", "--strict-mcp-config", "--mcp-config", join(dirname(file), "mcp.json"), "--", "/product-lead pantry"]);
    assert.match(env, /^STUDIO_PRODUCT_LEAD_REMOTE=1$/m);
    assert.match(env, /^STUDIO_AGENT=1$/m);
    assert.ok(!/^(CLAUDE_CODE_DISABLE|ANTHROPIC_|DISABLE_TELEMETRY)/m.test(env), "no variable that switches it off, and no telemetry switch");
    const s = JSON.parse(readFileSync(file, "utf8"));
    P.assertSafeLaunch({ args: P.claudeArgs("pantry", file, { remote: true }), settings: s, name: "pantry", settingsFile: file, wt: s.permissions.allow[0].slice("Read(/".length, -"/**)".length), catalogue: P.loadCatalogue(), remote: true });
    assert.deepEqual(Object.keys(s).sort(), ["disableClaudeAiConnectors", "hooks", "permissions", "sandbox"], "the generated settings carry no Remote Control key");
    assert.match((await sb.run(["sessions"])).out, /^pantry\tstarted [^\t]+\trunning\tremote control: requested$/m);
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0].remoteControl, "requested");
    // The Product Lead skill reads it through studio product status (run in the session, so with the pane's variable).
    const st = await sb.run(["status", "pantry"], { env: { STUDIO_PRODUCT_LEAD_REMOTE: "1" } });
    assert.match(st.out, /^remote {2}requested: this Product Lead session was started with Remote Control \(STUDIO_PRODUCT_LEAD_REMOTE=1\)$/m);
    assert.doesNotMatch((await sb.run(["status", "pantry"])).out, /^remote/m, "without the variable: no line");
    assert.doesNotMatch((await sb.run(["status", "pantry"], { env: { STUDIO_PRODUCT_LEAD_REMOTE: "0" } })).out, /^remote/m);
    // The name from before the rename is not read: such a session is stopped and started again after the update.
    assert.doesNotMatch((await sb.run(["status", "pantry"], { env: { STUDIO_PLANNER_REMOTE: "1" } })).out, /^remote/m);
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    // --no-remote overrides the setting for one start.
    fresh(sb);
    r = await sb.run(["start", "pantry", "--detach", "--no-remote"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "on" } });
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out, /Remote Control/);
    env = await sb.waitFor(join(sb.dump, "env.txt"));
    assert.ok(!argvOf(sb).some((a) => a.startsWith("--remote")), "no --remote-control");
    assert.doesNotMatch(env, /STUDIO_PRODUCT_LEAD_REMOTE/);
    assert.match((await sb.run(["sessions"])).out, /\trunning\tremote control: off$/m);
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0].remoteControl, "off");
    await sb.run(["stop", "pantry"]);
    // --remote with the setting off; --json says what was requested.
    fresh(sb);
    r = await sb.run(["start", "pantry", "--detach", "--json", "--remote"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "off" } });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(JSON.parse(r.out), { ok: true, session: "studio-product-pantry", remoteControl: "requested", remote: true });
    await sb.waitFor(join(sb.dump, "env.txt"));
    assert.ok(argvOf(sb).includes("--remote-control"));
    await sb.run(["stop", "pantry"]);
    // Setting off: not requested, and --json says so.
    fresh(sb);
    r = await sb.run(["start", "pantry", "--detach", "--json"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "off" } });
    assert.deepEqual(JSON.parse(r.out), { ok: true, session: "studio-product-pantry", remoteControl: "off", remote: false });
    await sb.waitFor(join(sb.dump, "env.txt"));
    assert.ok(!argvOf(sb).includes("--remote-control"));
    await sb.run(["stop", "pantry"]);
    // Unset: on by default, requested.
    fresh(sb);
    r = await sb.run(["start", "pantry", "--detach", "--json"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "" } });
    assert.deepEqual(JSON.parse(r.out), { ok: true, session: "studio-product-pantry", remoteControl: "requested", remote: true });
    await sb.waitFor(join(sb.dump, "env.txt"));
    assert.ok(argvOf(sb).includes("--remote-control"), "requested by default");
  } finally {
    sb.kill();
  }
});

test("start: refused, with nothing launched, for both flags, a bad setting, or settings that would make Remote Control other than asked", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    const both = await sb.run(["start", "pantry", "--detach", "--remote", "--no-remote"]);
    assert.equal(both.code, 2);
    assert.match(both.err, /usage: studio product start <name> \[--detach\] \[--json\] \[--remote \| --no-remote\]/);
    for (const sub of ["stop", "attach", "sessions"]) assert.equal((await sb.run([sub, ...(sub === "sessions" ? [] : ["pantry"]), "--remote"])).code, 2, `${sub} takes no --remote`);
    const bad = await sb.run(["start", "pantry", "--detach", "--json"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "yes" } });
    assert.equal(bad.code, 1);
    assert.match(JSON.parse(bad.out).message, /STUDIO_PRODUCT_LEAD_REMOTE_CONTROL must be off or on/);
    const bad2 = await sb.run(["start", "pantry", "--detach", "--no-remote"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "yes" } });
    assert.equal(bad2.code, 1, "a bad setting refuses even with an override");
    mkdirSync(join(sb.m.root, ".claude"), { recursive: true });
    const user = join(sb.m.root, ".claude", "settings.json");
    writeFileSync(user, JSON.stringify({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }));
    let r = await sb.run(["start", "pantry", "--detach", "--json", "--remote"]);
    assert.equal(r.code, 1);
    let j = JSON.parse(r.out);
    assert.equal(j.code, "remote-unavailable");
    assert.match(j.message, /^Remote Control was requested, but the env block of ~\/\.claude\/settings\.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, which switches it off in Claude Code\. Remove it, or start with --no-remote/);
    // On only by default: no refusal. The session starts without Remote Control and says why.
    fresh(sb);
    r = await sb.run(["start", "pantry", "--detach", "--json"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "" } });
    assert.equal(r.code, 0, r.out);
    j = JSON.parse(r.out);
    assert.equal(j.remote, false);
    assert.equal(j.remoteControl, "off");
    assert.match(j.remoteNote, /^the env block of ~?[^ ]*settings\.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, which switches it off in Claude Code$/);
    await sb.waitFor(join(sb.dump, "env.txt"));
    assert.ok(!argvOf(sb).includes("--remote-control"), "started without Remote Control");
    assert.match((await sb.run(["sessions"])).out, /\trunning\tremote control: off$/m);
    // The record keeps the reason, and the sessions list carries it for the card.
    const listed = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0];
    assert.equal(listed.remoteControl, "off");
    assert.equal(listed.remoteNote, j.remoteNote);
    await sb.run(["stop", "pantry"]);
    r = await sb.run(["start", "pantry", "--detach"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "" } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.split("\n").filter((l) => l.startsWith("note    Remote Control is on by default but this session starts without it:")).length, 1, "one line in the start message");
    await sb.run(["stop", "pantry"]);
    // Text mode: the same refusal on stderr, exit 1.
    r = await sb.run(["start", "pantry", "--detach"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "on" } });
    assert.equal(r.code, 1);
    assert.match(r.err, /switches it off in Claude Code/);
    writeFileSync(user, JSON.stringify({ disableRemoteControl: true }));
    j = JSON.parse((await sb.run(["start", "pantry", "--detach", "--json", "--remote"])).out);
    assert.equal(j.code, "remote-unavailable");
    assert.match(j.message, /sets disableRemoteControl/);
    writeFileSync(user, JSON.stringify({ remoteControlAtStartup: true }));
    fresh(sb);
    j = JSON.parse((await sb.run(["start", "pantry", "--detach", "--json"], { env: { STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "off" } })).out);
    assert.equal(j.code, "remote-at-startup");
    assert.match(j.message, /would be reachable from your Claude apps although Remote Control for Product Leads is off/);
    assert.equal(existsSync(join(sb.dump, "argv.txt")), false, "nothing was launched");
    assert.equal((await sb.run(["sessions", "--json"])).out, JSON.stringify({ ok: true, sessions: [] }));
    // With remoteControlAtStartup the start goes ahead when Remote Control is requested.
    r = await sb.run(["start", "pantry", "--detach", "--remote"]);
    assert.equal(r.code, 0, r.err);
    // Under an agent marker the flags change nothing: refused as before.
    await sb.run(["stop", "pantry"]);
    const agent = await sb.run(["start", "pantry", "--detach", "--remote"], { env: { STUDIO_AGENT: "1" } });
    assert.equal(agent.code, 1);
    assert.match(agent.err, /looks like an agent or CI session/);
  } finally {
    sb.kill();
  }
});

// ---------- the Console ----------

test("Console: remote control as requested at start on the card and the Needs you row; anything else is not shown", () => {
  const MODEL = JSON.parse(read("lifecycle/model.json"));
  const stages = ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"].map((stage, i) => ({ stage, state: i ? "not started" : "in progress" }));
  const products = readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: ["pantry", "meals", "notes", "todo"].map((name) => ({ name, location: "kickoff", branch: `product/${name}-kickoff`, status: "ok", current: "Brief", stages, leftover: false })) }) });
  const r = { code: 0, stdout: JSON.stringify({ ok: true, sessions: [{ name: "pantry", state: "waiting for input", since: "2026-12-30T08:00:00.000Z", remoteControl: "requested" }, { name: "meals", state: "running", remoteControl: "off" }, { name: "notes", state: "running", remoteControl: "connected" }, { name: "todo", state: "running", remoteControl: "<b>" }] }) };
  const list = readSessionList(r);
  assert.deepEqual(list.map((x) => x.remoteControl), ["requested", "off", undefined, undefined], "only requested or off is read");
  assert.deepEqual([...readRemoteControl(r)], [["pantry", "requested"], ["meals", "off"]]);
  assert.deepEqual([...readRemoteControl({ code: 1 })], []);
  const page = productsPage(MODEL, products, { csrf: "t" }, readSessions(r), null, readRemoteControl(r));
  const card = (n) => new RegExp(`id="product-lead-${n}">[^]*?(?=id="product-lead-|$)`).exec(page)[0];
  assert.match(card("pantry"), /<strong>Remote control:<\/strong> requested at start\. Look for it in the Claude app; its conversation is stored on Anthropic's servers while it is connected\./);
  assert.match(card("meals"), /<strong>Remote control:<\/strong> off\./);
  for (const n of ["notes", "todo"]) assert.doesNotMatch(card(n), /Remote control/);
  assert.ok(!page.includes("&lt;b&gt;") && !page.includes("connected</"), "an unexpected value is never shown");
  assert.doesNotMatch(page, /Remote control:<\/strong> (?!requested|off)/);
  // A product with no session says nothing about Remote Control.
  const none = productsPage(MODEL, products, { csrf: "t" }, new Map(), null, new Map([["pantry", "requested"]]));
  assert.doesNotMatch(none, /Remote control/);
  // Without the sixth argument (older callers), the card is as before.
  assert.doesNotMatch(productsPage(MODEL, products, { csrf: "t" }, readSessions(r)), /Remote control/);
  const home = homePage({ questions: [], sessions: list, view: null, waiting: [] }, { csrf: "t" });
  assert.match(home, /Remote control was requested at start, so you may also answer it in the Claude app \(<code>pantry Product Lead<\/code>\)\./);
  const plain = homePage({ questions: [], sessions: list.map(({ remoteControl, ...x }) => x), view: null, waiting: [] }, { csrf: "t" });
  assert.doesNotMatch(plain, /Claude app/);
});

// ---------- the skill and the agreements ----------

test("skill and agreements: with Remote Control every question still goes through studio ask", () => {
  const skill = read("claude/skills/product-lead/SKILL.md");
  const part = /3A\.10\. Remote Control\.[^]*?(?=\n## 4\.)/.exec(skill)?.[0] ?? "";
  assert.ok(part, "the skill has a Remote Control point");
  assert.match(part, /every question is filed with `studio ask`, with or without Remote Control/);
  assert.match(part, /also write the same question in the conversation/);
  assert.match(part, /Answer here, in the Console or on Telegram\./, "routine: here, Console or Telegram");
  assert.match(part, /Answer in the Console \(a reply here does not count\)\./, "dashboard tier and high-stakes: the Console only");
  assert.match(part, /Whichever answer arrives first is used/);
  assert.match(part, /`studio answer from-conversation Q-n/);
  assert.match(part, /never your own choice/);
  assert.match(part, /never an approval, spend or launch, never dashboard tier/);
  assert.match(part, /If it is refused because the question was already answered elsewhere, use the recorded answer[^\n]*tell them in the conversation that the recorded answer differs/);
  assert.match(part, /A decision you need recorded is still asked with `studio ask`/);
  assert.match(part, /For anything else, an answer typed into the conversation never counts/);
  assert.doesNotMatch(part, /No `studio ask` is needed|studio notify/);
  const studio = read("claude/STUDIO.md");
  assert.match(studio, /Every question is filed with `studio ask`, with or without Remote Control \(Product Director, 2026-12-31\)[^\n]*studio answer from-conversation[^\n]*an approval or high-stakes answer typed there never counts/);
  assert.doesNotMatch(studio, /The one exception: a Product Lead session started with Remote Control/);
  assert.match(studio, /The one exception: a Product Lead may record the Director's own conversation answer to its own routine question with `studio answer from-conversation`; it records only what the Director typed, never its own choice, never for approvals or high-stakes actions/);
  assert.ok(read("lib/product.js").includes('"remote  requested: this Product Lead session was started with Remote Control (STUDIO_PRODUCT_LEAD_REMOTE=1)"'), "the status line stays");
});

test("docs: the phone section, the threat model paragraph and the first live run steps are there; nothing machine-specific", () => {
  const kick = read("docs/product-kickoff.md");
  const sec = /## Talking to a Product Lead from your phone\n[^]*?(?=\n## )/.exec(kick)?.[0] ?? "";
  for (const s of ["on by default", "2026-12-31", "--no-remote", "Install the Claude app", "Push when actions required", "Push when Claude decides", "Require trusted devices", "stored on Anthropic's servers", "studio config set STUDIO_PRODUCT_LEAD_REMOTE_CONTROL off"]) assert.ok(sec.includes(s), s);
  assert.match(kick, /13\. With Remote Control[^\n]*appears by the name `<name> Product Lead`[^\n]*a message you type there arrives[^\n]*a push arrives[^\n]*still fails with a network or `EPERM` error/);
  const tm = read("docs/threat-model.md");
  assert.match(tm, /\*\*Product Lead sessions over Remote Control\*\*[^\n]*The way in is the Director's Claude account[^\n]*The reach is what that Product Lead session can do[^\n]*High-stakes approvals are unaffected/);
  for (const f of ["docs/product-kickoff.md", "docs/threat-model.md", "claude/skills/product-lead/SKILL.md", "lib/product-lead.js"]) assert.doesNotMatch(read(f), /\/Users\/|[a-z0-9._-]+@[a-z0-9-]+\.(?:com|net|org|io)\b/i, f);
});

test("Console: the card shows why a default-on Remote Control was not used, escaped, next to off", async () => {
  const { readRemoteNotes } = await import("../dashboard/lifecycle-page.js");
  const MODEL = JSON.parse(read("lifecycle/model.json"));
  const stages = ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"].map((stage, i) => ({ stage, state: i ? "not started" : "in progress" }));
  const products = readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: ["pantry", "meals"].map((name) => ({ name, location: "kickoff", branch: `product/${name}-kickoff`, status: "ok", current: "Brief", stages, problems: [] })) }) });
  const note = "the env block of ~/.claude/settings.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, which switches it off in Claude Code";
  const r = { code: 0, stdout: JSON.stringify({ ok: true, sessions: [{ name: "pantry", state: "running", remoteControl: "off", remoteNote: `${note} <b>x</b>` }, { name: "meals", state: "running", remoteControl: "requested", remoteNote: "ignored" }] }) };
  assert.deepEqual([...readRemoteNotes(r)], [["pantry", `${note} <b>x</b>`]], "only an off session has a note");
  const page = productsPage(MODEL, products, { csrf: "t", remoteNotes: readRemoteNotes(r) }, readSessions(r), null, readRemoteControl(r));
  const card = (n) => new RegExp(`id="product-lead-${n}">[^]*?(?=id="product-lead-|$)`).exec(page)[0];
  assert.match(card("pantry"), /<p class="small muted"><strong>Remote control:<\/strong> off\. On by default, but not used here: the env block of ~\/\.claude\/settings\.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, which switches it off in Claude Code &lt;b&gt;x&lt;\/b&gt;<\/p>/);
  assert.doesNotMatch(card("meals"), /not used here/);
  assert.ok(!page.includes("<b>x</b>"));
});

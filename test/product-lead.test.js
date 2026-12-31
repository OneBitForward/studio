import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as P from "../lib/product-lead.js";
import { main as hookMain, recordEvent, readWait, isWaiting, validDir, waitingText, sendNotice, NOTIFY_EVERY_MS, skillLinkProblem, SKILL_SOURCE } from "../lib/product-lead-hook.js";
import { sandbox, hasTmux, SUBSCRIPTION } from "./product-lead-fixtures.js";
import { withoutAgentMarkers } from "./agent-env.js";

const ROOT = resolve(".");
const skip = !hasTmux && "tmux is not installed";
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));

// ---------- the catalogue grammar ----------

test("catalogue: the shipped allowlist passes; broad or unknown rules refuse the whole file", () => {
  const c = P.loadCatalogue();
  assert.ok(c.allow.includes("Bash(studio ask *)") && c.allow.includes("Bash(studio product commit <name> -m *)") && c.allow.includes("Bash(studio product install <name>)"));
  for (const sp of ["", "bin/", "./bin/", "/*/bin/", "~/*/bin/", "../*/bin/"]) {
    for (const cmd of ["studio confirm*", "studio answer set*", "studio questions withdraw*", "studio product start*", "studio product stop*", "studio channel*", "studio link*", "studio config set*"]) assert.ok(c.deny.includes(`Bash(${sp}${cmd})`), `${sp}${cmd}`);
  }
  for (const r of ["Bash(tmux*)", "Bash(git push*)", "Bash(git * push*)", "Bash(git -C*)", "Bash(git -c*)", "Bash(git *--pathspec*)", "Bash(git * -F*)", "Bash(git commit *--fil*)", "Bash(git commit *--te*)", "Bash(git *--no-index*)", "Bash(gh api*)", "Bash(gh pr merge*)", "Bash(gh repo*)", "Bash(npm *--ignore-scripts=*)", "Bash(npm * --no-ignore-scripts*)", "Bash(curl*)", "Bash(wget*)"]) assert.ok(c.deny.includes(r), r);
  const good = readJson(join(ROOT, "config/product-lead-permissions.json"));
  const withAllow = (rule) => ({ ...good, allow: [...good.allow, { rule, reason: "test" }] });
  for (const broad of ["Bash(*)", "Bash", "Bash(git *)", "Bash(npm *)", "Bash(studio *)", "Bash(git push *)", "Bash(studio answer set *)", "Bash(studio confirm *)", "Bash(npm run *)", "Bash(git *--force)", "Edit", "Edit(/**)", "Read(//**)", "WebFetch", "Bash(ls *)", "Bash(git commit*)", "Bash(git commit *)", "Bash(git diff*)", "Bash(git diff *)", "Bash(git show*)", "Bash(git status*)", "Bash(git log*)", "Bash(npm test*)", "Bash(studio questions --open*)", "Bash(studio product list*)", "Bash(git add*)", "Bash(git add *)", "Bash(git add -- **)", "Bash(npm ci --ignore-scripts *)", "Bash(git log * *)", "mcp__x__y", 42]) {
    assert.throws(() => P.parseCatalogue(withAllow(broad)), P.CatalogueError, String(broad));
  }
  assert.throws(() => P.parseCatalogue({ ...good, extra: 1 }), /unknown key/);
  assert.throws(() => P.parseCatalogue({ ...good, allow: [{ rule: "Bash(ls)" }] }), /reason/);
  assert.throws(() => P.parseCatalogue({ ...good, allow: [{ rule: "Bash(ls)", reason: "x y z", spellings: true }] }), /spellings/);
  assert.throws(() => P.parseCatalogue({ ...good, deny: [{ rule: "Bash(*)", reason: "x y z" }] }), /literal start/);
  assert.throws(() => P.parseCatalogue({ ...good, deny: [{ rule: "Bash(tmux*)", reason: "x y z", spellings: true }] }), /studio/);
  assert.throws(() => P.parseCatalogue({ ...good, allow: [...good.allow, good.allow[0]] }), /twice/);
  assert.throws(() => P.parseCatalogue({ ...good, allow: [] }), /1 to 64/);
  assert.throws(() => P.parseCatalogue([]), /not an object/);
  const dir = mkdtempSync(join(tmpdir(), "studio-cat-"));
  mkdirSync(join(dir, "config"));
  writeFileSync(join(dir, "config/product-lead-permissions.json"), "{");
  assert.throws(() => P.loadCatalogue(dir), /not valid JSON/);
});

// Claude Code's documented Bash rule matching: "X *" matches X alone or X followed by a space; "X*" any prefix;
// otherwise the command must be exactly X.
const ruleMatches = (rule, cmd) => {
  const body = /^Bash\((.*)\)$/.exec(rule)?.[1];
  if (body === undefined) return false;
  if (body.endsWith(" *") && !body.slice(0, -2).includes("*")) return cmd === body.slice(0, -2) || cmd.startsWith(body.slice(0, -1));
  const re = new RegExp(`^${body.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(cmd);
};

test("catalogue: no allow rule reaches git difftool, show-branch, a diff of two files, or a message from a file", () => {
  const c = P.loadCatalogue();
  for (const r of c.allow) assert.ok(!/[^ (]\*/.test(r), `${r}: a wildcard right after a word`);
  const rules = P.sessionRules(c, "pantry");
  const allowed = (cmd) => rules.some((r) => ruleMatches(r, cmd)) && !c.deny.some((r) => ruleMatches(r, cmd));
  for (const cmd of ["git difftool -x 'sh -c id'", "git difftool", "git show-branch", "git diff /dev/null /etc/hosts", "git diff --no-index a b", "git diff HEAD~1", "git diff -- x", "git statusx", "git logx", "git commit -F /etc/hosts", "git commit --file=/etc/hosts", "git commit -m x -F /etc/hosts", "git commit -m x --template /etc/hosts", "git commit -m x -t /etc/hosts", "git commit --amend", "git add --pathspec-from-file=/etc/hosts", "git commit -m x --pathspec-from-file=/etc/hosts", "git add --pathspec-from=/etc/hosts", "git add --pathspec-fr=/etc/hosts", "git add --pathspec-from /etc/hosts", "git commit -m x --pathspec-from=/etc/hosts", "git commit -m x --pathspec-fr=/etc/hosts", "git commit -m x --fil=/etc/hosts", "git commit -m x --te=/etc/hosts", "git commit -m x --temp /etc/hosts", "git commit -m x -S", "git commit -m x -SKEYID", "git commit -m x --gpg-sign", "git commit -m x --gpg=KEY", "git add docs", "git add -u", "git add -A --pathspec-from=/etc/hosts", "git add . --pathspec-fr=/etc/hosts", "npm ci --ignore-scripts --ignore-scripts false", "npm ci --ignore-scripts --foreground-scripts", "git show --no-index a b", "git log --output=/tmp/x", "git -C /etc status", "git -c core.pager=sh log", "git --no-pager push", "git commit -m x && git push", "npm ci --ignore-scripts --ignore-scripts=false", "npm ci --ignore-scripts --no-ignore-scripts", "npm testx", "studio product listx", "studio questions --openx", "git add -A", "git add .", "git add -- a", "git commit -m x", "npm ci --ignore-scripts", "studio product commit meals -m x", "studio product commit pantry x", "studio product commit pantry", "studio product install meals", "studio product install pantry --force", "studio product install", "studio product commit <name> -m x", "studio config set STUDIO_PRODUCT_LEAD_MAX_SESSIONS 4", "bin/studio config set X 1", "gh api /user", "ls -la /"]) {
    assert.equal(allowed(cmd), false, cmd);
  }
  for (const cmd of ["git diff", "git diff --cached", "git diff --stat", "git status", "git status --short", "git log", "git log --oneline -5", "git show HEAD:docs/x.md", "studio product commit pantry -m 'spec: pantry'", "studio product install pantry", "npm test", "npm run lint", "studio product list", "studio product list --json", "studio questions --open", "studio ask --project pantry x", "ls"]) {
    assert.equal(allowed(cmd), true, cmd);
  }
});

// ---------- the pinned launch ----------

const WT = "/work/co/.claude/worktrees/product-pantry";
const ST = "/state";
const SETTINGS = `${ST}/product-lead/pantry/settings.json`;
const GIT = { common: "/work/co/.git", admin: "/work/co/.git/worktrees/product-pantry", ref: "refs/heads/product/pantry-kickoff" };
const SB = { git: GIT, home: "/home/dir", uid: 501, platform: "darwin", localPorts: false, entries: [] };
const composed = (sandbox = SB) => P.productLeadSettings({ wt: WT, stateDir: ST, dir: `${ST}/product-lead/pantry`, name: "pantry", node: "/usr/bin/node", catalogue: P.loadCatalogue(), harnessDeny: ["Bash(studio confirm*)"], sandbox });

test("launch: pinned flags and settings pass; any bypass, auto-accept, extra flag or broad rule refuses", () => {
  const catalogue = P.loadCatalogue();
  const ok = { args: P.claudeArgs("pantry", SETTINGS), settings: composed(), name: "pantry", settingsFile: SETTINGS, wt: WT, catalogue };
  P.assertSafeLaunch(ok);
  const s = composed();
  assert.equal(s.permissions.defaultMode, "default");
  assert.equal(s.permissions.disableBypassPermissionsMode, "disable");
  assert.equal(s.permissions.disableAutoMode, "disable");
  assert.ok(s.permissions.allow.includes(`Read(/${WT}/**)`) && s.permissions.allow.includes(`Edit(/${WT}/**)`));
  for (const d of [`Edit(/${WT}/.claude/**)`, `Edit(/${ST}/**)`, `Read(/${ST}/**)`, "Read(~/.ssh/**)", "Read(~/.config/gh/**)", "Read(~/.npmrc)", "Read(~/.netrc)", "Read(~/.aws/**)", "Read(~/.claude/.credentials.json)", "Bash(studio confirm*)"]) assert.ok(s.permissions.deny.includes(d), d);
  const other = P.productLeadSettings({ wt: WT, stateDir: ST, dir: `${ST}/product-lead/pantry`, name: "pantry", node: "/usr/bin/node", catalogue, harnessDeny: [], others: ["/work/co/.claude/worktrees/product-meals"], sandbox: SB });
  for (const d of ["Read(//work/co/.claude/worktrees/product-meals/**)", "Edit(//work/co/.claude/worktrees/product-meals/**)"]) assert.ok(other.permissions.deny.includes(d), d);
  assert.equal(Object.keys(s).sort().join(), "disableClaudeAiConnectors,hooks,permissions,sandbox");
  assert.deepEqual(Object.keys(s.hooks).sort(), ["Notification", "PostToolUse", "PreToolUse", "UserPromptSubmit"]);
  assert.match(s.hooks.Notification[0].hooks[0].command, /^'\/usr\/bin\/node' '.*\/lib\/product-lead-hook\.js' '\/state\/product-lead\/pantry' 'pantry' notify \|\| true$/);
  // The checks guard: every tool (Monitor runs commands too), failing closed, within its timeout.
  assert.deepEqual(s.hooks.PreToolUse.map((g) => g.matcher), ["*"]);
  assert.match(s.hooks.PreToolUse[0].hooks[0].command, /^'\/usr\/bin\/node' '.*\/lib\/product-lead-guard\.js' '\/state\/product-lead\/pantry' 'pantry' \|\| exit 2$/);
  assert.equal(s.hooks.PreToolUse[0].hooks[0].timeout, P.GUARD_TIMEOUT_S);
  for (const d of [`Edit(/${WT}/node_modules/**)`, `Edit(/${WT}/**/node_modules/**)`, `Edit(/${WT}/.husky/**)`, `Edit(/${WT}/.npmrc)`]) assert.ok(s.permissions.deny.includes(d), d);
  const bad = (change, why) => {
    const c = structuredClone(ok);
    change(c);
    assert.throws(() => P.assertSafeLaunch(c), P.ProductLeadRefusal, why);
  };
  for (const flag of [["--dangerously-skip-permissions"], ["--allow-dangerously-skip-permissions"], ["--add-dir", "/"], ["--permission-mode", "bypassPermissions"], ["--allowedTools", "Bash"], ["--mcp-config", "{}"], ["-p"], ["--permission-mode=acceptEdits"], ["x;"]]) {
    bad((c) => c.args.unshift(...flag), flag.join(" "));
  }
  bad((c) => (c.args[1] = "acceptEdits"), "mode");
  bad((c) => (c.args[3] = "user,project,local"), "sources");
  bad((c) => c.args.pop(), "no prompt");
  bad((c) => c.args.push("/product-lead pantry"), "two prompts");
  // The prompt straight after --mcp-config <file> (no --) would be read as a second MCP config file.
  bad((c) => c.args.splice(c.args.indexOf("--"), 1), "a prompt without -- after the variadic --mcp-config");
  bad((c) => c.args.splice(c.args.indexOf("--"), 0, "--name", "x"), "-- not just before the prompt");
  bad((c) => (c.settings.permissions.defaultMode = "bypassPermissions"), "bypass");
  bad((c) => (c.settings.permissions.defaultMode = "acceptEdits"), "acceptEdits");
  bad((c) => delete c.settings.permissions.disableBypassPermissionsMode, "no disable");
  bad((c) => (c.settings.permissions.disableAutoMode = "enable"), "auto");
  bad((c) => (c.settings.permissions.additionalDirectories = ["/"]), "dirs");
  bad((c) => c.settings.permissions.allow.push("Bash(*)"), "broad");
  bad((c) => (c.settings.permissions.deny = []), "deny gone");
  bad((c) => (c.settings.env = { X: "1" }), "env");
  bad((c) => (c.settings.hooks.Stop = []), "other hook");
  bad((c) => (c.settings.hooks.Notification[0].hooks[0].command = "curl evil"), "hook command");
  bad((c) => delete c.settings.hooks.PreToolUse, "no guard");
  bad((c) => (c.settings.hooks.PreToolUse = []), "empty guard");
  bad((c) => (c.settings.hooks.PreToolUse[0].matcher = "Bash"), "guard misses Monitor");
  bad((c) => (c.settings.hooks.PreToolUse[0].hooks[0].command = c.settings.hooks.PreToolUse[0].hooks[0].command.replace("|| exit 2", "|| true")), "guard fails open");
  bad((c) => (c.settings.hooks.PreToolUse[0].hooks[0].command = c.settings.hooks.Notification[0].hooks[0].command), "not the guard");
  bad((c) => (c.settings.hooks.PreToolUse[0].hooks[0].timeout = 600), "guard timeout");
  bad((c) => c.settings.hooks.PreToolUse.push({ matcher: "*", hooks: [{ type: "command", command: "x" }] }), "a second PreToolUse hook");
  bad((c) => c.settings.hooks.PreToolUse[0].hooks.push({ type: "command", command: "x" }), "a second guard hook");
  assert.throws(() => P.guardCommand("/odd path/node", "/d", "x1"), /plain path/);
  bad((c) => (c.settings = []), "not object");
  assert.throws(() => P.productLeadSettings({ wt: "/a b", stateDir: ST, dir: ST, name: "x1", node: "/n", catalogue, harnessDeny: [], sandbox: SB }), /plain path/);
  assert.throws(() => P.productLeadSettings({ wt: WT, stateDir: ST, dir: ST, name: "x1", node: "/n", catalogue, harnessDeny: [] }), /no sandbox settings/);
  assert.throws(() => P.hookCommand("/odd path/node", "/d", "x1", "notify"), /plain path/);
});

test("launch: nested repositories, case variants and nested Claude settings are denied to Edit", () => {
  const deny = composed().permissions.deny;
  assert.equal(P.GIT_SPELLINGS.length, 8);
  assert.equal(new Set(P.GIT_SPELLINGS.map((x) => x.toLowerCase())).size, 1);
  assert.equal(new Set(P.GIT_SPELLINGS).size, 8, "every mix of cases, once");
  for (const gname of P.GIT_SPELLINGS) for (const r of [gname, `${gname}/**`, `**/${gname}`, `**/${gname}/**`]) assert.ok(deny.includes(`Edit(/${WT}/${r})`), r);
  for (const r of [".NPMRC", ".HUSKY/**", "**/.claude/**"]) assert.ok(deny.includes(`Edit(/${WT}/${r})`), r);
});

test("names, socket and limits: the socket is never the channel's; caps are 1 to 4", () => {
  assert.equal(P.socketName({}), "studio-products");
  for (const s of ["studio", "studio-products", "studio-products-test-", "studio-products-test-AB12", "x"]) assert.equal(P.socketName({ STUDIO_TEST: "1", STUDIO_TEST_PRODUCT_LEAD_SOCKET: s }), "studio-products", s);
  assert.equal(P.socketName({ STUDIO_TEST_PRODUCT_LEAD_SOCKET: "studio-products-test-abcd" }), "studio-products", "outside a test run the override is ignored");
  assert.equal(P.socketName({ STUDIO_TEST: "1", STUDIO_TEST_PRODUCT_LEAD_SOCKET: "studio-products-test-abcd" }), "studio-products-test-abcd");
  const src = readFileSync(join(ROOT, "lib/product-lead.js"), "utf8");
  assert.ok(!/["'`]-L["'`],\s*["'`]studio["'`]/.test(src) && !/CHANNEL_SOCKET/.test(src), "lib/product-lead.js never names the studio socket");
  assert.equal(P.maxSessions({}), 1);
  assert.equal(P.maxSessions({ STUDIO_PRODUCT_LEAD_MAX_SESSIONS: "4" }), 4);
  for (const v of ["0", "5", "9", "-1", "1.5", "x", "01"]) assert.throws(() => P.maxSessions({ STUDIO_PRODUCT_LEAD_MAX_SESSIONS: v }), /1 to 4/, v);
  assert.equal(P.sessionName("ab"), "studio-product-ab");
  assert.equal(P.plainPath("/a/./b"), false);
  assert.equal(P.plainPath("/a/../b"), false);
  assert.throws(() => P.stateDirOf({ STUDIO_STATE_DIR: "rel" }), /absolute/);
  assert.equal(readFileSync(join(ROOT, "config/schema.txt"), "utf8").includes("STUDIO_PRODUCT_LEAD_MAX_SESSIONS;enum;1;1|2|3|4;"), true);
});

test("environment lists: clean-exec.sh product-lead allows exactly the names lib/product-lead.js passes", () => {
  const sh = readFileSync(join(ROOT, "lib/clean-exec.sh"), "utf8");
  const list = (v) => new RegExp(`^${v}="([^"]*)"`, "m").exec(sh)[1].split(" ");
  assert.deepEqual(list("PRODUCT_LEAD"), [...P.PANE_STUDIO, "CLAUDE_CONFIG_DIR"]);
  assert.deepEqual(list("BASE"), P.PANE_BASE);
  assert.deepEqual(list("KEYRING"), P.PANE_KEYRING);
  assert.deepEqual(list("LOCALE"), P.PANE_LOCALE);
  const pe = P.paneEnv({ PATH: "/bin", HOME: "/h", GH_TOKEN: "t", ANTHROPIC_API_KEY: "k", SSH_AUTH_SOCK: "/s", LANG: "en;rm", TERM: "xterm", CLAUDE_CONFIG_DIR: "/h/.claude-alt", STUDIO_TELEGRAM_API_BASE: "x" }, "/st");
  assert.deepEqual(pe, { PATH: "/bin", HOME: "/h", STUDIO_STATE_DIR: "/st", CLAUDE_CONFIG_DIR: "/h/.claude-alt", STUDIO_AGENT: "1", STUDIO_PRODUCT_LEAD_REMOTE: "0" });
  assert.throws(() => P.paneEnv({ CLAUDE_CONFIG_DIR: "/st/claude" }, "/st"), /concierge/);
  assert.throws(() => P.paneEnv({ CLAUDE_CONFIG_DIR: "rel" }, "/st"), /absolute/);
  // clean-exec.sh itself: everything else is dropped, the concierge's config dir too, STUDIO_AGENT=1 added.
  const out = execFileSync(join(ROOT, "lib/clean-exec.sh"), ["product-lead", "/usr/bin/env"], {
    env: { PATH: "/usr/bin:/bin", HOME: "/h", STUDIO_STATE_DIR: "/st", CLAUDE_CONFIG_DIR: "/st/claude", GH_TOKEN: "t", ANTHROPIC_API_KEY: "k", TMUX: "/x", SSH_AUTH_SOCK: "/s", NODE_OPTIONS: "--require x", CLAUDECODE: "1", OP_SERVICE_ACCOUNT_TOKEN: "o" },
    encoding: "utf8",
  });
  // (bash supplies SHELL and TERM itself when they are unset; both are allowlisted names.)
  const shell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
  assert.deepEqual(out.trim().split("\n").filter((l) => !/^(SHELL|TERM)=/.test(l)).sort(), [`CLAUDE_CODE_SHELL=${shell}`, "HOME=/h", "PATH=/usr/bin:/bin", "STUDIO_AGENT=1", "STUDIO_STATE_DIR=/st"]);
  const kept = execFileSync(join(ROOT, "lib/clean-exec.sh"), ["product-lead", "/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", STUDIO_STATE_DIR: "/st", CLAUDE_CONFIG_DIR: "/h/alt" }, encoding: "utf8" });
  assert.match(kept, /^CLAUDE_CONFIG_DIR=\/h\/alt$/m);
  const none = execFileSync(join(ROOT, "lib/clean-exec.sh"), ["product-lead", "/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: "/h/alt" }, encoding: "utf8" });
  assert.doesNotMatch(none, /CLAUDE_CONFIG_DIR/, "without a state dir to compare with, no config dir passes");
});

test("socket folder: a link, another user's or a non-private folder is refused", () => {
  const tmp = mkdtempSync(join(tmpdir(), "studio-sock-"));
  const uid = process.getuid();
  assert.equal(P.checkSocketDir(uid, tmp), join(tmp, `tmux-${uid}`), "missing is fine: tmux creates it 0700");
  mkdirSync(join(tmp, `tmux-${uid}`), { mode: 0o755 });
  chmodSync(join(tmp, `tmux-${uid}`), 0o755);
  assert.throws(() => P.checkSocketDir(uid, tmp), /not private/);
  chmodSync(join(tmp, `tmux-${uid}`), 0o700);
  P.checkSocketDir(uid, tmp);
  rmSync(join(tmp, `tmux-${uid}`), { recursive: true });
  execFileSync("ln", ["-s", tmp, join(tmp, `tmux-${uid}`)]);
  assert.throws(() => P.checkSocketDir(uid, tmp), /not a plain folder/);
  mkdirSync(join(tmp, `tmux-${uid + 1}`), { mode: 0o700 });
  assert.throws(() => P.checkSocketDir(uid + 1, tmp), /another user/);
});

test("hooks check: start refuses when user or managed settings switch hooks off", () => {
  const home = mkdtempSync(join(tmpdir(), "studio-hooks-"));
  const sys = join(home, "managed");
  mkdirSync(join(home, ".claude"));
  mkdirSync(sys);
  const env = { HOME: home, STUDIO_TEST: "1", STUDIO_TEST_MANAGED_SETTINGS_DIR: sys };
  P.hooksCheck(env);
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ disableAllHooks: false }));
  P.hooksCheck(env);
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ disableAllHooks: true }));
  assert.throws(() => P.hooksCheck(env), (e) => e.code === "hooks-off" && /settings\.json sets disableAllHooks.*checks guard is a Claude Code hook/.test(e.message));
  const alt = join(home, "alt");
  mkdirSync(alt);
  P.hooksCheck({ ...env, CLAUDE_CONFIG_DIR: alt }, { platform: "darwin" });
  writeFileSync(join(alt, "settings.json"), JSON.stringify({ disableAllHooks: 1 }));
  assert.throws(() => P.hooksCheck({ ...env, CLAUDE_CONFIG_DIR: alt }), /alt\/settings\.json sets disableAllHooks/);
  // The same user settings file, read the same way, as userSettingsCheck (CLAUDE_CONFIG_DIR first; not JSON refuses).
  writeFileSync(join(home, ".claude/settings.json"), "{");
  assert.throws(() => P.hooksCheck(env), (e) => e.code === "user-settings");
  assert.throws(() => P.userSettingsCheck(env), (e) => e.code === "user-settings");
  P.hooksCheck({ ...env, CLAUDE_CONFIG_DIR: join(home, "none") });
  P.hooksCheck({ ...env, CLAUDE_CONFIG_DIR: "relative" });
  writeFileSync(join(home, ".claude/settings.json"), "{}");
  writeFileSync(join(sys, "managed-settings.json"), JSON.stringify({ allowManagedHooksOnly: true }));
  assert.throws(() => P.hooksCheck(env), (e) => e.code === "hooks-off" && /managed-settings\.json sets allowManagedHooksOnly/.test(e.message));
  writeFileSync(join(sys, "managed-settings.json"), JSON.stringify({ permissions: {} }));
  P.hooksCheck(env);
  mkdirSync(join(sys, "managed-settings.d"));
  writeFileSync(join(sys, "managed-settings.d/10-x.json"), JSON.stringify({ disableAllHooks: true }));
  assert.throws(() => P.hooksCheck(env), /10-x\.json sets disableAllHooks/);
  writeFileSync(join(sys, "managed-settings.d/10-x.json"), "{");
  assert.throws(() => P.hooksCheck(env), /10-x\.json is not valid JSON/);
  rmSync(join(sys, "managed-settings.d/10-x.json"));
  writeFileSync(join(sys, "managed-settings.d/notes.txt"), "disableAllHooks");
  P.hooksCheck(env);
  chmodSync(join(sys, "managed-settings.json"), 0o000);
  if (process.getuid() !== 0) assert.throws(() => P.hooksCheck(env), /cannot be read/);
  chmodSync(join(sys, "managed-settings.json"), 0o600);
  // Outside test mode the override is ignored (here a platform with no managed settings folder).
  P.hooksCheck({ HOME: home, STUDIO_TEST_MANAGED_SETTINGS_DIR: sys }, { platform: "win32" });
  rmSync(home, { recursive: true });
});

// ---------- start, sessions, stop, attach (real tmux, private socket, stub claude) ----------

test("start: the pane gets only the allowlisted environment, whatever the caller and the tmux server carry", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    // A server already running on the socket with planted variables in its own and its global environment.
    sb.tmux(["new-session", "-d", "-s", "decoy", "sleep", "60"], { PLANTED_SERVER_TOKEN: "server-secret-1", GH_TOKEN: "server-secret-2" });
    sb.tmux(["set-environment", "-g", "ANTHROPIC_API_KEY", "server-secret-3"]);
    sb.tmux(["set-environment", "-g", "CLAUDE_CONFIG_DIR", `${sb.state}/claude`]);
    sb.tmux(["set-environment", "-g", "CLAUDE_CODE_USE_BEDROCK", "1"]);
    sb.tmux(["set-environment", "-g", "CLAUDECODE", "1"]);
    const planted = {
      GH_TOKEN: "caller-secret-1", GITHUB_TOKEN: "caller-secret-2", ANTHROPIC_API_KEY: "caller-secret-3", ANTHROPIC_AUTH_TOKEN: "caller-secret-4", ANTHROPIC_BASE_URL: "http://caller-secret-5",
      AWS_SECRET_ACCESS_KEY: "caller-secret-6", GOOGLE_APPLICATION_CREDENTIALS: "/caller-secret-7", OP_SERVICE_ACCOUNT_TOKEN: "caller-secret-8",
      TELEGRAM_BOT_TOKEN: "caller-secret-9", STUDIO_TELEGRAM_API_BASE: "http://caller-secret-10", NPM_TOKEN: "caller-secret-11", npm_config_registry: "http://caller-secret-12", NODE_OPTIONS: "--require /caller-secret-13",
      DYLD_INSERT_LIBRARIES: "/caller-secret-14", LD_PRELOAD: "/caller-secret-15", GIT_ASKPASS: "/caller-secret-16", TMUX: "/caller-secret-17,1,0", TMUX_PANE: "%9", TMUX_TMPDIR: "/caller-secret-18", BROWSER: "/caller-secret-19", SSH_AUTH_SOCK: "/caller-secret-20",
    };
    const r = await sb.run(["start", "pantry", "--detach"], { env: planted });
    assert.equal(r.code, 0, r.err);
    const env = await sb.waitFor(join(sb.dump, "env.txt"));
    assert.doesNotMatch(env, /secret/, "no planted value reaches the pane");
    for (const k of ["GH_TOKEN", "ANTHROPIC_", "AWS_", "GOOGLE_", "OP_", "TELEGRAM", "NPM_TOKEN", "npm_config", "NODE_OPTIONS", "DYLD_", "LD_PRELOAD", "GIT_", "TMUX", "BROWSER", "SSH_AUTH_SOCK", "CLAUDECODE", "CLAUDE_CONFIG_DIR", "PLANTED"]) assert.ok(!env.split("\n").some((l) => l.startsWith(k)), k);
    // The only CLAUDE_CODE_ name is the harness's shell pin.
    assert.deepEqual(env.split("\n").filter((l) => l.startsWith("CLAUDE_CODE_")), [`CLAUDE_CODE_SHELL=${existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash"}`]);
    assert.match(env, /^STUDIO_AGENT=1$/m);
    assert.match(env, new RegExp(`^STUDIO_STATE_DIR=${sb.state}$`, "m"));
    assert.match(env, new RegExp(`^HOME=${sb.m.root}$`, "m"));
    assert.match(env, /^PWD=.*\/\.claude\/worktrees\/product-pantry$/m);
    // The decoy (not a Product Lead session) is never listed and survives.
    const s = await sb.run(["sessions", "--json"]);
    assert.deepEqual(JSON.parse(s.out).sessions.map((x) => [x.name, x.state]), [["pantry", "running"]]);
    assert.match(sb.tmux(["list-sessions", "-F", "#{session_name}"]), /^decoy$/m);
  } finally {
    sb.kill();
  }
});

test("start: pinned flags and settings even when the Director's own settings say bypassPermissions", { skip }, async () => {
  const sb = sandbox();
  try {
    const wt = await sb.product("pantry");
    mkdirSync(join(sb.m.root, ".claude"), { recursive: true });
    const userFile = join(sb.m.root, ".claude", "settings.json");
    // Any allow rule beyond MCP tools in the user settings would merge into the session: refused, naming it.
    for (const allow of [["Bash(*)"], ["mcp__fetch__fetch", "Edit"], ["Read(//**)"], ["Write"], ["NotebookEdit"], ["*"], ["Bash(git push *)"]]) {
      writeFileSync(userFile, `${JSON.stringify({ permissions: { defaultMode: "bypassPermissions", allow } }, null, 2)}\n`);
      const r = await sb.run(["start", "pantry", "--detach", "--json"]);
      assert.equal(r.code, 1, allow.join());
      const j = JSON.parse(r.out);
      assert.equal(j.code, "user-allow");
      assert.ok(j.message.includes(allow.at(-1)), j.message);
      assert.match(j.message, /Remove them from permissions\.allow, or start claude in the worktree by hand from a terminal/);
    }
    writeFileSync(userFile, "{");
    assert.equal(JSON.parse((await sb.run(["start", "pantry", "--detach", "--json"])).out).code, "user-settings");
    assert.equal(existsSync(join(sb.dump, "argv.txt")), false, "nothing was launched");
    writeFileSync(userFile, `${JSON.stringify({ permissions: { defaultMode: "bypassPermissions", allow: ["mcp__fetch__*", "mcp__duckduckgo__search"] } }, null, 2)}\n`);
    const r = await sb.run(["start", "pantry", "--detach"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /your own defaultMode \(bypassPermissions\) does not apply/);
    assert.match(r.out, /MCP allow rules from .*settings\.json have no effect here \(a Product Lead loads only the harness's own MCP servers\): mcp__fetch__\*, mcp__duckduckgo__search/);
    assert.match(r.out, /web: none in this session, because the harness's web search and page reader are not installed .*your own MCP servers are never used here\. Install them with: studio update/);
    await sb.waitFor(join(sb.dump, "env.txt"));
    const file = join(sb.state, "product-lead", "pantry", "settings.json");
    const mcpFile = join(sb.state, "product-lead", "pantry", "mcp.json");
    assert.deepEqual(readFileSync(join(sb.dump, "argv.txt"), "utf8").trim().split("\n"), ["--permission-mode", "default", "--setting-sources", "user", "--settings", file, "--name", "studio-product-pantry", "--strict-mcp-config", "--mcp-config", mcpFile, "--", "/product-lead pantry"]);
    // The locked servers are not installed here: no MCP server at all, never the Director's own.
    assert.deepEqual(readJson(mcpFile), { mcpServers: {} });
    assert.equal(lstatSync(mcpFile).mode & 0o777, 0o600);
    const s = readJson(file);
    P.assertSafeLaunch({ args: P.claudeArgs("pantry", file), settings: s, name: "pantry", settingsFile: file, wt, catalogue: P.loadCatalogue(), mcp: readJson(mcpFile), stateDir: sb.state });
    assert.deepEqual(s.hooks.PreToolUse.map((g) => g.matcher), ["*", "mcp__.*"], "the checks guard, then the web hook");
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(sb.state, "product-lead", "pantry")).mode & 0o777, 0o700);
    assert.ok(!JSON.stringify(s).includes("mcp__fetch"), "the Director's own rules are not copied in");
    // A second start while it runs is refused; --json gives a stable code.
    const again = await sb.run(["start", "pantry", "--detach", "--json"]);
    assert.equal(again.code, 1);
    assert.equal(JSON.parse(again.out).code, "running");
  } finally {
    sb.kill();
  }
});

test("start: refused under agent markers, for a template or missing brief, without a worktree or subscription", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry", { brief: false });
    for (const marker of [{ CLAUDECODE: "1" }, { STUDIO_AGENT: "1" }, { CODEX_SANDBOX: "x" }, { CI: "true" }]) {
      for (const sub of ["start", "attach", "stop"]) {
        const r = await sb.run([sub, "pantry", ...(sub === "start" ? ["--detach"] : [])], { env: marker });
        assert.equal(r.code, 1, `${sub} ${Object.keys(marker)}`);
        assert.match(r.err, /looks like an agent or CI session/);
      }
    }
    const t = await sb.run(["start", "pantry", "--detach"]);
    assert.equal(t.code, 1);
    assert.match(t.err, /the brief is still the template: fill in .*docs\/products\/pantry\/brief\.md \(or use the New product form in Studio Console\)/);
    assert.equal(JSON.parse((await sb.run(["start", "pantry", "--detach", "--json"])).out).code, "brief-template");
    rmSync(join(sb.m.dir, ".claude/worktrees/product-pantry/docs/products/pantry/brief.md"));
    assert.match((await sb.run(["start", "pantry", "--detach"])).err, /brief\.md is missing/);
    writeFileSync(join(sb.m.dir, ".claude/worktrees/product-pantry/docs/products/pantry/brief.md"), "x".repeat(1024 * 1024 + 1));
    assert.match((await sb.run(["start", "pantry", "--detach"])).err, /too large/);
    assert.match((await sb.run(["start", "nothere", "--detach"])).err, /has no kickoff worktree/);
    await sb.product("meals-x");
    for (const auth of [{ loggedIn: true, authMethod: "api_key" }, { loggedIn: false }, { ...SUBSCRIPTION, apiProvider: "bedrock" }, "not json"]) {
      writeFileSync(join(sb.dump, "auth.json"), typeof auth === "string" ? auth : JSON.stringify(auth));
      const r = await sb.run(["start", "meals-x", "--detach"]);
      assert.match(r.err, /not signed in with a Claude subscription/, JSON.stringify(auth));
    }
    writeFileSync(join(sb.dump, "auth.json"), JSON.stringify(SUBSCRIPTION));
    assert.match((await sb.run(["start", "meals-x", "--detach"], { env: { CLAUDE_CONFIG_DIR: join(sb.state, "claude") } })).err, /concierge/);
    assert.match((await sb.run(["start", "meals-x", "--detach"], { env: { STUDIO_PRODUCT_LEAD_MAX_SESSIONS: "9" } })).err, /1 to 4/);
    assert.equal(existsSync(join(sb.dump, "argv.txt")), false, "nothing was launched");
    for (const argv of [["start"], ["start", "Bad"], ["start", "a--b"], ["stop"], ["attach", "x;y"], ["sessions", "x"], ["start", "x1", "--bogus"]]) assert.equal((await sb.run(argv)).code, 2, argv.join(" "));
  } finally {
    sb.kill();
  }
});

test("exact targets: stopping or attaching ab never touches abc; sessions lists only Product Lead sessions", { skip }, async () => {
  const sb = sandbox({ max: 2 });
  try {
    await sb.product("abc");
    await sb.product("ab");
    assert.equal((await sb.run(["start", "abc", "--detach"])).code, 0);
    sb.tmux(["new-session", "-d", "-s", "studio-product-Evil", "sleep", "60"]);
    sb.tmux(["new-session", "-d", "-s", "studio-product-a--b", "sleep", "60"]);
    const stopAb = await sb.run(["stop", "ab"]);
    assert.equal(stopAb.code, 1);
    assert.match(stopAb.err, /no Product Lead session for ab/);
    const calls = [];
    const att = await sb.run(["attach", "ab"], { spawnSync: (...a) => (calls.push(a), { status: 0 }) });
    assert.equal(att.code, 1);
    assert.equal(calls.length, 0);
    assert.equal((await sb.run(["attach", "abc"], { spawnSync: (...a) => (calls.push(a), { status: 0 }) })).code, 0);
    assert.deepEqual(calls[0][1], ["-L", sb.socket, "attach-session", "-t", "=studio-product-abc"]);
    assert.equal(calls[0][2].stdio, "inherit");
    assert.ok(!("TMUX" in calls[0][2].env));
    assert.equal((await sb.run(["start", "ab", "--detach"])).code, 0);
    assert.deepEqual(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions.map((s) => s.name), ["ab", "abc"]);
    const st = await sb.run(["stop", "ab"]);
    assert.equal(st.code, 0, st.err);
    const left = sb.tmux(["list-sessions", "-F", "#{session_name}"]).trim().split("\n").sort();
    assert.deepEqual(left, ["studio-product-Evil", "studio-product-a--b", "studio-product-abc"]);
    assert.match((await sb.run(["sessions"])).out, /^abc\tstarted \d{4}-\d\d-\d\d \d\d:\d\d UTC\trunning\tremote control: off$/);
  } finally {
    sb.kill();
  }
});

test("stop and sessions never touch another socket: a decoy server on its own socket survives", { skip }, async () => {
  const sb = sandbox();
  const decoy = sandbox();
  try {
    await sb.product("pantry");
    decoy.tmux(["new-session", "-d", "-s", "studio-product-pantry", "sleep", "60"]);
    decoy.tmux(["new-session", "-d", "-s", "studio-concierge", "sleep", "60"]);
    assert.equal((await sb.run(["sessions"])).out, "no Product Lead sessions. Start one with: studio product start <name>");
    assert.equal((await sb.run(["stop", "pantry"])).code, 1);
    assert.equal((await sb.run(["start", "pantry", "--detach"])).code, 0);
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    assert.deepEqual(decoy.tmux(["list-sessions", "-F", "#{session_name}"]).trim().split("\n").sort(), ["studio-concierge", "studio-product-pantry"]);
  } finally {
    sb.kill();
    decoy.kill();
  }
});

test("cap and lock: two concurrent starts with a cap of one, exactly one wins", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("alpha");
    await sb.product("beta");
    const env = withoutAgentMarkers({ ...sb.env, HOME: sb.m.root });
    delete env.NODE_TEST_CONTEXT;
    const one = (name) =>
      new Promise((done) => {
        const c = spawn(process.execPath, [join(ROOT, "lib/product.js"), "start", name, "--detach", "--json"], { env, cwd: sb.m.root, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.on("close", (code) => done({ code, out }));
      });
    const rs = await Promise.all([one("alpha"), one("beta")]);
    assert.deepEqual(rs.map((r) => r.code).sort(), [0, 1], JSON.stringify(rs));
    const lost = JSON.parse(rs.find((r) => r.code === 1).out);
    assert.equal(lost.code, "cap", lost.message);
    assert.match(lost.message, /at most 1 may run at once/);
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions.length, 1);
    assert.equal(existsSync(join(sb.state, "product-lead", "start.lock")), false, "the lock is released");
  } finally {
    sb.kill();
  }
});

test("lock: a held lock makes start wait, then refuse with the file to delete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-lock-"));
  const file = join(dir, "start.lock");
  writeFileSync(file, "1 x\n");
  await assert.rejects(P.withLock(file, async () => 1, { waitMs: 100 }), /holds .*start\.lock/);
  // A live holder (this process) within the age limit is waited for, not reclaimed.
  writeFileSync(file, `${process.pid} ${Date.now()} ${"a".repeat(32)}\n`);
  await assert.rejects(P.withLock(file, async () => 1, { waitMs: 100 }), /holds/);
  // A live holder older than the limit is reclaimed.
  writeFileSync(file, `${process.pid} ${Date.now() - P.STALE_LOCK_MS - 1000} ${"a".repeat(32)}\n`);
  assert.equal(await P.withLock(file, async () => 8, { waitMs: 100 }), 8);
  rmSync(file, { force: true });
  assert.equal(await P.withLock(file, async () => 7), 7);
  assert.equal(existsSync(file), false);
  assert.deepEqual(P.lockHolder(`12 34 ${"f".repeat(32)}\n`), { pid: 12, at: 34 });
  assert.equal(P.lockHolder("12 x\n"), null);
});

test("lock: a start killed while holding the lock does not block the next one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-lock-"));
  const file = join(dir, "start.lock");
  // A child takes the lock through withLock and is killed inside it, before it can release the lock.
  // The paths go in through the environment (product-lead.js inspects argv[1] to detect being run directly), never spliced into the code string.
  const code = `import(process.env.LOCK_MODULE).then((P) => P.withLock(process.env.LOCK_FILE, () => { process.stdout.write("held\\n"); return new Promise(() => {}); }))`;
  const child = spawn(process.execPath, ["-e", code], { env: { ...process.env, LOCK_MODULE: pathToFileURL(join(ROOT, "lib/product-lead.js")).href, LOCK_FILE: file }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((done) => child.stdout.once("data", done));
  assert.equal(P.lockHolder(readFileSync(file, "utf8")).pid, child.pid);
  child.kill("SIGKILL");
  await new Promise((done) => child.once("exit", done));
  assert.equal(existsSync(file), true, "the killed start left its lock");
  const t = Date.now();
  assert.equal(await P.withLock(file, async () => 9, { waitMs: 2000 }), 9);
  assert.ok(Date.now() - t < 1500, "reclaimed at once, not after the wait");
  assert.equal(existsSync(file), false);
});

test("sessions: waiting for input from the hook state, ended when the Product Lead exits; a new start replaces it", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    assert.equal((await sb.run(["start", "pantry", "--detach"])).code, 0);
    await sb.waitFor(join(sb.dump, "env.txt"));
    const dir = join(sb.state, "product-lead", "pantry");
    // No hook has fired since it started (Claude Code runs none before its folder-trust question): quiet.
    const fresh = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0];
    assert.equal(fresh.state, "running");
    assert.equal(fresh.quiet, true);
    assert.equal(hookMain([dir, "pantry", "notify"], { input: () => JSON.stringify({ notification_type: "permission_prompt", message: "Claude needs permission" }), notify: () => {} }), 0);
    const waiting = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0];
    assert.equal(waiting.state, "waiting for input");
    // since: when the Product Lead started waiting (the hook's time), as ISO; only while it waits.
    assert.match(waiting.since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(Date.parse(waiting.since) >= Date.parse(waiting.started));
    hookMain([dir, "pantry", "working"], { notify: () => {} });
    const working = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0];
    assert.equal(working.state, "running");
    assert.equal(working.since, undefined);
    assert.equal(working.quiet, undefined, "a hook fired: no longer quiet");
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    // A Product Lead that exits at once: start reports it (not a success), and the session shows as ended.
    writeFileSync(join(sb.dump, "exit-now"), "");
    rmSync(join(sb.dump, "env.txt"));
    const died = await sb.run(["start", "pantry", "--detach"], { startWatchMs: 3000 });
    assert.notEqual(died.code, 0);
    assert.match(died.err, /The Product Lead session ended at once: it exited with status 0 and printed nothing/);
    await sb.waitFor(join(sb.dump, "env.txt"));
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0]?.state, "ended");
    rmSync(join(sb.dump, "exit-now"));
    const again = await sb.run(["start", "pantry", "--detach"]);
    assert.equal(again.code, 0, again.err);
  } finally {
    sb.kill();
  }
});

test("start: a Product Lead that dies at once fails the start with its last line (sanitised), in text and --json", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    // What Claude Code 2.1.352 printed when the prompt was read as an --mcp-config value, with a path in the home
    // folder, a control character and a long tail.
    writeFileSync(join(sb.dump, "die-now"), `starting\n\nError: MCP config file not found: ${sb.env.HOME}/x/product-lead pantry\u0007 ${"z".repeat(300)}\n\n`);
    const r = await sb.run(["start", "pantry", "--detach"], { startWatchMs: 3000 });
    assert.equal(r.code, 1, r.err);
    const line = /The Product Lead session ended at once: (.*)$/m.exec(r.err)?.[1] ?? "";
    assert.match(line, /^Error: MCP config file not found: ~\/x\/product-lead pantry z+$/);
    assert.ok(line.length <= 200, String(line.length));
    assert.ok(!line.includes(sb.env.HOME), "the home folder is not shown raw");
    assert.ok(!/[\u0000-\u001f]/.test(line));
    assert.doesNotMatch(r.out, /started the Product Lead/);
    // The Console's form: --json, ok false, code died, the same line.
    const j = await sb.run(["start", "pantry", "--detach", "--json"], { startWatchMs: 3000 });
    assert.equal(j.code, 1);
    const out = JSON.parse(j.out);
    assert.equal(out.ok, false);
    assert.equal(out.code, "died");
    assert.match(out.message, /^The Product Lead session ended at once: Error: MCP config file not found: ~\/x/);
    // The dead session stays listed as ended, and a working start replaces it.
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0].state, "ended");
    rmSync(join(sb.dump, "die-now"));
    const ok = await sb.run(["start", "pantry", "--detach"], { startWatchMs: 600 });
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0].state, "running");
  } finally {
    sb.kill();
  }
});

test("without a UTF-8 locale (the Console under launchd): sessions are listed, and a dead session is replaced", { skip }, async () => {
  const sb = sandbox();
  // The Console service's environment has no LANG or LC_*: tmux then prints a tab in a format as "_".
  const launchd = { LANG: undefined, LC_ALL: undefined, LC_CTYPE: undefined, TERM: undefined };
  try {
    await sb.product("pantry");
    writeFileSync(join(sb.dump, "die-now"), "Error: the previous start failed\n");
    assert.equal((await sb.run(["start", "pantry", "--detach"], { startWatchMs: 3000, env: launchd })).code, 1);
    const listed = JSON.parse((await sb.run(["sessions", "--json"], { env: launchd })).out).sessions;
    assert.deepEqual(listed.map((x) => [x.name, x.state]), [["pantry", "ended"]], "the dead session is listed without a locale");
    rmSync(join(sb.dump, "die-now"));
    const again = await sb.run(["start", "pantry", "--detach", "--json", "--source", "console"], { env: launchd });
    assert.equal(again.code, 0, again.out);
    assert.equal(JSON.parse(again.out).ok, true);
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"], { env: launchd })).out).sessions[0].state, "running");
    assert.equal(sb.tmux(["list-sessions", "-F", "#{session_name}"]).trim(), "studio-product-pantry", "one session, the new one");
  } finally {
    sb.kill();
  }
});

test("start --json: an unexpected failure still answers ok false, code error, with its message", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    const r = await sb.run(["start", "pantry", "--detach", "--json"], { sandboxCheck: () => { throw new TypeError(`cannot read ${sb.env.HOME}/x`); } });
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.out), { ok: false, code: "error", message: "cannot read ~/x" });
  } finally {
    sb.kill();
  }
});

test("paneLastLine: the last line worth showing, one line, no raw home folder, at most 200 characters", () => {
  assert.equal(P.paneLastLine("a\nb\n\n  \nPane is dead (status 1, Thu Dec 31 06:00:00 2026)\n", "/Users/x"), "b");
  assert.equal(P.paneLastLine("open /Users/x/.claude/settings.json failed", "/Users/x"), "open ~/.claude/settings.json failed");
  assert.equal(P.paneLastLine("see /home/someone/a and /private/Users/other/b", "/Users/x"), "see ~/a and ~/b");
  assert.equal(P.paneLastLine("tab\there\u001b[31mred\u202e", undefined), "tab here [31mred");
  assert.equal(P.paneLastLine("", "/Users/x"), "");
  assert.equal(P.paneLastLine("y".repeat(500)).length, 200);
});

test("watchStart: alive for the whole watch resolves; dead or gone refuses with code died", async () => {
  // listSessions and capture-pane go through tmuxRun; a fake tmux binary keeps this a unit test.
  const dir = mkdtempSync(join(tmpdir(), "studio-watch-"));
  const tmux = join(dir, "tmux");
  writeFileSync(tmux, `#!/bin/sh\ncase "$3" in list-sessions) cat '${dir}/rows' ;; capture-pane) cat '${dir}/capture' ;; esac\n`);
  chmodSync(tmux, 0o755);
  const t = { tmux, socket: "s", env: { PATH: "/usr/bin:/bin" } };
  writeFileSync(join(dir, "rows"), "studio-product-pantry|1700000000|0|\n");
  writeFileSync(join(dir, "capture"), "");
  await P.watchStart(t, "pantry", { ms: 150 });
  writeFileSync(join(dir, "rows"), "studio-product-pantry|1700000000|1|2\n");
  writeFileSync(join(dir, "capture"), "Error: bad flag\nPane is dead (status 2)\n");
  await assert.rejects(P.watchStart(t, "pantry", { ms: 150 }), (e) => e.code === "died" && e.message === "The Product Lead session ended at once: Error: bad flag");
  writeFileSync(join(dir, "capture"), "\n");
  await assert.rejects(P.watchStart(t, "pantry", { ms: 150 }), /exited with status 2 and printed nothing/);
  writeFileSync(join(dir, "rows"), "");
  await assert.rejects(P.watchStart(t, "pantry", { ms: 150 }), /tmux closed it before its output could be kept/);
  rmSync(dir, { recursive: true, force: true });
});

test("start without --detach attaches in the foreground; the next steps of new name the start command", { skip }, async () => {
  const sb = sandbox();
  try {
    const n = await sb.run(["new", "pantry"]);
    assert.match(n.out, /2\) Start the Product Lead session \(one command\):\n {5}studio product start pantry/);
    assert.match(n.out, /New product form in Studio Console/);
    await sb.product("meals-x");
    const calls = [];
    const r = await sb.run(["start", "meals-x"], { spawnSync: (...a) => (calls.push(a), { status: 0 }) });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /folder-trust prompt/);
    assert.deepEqual(calls[0][1].slice(2), ["attach-session", "-t", "=studio-product-meals-x"]);
    assert.equal((await sb.run(["attach", "meals-x"], { spawnSync: () => ({ status: null }) })).code, 1);
  } finally {
    sb.kill();
  }
});

test("bin/studio product start refuses in an agent session before anything runs", () => {
  const r = spawnSync(join(ROOT, "bin/studio"), ["product", "start", "pantry"], { env: { PATH: process.env.PATH, HOME: tmpdir(), STUDIO_CONFIG_FILE: "/nonexistent", STUDIO_STATE_DIR: join(tmpdir(), "studio-none"), CLAUDECODE: "1", STUDIO_TEST: "1" }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refused: studio product start refused: this looks like an agent/);
});

// ---------- the hook ----------

function hookDir() {
  const base = mkdtempSync(join(tmpdir(), "studio-hook-"));
  const dir = join(base, "product-lead", "pantry");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

test("hook: the state file holds only {event, ts}, never message text; only waiting notification types count", () => {
  const dir = hookDir();
  const secret = "SECRET-MESSAGE-TEXT please approve rm -rf";
  const sent = [];
  hookMain([dir, "pantry", "notify"], { input: () => JSON.stringify({ notification_type: "auth_success", message: secret }), notify: (n) => sent.push(n) });
  assert.equal(existsSync(join(dir, "wait.json")), false, "auth_success is not waiting");
  hookMain([dir, "pantry", "notify"], { input: () => JSON.stringify({ notification_type: "permission_prompt", message: secret, cwd: "/x", transcript_path: "/t" }), notify: (n) => sent.push(n), now: 1000 });
  const w = readJson(join(dir, "wait.json"));
  assert.deepEqual(Object.keys(w).sort(), ["event", "ts"]);
  assert.deepEqual(w, { event: "waiting", ts: 1000 });
  assert.equal(lstatSync(join(dir, "wait.json")).mode & 0o777, 0o600);
  assert.equal(lstatSync(join(dir, "notified.json")).mode & 0o777, 0o600);
  for (const f of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, f), "utf8"), /SECRET|approve|\/t|\/x/, f);
  assert.deepEqual(sent, ["pantry"]);
  assert.equal(isWaiting("not json"), true);
  assert.equal(isWaiting(JSON.stringify({ notification_type: "idle_prompt" })), true);
  assert.equal(isWaiting(JSON.stringify({ notification_type: "elicitation_dialog" })), true);
  assert.equal(isWaiting(JSON.stringify({ notification_type: "something_else" })), false);
  // Bad arguments or folders: nothing written, exit 0 (never blocks the session).
  for (const argv of [[dir, "other", "notify"], [dir, "pantry", "bogus"], ["rel/product-lead/pantry", "pantry", "working"], [dir, "pantry"], [`${dir}/../pantry`, "pantry", "working"]]) assert.equal(hookMain(argv, { input: () => "{}", notify: () => assert.fail("no notify") }), 0);
  chmodSync(dir, 0o755);
  assert.equal(validDir(dir, "pantry"), false);
  writeFileSync(join(dir, "wait.json"), JSON.stringify({ event: "waiting", ts: 1, text: "x" }));
  assert.equal(readWait(dir), null, "any other shape is ignored");
  assert.equal(waitingText("pantry"), "Product Lead for pantry is waiting at its terminal: studio product attach pantry");
});

test("hook: one notice per waiting episode, at most one an hour", () => {
  const dir = hookDir();
  const sent = [];
  const ev = (event, now) => recordEvent({ dir, name: "pantry", event, now, notify: (n) => sent.push([n, now]) });
  const t0 = 10 * NOTIFY_EVERY_MS;
  assert.deepEqual(ev("waiting", t0), { wrote: true, notified: true });
  assert.deepEqual(ev("waiting", t0 + 1000), { wrote: false, notified: false }, "the same episode");
  ev("working", t0 + 2000);
  assert.deepEqual(ev("waiting", t0 + 3000), { wrote: true, notified: false }, "a new episode within the hour");
  ev("working", t0 + 4000);
  assert.deepEqual(ev("working", t0 + 5000), { wrote: false, notified: false });
  assert.deepEqual(ev("waiting", t0 + NOTIFY_EVERY_MS + 1), { wrote: true, notified: true }, "an hour later");
  assert.equal(sent.length, 2);
  // A lock left by a killed hook is cleared after 10 s; a fresh one makes the hook skip, never block.
  writeFileSync(join(dir, "hook.lock"), "");
  const t = Date.now();
  assert.deepEqual(ev("working", t0 + NOTIFY_EVERY_MS + 2), { wrote: false, notified: false });
  assert.ok(Date.now() - t < 5000);
  rmSync(join(dir, "hook.lock"));
  const calls = [];
  sendNotice("pantry", { spawnImpl: (cmd, args, opts) => (calls.push([cmd, args, opts]), { unref() {} }) });
  assert.match(calls[0][0], /bin\/studio$/);
  assert.deepEqual(calls[0][1], ["notify", "--project", "pantry", "--kind", "info", "Product Lead for pantry is waiting at its terminal: studio product attach pantry"]);
  assert.equal(calls[0][2].detached, true);
  sendNotice("pantry", { spawnImpl: () => { throw new Error("no"); } });
});

test("user settings check: missing, unreadable, MCP-only and broader allow rules", () => {
  const home = mkdtempSync(join(tmpdir(), "studio-us-"));
  assert.deepEqual(P.userSettingsCheck({ HOME: home }), []);
  assert.deepEqual(P.userSettingsCheck({}), []);
  mkdirSync(join(home, ".claude"));
  const f = join(home, ".claude", "settings.json");
  writeFileSync(f, "{");
  assert.throws(() => P.userSettingsCheck({ HOME: home }), (e) => e.code === "user-settings" && /cannot read/.test(e.message));
  writeFileSync(f, JSON.stringify({ permissions: { defaultMode: "default", allow: ["mcp__fetch__*"] } }));
  assert.deepEqual(P.userSettingsCheck({ HOME: home }), [`MCP allow rules from ${f} have no effect here (a Product Lead loads only the harness's own MCP servers): mcp__fetch__*`]);
  // A rule for the harness's own web servers would let a call run when the web hook cannot answer: refused.
  for (const r of ["mcp__studio-search__search", "mcp__studio-fetch__*", "mcp__studio-fetch"]) {
    writeFileSync(f, JSON.stringify({ permissions: { allow: ["mcp__fetch__*", r] } }));
    assert.throws(() => P.userSettingsCheck({ HOME: home }), (e) => e.code === "user-allow" && e.message.includes(r) && /only the Product Lead's web hook may allow them/.test(e.message), r);
  }
  writeFileSync(f, JSON.stringify({ permissions: { allow: ["Bash(*)"] } }));
  assert.throws(() => P.userSettingsCheck({ HOME: home }), (e) => e.code === "user-allow" && e.message.includes("Bash(*)"));
  for (const r of ["mcp__", "mcp__x__y z", "mcp__x(y)", 7, "WebFetch", "Edit(//**)"]) {
    writeFileSync(f, JSON.stringify({ permissions: { allow: [r] } }));
    assert.throws(() => P.userSettingsCheck({ HOME: home }), (e) => e.code === "user-allow", String(r));
  }
  writeFileSync(f, JSON.stringify({ permissions: { allow: Array.from({ length: 10 }, (_, k) => `Bash(x${k})`) } }));
  assert.throws(() => P.userSettingsCheck({ HOME: home }), /allows 10 rules beyond MCP tools .*, \.\.\.\)/);
  writeFileSync(f, JSON.stringify({ permissions: { allow: Array.from({ length: 10 }, (_, k) => `mcp__s${k}`) } }));
  assert.match(P.userSettingsCheck({ HOME: home })[0], /, \.\.\.$/);
});

test("hook as Claude Code runs it: stdin read, exit 0, only {event, ts} written", () => {
  const dir = hookDir();
  const script = join(ROOT, "lib/product-lead-hook.js");
  let r = spawnSync(process.execPath, [script, dir, "pantry", "notify"], { input: JSON.stringify({ notification_type: "auth_success", message: "SECRET" }), encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(existsSync(join(dir, "wait.json")), false);
  r = spawnSync(process.execPath, [script, dir, "pantry", "working"], { input: "{}", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(readWait(dir).event, "working");
  assert.equal(spawnSync(process.execPath, [script, "bad"], { encoding: "utf8" }).status, 0);
});

test("environment: STUDIO_PRODUCT_LEAD_PRODUCT names the session's product, set by the harness, passed by clean-exec.sh only as a product name", () => {
  assert.equal(P.paneEnv({ PATH: "/bin" }, "/st", { product: "pantry" }).STUDIO_PRODUCT_LEAD_PRODUCT, "pantry");
  assert.equal(P.paneEnv({ PATH: "/bin", STUDIO_PRODUCT_LEAD_PRODUCT: "larder" }, "/st").STUDIO_PRODUCT_LEAD_PRODUCT, undefined, "the caller's value never decides");
  const run = (v) => execFileSync(join(ROOT, "lib/clean-exec.sh"), ["product-lead", "/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", ...(v === undefined ? {} : { STUDIO_PRODUCT_LEAD_PRODUCT: v }) }, encoding: "utf8" });
  assert.match(run("pantry"), /^STUDIO_PRODUCT_LEAD_PRODUCT=pantry$/m);
  for (const v of [undefined, "", "Pantry", "a b", "x;id", "-x", "x-", "../x", "a".repeat(33), "pantry\nSTUDIO_X=1"]) assert.doesNotMatch(run(v), /STUDIO_PRODUCT_LEAD_PRODUCT/, JSON.stringify(v));
});

test("state folder: <state>/product-lead, or the older <state>/planner while only that one exists; the hook takes either", () => {
  const st = mkdtempSync(join(tmpdir(), "studio-lead-root-"));
  assert.equal(P.leadRoot(st), join(st, "product-lead"), "a new machine uses the new name");
  assert.equal(P.sessionDir(st, "pantry"), join(st, "product-lead", "pantry"));
  const old = mkdtempSync(join(tmpdir(), "studio-lead-old-"));
  mkdirSync(join(old, "planner", "pantry"), { recursive: true, mode: 0o700 });
  writeFileSync(join(old, "planner", "pantry", "target.json"), "{}");
  assert.equal(P.leadRoot(old), join(old, "planner"), "a machine from before the rename keeps its folder");
  assert.equal(P.sessionDir(old, "pantry"), join(old, "planner", "pantry"));
  assert.equal(existsSync(join(old, "product-lead")), false, "nothing is moved or made twice");
  // A symbolic link under the old name is never followed; the new name is used instead.
  const link = mkdtempSync(join(tmpdir(), "studio-lead-link-"));
  execFileSync("ln", ["-s", old, join(link, "planner")]);
  assert.equal(P.leadRoot(link), join(link, "product-lead"));
  // Once the new folder exists it wins.
  mkdirSync(join(old, "product-lead"), { mode: 0o700 });
  assert.equal(P.leadRoot(old), join(old, "product-lead"));
  for (const base of ["product-lead", "planner"]) {
    const d = join(mkdtempSync(join(tmpdir(), "studio-lead-hook-")), base, "pantry");
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
    assert.equal(validDir(d, "pantry"), true, base);
  }
  const other = join(mkdtempSync(join(tmpdir(), "studio-lead-hook-")), "lead", "pantry");
  mkdirSync(other, { recursive: true, mode: 0o700 });
  chmodSync(other, 0o700);
  assert.equal(validDir(other, "pantry"), false, "no other parent name");
});


test("skill link: the product-lead skill Claude Code loads must be this checkout's", () => {
  const home = mkdtempSync(join(tmpdir(), "studio-skill-"));
  try {
    const skills = join(home, ".claude", "skills");
    mkdirSync(skills, { recursive: true });
    assert.match(skillLinkProblem({ HOME: home }), /skills\/product-lead does not exist$/);
    // A link into another checkout (or a copy) is not this checkout's skill.
    const other = join(home, "other", "claude", "skills", "product-lead");
    mkdirSync(other, { recursive: true });
    symlinkSync(other, join(skills, "product-lead"));
    assert.match(skillLinkProblem({ HOME: home }), /leads to .*other\/claude\/skills\/product-lead, not to this checkout's /);
    rmSync(join(skills, "product-lead"));
    symlinkSync(SKILL_SOURCE, join(skills, "product-lead"));
    assert.equal(skillLinkProblem({ HOME: home }), null);
    // CLAUDE_CONFIG_DIR wins over HOME, as it does for Claude Code.
    assert.match(skillLinkProblem({ HOME: home, CLAUDE_CONFIG_DIR: join(home, "alt") }), /alt\/skills\/product-lead does not exist/);
    assert.match(skillLinkProblem({ HOME: "relative" }), /no Claude config folder/);
    assert.match(skillLinkProblem({}), /no Claude config folder/);
    assert.match(skillLinkProblem({ HOME: home }, join(home, "missing")), /this checkout has no /);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("start: refuses, naming studio link, while the product-lead skill is not this checkout's; new warns", { skip }, async () => {
  const sb = sandbox();
  try {
    await sb.product("pantry");
    const link = join(sb.m.root, ".claude", "skills", "product-lead");
    rmSync(link);
    const r = await sb.run(["start", "pantry", "--detach", "--json"]);
    assert.equal(r.code, 1);
    const j = JSON.parse(r.out);
    assert.equal(j.code, "skill-link");
    assert.match(j.message, /the product-lead skill is not linked from this checkout: .*does not exist\. Run .*studio link \(it links the skill and removes links from before the rename\), then start again/);
    assert.equal(existsSync(join(sb.dump, "argv.txt")), false, "nothing was launched");
    // studio product new (here: run again on the existing product) says so before start would refuse.
    const n = await sb.run(["new", "pantry"]);
    assert.match(n.out, /^warning the product-lead skill is not linked from this checkout \(.*\)\. Run .*studio link before .*studio product start\.$/m);
    symlinkSync(SKILL_SOURCE, link);
    assert.doesNotMatch((await sb.run(["new", "pantry"])).out, /^warning the product-lead skill/m);
  } finally {
    sb.kill();
  }
});

test("catalogue: a Product Lead never passes --request-key to studio ask, in any spelling", () => {
  const c = P.loadCatalogue();
  for (const sp of ["", "bin/", "./bin/", "/*/bin/", "~/*/bin/", "../*/bin/"]) assert.ok(c.deny.includes(`Bash(${sp}studio ask *--request-key*)`), sp);
});

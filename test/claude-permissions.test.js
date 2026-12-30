// Harness-managed Claude Code deny rules: the config, the add-only merge into settings.json (studio link),
// every refusal, formatting, concurrency, and the doctor check. Every test uses a temporary folder as HOME.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, familyOf, link, loadManaged, main, parseSettings, planMerge, readSettings, settingsPathProblem, BACKUPS_KEPT, CONFIRM_SPELLINGS, FAMILIES, MAX_SETTINGS, PermissionsError, RUNNERS } from "../lib/claude-permissions.js";
import { runsUpstream } from "../lib/web-guidance.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "lib", "claude-permissions.js");
const MANAGED = loadManaged();
const MWG = MANAGED.filter((r) => familyOf(r) === "modern-web-guidance");
const CONFIRM = MANAGED.filter((r) => familyOf(r) === "studio-confirm");
const WITHDRAW = MANAGED.filter((r) => familyOf(r) === "studio-questions-withdraw");
const ACCEPT = MANAGED.filter((r) => familyOf(r) === "studio-accept-check-files");
const REMOTE = MANAGED.filter((r) => familyOf(r) === "studio-console-remote");
const TAILSCALE = MANAGED.filter((r) => familyOf(r) === "tailscale-serve");
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-perms-"));
  chmodSync(dir, 0o700);
  return dir;
};
const quiet = { log: () => {} };
// studio link also puts `studio` on PATH, in Homebrew's bin when brew is on PATH: tests that run it
// with the real PATH put a fake brew first, whose prefix is a temp folder, so no test writes the
// real Homebrew bin. The folder is outside the test's HOME so file listings there stay exact.
const brewDirs = [];
const testPath = () => {
  const prefix = mkdtempSync(join(tmpdir(), "studio-perms-brew-"));
  brewDirs.push(prefix);
  mkdirSync(join(prefix, "bin"));
  writeFileSync(join(prefix, "bin", "brew"), `#!/bin/sh\n[ "$1" = --prefix ] && printf '%s\\n' '${prefix}'\n`, { mode: 0o755 });
  return `${join(prefix, "bin")}:${process.env.PATH}`;
};
after(() => { for (const d of brewDirs) rmSync(d, { recursive: true, force: true }); });
const files = (dir) => readdirSync(dir).sort();
const sink = () => {
  let text = "";
  return { write: (s) => (text += s), get text() { return text; } };
};
const json2 = (o) => `${JSON.stringify(o, null, 2)}\n`;

test("config: the managed deny rules are Bash rules for every runner of the upstream package and for studio confirm, and nothing else", () => {
  const cfg = JSON.parse(readFileSync(join(ROOT, "config", "claude-permissions.json"), "utf8"));
  assert.deepEqual(Object.keys(cfg).sort(), ["approved", "deny", "description"], "deny rules only: no allow, hooks or other settings");
  assert.equal(MANAGED.length, 48);
  assert.equal(MWG.length + CONFIRM.length + WITHDRAW.length + ACCEPT.length + REMOTE.length + TAILSCALE.length, MANAGED.length, "every rule belongs to one of the six families");
  assert.deepEqual(ACCEPT, CONFIRM_SPELLINGS.map((p) => `Bash(${p}studio product accept-check-files*)`), "accepting a Product Lead's check files, nothing broader");
  for (const bad of ["Bash(studio product start *--accept*)", "Bash(studio product start*)", "Bash(studio product *)", "Bash(studio product accept*)", "Bash(sudo studio product accept-check-files*)"]) assert.equal(familyOf(bad), null, bad);
  assert.deepEqual(CONFIRM, CONFIRM_SPELLINGS.map((p) => `Bash(${p}studio confirm*)`), "one rule per spelling of studio confirm, nothing broader");
  assert.deepEqual(WITHDRAW, CONFIRM_SPELLINGS.map((p) => `Bash(${p}studio questions withdraw*)`), "the same spellings for studio questions withdraw, nothing broader");
  assert.deepEqual(REMOTE, ["console", "dashboard"].flatMap((c) => CONFIRM_SPELLINGS.map((p) => `Bash(${p}studio ${c} remote*)`)), "the same spellings for studio console remote and its alias, nothing broader");
  assert.deepEqual(TAILSCALE, ["Bash(tailscale serve*)", "Bash(tailscale funnel*)", "Bash(*/Tailscale serve*)", "Bash(*/Tailscale funnel*)", "Bash(*/tailscale serve*)", "Bash(*/tailscale funnel*)"]);
  for (const runner of ["npx", "pnpx", "bunx", "bun x", "npm exec", "npm x", "pnpm dlx", "yarn dlx", "npm install", "npm i", "npm add"]) {
    assert.ok(MANAGED.includes(`Bash(${runner} *modern-web-guidance*)`), runner);
  }
  assert.ok(MANAGED.includes("Bash(modern-web-guidance*)"), "the bare binary");
  // The same rules in permissions.allow are what the web-guidance doctor check reports as running upstream.
  for (const r of MWG) assert.ok(runsUpstream(r), r);
  // The wrapper agents use is never matched: no upstream rule starts with studio or bin/studio.
  for (const r of MWG) assert.ok(!/\((?:bin\/)?studio\b/.test(r), r);
});

test("config: anything unexpected is refused before a settings file is read", () => {
  const repo = home();
  mkdirSync(join(repo, "config"));
  const write = (o) => writeFileSync(join(repo, "config", "claude-permissions.json"), typeof o === "string" ? o : JSON.stringify(o));
  assert.throws(() => loadManaged(repo), /missing or not valid JSON/);
  for (const [cfg, why] of [
    ["nope", /not valid JSON/],
    [[], /not an object/],
    [{ deny: ["Bash(npx *modern-web-guidance*)"], allow: ["Bash(*)"] }, /unknown key "allow"/],
    [{ deny: ["Bash(npx *modern-web-guidance*)"], hooks: {} }, /unknown key "hooks"/],
    [{ deny: [] }, /1 to 64 rules/],
    [{ deny: "Bash(npx *modern-web-guidance*)" }, /1 to 64 rules/],
    [{ deny: ["Read(~/.ssh)"] }, /outside the harness's rule families/],
    [{ deny: ["Bash(npx $(curl evil))"] }, /outside the harness's rule families/],
    [{ deny: [42] }, /outside the harness's rule families/],
    [{ deny: ["Bash(npx *modern-web-guidance*)", "Bash(npx *modern-web-guidance*)"] }, /twice/],
  ]) {
    write(cfg);
    assert.throws(() => loadManaged(repo), why, JSON.stringify(cfg));
  }
  rmSync(repo, { recursive: true, force: true });
});

test("rule families: only exact family grammar is accepted; broad, runner-only or wildcard-only rules refuse the whole config", () => {
  assert.deepEqual(Object.keys(FAMILIES), ["modern-web-guidance", "studio-confirm", "studio-questions-withdraw", "studio-accept-check-files", "studio-console-remote", "tailscale-serve"], "adding a family is a reviewed code change");
  for (const r of MWG) assert.equal(familyOf(r), "modern-web-guidance", r);
  for (const r of REMOTE) assert.equal(familyOf(r), "studio-console-remote", r);
  for (const r of TAILSCALE) assert.equal(familyOf(r), "tailscale-serve", r);
  for (const r of CONFIRM) assert.equal(familyOf(r), "studio-confirm", r);
  for (const r of WITHDRAW) assert.equal(familyOf(r), "studio-questions-withdraw", r);
  const broad = [
    "Bash(*)", "Bash( * )", "Bash(**)", "Bash(git *)", "Bash(studio *)", "Bash(bin/studio *)", "Bash(node *)", "Bash(npx *)", "Bash(npm *)",
    "Bash(*modern-web-guidance*)", "Bash(* modern-web-guidance*)", "Bash(npx*modern-web-guidance*)", "Bash(npx  *modern-web-guidance*)",
    "Bash(npx *modern-web-guidance)", "Bash(npx *)modern-web-guidance*)", "Bash(npx *modern-web-guidance*) ", " Bash(npx *modern-web-guidance*)",
    "Bash(curl *modern-web-guidance*)", "Bash(sh -c *modern-web-guidance*)", "Bash(npx *modern-web-guidance* && rm -rf *)", "Bash(npx *other-package*)",
    "Bash(npx *MODERN-WEB-GUIDANCE*)", "Bash(npx *modern-web-guidance*\n)", "bash(npx *modern-web-guidance*)", "Bash(npx:*)", "Bash(modern-web-guidance:*)",
    "Read(**/modern-web-guidance*)", "Bash", "WebFetch", "", null,
    // studio-confirm: only the exact spellings, never a broader studio rule or a free-floating wildcard
    "Bash(studio *)", "Bash(studio c*)", "Bash(studio confirm)", "Bash(studio confirm *)", "Bash(*studio confirm*)", "Bash(* studio confirm*)", "Bash(*/studio confirm*)",
    "Bash(/*/studio confirm*)", "Bash(/*studio confirm*)", "Bash(/bin/studio confirm*)", "Bash(*/bin/studio confirm*)", "Bash(studio  confirm*)", "Bash(studio confirm**)",
    "Bash(studio config*)", "Bash(studio confirm* && rm -rf *)", "Bash(STUDIO CONFIRM*)", "Bash(studio:confirm*)", "Bash(bin/studio confirm*) ", "Bash(~/bin/studio confirm*)",
    "Bash(git commit -m *studio confirm*)", "Read(**/studio confirm*)",
    // studio-questions-withdraw: only the exact spellings; never the other questions commands
    "Bash(studio questions*)", "Bash(studio questions *)", "Bash(studio questions withdraw)", "Bash(studio questions withdraw *)", "Bash(*studio questions withdraw*)",
    "Bash(*/bin/studio questions withdraw*)", "Bash(studio  questions withdraw*)", "Bash(studio questions  withdraw*)", "Bash(studio questions withdraw**)",
    "Bash(studio questions withdraw* && rm -rf *)", "Bash(STUDIO QUESTIONS WITHDRAW*)", "Bash(~/bin/studio questions withdraw*)", "Bash(studio withdraw*)",
    "Read(**/studio questions withdraw*)",
    // studio-console-remote: only the exact spellings, never studio console or studio console open
    "Bash(studio console*)", "Bash(studio console *)", "Bash(studio console remote)", "Bash(studio console remote *)", "Bash(*studio console remote*)",
    "Bash(studio  console remote*)", "Bash(studio console remote**)", "Bash(studio remote*)", "Bash(studio dashboard*)", "Bash(~/bin/studio console remote*)",
    "Bash(studio console remote* && rm -rf *)",
    // tailscale-serve: serve and funnel only, never tailscale status or a wildcard on its own
    "Bash(tailscale*)", "Bash(tailscale *)", "Bash(*/tailscale*)", "Bash(* serve*)", "Bash(*serve*)", "Bash(tailscale status*)", "Bash(tailscale serve)",
    "Bash(tailscale serve *)", "Bash(Tailscale serve*)", "Bash(*tailscale serve*)", "Bash(/*/tailscale serve*)", "Bash(*/tailscale up*)", "Bash(tailscale serve* && rm -rf *)",
  ];
  const repo = home();
  mkdirSync(join(repo, "config"));
  for (const r of broad) {
    assert.equal(familyOf(r), null, String(r));
    // One bad rule among good ones refuses the whole config, so nothing is written anywhere.
    writeFileSync(join(repo, "config", "claude-permissions.json"), JSON.stringify({ deny: [...MANAGED, r] }));
    assert.throws(() => loadManaged(repo), /outside the harness's rule families/, String(r));
    const dir = home();
    assert.throws(() => link(join(dir, "settings.json"), [r], quiet), /outside the harness's rule families/, String(r));
    assert.deepEqual(files(dir), [], `${r}: nothing written`);
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(RUNNERS.every((x) => MANAGED.some((m) => m.startsWith(`Bash(${x} *`))), "every allowed runner is used by a current rule, nothing broader");
  rmSync(repo, { recursive: true, force: true });
});

// matches RULE COMMAND: Claude Code's wildcard form, emulated: the text inside Bash(...) with * as any text,
// matched against the whole command from its start.
const matches = (rule, cmd) => {
  const body = /^Bash\((.*)\)$/.exec(rule)[1];
  return new RegExp(`^${body.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(cmd);
};

test("no managed rule matches a harness command; each upstream runner form and each studio confirm spelling is matched", () => {
  const harness = [
    "studio web-guidance search x", "bin/studio web-guidance retrieve a,b", "bin/studio link", "studio doctor", 'git commit -m "modern-web-guidance"',
    "grep -r modern-web-guidance .", "rg modern-web-guidance", "gh pr view 61", "npm test", "npm ci --ignore-scripts", "ls ~/.claude/skills/modern-web-guidance",
    "node lib/web-guidance.js", "node lib/web-guidance.js check", "cat docs/web-guidance.md", "npm run architecture:check", "npx --version",
    // studio confirm is denied as a command, never as text another command mentions
    "studio config list", "studio config get STUDIO_REPOS", "studio console", "studio console open", "studio doctor --json", "studio repo check",
    "studio repo check example-org/example-repo --json", "bin/studio repo check", "studio answer get Q-1 --wait 600", "studio help", 'git commit -m "studio confirm"',
    'git commit -m "Add bin/studio confirm and /usr/local/bin/studio confirm"', 'grep -r "studio confirm" .', "rg 'bin/studio confirm' docs", 'gh pr create --title "studio confirm"',
    "cat lib/confirm-cli.js", "node --test test/confirm-cli.test.js", "node lib/confirmations.js", 'echo "studio confirm repo a/b c"', "less docs/repo-health.md",
    // studio questions withdraw is denied as a command; the questions commands agents use are not
    "studio questions", "studio questions --open", "studio questions --open --json", "studio questions --json --history 50", "bin/studio questions --open",
    'git commit -m "studio questions withdraw"', 'grep -r "studio questions withdraw" .', "node --test test/director-withdraw.test.js", "studio answer get Q-4 --wait 600",
    // remote access: agents may read Tailscale's state and run the Console, not change remote access
    "tailscale status --json", "tailscale version", "/Applications/Tailscale.app/Contents/MacOS/Tailscale status --json", "studio console --no-open",
    'git commit -m "studio console remote on"', 'grep -r "tailscale serve" docs', "node --test test/console-remote.test.js", "cat docs/console-remote.md",
    // accepting a Product Lead's check files is denied as a command; the product commands agents use are not
    "studio product status pantry", "studio product check pantry", "studio product list --json", "studio product sessions --json", "studio product preview pantry --screenshots docs/products/pantry/screenshots",
    'git commit -m "studio product accept-check-files"', 'grep -r "studio product accept-check-files" docs', "studio product start pantry --detach",
  ];
  for (const cmd of ["studio product accept-check-files pantry", "bin/studio product accept-check-files pantry --json --source console --expect sha256:0", "/opt/x/bin/studio product accept-check-files pantry", "./bin/studio product accept-check-files pantry"]) {
    assert.ok(ACCEPT.some((r) => matches(r, cmd)), cmd);
  }
  for (const cmd of harness) for (const r of MANAGED) assert.ok(!matches(r, cmd), `${r} would refuse: ${cmd}`);
  const upstream = [
    "npx modern-web-guidance@latest search dialog", "npx -y modern-web-guidance", "npx modern-web-guidance install", "pnpx modern-web-guidance@1.0.5",
    "bunx modern-web-guidance", "bun x modern-web-guidance@latest", "npm exec -- modern-web-guidance", "npm exec --package=modern-web-guidance -- x", "npm x modern-web-guidance",
    "pnpm dlx modern-web-guidance", "yarn dlx modern-web-guidance", "npm install -g modern-web-guidance", "npm i modern-web-guidance@latest", "npm add modern-web-guidance",
    "modern-web-guidance search x", "modern-web-guidance",
  ];
  for (const cmd of upstream) assert.ok(MANAGED.some((r) => matches(r, cmd)), `not refused: ${cmd}`);
  // The match table for studio confirm: each spelling an agent could type is refused, --list included.
  const table = [
    ["studio confirm repo example-org/example-repo ruleset-bypass", "Bash(studio confirm*)"],
    ["studio confirm --list --json", "Bash(studio confirm*)"],
    ["studio confirm", "Bash(studio confirm*)"],
    ["bin/studio confirm --clear r1-ruleset-bypass", "Bash(bin/studio confirm*)"],
    ["./bin/studio confirm --prune", "Bash(./bin/studio confirm*)"],
    ["/home/someone/work/studio/bin/studio confirm repo a/b secret-scanning --days 180", "Bash(/*/bin/studio confirm*)"],
    ["/opt/homebrew/bin/studio confirm --list", "Bash(/*/bin/studio confirm*)"],
    ["~/work/studio/bin/studio confirm --list", "Bash(~/*/bin/studio confirm*)"],
    ["../studio/bin/studio confirm --list", "Bash(../*/bin/studio confirm*)"],
  ];
  for (const [cmd, rule] of table) assert.deepEqual(CONFIRM.filter((r) => matches(r, cmd)), [rule], cmd);
  for (const cmd of upstream) assert.ok(!CONFIRM.some((r) => matches(r, cmd)), cmd);
  // The same table for studio questions withdraw.
  const withdrawTable = [
    ["studio questions withdraw Q-4", "Bash(studio questions withdraw*)"],
    ['studio questions withdraw Q-4 --reason "throwaway"', "Bash(studio questions withdraw*)"],
    ["bin/studio questions withdraw Q-6", "Bash(bin/studio questions withdraw*)"],
    ["./bin/studio questions withdraw Q-6", "Bash(./bin/studio questions withdraw*)"],
    ["/opt/homebrew/bin/studio questions withdraw Q-6", "Bash(/*/bin/studio questions withdraw*)"],
    ["/home/someone/work/studio/bin/studio questions withdraw Q-6", "Bash(/*/bin/studio questions withdraw*)"],
    ["~/work/studio/bin/studio questions withdraw Q-6", "Bash(~/*/bin/studio questions withdraw*)"],
    ["../studio/bin/studio questions withdraw Q-6", "Bash(../*/bin/studio questions withdraw*)"],
  ];
  for (const [cmd, rule] of withdrawTable) {
    assert.deepEqual(WITHDRAW.filter((r) => matches(r, cmd)), [rule], cmd);
    assert.ok(!CONFIRM.some((r) => matches(r, cmd)), cmd);
  }
  for (const [cmd] of table) assert.ok(!WITHDRAW.some((r) => matches(r, cmd)), cmd);
  // The same table for studio console remote (and its alias), and Tailscale serve and funnel by any spelling.
  const remoteTable = [
    ["studio console remote on --device phone", "Bash(studio console remote*)"],
    ["studio console remote off", "Bash(studio console remote*)"],
    ["studio console remote status", "Bash(studio console remote*)"],
    ["studio dashboard remote on", "Bash(studio dashboard remote*)"],
    ["bin/studio console remote on", "Bash(bin/studio console remote*)"],
    ["./bin/studio dashboard remote off", "Bash(./bin/studio dashboard remote*)"],
    ["/opt/homebrew/bin/studio console remote on", "Bash(/*/bin/studio console remote*)"],
    ["~/work/studio/bin/studio console remote on", "Bash(~/*/bin/studio console remote*)"],
    ["../studio/bin/studio dashboard remote on", "Bash(../*/bin/studio dashboard remote*)"],
  ];
  for (const [cmd, rule] of remoteTable) assert.deepEqual(REMOTE.filter((r) => matches(r, cmd)), [rule], cmd);
  const serveTable = [
    ["tailscale serve --bg --https=443 http://127.0.0.1:4317", "Bash(tailscale serve*)"],
    ["tailscale serve reset", "Bash(tailscale serve*)"],
    ["tailscale serve status --json", "Bash(tailscale serve*)"],
    ["tailscale funnel 443 on", "Bash(tailscale funnel*)"],
    ["/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --https=443 off", "Bash(*/Tailscale serve*)"],
    ["/Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 3000", "Bash(*/Tailscale funnel*)"],
    ["/usr/bin/tailscale serve 3000", "Bash(*/tailscale serve*)"],
    ["/opt/homebrew/bin/tailscale funnel reset", "Bash(*/tailscale funnel*)"],
  ];
  for (const [cmd, rule] of serveTable) assert.deepEqual(TAILSCALE.filter((r) => matches(r, cmd)), [rule], cmd);
});

test("link: creates a missing settings.json (0600) holding only the managed deny rules, and prints what it added", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  const lines = [];
  const r = link(path, MANAGED, { log: (s) => lines.push(s) });
  assert.equal(r.created, true);
  assert.equal(r.backup, null, "nothing to back up");
  assert.equal(readFileSync(path, "utf8"), json2({ permissions: { deny: MANAGED } }));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(lines, [
    `create  ${path} (mode 600)`,
    ...MANAGED.map((m) => `deny    ${m} (added to ${path})`),
    `added   ${MANAGED.length} harness deny rules to ${path} (config/claude-permissions.json; see docs/web-guidance.md and docs/repo-health.md)`,
  ]);
  assert.deepEqual(files(dir), ["settings.json"], "no lock, temporary file or backup left behind");
  rmSync(dir, { recursive: true, force: true });
});

test("link: a settings file linked before withdraw was managed gets exactly the six withdraw rules; the user's rules stay", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  const older = MANAGED.filter((r) => familyOf(r) !== "studio-questions-withdraw");
  const mine = ["Bash(rm -rf *)", "WebSearch"];
  writeFileSync(path, json2({ permissions: { deny: [...mine, ...older] } }));
  const r = link(path, MANAGED, quiet);
  assert.deepEqual(r.added, WITHDRAW, "only the new family, in config order");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).permissions.deny, [...mine, ...older, ...WITHDRAW]);
  const text = readFileSync(path, "utf8");
  assert.deepEqual(link(path, MANAGED, quiet).added, [], "idempotent");
  assert.equal(readFileSync(path, "utf8"), text);
  assert.equal(check(path, MANAGED).status, "pass");
  rmSync(dir, { recursive: true, force: true });
});

test("link: add-only and idempotent; keeps key order, other keys, existing entries, indentation and the final newline", () => {
  for (const [indent, newline] of [["  ", true], ["    ", true], ["\t", false], ["  ", false]]) {
    const dir = home();
    const path = join(dir, "settings.json");
    const before = {
      model: "opus",
      permissions: { allow: ["mcp__fetch__*"], deny: ["WebFetch", MANAGED[3], 7], ask: [], defaultMode: "default" },
      hooks: { PreToolUse: [] },
      env: { A: "1" },
      enabledPlugins: {},
    };
    const text = JSON.stringify(before, null, indent) + (newline ? "\n" : "");
    writeFileSync(path, text, { mode: 0o640 });
    chmodSync(path, 0o640);
    const r = link(path, MANAGED, quiet);
    assert.deepEqual(r.added, MANAGED.filter((m) => m !== MANAGED[3]), "only the missing rules, in config order");
    const want = structuredClone(before);
    want.permissions.deny.push(...r.added);
    const after = readFileSync(path, "utf8");
    assert.equal(after, JSON.stringify(want, null, indent) + (newline ? "\n" : ""), `${JSON.stringify(indent)} newline=${newline}`);
    assert.deepEqual(Object.keys(JSON.parse(after)), Object.keys(before), "key order");
    assert.deepEqual(Object.keys(JSON.parse(after).permissions), Object.keys(before.permissions), "permissions key order");
    assert.equal(statSync(path).mode & 0o777, 0o640, "mode preserved");
    // Backup: the original bytes, once.
    const backups = files(dir).filter((f) => f.startsWith("settings.json.studio-backup-"));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^settings\.json\.studio-backup-\d{8}-\d{6}$/);
    assert.equal(readFileSync(join(dir, backups[0]), "utf8"), text);
    assert.equal(statSync(join(dir, backups[0])).mode & 0o777, 0o600);
    // Second run: nothing changes, nothing is written.
    const ino = statSync(path).ino;
    const lines = [];
    assert.deepEqual(link(path, MANAGED, { log: (s) => lines.push(s) }).added, []);
    assert.deepEqual(lines, [`ok      ${path} has the ${MANAGED.length} harness deny rules`]);
    assert.equal(readFileSync(path, "utf8"), after);
    assert.equal(statSync(path).ino, ino, "not even rewritten");
    // A later change (a rule removed by hand) adds it back, with a backup of that different content.
    const removed = after.replace(`${indent.repeat(3)}${JSON.stringify(MANAGED[0])},\n`, "");
    assert.notEqual(removed, after);
    writeFileSync(path, removed);
    let t = 0;
    const clock = () => new Date(Date.UTC(2027, 0, 1, 0, 0, t++));
    assert.deepEqual(link(path, MANAGED, { ...quiet, now: clock }).added, [MANAGED[0]]);
    assert.equal(files(dir).filter((f) => f.startsWith("settings.json.studio-backup-")).length, 2, "a new content gets its own backup");
    // The same content again (removed by hand once more): its backup already exists, so no new one.
    writeFileSync(path, removed);
    link(path, MANAGED, { ...quiet, now: clock });
    assert.equal(files(dir).filter((f) => f.startsWith("settings.json.studio-backup-")).length, 2, "no duplicate backup of identical content");
    assert.deepEqual(files(dir).filter((f) => !f.startsWith("settings.json")), [], "no temporary files");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("link: permissions or deny missing are added at the end; deny already holding every rule (any order) is left alone", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  writeFileSync(path, json2({ theme: "dark" }));
  link(path, MANAGED, quiet);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { theme: "dark", permissions: { deny: MANAGED } });
  writeFileSync(path, json2({ permissions: { allow: ["Read"] } }));
  link(path, MANAGED, quiet);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { permissions: { allow: ["Read"], deny: MANAGED } });
  const full = json2({ permissions: { deny: ["Edit", ...[...MANAGED].reverse(), "WebSearch"] } });
  writeFileSync(path, full);
  assert.deepEqual(link(path, MANAGED, quiet).added, []);
  assert.equal(readFileSync(path, "utf8"), full);
  // An empty object, written by hand without a newline.
  writeFileSync(path, "{}");
  link(path, MANAGED, quiet);
  assert.equal(readFileSync(path, "utf8"), JSON.stringify({ permissions: { deny: MANAGED } }, null, 2));
  rmSync(dir, { recursive: true, force: true });
});

test("link: __proto__ keys are kept as data and pollute nothing", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  const text = '{\n  "__proto__": {\n    "polluted": true\n  },\n  "permissions": {\n    "__proto__": {\n      "deny": "x"\n    },\n    "deny": []\n  }\n}\n';
  writeFileSync(path, text);
  link(path, MANAGED, quiet);
  const out = readFileSync(path, "utf8");
  assert.ok(out.startsWith('{\n  "__proto__": {\n    "polluted": true\n  },\n  "permissions": {\n    "__proto__": {\n      "deny": "x"\n    },\n    "deny": [\n'), out.slice(0, 200));
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.deny, undefined);
  // permissions defined only through __proto__ is not an own permissions key: a new one is added.
  writeFileSync(path, '{\n  "__proto__": {\n    "permissions": {\n      "deny": "not a list"\n    }\n  }\n}\n');
  link(path, MANAGED, quiet);
  const obj = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.keys(obj), ["__proto__", "permissions"]);
  assert.deepEqual(obj.permissions.deny, MANAGED);
  rmSync(dir, { recursive: true, force: true });
});

// refused PATH SETUP WHY: the merge refuses, says why, and changes nothing in the folder.
function refused(setup, why, { dryRun = false } = {}) {
  const dir = home();
  const path = join(dir, "settings.json");
  const target = setup(dir, path);
  const snapshot = () => files(dir).map((f) => {
    const p = join(dir, f);
    const st = lstatSync(p);
    return [f, st.mode, st.isFile() ? readFileSync(p).toString("hex") : st.isSymbolicLink() ? "link" : "other"];
  });
  const before = snapshot();
  const targetBefore = target ? readFileSync(target, "utf8") : null;
  assert.throws(() => link(path, MANAGED, { ...quiet, dryRun, lockWaitMs: 200 }), (e) => e instanceof PermissionsError && why.test(e.message), String(why));
  assert.deepEqual(snapshot(), before, `${why}: nothing changed`);
  if (target) assert.equal(readFileSync(target, "utf8"), targetBefore, "the link target is untouched");
  return dir;
}

test("link refuses hostile or odd settings files and changes nothing", () => {
  const other = join(home(), "other.json");
  writeFileSync(other, json2({ secret: "keep" }));
  const cases = [
    [(d, p) => (symlinkSync(other, p), other), /is a symbolic link/],
    [(d, p) => (symlinkSync(join(d, "missing.json"), p), null), /is a symbolic link/],
    [(d, p) => (execFileSync("mkfifo", [p]), null), /not a regular file/],
    [(d, p) => (mkdirSync(p), null), /not a regular file/],
    [(d, p) => (writeFileSync(p, `{"a":"${"x".repeat(MAX_SETTINGS)}"}`), null), /larger than/],
    [(d, p) => (writeFileSync(p, "{ not json"), null), /not valid JSON \(comments are not supported\)/],
    [(d, p) => (writeFileSync(p, '{\n  // a comment\n  "a": 1\n}\n'), null), /not valid JSON/],
    [(d, p) => (writeFileSync(p, ""), null), /not valid JSON/],
    [(d, p) => (writeFileSync(p, "[]\n"), null), /does not hold a JSON object/],
    [(d, p) => (writeFileSync(p, "null"), null), /does not hold a JSON object/],
    [(d, p) => (writeFileSync(p, json2({ permissions: "deny everything" })), null), /permissions is not an object/],
    [(d, p) => (writeFileSync(p, json2({ permissions: ["Bash"] })), null), /permissions is not an object/],
    [(d, p) => (writeFileSync(p, json2({ permissions: { deny: "Bash(npx *)" } })), null), /permissions\.deny is not a list/],
    [(d, p) => (writeFileSync(p, json2({ permissions: { deny: { 0: "Bash(npx *)" } } })), null), /permissions\.deny is not a list/],
    [(d, p) => (writeFileSync(p, json2({ permissions: { deny: null } })), null), /permissions\.deny is not a list/],
    [(d, p) => (writeFileSync(p, '{\n  "a": 1,\n  "a": 2\n}\n'), null), /would not be rewritten exactly/],
    [(d, p) => (writeFileSync(p, '{\n  "name": "Caf\\u00e9"\n}\n'), null), /would not be rewritten exactly/],
    [(d, p) => (writeFileSync(p, '{\n  "n": 1.0\n}\n'), null), /would not be rewritten exactly/],
    [(d, p) => (writeFileSync(p, '{"permissions": {"deny": []}}\n'), null), /would not be rewritten exactly/],
    [(d, p) => (writeFileSync(p, '{\n  "a": 1\n}\n\n'), null), /would not be rewritten exactly/],
    [(d, p) => (writeFileSync(p, `\uFEFF${json2({ a: 1 })}`), null), /not valid JSON|would not be rewritten/],
    [(d, p) => (writeFileSync(p, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])), null), /not valid UTF-8/],
    [(d, p) => (writeFileSync(p, json2({ a: 1 })), chmodSync(p, 0o400), null), /is read-only/],
    [(d) => (chmodSync(d, 0o777), null), /writable by other users/],
  ];
  for (const [setup, why] of cases) {
    rmSync(refused(setup, why), { recursive: true, force: true });
    if (!/writable by other/.test(String(why))) rmSync(refused(setup, why, { dryRun: true }), { recursive: true, force: true });
  }
  rmSync(join(other, ".."), { recursive: true, force: true });
});

test("link refuses a read-only folder, a missing folder and a relative path; a FIFO never blocks the read", () => {
  const ro = home();
  chmodSync(ro, 0o500);
  assert.throws(() => link(join(ro, "settings.json"), MANAGED, quiet), /cannot write in .*EACCES; nothing changed/);
  chmodSync(ro, 0o700);
  writeFileSync(join(ro, "settings.json"), json2({ a: 1 }));
  chmodSync(ro, 0o500);
  assert.throws(() => link(join(ro, "settings.json"), MANAGED, quiet), /cannot write in .*nothing changed/);
  chmodSync(ro, 0o700);
  assert.equal(readFileSync(join(ro, "settings.json"), "utf8"), json2({ a: 1 }));
  assert.deepEqual(files(ro), ["settings.json"]);
  assert.throws(() => link(join(ro, "nope", "settings.json"), MANAGED, quiet), /does not exist; nothing changed/);
  assert.throws(() => link("settings.json", MANAGED, quiet), /must be absolute/);
  assert.throws(() => readSettings(""), /must be absolute/);
  // A FIFO swapped in after the type check would block a plain open; readSettings opens non-blocking and re-checks.
  const fifo = join(ro, "fifo");
  execFileSync("mkfifo", [fifo]);
  const t = Date.now();
  assert.throws(() => readSettings(fifo, { follow: true }), /not a regular file/);
  assert.ok(Date.now() - t < 2000);
  rmSync(ro, { recursive: true, force: true });
});

test("link: dry-run shows the change and writes nothing", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  const lines = [];
  link(path, MANAGED, { dryRun: true, log: (s) => lines.push(s) });
  assert.deepEqual(files(dir), [], "no file created");
  assert.deepEqual(lines, MANAGED.map((m) => `[dry-run] deny    ${m} (would create ${path})`));
  writeFileSync(path, json2({ permissions: { deny: [MANAGED[0]] } }));
  lines.length = 0;
  assert.deepEqual(link(path, MANAGED, { dryRun: true, log: (s) => lines.push(s) }).added, MANAGED.slice(1));
  assert.equal(lines.length, MANAGED.length - 1);
  assert.equal(readFileSync(path, "utf8"), json2({ permissions: { deny: [MANAGED[0]] } }));
  assert.deepEqual(files(dir), ["settings.json"], "no backup, lock or temporary file");
  writeFileSync(path, json2({ permissions: { deny: MANAGED } }));
  lines.length = 0;
  link(path, MANAGED, { dryRun: true, log: (s) => lines.push(s) });
  assert.match(lines[0], /^ok {6}/);
  rmSync(dir, { recursive: true, force: true });
});

test("link: a file changed between reading and the rename is not replaced; a held lock is waited for, then refused", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  writeFileSync(path, json2({ a: 1 }));
  assert.throws(
    () => link(path, MANAGED, { ...quiet, beforeRename: () => writeFileSync(path, json2({ a: 1, savedBy: "Claude Code meanwhile" })) }),
    /changed while studio link ran; nothing changed/,
  );
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { a: 1, savedBy: "Claude Code meanwhile" }, "the other program's save is kept");
  assert.deepEqual(files(dir).filter((f) => !f.includes("studio-backup")), ["settings.json"], "temporary file and lock removed");
  // A file created by someone else while a new one was being written.
  const fresh = join(home(), "settings.json");
  assert.throws(() => link(fresh, MANAGED, { ...quiet, beforeRename: () => writeFileSync(fresh, "{}") }), /changed while/);
  assert.equal(readFileSync(fresh, "utf8"), "{}");
  assert.equal(files(dir).filter((f) => f.includes("studio-backup")).length, 0, "the aborted run's backup is removed");
  // Same inode, size and modification time but other bytes: the sha256 comparison catches it.
  writeFileSync(path, json2({ a: 1 }));
  const fixed = new Date(Date.UTC(2026, 0, 1));
  utimesSync(path, fixed, fixed);
  const st = statSync(path);
  assert.throws(
    () => link(path, MANAGED, { ...quiet, beforeRename: () => { writeFileSync(path, json2({ b: 2 })); utimesSync(path, fixed, fixed); } }),
    /changed while studio link ran/,
  );
  assert.deepEqual([statSync(path).ino, statSync(path).size, statSync(path).mtimeMs], [st.ino, st.size, st.mtimeMs], "the stat tuple alone could not tell");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { b: 2 });
  assert.equal(files(dir).filter((f) => f.includes("studio-backup")).length, 0);
  // Swapped for a symbolic link before the rename: refused, the link is left alone.
  writeFileSync(path, json2({ a: 1 }));
  const elsewhere = join(dir, "elsewhere.json");
  writeFileSync(elsewhere, json2({ a: 1 }));
  assert.throws(() => link(path, MANAGED, { ...quiet, beforeRename: () => { rmSync(path); symlinkSync(elsewhere, path); } }), /changed while/);
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.equal(readFileSync(elsewhere, "utf8"), json2({ a: 1 }));
  rmSync(path);
  rmSync(elsewhere);
  writeFileSync(path, json2({ a: 1 }));
  // A lock that another run replaced while this one held it is not removed by this run.
  assert.equal(link(path, MANAGED, { ...quiet, beforeRename: () => writeFileSync(`${path}.studio-lock`, "1 someone-else\n") }).added.length, MANAGED.length);
  assert.equal(readFileSync(`${path}.studio-lock`, "utf8"), "1 someone-else\n", "unlock removes only its own token");
  rmSync(`${path}.studio-lock`);
  writeFileSync(path, json2({ a: 1 }));
  // A lock held by a live process (this one): waited for, refused, never removed.
  writeFileSync(`${path}.studio-lock`, `${process.pid} token\n`);
  const t = Date.now();
  assert.throws(() => link(path, MANAGED, { ...quiet, lockWaitMs: 150 }), new RegExp(`another studio link \\(process ${process.pid}\\) is changing .*delete .*studio-lock`));
  assert.ok(Date.now() - t >= 150);
  assert.ok(files(dir).includes("settings.json.studio-lock"), "someone else's lock is never removed");
  // A stale lock (process gone, older than 10 minutes): the message names the exact file; still not removed.
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  writeFileSync(`${path}.studio-lock`, `${dead} token\n`);
  const old = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(`${path}.studio-lock`, old, old);
  assert.throws(() => link(path, MANAGED, { ...quiet, lockWaitMs: 50 }), new RegExp(`stale lock .*process ${dead}, gone.*delete ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.studio-lock`));
  assert.ok(files(dir).includes("settings.json.studio-lock"), "a stale lock is not broken automatically");
  // Dead but recent: still reported as held, not stale.
  utimesSync(`${path}.studio-lock`, new Date(), new Date());
  assert.throws(() => link(path, MANAGED, { ...quiet, lockWaitMs: 50 }), /another studio link \(process/);
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(fresh, ".."), { recursive: true, force: true });
});

test("link: concurrent runs add each rule exactly once, leave valid JSON, one backup and no lock", async () => {
  for (const start of [null, json2({ permissions: { allow: ["Read"], deny: ["WebFetch"] }, model: "x" })]) {
    const dir = home();
    const path = join(dir, "settings.json");
    if (start) writeFileSync(path, start);
    const runs = Array.from({ length: 8 }, () => new Promise((done) => {
      const p = spawn(process.execPath, [CLI, "link", path], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      p.stderr.on("data", (c) => (out += c));
      p.on("close", (code) => done({ code, out }));
    }));
    const results = await Promise.all(runs);
    for (const r of results) assert.equal(r.code, 0, r.out);
    assert.equal(results.filter((r) => /^deny {4}/m.test(r.out)).length, 1, "exactly one run added the rules");
    const obj = JSON.parse(readFileSync(path, "utf8"));
    for (const m of MANAGED) assert.equal(obj.permissions.deny.filter((x) => x === m).length, 1, m);
    if (start) assert.deepEqual(obj.permissions.deny.slice(0, 1), ["WebFetch"]);
    assert.equal(files(dir).filter((f) => f.includes("studio-backup")).length, start ? 1 : 0);
    assert.deepEqual(files(dir).filter((f) => !f.includes("studio-backup")), ["settings.json"], "no lock or temporary file left");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseSettings and planMerge: the pure parts", () => {
  assert.deepEqual(parseSettings('{\n\t"a": 1\n}').indent, "\t");
  assert.equal(parseSettings("{}\n").newline, true);
  assert.throws(() => parseSettings('{"a":1}'), /would not be rewritten exactly/);
  const obj = { permissions: { deny: ["x"] } };
  assert.deepEqual(planMerge(obj, ["x", "y"]).add, ["y"]);
  assert.deepEqual(obj.permissions.deny, ["x", "y"]);
  assert.throws(() => planMerge({ permissions: null }, ["y"]), /permissions is not an object/);
});

test("check: PASS with every rule, FAIL naming the missing ones with the fix studio link; reads through a link", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  let r = check(path, MANAGED);
  assert.equal(r.status, "fail");
  assert.match(r.title, /does not exist/);
  assert.equal(r.fix, "bin/studio link");
  writeFileSync(path, json2({ permissions: { deny: MANAGED.slice(2) } }));
  r = check(path, MANAGED);
  assert.equal(r.status, "fail");
  assert.equal(r.title, `2 of ${MANAGED.length} harness deny rules missing from ${path}`);
  assert.ok(r.detail.includes(MANAGED[0]) && r.detail.includes(MANAGED[1]));
  assert.equal(r.fix, "bin/studio link");
  assert.equal(r.manual, false);
  writeFileSync(path, json2({ permissions: { allow: MANAGED } }));
  assert.equal(check(path, MANAGED).status, "fail", "allow rules do not count");
  writeFileSync(path, json2({ permissions: { deny: ["Other", ...MANAGED] } }));
  r = check(path, MANAGED);
  assert.equal(r.status, "pass");
  assert.equal(r.title, `all ${MANAGED.length} harness deny rules are in ${path}`);
  // Hand-formatted files pass the read-only check (only the merge needs an exact round trip).
  writeFileSync(path, JSON.stringify({ permissions: { deny: MANAGED } }));
  assert.equal(check(path, MANAGED).status, "pass");
  writeFileSync(path, "{ nope");
  r = check(path, MANAGED);
  assert.equal(r.status, "fail");
  assert.equal(r.manual, true);
  writeFileSync(path, "[1]");
  assert.equal(check(path, MANAGED).status, "fail");
  // Through a symbolic link (a dotfiles setup): pass when the target has the rules, else a manual fix.
  rmSync(path);
  const target = join(dir, "dotfiles.json");
  writeFileSync(target, json2({ permissions: { deny: MANAGED } }));
  symlinkSync(target, path);
  assert.equal(check(path, MANAGED).status, "pass");
  writeFileSync(target, json2({}));
  r = check(path, MANAGED);
  assert.equal(r.status, "fail");
  assert.equal(r.manual, true);
  assert.match(r.fix, /the link points at/);
  rmSync(path);
  mkdirSync(path);
  assert.match(check(path, MANAGED).title, /not checked: .*not a regular file/);
  rmSync(dir, { recursive: true, force: true });
});

test("command line: usage, link, --dry-run, check and refusals with exit codes", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  const run = (...args) => {
    const out = sink();
    const err = sink();
    return { code: main(args, { out, err }), out: out.text, err: err.text };
  };
  for (const bad of [[], ["link"], ["check"], ["link", path, "--force"], ["link", path, "--dry-run", "x"], ["nope", path]]) {
    const r = run(...bad);
    assert.equal(r.code, 2, bad.join(" "));
    assert.match(r.err, /^usage:/);
  }
  assert.equal(run("link", path, "--dry-run").code, 0);
  assert.deepEqual(files(dir), []);
  let r = run("check", path);
  assert.equal(r.code, 0);
  assert.match(r.out, /^status fail\ntitle .*\nfix bin\/studio link\nmanual false\ndetail /);
  r = run("link", path);
  assert.equal(r.code, 0);
  assert.equal(r.out.split("\n").filter((l) => l.startsWith("deny    ")).length, MANAGED.length);
  assert.match(run("check", path).out, /^status pass\n/);
  writeFileSync(path, "{ broken");
  r = run("link", path);
  assert.equal(r.code, 1);
  assert.match(r.err, /^studio link: .*not valid JSON/);
  const cfgRepo = home();
  r = (() => {
    const err = sink();
    return { code: main(["check", path], { out: sink(), err, repo: cfgRepo }), err: err.text };
  })();
  assert.equal(r.code, 1);
  assert.match(r.err, /config\/claude-permissions\.json is missing/);
  // As a program.
  const p = spawnSync(process.execPath, [CLI, "check", path], { encoding: "utf8" });
  assert.equal(p.status, 0);
  assert.match(p.stdout, /^status fail/);
  rmSync(dir, { recursive: true, force: true });
  rmSync(cfgRepo, { recursive: true, force: true });
});

test("studio link: merges into STUDIO_CLAUDE_HOME/settings.json, honours --dry-run, and HOME unset changes nothing", () => {
  const dir = home();
  const studio = resolve(ROOT, "bin", "studio");
  const path = testPath();
  // STUDIO_BIN_DIR: the command link goes to the fake Homebrew bin, named explicitly (no test markers in this env).
  const env = { PATH: path, HOME: dir, STUDIO_CLAUDE_HOME: join(dir, ".claude"), STUDIO_CONFIG_FILE: join(dir, "none.env"), STUDIO_BIN_DIR: path.split(":")[0] };
  let r = spawnSync(studio, ["link", "--dry-run"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(`[dry-run] deny    ${MANAGED[0]} (would create ${join(dir, ".claude", "settings.json")})`));
  assert.deepEqual(files(dir), [], "dry-run writes nothing");
  r = spawnSync(studio, ["link"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8")), { permissions: { deny: MANAGED } });
  assert.ok(lstatSync(join(env.PATH.split(":")[0], "studio")).isSymbolicLink(), "the studio command went to the fake Homebrew bin");
  // A refused settings file makes studio link fail, after the other links were made.
  writeFileSync(join(dir, ".claude", "settings.json"), "{ // mine\n}\n");
  r = spawnSync(studio, ["link"], { env, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /studio link: .*not valid JSON/);
  assert.equal(readFileSync(join(dir, ".claude", "settings.json"), "utf8"), "{ // mine\n}\n");
  // HOME unset and no STUDIO_CLAUDE_HOME: studio stops before doing anything.
  const bare = home();
  const barePath = testPath();
  r = spawnSync(studio, ["link"], { env: { PATH: barePath, STUDIO_CONFIG_FILE: join(bare, "none.env"), STUDIO_BIN_DIR: barePath.split(":")[0] }, cwd: bare, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /HOME/);
  assert.deepEqual(files(bare), []);
  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

test("backups: newest five studio backups kept; only exact-pattern regular files of this user are pruned; never overwritten", () => {
  const dir = home();
  const path = join(dir, "settings.json");
  const old = ["20260101-000001", "20260101-000002", "20260101-000003", "20260101-000004", "20260101-000005", "20260101-000006"];
  old.forEach((s, i) => writeFileSync(join(dir, `settings.json.studio-backup-${s}`), `old ${i}`));
  writeFileSync(join(dir, "settings.json.studio-backup-keepme.txt"), "not ours");
  writeFileSync(join(dir, "other.json.studio-backup-20250101-000000"), "another file's");
  symlinkSync(join(dir, "other.json.studio-backup-20250101-000000"), join(dir, "settings.json.studio-backup-20250101-000000"));
  writeFileSync(path, json2({ a: 1 }));
  const lines = [];
  const r = link(path, MANAGED, { log: (s) => lines.push(s), now: () => new Date(Date.UTC(2026, 11, 29, 10, 0, 0)) });
  assert.equal(r.backup, join(dir, "settings.json.studio-backup-20261229-100000"));
  const left = files(dir).filter((f) => /^settings\.json\.studio-backup-\d{8}-\d{6}$/.test(f) && !lstatSync(join(dir, f)).isSymbolicLink());
  assert.equal(left.length, BACKUPS_KEPT);
  assert.deepEqual(left, [...old.slice(-4).map((s) => `settings.json.studio-backup-${s}`), "settings.json.studio-backup-20261229-100000"]);
  assert.ok(lines.some((l) => l.startsWith("prune   ")));
  assert.ok(files(dir).includes("settings.json.studio-backup-keepme.txt"), "other names untouched");
  assert.ok(lstatSync(join(dir, "settings.json.studio-backup-20250101-000000")).isSymbolicLink(), "a link named like a backup is untouched");
  assert.equal(readFileSync(join(dir, "other.json.studio-backup-20250101-000000"), "utf8"), "another file's");
  // A backup name already taken (same second) gets a .n suffix; nothing is overwritten.
  writeFileSync(path, json2({ a: 2 }));
  const again = link(path, MANAGED, { ...quiet, now: () => new Date(Date.UTC(2026, 11, 29, 10, 0, 0)) });
  assert.equal(again.backup, join(dir, "settings.json.studio-backup-20261229-100000.1"));
  assert.equal(readFileSync(join(dir, "settings.json.studio-backup-20261229-100000"), "utf8"), json2({ a: 1 }));
  rmSync(dir, { recursive: true, force: true });
});

test("settings path: absolute, no . or .. segments, no control characters", () => {
  assert.equal(settingsPathProblem("/a/b/settings.json"), "");
  for (const bad of ["rel/settings.json", "/a/../settings.json", "/a/./settings.json", "/a\nb/settings.json", "", null]) assert.notEqual(settingsPathProblem(bad), "", String(bad));
  assert.match(check("/a/../settings.json", MANAGED).title, /not checked: .*\.\. segment/);
  assert.throws(() => link("/a/../x/settings.json", MANAGED, quiet), /\.\. segment/);
});

test("studio link and doctor use CLAUDE_CONFIG_DIR like Claude Code; STUDIO_CLAUDE_HOME still wins; a relative one is refused", () => {
  const dir = home();
  const studio = resolve(ROOT, "bin", "studio");
  const cfg = join(dir, "claude-config");
  mkdirSync(cfg, { mode: 0o700 });
  const basePath = testPath();
  const base = { PATH: basePath, HOME: dir, STUDIO_CONFIG_FILE: join(dir, "none.env"), STUDIO_BIN_DIR: basePath.split(":")[0] };
  let r = spawnSync(studio, ["link"], { env: { ...base, CLAUDE_CONFIG_DIR: `${cfg}/` }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(cfg, "settings.json"), "utf8")), { permissions: { deny: MANAGED } });
  assert.ok(!files(join(dir, ".claude")).includes("settings.json"), "~/.claude/settings.json untouched when CLAUDE_CONFIG_DIR is set");
  const test = join(dir, "test-home");
  mkdirSync(test, { mode: 0o700 });
  r = spawnSync(studio, ["link"], { env: { ...base, CLAUDE_CONFIG_DIR: cfg, STUDIO_CLAUDE_HOME: test }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(files(test).includes("settings.json"), "STUDIO_CLAUDE_HOME has the highest priority");
  r = spawnSync(studio, ["link"], { env: { ...base, CLAUDE_CONFIG_DIR: "relative/dir" }, cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /must be absolute/);
  r = spawnSync(studio, ["link"], { env: { ...base, CLAUDE_CONFIG_DIR: `${cfg}/../claude-config` }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\.\. segment/);
  // Doctor checks (and names) the same file.
  const hasJq = spawnSync("sh", ["-c", "command -v jq"]).status === 0;
  if (hasJq) {
    const d = spawnSync(studio, ["doctor", "--json"], { env: { ...base, CLAUDE_CONFIG_DIR: cfg, STUDIO_SKIP_NETWORK_CHECK: "1" }, encoding: "utf8" });
    const c = JSON.parse(d.stdout).checks.find((x) => x.id === "claude-deny-rules");
    assert.equal(c.status, "pass", c.title);
    assert.ok(c.title.includes(join(cfg, "settings.json")) && c.detail.startsWith(`Checked ${join(cfg, "settings.json")}`));
  }
  rmSync(dir, { recursive: true, force: true });
});

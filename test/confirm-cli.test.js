// studio confirm (lib/confirm-cli.js): in-process with an injected terminal, GitHub and notice, and end to end
// through bin/studio (no terminal, agent session, and a real pseudo-terminal). Temporary HOME and state only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { main, USAGE } from "../lib/confirm-cli.js";
import * as C from "../lib/confirmations.js";
import { rules, catalogue, fakeGh, healthyRoutes, ok, err, PRODUCT, HARNESS } from "./repo-fixtures.js";
import { withoutAgentMarkers } from "./tty-env.js";

const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const REPO_ID = 4242;
const OWNER_ID = 77;
const ID = `r${REPO_ID}-secret-scanning`;
const state = () => {
  const d = mkdtempSync(join(tmpdir(), "studio-confirm-cli-"));
  chmodSync(d, 0o700);
  return d;
};
const info = (over = {}) => ok({ id: REPO_ID, owner: { id: OWNER_ID }, default_branch: "main", visibility: "public", private: false, security_and_analysis: null, delete_branch_on_merge: true, ...over });
const routes = (over = {}) => healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info(), ...over });
const term = (line) => {
  const t = { written: [], opened: 0 };
  t.open = () => {
    t.opened++;
    return { write: (s) => t.written.push(s), readLine: () => line, close: () => {} };
  };
  t.text = () => t.written.join("");
  return t;
};

// cli: run main in-process; `line` is what the person types on the (fake) terminal; the code is AAAAAA.
function cli(dir, { line = "AAAAAA", env = {}, gh, now = T0, notify, terminal } = {}) {
  const o = { out: "", err: "", notices: [], calls: [] };
  const t = terminal === undefined ? term(line) : terminal;
  o.term = t;
  o.run = (...argv) =>
    main(argv, {
      env: { STUDIO_STATE_DIR: dir, STUDIO_REPOS: PRODUCT, ...env },
      out: (s) => (o.out += s),
      err: (s) => (o.err += s),
      openTerminal: t ? t.open : () => null,
      pick: () => 0,
      now: () => now,
      notify: notify ?? ((text) => { o.notices.push(text); return 0; }),
      gh: gh ?? fakeGh(routes(), o.calls),
      rules,
      catalogue,
      harness: HARNESS,
    });
  return o;
}

test("usage and input errors: nothing is read from GitHub, nothing is written", async () => {
  const dir = state();
  const cases = [
    [[], /usage: studio confirm repo/], [["bogus"], /usage/], [["repo"], /usage/], [["repo", PRODUCT], /usage/], [["repo", PRODUCT, "secret-scanning", "extra"], /usage/],
    [["repo", "bad name", "secret-scanning"], /not a valid repository name/], [["repo", PRODUCT, "no-such-check"], /unknown check no-such-check/],
    [["repo", PRODUCT, "secret-scanning", "--days", "0"], /--days takes a whole number of days, 1 to 180/], [["repo", PRODUCT, "secret-scanning", "--days", "181"], /--days/],
    [["repo", PRODUCT, "secret-scanning", "--days", "1.5"], /--days/], [["repo", PRODUCT, "secret-scanning", "--days", "-5"], /--days/],
    [["repo", PRODUCT, "secret-scanning", "--days", "9", "--days", "9"], /usage/], [["repo", PRODUCT, "secret-scanning", "--days"], /usage/],
    [["repo", PRODUCT, "secret-scanning", "--force"], /unknown option --force/], [["--list", "x"], /usage/], [["--prune", "x"], /usage/],
    [["--clear"], /usage: studio confirm --clear/], [["--clear", "../etc"], /usage: studio confirm --clear/],
    [["machine", "fonttools"], /machine checks cannot be confirmed: the machine scope is reserved/],
  ];
  for (const [argv, re] of cases) {
    const c = cli(dir);
    assert.equal(await c.run(...argv), 2, argv.join(" "));
    assert.match(c.err, re, argv.join(" "));
    assert.deepEqual(c.calls, [], argv.join(" "));
    assert.equal(c.term.opened, 0);
  }
  assert.match(USAGE, /--list \[--json\]/);
  assert.equal(existsSync(join(dir, "director")), false);
  const rel = cli(dir, { env: { STUDIO_STATE_DIR: "relative" } });
  assert.equal(await rel.run("repo", PRODUCT, "secret-scanning"), 1);
  assert.match(rel.err, /STUDIO_STATE_DIR must be an absolute path/);
  const unmanaged = cli(dir, { env: { STUDIO_REPOS: "example-org/other" } });
  assert.equal(await unmanaged.run("repo", PRODUCT, "secret-scanning"), 2);
  assert.match(unmanaged.err, /not a managed repository/);
});

test("agent and CI sessions are refused before GitHub is read or the terminal is opened", async () => {
  const dir = state();
  for (const marker of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "STUDIO_AGENT", "CI", "GITHUB_ACTIONS"]) {
    for (const argv of [["repo", PRODUCT, "secret-scanning"], ["--clear", ID], ["--prune"]]) {
      const c = cli(dir, { env: { [marker]: "1" } });
      assert.equal(await c.run(...argv), 2, `${marker} ${argv[0]}`);
      assert.match(c.err, new RegExp(`agent or CI session \\(${marker} set\\)`));
      assert.deepEqual(c.calls, []);
      assert.equal(c.term.opened, 0);
    }
  }
  assert.equal(existsSync(join(dir, "director", "confirmations")), false);
});

test("confirm repo: live re-check, the attestation and code on the terminal only, then the record, audit and notice", async () => {
  const dir = state();
  const c = cli(dir);
  assert.equal(await c.run("repo", PRODUCT, "secret-scanning"), 0, c.err);
  assert.ok(c.calls.includes(`repos/${PRODUCT}`) && c.calls.includes("rate_limit"), "a live check of the repository");
  const shown = c.term.text();
  assert.match(shown, /^Confirm for example-org\/example-repo: Secret scanning \(secret-scanning\)\nWhat: GitHub secret scanning is enabled\./);
  assert.match(shown, /\nWhy: It finds committed credentials/);
  assert.match(shown, /\nNow: Secret scanning is not visible to this account/);
  assert.match(shown, /\nCheck it here: https:\/\/github.com\/example-org\/example-repo\/settings\/security_analysis\n/);
  assert.match(shown, /\nI checked on GitHub on 2026-12-01 that secret scanning is enabled holds for example-org\/example-repo, and I will re-check by 2027-03-01\.\nType AAAAAA to confirm/);
  assert.doesNotMatch(c.out + c.err, /AAAAAA|I checked on GitHub/, "the code and the prompt never reach stdout or stderr");
  assert.equal(c.out, `confirmed ${ID}: ${PRODUCT} secret-scanning until 2027-03-01. studio repo check now shows it as confirmed by you.\n`);
  assert.equal(c.err, "");
  assert.deepEqual(c.notices, [`${PRODUCT}: Secret scanning confirmed by the Director until 2027-03-01`]);
  const [r] = C.loadValid(dir, T0);
  assert.equal(r.id, ID);
  assert.equal(r.repoId, REPO_ID);
  assert.equal(r.reason, "admin-only");
  assert.equal(r.confirmedAt, new Date(T0).toISOString());
  assert.equal(r.expiresAt, new Date(T0 + 90 * DAY).toISOString());
  const audit = readFileSync(C.confirmationPaths(dir).audit, "utf8").trim().split("\n");
  assert.equal(audit.length, 1);
  assert.equal(JSON.parse(audit[0]).action, "confirm");
  // Confirming again (here for longer) says what it replaces.
  const again = cli(dir, { now: T0 + DAY });
  assert.equal(await again.run("repo", PRODUCT, "secret-scanning", "--days", "180"), 0, again.err);
  assert.match(again.term.text(), /This replaces the confirmation that runs until 2027-03-01\./);
  assert.equal(C.loadValid(dir, T0 + DAY)[0].expiresAt, new Date(T0 + DAY + 180 * DAY).toISOString());
  const one = cli(state());
  assert.equal(await one.run("repo", PRODUCT, "dependabot-alerts", "--days", "1"), 3, "dependabot alerts are readable in this fixture");
  assert.match(one.err, /is pass for example-org\/example-repo now, not "needs you"; there is nothing to confirm/);
});

test("confirm repo: a wrong code or no terminal writes nothing", async () => {
  const dir = state();
  const wrong = cli(dir, { line: "AAAAAB" });
  assert.equal(await wrong.run("repo", PRODUCT, "secret-scanning"), 2);
  assert.match(wrong.err, /Confirming not confirmed: the code typed did not match. Nothing was changed/);
  const none = cli(dir, { terminal: null });
  assert.equal(await none.run("repo", PRODUCT, "secret-scanning"), 2);
  assert.match(none.err, /no terminal to confirm on/);
  assert.deepEqual(wrong.notices.concat(none.notices), []);
  assert.equal(existsSync(join(dir, "director", "confirmations")), false);
});

test("confirm repo: only a check that needs you now, for a reason GitHub hides, can be confirmed", async () => {
  const dir = state();
  const refuse = async (argv, gh, re) => {
    const c = cli(dir, { gh });
    assert.equal(await c.run("repo", PRODUCT, ...argv), 3, argv.join(" "));
    assert.match(c.err, re);
    assert.equal(c.term.opened, 0, "nothing to confirm: the terminal is never opened");
  };
  const sa = { secret_scanning: { status: "enabled" } };
  await refuse(["secret-scanning"], fakeGh(routes({ [`repos/${PRODUCT}`]: info({ security_and_analysis: sa }) })), /secret-scanning is pass for .* now, not "needs you"/);
  await refuse(["ruleset-bypass"], fakeGh(routes({ [`repos/${PRODUCT}/rulesets/1`]: err("timeout") })), /needs you because it could not be read \(read-failed\)\. Only settings GitHub shows to admins only can be confirmed/);
  await refuse(["dependency-graph"], fakeGh(routes({ [`repos/${PRODUCT}/dependency-graph/sbom`]: err("forbidden", 403) })), /\(read-forbidden\)/);
  await refuse(["auto-delete-branches"], fakeGh(routes({ [`repos/${PRODUCT}`]: info({ delete_branch_on_merge: undefined }) })), /\(not-reported\)/);
  await refuse(["secret-scanning"], fakeGh(routes({ [`repos/${PRODUCT}`]: info({ id: undefined }) })), /did not report the id, owner id and default branch/);
  await refuse(["secret-scanning"], fakeGh({ [`repos/${PRODUCT}`]: err("notfound", 404) }), /did not report the id, owner id and default branch .*cannot read/);
  await refuse(["secret-scanning"], fakeGh(routes({ [`repos/${PRODUCT}`]: info({ default_branch: "" }) })), /did not report the id, owner id and default branch/);
  await refuse(["coverage"], fakeGh(routes({ [`repos/${PRODUCT}`]: info({ default_branch: 5 }) })), /did not report the id, owner id and default branch/);
  await refuse(["ruleset-bypass"], fakeGh(routes({ [`repos/${PRODUCT}/rules/branches/main`]: err("timeout") })), /did not produce ruleset-bypass/);
  // An admin-only reason is confirmable even when the record would be its first one for the repository.
  const ok1 = cli(dir, { gh: fakeGh(routes({ [`repos/${PRODUCT}/actions/permissions/workflow`]: err("forbidden", 403) })) });
  assert.equal(await ok1.run("repo", PRODUCT, "workflows-token-permissions", "--days", "30"), 0, ok1.err);
  assert.match(ok1.term.text(), /that the default workflow token is read-only and GitHub Actions cannot create or approve pull requests holds for/);
});

test("the notice never fails the command", async () => {
  for (const [notify, quiet] of [[() => 3, false], [() => 6, false], [() => { throw new Error("down"); }, false], [() => 4, true], [() => 5, true]]) {
    const c = cli(state(), { notify });
    assert.equal(await c.run("repo", PRODUCT, "secret-scanning"), 0);
    assert.equal(c.err === "", quiet);
  }
  const q = cli(state(), { notify: () => 6 });
  await q.run("repo", PRODUCT, "secret-scanning");
  assert.match(q.err, /note: the notice to the Director was not sent now \(studio notify exit 6\); it is queued/);
  const t = cli(state(), { notify: () => { throw new Error("x"); } });
  await t.run("repo", PRODUCT, "secret-scanning");
  assert.match(t.err, /exit 1/);
});

test("--list: valid, expired and invalid records, text and JSON; a bad folder is said plainly", async () => {
  const dir = state();
  const c0 = cli(dir);
  assert.equal(await c0.run("--list"), 0);
  assert.equal(c0.out, "no Director confirmations\n");
  await cli(dir).run("repo", PRODUCT, "secret-scanning", "--days", "10");
  await cli(dir).run("repo", PRODUCT, "push-protection");
  const cp = C.confirmationPaths(dir);
  writeFileSync(join(cp.dir, "r1-coverage.json"), "{}", { mode: 0o600 });
  const later = cli(dir, { now: T0 + 11 * DAY });
  assert.equal(await later.run("--list"), 0);
  assert.equal(later.out, [
    "r1-coverage\tinvalid\tunknown version undefined",
    `r4242-push-protection\tvalid\t${PRODUCT}\tpush-protection\tuntil 2027-03-01`,
    `${ID}\texpired\t${PRODUCT}\tsecret-scanning\texpired 2026-12-11`,
    "",
  ].join("\n"));
  const j = cli(dir, { now: T0 + 11 * DAY });
  assert.equal(await j.run("--list", "--json"), 0);
  const parsed = JSON.parse(j.out);
  assert.equal(parsed.problem, null);
  assert.deepEqual(parsed.confirmations.map((x) => x.state), ["invalid", "valid", "expired"]);
  assert.deepEqual(Object.keys(parsed.confirmations[1]), ["id", "state", "repo", "repoId", "checkId", "reason", "defaultBranch", "confirmedAt", "expiresAt"]);
  assert.equal(parsed.confirmations[0].file, "r1-coverage.json");
  chmodSync(cp.dir, 0o777);
  const bad = cli(dir);
  await bad.run("--list");
  assert.match(bad.out, /^invalid\t.*can be used by other users \(mode 777\): no confirmation counts until this is fixed\n$/);
  const badJ = cli(dir);
  await badJ.run("--list", "--json");
  assert.match(JSON.parse(badJ.out).problem, /mode 777/);
});

test("--clear: needs the code; removes the record, audits and tells the Director", async () => {
  const dir = state();
  await cli(dir).run("repo", PRODUCT, "secret-scanning");
  const missing = cli(dir);
  assert.equal(await missing.run("--clear", "r1-secret-scanning"), 4);
  assert.match(missing.err, /no confirmation r1-secret-scanning/);
  const wrong = cli(dir, { line: "nope" });
  assert.equal(await wrong.run("--clear", ID), 2);
  assert.match(wrong.term.text(), new RegExp(`Clear the Director confirmation ${ID} \\(${PRODUCT} secret-scanning, valid 2027-03-01\\)\\? The check will need you again\\.`));
  assert.equal(C.loadValid(dir, T0).length, 1);
  const right = cli(dir);
  assert.equal(await right.run("--clear", ID), 0);
  assert.equal(right.out, `cleared ${ID}\n`);
  assert.deepEqual(right.notices, [`${PRODUCT}: the Director confirmation of secret-scanning was cleared`]);
  assert.equal(C.loadValid(dir, T0).length, 0);
  // An invalid file can be cleared too.
  const cp = C.confirmationPaths(dir);
  writeFileSync(join(cp.dir, "r7-coverage.json"), "{", { mode: 0o600 });
  const inv = cli(dir);
  assert.equal(await inv.run("--clear", "r7-coverage"), 0);
  assert.match(inv.term.text(), /invalid: not valid JSON/);
  assert.deepEqual(inv.notices, ["a repository: the Director confirmation of coverage was cleared"]);
  // Gone between the question and the removal: said, not crashed.
  writeFileSync(join(cp.dir, "r8-coverage.json"), "{", { mode: 0o600 });
  const raced = cli(dir, { terminal: { open: () => ({ write: () => {}, readLine: () => { readdirSync(cp.dir).forEach((n) => n === "r8-coverage.json" && spawnSync("rm", [join(cp.dir, n)])); return "AAAAAA"; }, close: () => {} }) } });
  assert.equal(await raced.run("--clear", "r8-coverage"), 4);
  const actions = readFileSync(cp.audit, "utf8").trim().split("\n").map((l) => JSON.parse(l).action);
  assert.deepEqual(actions, ["confirm", "clear", "clear"]);
});

test("--clear and --prune drop the removed confirmations from the cached summary at once", async () => {
  const dir = state();
  const cacheFile = join(dir, "cache.json");
  const cached = (counts, confirmations, status = "pass") => ({ at: new Date(T0).toISOString(), repos: [{ repo: PRODUCT, kind: "product", status, counts: { pass: 20, warn: 0, fail: 0, manual: 2, info: 1, ...counts }, repoId: REPO_ID, confirmations }] });
  await cli(dir).run("repo", PRODUCT, "secret-scanning", "--days", "5");
  await cli(dir).run("repo", PRODUCT, "push-protection");
  writeFileSync(cacheFile, JSON.stringify(cached({ confirmed: 2 }, [{ checkId: "secret-scanning", expiresAt: new Date(T0 + 5 * DAY).toISOString() }, { checkId: "push-protection", expiresAt: new Date(T0 + 90 * DAY).toISOString() }])));
  const env = { STUDIO_REPO_CACHE: cacheFile };
  assert.equal(await cli(dir, { env }).run("--clear", "r4242-push-protection"), 0);
  let c = JSON.parse(readFileSync(cacheFile, "utf8")).repos[0];
  assert.equal(c.status, "manual", "the cleared check needs you again at once");
  assert.equal(c.counts.confirmed, 1);
  assert.deepEqual(c.confirmations.map((x) => x.checkId), ["secret-scanning"]);
  assert.equal(await cli(dir, { env, now: T0 + 6 * DAY }).run("--prune"), 0);
  c = JSON.parse(readFileSync(cacheFile, "utf8")).repos[0];
  assert.equal(c.counts.confirmed, 0);
  assert.equal(c.confirmations, undefined);
  // Another repository id, a missing or broken cache: nothing changes, nothing fails.
  writeFileSync(cacheFile, JSON.stringify({ ...cached({ confirmed: 1 }, [{ checkId: "secret-scanning", expiresAt: new Date(T0 + 5 * DAY).toISOString() }]), repos: [{ ...cached({ confirmed: 1 }, [{ checkId: "secret-scanning", expiresAt: new Date(T0 + 5 * DAY).toISOString() }]).repos[0], repoId: 1 }] }));
  const before = readFileSync(cacheFile, "utf8");
  await cli(dir).run("repo", PRODUCT, "secret-scanning");
  assert.equal(await cli(dir, { env }).run("--clear", ID), 0);
  assert.equal(readFileSync(cacheFile, "utf8"), before);
  // A summary written by an older version (no repoId) is matched by the record's repository name.
  writeFileSync(cacheFile, JSON.stringify({ at: new Date(T0).toISOString(), repos: [{ repo: PRODUCT, kind: "product", status: "pass", counts: { pass: 20, manual: 2, confirmed: 2 }, confirmations: [{ checkId: "secret-scanning", expiresAt: new Date(T0 + 5 * DAY).toISOString() }, { checkId: "push-protection", expiresAt: new Date(T0 + 5 * DAY).toISOString() }] }] }));
  await cli(dir).run("repo", PRODUCT, "secret-scanning");
  assert.equal(await cli(dir, { env }).run("--clear", ID), 0);
  const legacy = JSON.parse(readFileSync(cacheFile, "utf8")).repos[0];
  assert.equal(legacy.status, "manual");
  assert.equal(legacy.counts.confirmed, 0);
  for (const f of [join(dir, "none.json"), join(dir, "nodir", "c.json")]) {
    await cli(dir).run("repo", PRODUCT, "secret-scanning");
    assert.equal(await cli(dir, { env: { STUDIO_REPO_CACHE: f } }).run("--clear", ID), 0);
  }
});

test("--prune: removes what no longer counts, without a code; tells the Director only when something went", async () => {
  const dir = state();
  const none = cli(dir);
  assert.equal(await none.run("--prune"), 0);
  assert.equal(none.out, "0 expired or invalid confirmation files removed\n");
  assert.deepEqual(none.notices, []);
  await cli(dir).run("repo", PRODUCT, "secret-scanning", "--days", "5");
  await cli(dir).run("repo", PRODUCT, "push-protection");
  writeFileSync(join(C.confirmationPaths(dir).dir, "junk"), "x", { mode: 0o600 });
  const p = cli(dir, { now: T0 + 6 * DAY });
  assert.equal(await p.run("--prune"), 0);
  assert.equal(p.term.opened, 0);
  assert.match(p.out, /removed junk \(invalid: unexpected file name\)\nremoved r4242-secret-scanning.json \(expired\)\n2 expired or invalid confirmation files removed\n/);
  assert.deepEqual(p.notices, ["2 expired or invalid Director confirmations removed"]);
  assert.equal(C.loadValid(dir, T0 + 6 * DAY).length, 1);
  chmodSync(C.confirmationPaths(dir).dir, 0o755);
  const bad = cli(dir);
  assert.equal(await bad.run("--prune"), 1);
  assert.match(bad.err, /can be used by other users/);
});

test("an unexpected failure is reported without a stack", async () => {
  const dir = state();
  const c = cli(dir, { gh: async () => { throw Object.assign(new Error("x"), { code: "EBOOM" }); } });
  // checkAll turns a throwing gh into results, so force a failure in the state folder instead.
  writeFileSync(join(dir, "director"), "not a folder");
  const r = await c.run("repo", PRODUCT, "secret-scanning");
  assert.ok([1, 3].includes(r), String(r));
  assert.doesNotMatch(c.err, /at .*\.js:\d+/);
  const w = cli(dir);
  assert.equal(await w.run("repo", PRODUCT, "secret-scanning"), 1);
  assert.match(w.err, /^error: (EEXIST|ENOTDIR)|is not a directory/);
});

// ---------- end to end through bin/studio ----------

const studio = resolve("bin/studio");
const which = (cmd) => {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
const python = which("python3");

// A sandbox: temporary HOME (so the default state dir is inside it), its own settings, a fake gh that answers
// like GitHub does for a non-admin account (repository readable, admin-only settings hidden).
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "studio-confirm-e2e-"));
  chmodSync(dir, 0o700);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "sleep", "jq", "id", "ps"]) {
    const p = which(t);
    if (p) symlinkSync(p, join(bin, t));
  }
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
[ "$1" = api ] && [ "$2" = --method ] && [ "$3" = GET ] || exit 9
case "$4" in
  rate_limit) echo '{"resources":{"core":{"remaining":4000}}}' ;;
  repos/${PRODUCT}) echo '{"id":${REPO_ID},"owner":{"id":${OWNER_ID}},"default_branch":"main","visibility":"public","private":false,"delete_branch_on_merge":true}' ;;
  *) echo '{"message":"Not Found","status":"404"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  const cfg = join(dir, "machine.local.env");
  writeFileSync(cfg, `STUDIO_REPOS=${PRODUCT}\nSTUDIO_CHANNEL=none\n`);
  const env = { PATH: bin, HOME: dir, USER: "tester", STUDIO_CONFIG_FILE: cfg, STUDIO_CLAUDE_HOME: join(dir, "claude"), STUDIO_OS: "macos", STUDIO_HARNESS_REPO: HARNESS, STUDIO_TEST_MODE: "1" };
  const stateDir = join(dir, ".local", "state", "studio");
  return { dir, env, stateDir };
}

// detached: a new session without a controlling terminal, the way an agent's or a pipeline's shell runs.
function runDetached(args, env, input = "") {
  return new Promise((done) => {
    const child = spawn(studio, args, { env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let errText = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (errText += d));
    child.stdin.end(input);
    child.on("close", (code) => done({ code, out, err: errText }));
  });
}

test("bin/studio confirm, production path: refused without a controlling terminal (stdin is never read) and in an agent session", async () => {
  const sb = sandbox();
  const r = await runDetached(["confirm", "repo", PRODUCT, "secret-scanning"], sb.env, "AAAAAA\n");
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /Confirming refused: there is no terminal to confirm on/);
  assert.doesNotMatch(r.out + r.err, /Type [A-Z2-9]{6}/);
  assert.equal(existsSync(join(sb.stateDir, "director", "confirmations")), false);
  const agent = await runDetached(["confirm", "repo", PRODUCT, "secret-scanning"], { ...sb.env, CLAUDECODE: "1" });
  assert.equal(agent.code, 2);
  assert.match(agent.err, /agent or CI session \(CLAUDECODE set\)/);
  const dry = await runDetached(["--dry-run", "confirm", "--list"], sb.env);
  assert.equal(dry.code, 2);
  assert.match(dry.err, /no --dry-run/);
  const list = await runDetached(["confirm", "--list"], sb.env);
  assert.equal(list.code, 0, list.err);
  assert.equal(list.out, "no Director confirmations\n");
});

test("bin/studio answer and confirm start node without the caller's NODE_OPTIONS", async () => {
  const sb = sandbox();
  const marks = join(sb.dir, "marks.log");
  const probe = join(sb.dir, "probe.cjs");
  writeFileSync(probe, `require("fs").appendFileSync(${JSON.stringify(marks)}, "loaded\\n");`);
  const env = { ...sb.env, NODE_OPTIONS: `--require ${probe}` };
  const a = await runDetached(["answer", "get", "Q-1"], env);
  assert.equal(a.code, 4, a.err);
  const c = await runDetached(["confirm", "--list"], env);
  assert.equal(c.code, 0, c.err);
  // questions (it carries `questions withdraw`, the Director's terminal confirmation) is clean too.
  const q = await runDetached(["questions"], env);
  assert.equal(q.code, 0, q.err);
  assert.equal(existsSync(marks), false, "the probe never loaded");
  const k = await runDetached(["ask", "--project", "p", "--action", "question", "Probe?"], env);
  assert.equal(k.code, 0, k.err);
  assert.ok(existsSync(marks), "the probe works where NODE_OPTIONS is kept");
});

test("bin/studio confirm on a real pseudo-terminal: the code shown on the terminal confirms; repo check and doctor show it", { skip: !python }, async () => {
  const sb = sandbox();
  const driver = `
import os, pty, re, sys, time, select
pid, fd = pty.fork()
if pid == 0:
    os.execve(sys.argv[1], sys.argv[1:], dict(os.environ))
out = b""
deadline = time.time() + 30
sent = False
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
        m = re.search(rb"Type ([A-Z0-9]{6}) to confirm", out)
        if not sent and m and b"cancels): " in out:
            time.sleep(0.2)
            os.write(fd, m.group(1).lower() + b"\\r")
            sent = True
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode("utf8", "replace"))
sys.exit(os.waitstatus_to_exitcode(status))
`;
  const env = withoutAgentMarkers(sb.env);
  const r = spawnSync(python, ["-c", driver, studio, "confirm", "repo", PRODUCT, "secret-scanning", "--days", "7"], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /I checked on GitHub on \d{4}-\d{2}-\d{2} that secret scanning is enabled holds for example-org\/example-repo, and I will re-check by \d{4}-\d{2}-\d{2}\./);
  assert.match(r.stdout, /confirmed r4242-secret-scanning: example-org\/example-repo secret-scanning until/);
  const files = readdirSync(join(sb.stateDir, "director", "confirmations"));
  assert.deepEqual(files, ["r4242-secret-scanning.json"]);
  const run = (...args) => spawnSync(studio, args, { env, encoding: "utf8" });
  const check = JSON.parse(run("repo", "check", "--json").stdout);
  const item = check.repos[0].checks.find((c) => c.id === "secret-scanning");
  assert.equal(item.status, "manual");
  assert.ok(item.confirmation.expiresAt);
  assert.equal(check.repos[0].counts.confirmed, 1);
  const text = run("repo", "check", PRODUCT).stdout;
  assert.match(text, /CONFIRMED Secret scanning: .*\n {12}confirmed by you until \d{4}-\d{2}-\d{2}; confirmation expires in 7 days/);
  if (which("jq")) {
    const d = JSON.parse(run("doctor", "--json").stdout).checks.find((c) => c.id === "repo-example-org-example-repo");
    assert.match(d.title, /1 confirmed by you \(confirmation expires in 7 days\)/);
  }
  assert.match(run("confirm", "--list").stdout, /r4242-secret-scanning\tvalid\texample-org\/example-repo\tsecret-scanning\tuntil/);
});

// ---- confirm repo <owner/name> --all: a walk-through, one fresh code per check ----

// walkTerm SCRIPT: a fake terminal that reads the code of the prompt just shown. SCRIPT[i] is what is typed at
// the i-th prompt: "code" (the right code), "wrong", "s", "q", or any other text.
function walkTerm(script) {
  const t = { written: [], opened: 0, codes: [], prompts: 0 };
  t.open = () => {
    t.opened++;
    return {
      write: (s) => t.written.push(s),
      readLine: () => {
        const code = /Type ([A-Z0-9]{6}) to confirm/.exec(t.written[t.written.length - 1])[1];
        t.codes.push(code);
        const a = script[t.prompts++];
        return a === "code" ? code : a === "wrong" ? "ZZZZZZ" : a;
      },
      close: () => {},
    };
  };
  t.text = () => t.written.join("");
  return t;
}
let counter = 0;
const rolling = () => counter++ % 31; // a different code at every prompt
const THREE = { [`repos/${PRODUCT}/actions/permissions/workflow`]: err("forbidden", 403), [`repos/${PRODUCT}/dependency-graph/sbom`]: err("forbidden", 403) };
const walkCli = (dir, script, over = {}) => {
  const t = walkTerm(script);
  const c = cli(dir, { terminal: t, gh: fakeGh(routes(THREE)), ...over });
  return c;
};
const auditActions = (dir) => readFileSync(C.confirmationPaths(dir).audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const ORDER = ["workflows-token-permissions", "secret-scanning", "push-protection"]; // catalogue order of what THREE leaves confirmable
const walkMain = (dir, t, gh, extra = {}) => {
  const o = { out: "", err: "" };
  o.run = async (...argv) => main(argv, {
    env: { STUDIO_STATE_DIR: dir, STUDIO_REPOS: PRODUCT }, out: (s) => (o.out += s), err: (s) => (o.err += s), openTerminal: t.open, pick: rolling,
    now: () => T0, notify: () => 0, gh, rules, catalogue, harness: HARNESS, ...extra,
  });
  return o;
};

test("--all: every confirmable check in catalogue order, each with its own code; non-confirmable ones listed, never offered", async () => {
  const dir = state();
  const t = walkTerm(["code", "code", "code"]);
  const o = walkMain(dir, t, fakeGh(routes(THREE)));
  assert.equal(await o.run("repo", PRODUCT, "--all"), 0, o.err);
  assert.equal(t.codes.length, 3);
  assert.equal(new Set(t.codes).size, 3, "a different code for each check");
  assert.deepEqual(C.loadValid(dir, T0).map((r) => r.checkId).sort(), [...ORDER].sort());
  const shown = t.text();
  const pos = ORDER.map((id) => shown.indexOf(`(${id})`));
  assert.ok(pos[0] >= 0 && pos[0] < pos[1] && pos[1] < pos[2], "catalogue order");
  assert.match(o.out, /cannot be confirmed: dependency-graph needs you because .*\(read-forbidden\), fix the cause\n/);
  assert.doesNotMatch(shown, /\(dependency-graph\)/, "never offered");
  assert.match(o.out, new RegExp(`${PRODUCT}: confirmed 3, skipped 0, not confirmable 1, already confirmed 0\\n$`));
  for (const code of t.codes) assert.ok(!(o.out + o.err).includes(code), "codes never reach stdout or stderr");
  assert.match(shown, /Type [A-Z0-9]{6} to confirm, s to skip this check, q to stop/);
  assert.deepEqual(auditActions(dir).map((a) => [a.action, a.checkId]), ORDER.map((id) => ["confirm", id]), "audit lines in the order shown");
});

test("--all: each check needs its own code (a code from another prompt does not confirm)", async () => {
  const dir = state();
  const t = walkTerm([]);
  // reply with the code of the previous prompt: wrong at every prompt after the first
  let prev = null;
  t.open = () => ({
    write: (s) => t.written.push(s),
    readLine: () => {
      const code = /Type ([A-Z0-9]{6}) to confirm/.exec(t.written[t.written.length - 1])[1];
      const typed = prev ?? code;
      prev = code;
      return typed;
    },
    close: () => {},
  });
  const o = walkMain(dir, t, fakeGh(routes(THREE)));
  assert.equal(await o.run("repo", PRODUCT, "--all"), 0);
  assert.deepEqual(C.loadValid(dir, T0).map((r) => r.checkId), [ORDER[0]], "only the first, whose own code was typed");
  assert.match(o.out, /confirmed 1, skipped 2, not confirmable 1, already confirmed 0/);
});

test("--all: s skips one check and continues; a wrong code skips that check and continues", async () => {
  const dir = state();
  const c = walkCli(dir, ["s", "wrong", "code"]);
  assert.equal(await c.run("repo", PRODUCT, "--all"), 0, c.err);
  assert.equal(c.term.opened, 3);
  assert.deepEqual(C.loadValid(dir, T0).map((r) => r.checkId), [ORDER[2]]);
  assert.match(c.term.text(), /Skipped\./);
  assert.match(c.term.text(), /Not confirmed\./);
  assert.match(c.out, /confirmed 1, skipped 2, not confirmable 1, already confirmed 0\n$/);
  assert.equal(auditActions(dir).length, 1);
});

test("--all: q stops; earlier ones stay confirmed and later ones are untouched", async () => {
  const dir = state();
  const c = walkCli(dir, ["code", "q", "code"]);
  assert.equal(await c.run("repo", PRODUCT, "--all"), 0, c.err);
  assert.equal(c.term.opened, 2, "no third prompt");
  assert.deepEqual(C.loadValid(dir, T0).map((r) => r.checkId), [ORDER[0]]);
  assert.match(c.term.text(), /Stopped\./);
  assert.match(c.out, /confirmed 1, skipped 2 \(stopped early\), not confirmable 1, already confirmed 0\n$/);
  assert.deepEqual(auditActions(dir).map((a) => a.checkId), [ORDER[0]]);
});

test("--all: already confirmed is skipped unless it expires within 14 days; --days applies", async () => {
  const dir = state();
  await cli(dir).run("repo", PRODUCT, "secret-scanning", "--days", "30");
  await cli(dir).run("repo", PRODUCT, "push-protection", "--days", "10");
  const c = walkCli(dir, ["s", "s"]);
  assert.equal(await c.run("repo", PRODUCT, "--all", "--days", "20"), 0, c.err);
  const shown = c.term.text();
  assert.doesNotMatch(shown, /\(secret-scanning\)/, "30 days left: not offered");
  assert.match(c.out, /already confirmed: secret-scanning until 2026-12-31\n/);
  assert.match(shown, /\(push-protection\)[\s\S]*This replaces the confirmation that runs until 2026-12-11\./);
  assert.match(shown, /\(workflows-token-permissions\)/);
  assert.match(c.out, /confirmed 0, skipped 2, not confirmable 1, already confirmed 1\n$/);
});

test("--all: refusals match the single form, and --all with a check id is refused", async () => {
  const dir = state();
  for (const marker of ["CLAUDECODE", "CODEX_SANDBOX", "CI"]) {
    const c = walkCli(dir, [], { env: { [marker]: "1" } });
    assert.equal(await c.run("repo", PRODUCT, "--all"), 2);
    assert.match(c.err, new RegExp(`agent or CI session \\(${marker} set\\)`));
    assert.deepEqual(c.calls, []);
    assert.equal(c.term.opened, 0);
  }
  const none = cli(dir, { terminal: null, gh: fakeGh(routes(THREE)) });
  assert.equal(await none.run("repo", PRODUCT, "--all"), 2);
  assert.match(none.err, /no terminal to confirm on/);
  const both = cli(dir);
  assert.equal(await both.run("repo", PRODUCT, "secret-scanning", "--all"), 2);
  assert.match(both.err, /cannot be combined with a check id/);
  assert.equal(await both.run("repo", PRODUCT, "--all", "--all"), 2);
  assert.equal(await both.run("repo", "--all"), 2);
  assert.equal(await both.run("repo", PRODUCT, "--all", "--days", "0"), 2);
  assert.deepEqual(both.calls, []);
  const bad = cli(dir, { gh: fakeGh(routes({ [`repos/${PRODUCT}`]: info({ id: undefined }) })) });
  assert.equal(await bad.run("repo", PRODUCT, "--all"), 3, "the live check failed: the existing code");
  assert.equal(existsSync(join(dir, "director", "confirmations")), false);
});

test("--all walks in catalogue order, not in the order of the live checks", async () => {
  const dir = state();
  const reversed = Object.fromEntries(Object.entries(catalogue).reverse());
  const t = walkTerm(["s", "s", "s"]);
  const o = walkMain(dir, t, fakeGh(routes(THREE)), { catalogue: reversed });
  assert.equal(await o.run("repo", PRODUCT, "--all"), 0, o.err);
  const shown = t.text();
  const pos = ORDER.map((id) => shown.indexOf(`(${id})`));
  assert.ok(pos.every((i) => i >= 0));
  assert.ok(pos[2] < pos[1] && pos[1] < pos[0], "the reversed catalogue gives the reversed walk");
});

test("single form: typed s or q is a mismatch (exit 2, no record), never a skip", async () => {
  for (const line of ["s", "q", "S"]) {
    const dir = state();
    const c = cli(dir, { line });
    assert.equal(await c.run("repo", PRODUCT, "secret-scanning"), 2, line);
    assert.match(c.err, /code typed did not match/);
    assert.deepEqual(C.loadValid(dir, T0), []);
    assert.doesNotMatch(c.term.text(), /to skip this check/);
  }
});

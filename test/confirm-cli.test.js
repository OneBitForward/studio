// studio confirm (lib/confirm-cli.js): in-process with an injected GitHub, clock and notice, and end to end
// through bin/studio (no terminal, agent session). No confirmation code. Temporary HOME and state only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { attestation, confirmRepoCheck, confirmRepoChecks, main, USAGE } from "../lib/confirm-cli.js";
import * as C from "../lib/confirmations.js";
import { writeAtomic } from "../lib/director.js";
import { rules, catalogue, fakeGh, healthyRoutes, ok, err, PRODUCT, HARNESS } from "./repo-fixtures.js";
import { withoutAgentMarkers } from "./agent-env.js";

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
// cli: run main in-process with a fixed clock (or NOW as a function) and no agent markers in its env.
function cli(dir, { env = {}, gh, now = T0, notify } = {}) {
  const o = { out: "", err: "", notices: [], calls: [] };
  o.run = (...argv) =>
    main(argv, {
      env: withoutAgentMarkers({ STUDIO_STATE_DIR: dir, STUDIO_REPOS: PRODUCT, ...env }),
      out: (s) => (o.out += s),
      err: (s) => (o.err += s),
      now: typeof now === "function" ? now : () => now,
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

test("agent and CI sessions are refused before GitHub is read or anything is written", async () => {
  const dir = state();
  for (const marker of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "AI_AGENT", "STUDIO_AGENT", "CI", "GITHUB_ACTIONS"]) {
    for (const argv of [["repo", PRODUCT, "secret-scanning"], ["--clear", ID], ["--prune"]]) {
      const c = cli(dir);
      const run = () => main(argv, { env: { STUDIO_STATE_DIR: dir, STUDIO_REPOS: PRODUCT, [marker]: "1" }, out: (s) => (c.out += s), err: (s) => (c.err += s), now: () => T0, notify: () => 0, gh: fakeGh(routes(), c.calls), rules, catalogue, harness: HARNESS });
      assert.equal(await run(), 2, `${marker} ${argv[0]}`);
      assert.match(c.err, new RegExp(`agent or CI session \\(${marker} set\\)`));
      assert.deepEqual(c.calls, []);
    }
  }
  assert.equal(existsSync(join(dir, "director", "confirmations")), false);
});

test("confirm repo: live re-check, the attestation shown, then the record, audit and notice; no code", async () => {
  const dir = state();
  const c = cli(dir);
  assert.equal(await c.run("repo", PRODUCT, "secret-scanning"), 0, c.err);
  assert.ok(c.calls.includes(`repos/${PRODUCT}`) && c.calls.includes("rate_limit"), "a live check of the repository");
  const shown = c.out;
  assert.match(shown, /^Confirm for example-org\/example-repo: Secret scanning \(secret-scanning\)\nWhat: GitHub secret scanning is enabled\./);
  assert.match(shown, /\nWhy: It finds committed credentials/);
  assert.match(shown, /\nNow: Secret scanning is not visible to this account/);
  assert.match(shown, /\nCheck it here: https:\/\/github.com\/example-org\/example-repo\/settings\/security_analysis\n/);
  assert.match(shown, /\n\nI checked on GitHub on 2026-12-01 that secret scanning is enabled holds for example-org\/example-repo, and I will re-check by 2027-03-01\.\n\n/);
  assert.doesNotMatch(shown, /Type [A-Z0-9]{6}|code/i, "no confirmation code");
  assert.ok(shown.endsWith(`confirmed ${ID}: ${PRODUCT} secret-scanning until 2027-03-01. studio repo check now shows it as confirmed by you.\n`));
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
  assert.equal(JSON.parse(audit[0]).via, "cli", "the audit says the confirmation came from the CLI");
  // Confirming again (here for longer) says what it replaces.
  const again = cli(dir, { now: T0 + DAY });
  assert.equal(await again.run("repo", PRODUCT, "secret-scanning", "--days", "180"), 0, again.err);
  assert.match(again.out, /This replaces the confirmation that runs until 2027-03-01\./);
  assert.equal(C.loadValid(dir, T0 + DAY)[0].expiresAt, new Date(T0 + DAY + 180 * DAY).toISOString());
  const one = cli(state());
  assert.equal(await one.run("repo", PRODUCT, "dependabot-alerts", "--days", "1"), 3, "dependabot alerts are readable in this fixture");
  assert.match(one.err, /is pass for example-org\/example-repo now, not "needs you"; there is nothing to confirm/);
});

test("confirmRepoCheck: the function the Console calls; validates its own input and writes nothing on refusal", async () => {
  const dir = state();
  const base = { repo: PRODUCT, checkId: "secret-scanning", stateDir: dir, managed: [PRODUCT], via: "console", gh: fakeGh(routes()), rules, catalogue, harness: HARNESS, now: () => T0 };
  for (const [over, re] of [
    [{ via: undefined }, /via must be one of: cli, console/], [{ via: "telegram" }, /via must be one of/], [{ via: "tty" }, /via must be one of/],
    [{ repo: "bad name" }, /not a valid repository name/], [{ checkId: "nope" }, /unknown check/], [{ days: 0 }, /--days/], [{ days: 181 }, /--days/], [{ days: 1.5 }, /--days/],
    [{ stateDir: "relative" }, /absolute path/], [{ stateDir: undefined }, /absolute path/], [{ managed: [] }, /not a managed repository/], [{ managed: undefined }, /not a managed repository/],
  ]) await assert.rejects(confirmRepoCheck({ ...base, ...over }), re, JSON.stringify(over));
  await assert.rejects(confirmRepoCheck({ ...base, checkId: "dependabot-alerts" }), (e) => e.code === 3);
  assert.equal(existsSync(join(dir, "director", "confirmations")), false);
  const { rec, entry, text } = await confirmRepoCheck(base);
  assert.equal(rec.id, ID);
  assert.equal(rec.expiresAt, new Date(T0 + 90 * DAY).toISOString(), "90 days by default");
  assert.equal(entry.title, "Secret scanning");
  assert.ok(text.endsWith(attestation(entry, PRODUCT, T0, T0 + 90 * DAY)));
  assert.equal(C.loadValid(dir, T0).length, 1);
  const audit = readFileSync(C.confirmationPaths(dir).audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((a) => [a.action, a.via]), [["confirm", "console"]], "one audit line, from the Console");
});

test("confirm repo: only a check that needs you now, for a reason GitHub hides, can be confirmed", async () => {
  const dir = state();
  const refuse = async (argv, gh, re) => {
    const c = cli(dir, { gh });
    assert.equal(await c.run("repo", PRODUCT, ...argv), 3, argv.join(" "));
    assert.match(c.err, re);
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
  assert.match(ok1.out, /that the default workflow token is read-only and GitHub Actions cannot create or approve pull requests holds for/);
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

test("--clear: removes the record at once (no code), audits and tells the Director", async () => {
  const dir = state();
  await cli(dir).run("repo", PRODUCT, "secret-scanning");
  const missing = cli(dir);
  assert.equal(await missing.run("--clear", "r1-secret-scanning"), 4);
  assert.match(missing.err, /no confirmation r1-secret-scanning/);
  assert.equal(C.loadValid(dir, T0).length, 1);
  const right = cli(dir);
  assert.equal(await right.run("--clear", ID), 0);
  assert.equal(right.out, `cleared ${ID} (${PRODUCT} secret-scanning); the check needs you again\n`);
  assert.deepEqual(right.notices, [`${PRODUCT}: the Director confirmation of secret-scanning was cleared`]);
  assert.equal(C.loadValid(dir, T0).length, 0);
  // An invalid file can be cleared too.
  const cp = C.confirmationPaths(dir);
  writeFileSync(join(cp.dir, "r7-coverage.json"), "{", { mode: 0o600 });
  const inv = cli(dir);
  assert.equal(await inv.run("--clear", "r7-coverage"), 0);
  assert.equal(inv.out, "cleared r7-coverage (an invalid record); the check needs you again\n");
  assert.deepEqual(inv.notices, ["a repository: the Director confirmation of coverage was cleared"]);
  // Gone between the lookup and the removal: said, not crashed.
  writeFileSync(join(cp.dir, "r8-coverage.json"), "{", { mode: 0o600 });
  let reads = 0;
  const raced = cli(dir, { now: () => { if (++reads === 2) spawnSync("rm", [join(cp.dir, "r8-coverage.json")]); return T0; } });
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

test("--prune: removes what no longer counts; tells the Director only when something went", async () => {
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

test("bin/studio confirm, production path: refused in an agent session; the Director's run records without a terminal", async () => {
  const sb = sandbox();
  const agent = await runDetached(["confirm", "repo", PRODUCT, "secret-scanning"], { ...sb.env, CLAUDECODE: "1" });
  assert.equal(agent.code, 2);
  assert.match(agent.err, /agent or CI session \(CLAUDECODE set\)/);
  assert.equal(existsSync(join(sb.stateDir, "director", "confirmations")), false);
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
  // questions (it carries `questions withdraw`, the Director's command) is clean too.
  const q = await runDetached(["questions"], env);
  assert.equal(q.code, 0, q.err);
  assert.equal(existsSync(marks), false, "the probe never loaded");
  const k = await runDetached(["ask", "--project", "p", "--action", "question", "Probe?"], env);
  assert.equal(k.code, 0, k.err);
  assert.ok(existsSync(marks), "the probe works where NODE_OPTIONS is kept");
});

test("bin/studio confirm: the Director's run (no terminal, stdin never read) records; repo check and doctor show it", async () => {
  const sb = sandbox();
  const env = withoutAgentMarkers(sb.env);
  const r = await runDetached(["confirm", "repo", PRODUCT, "secret-scanning", "--days", "7"], env, "no\n");
  r.stdout = r.out;
  assert.equal(r.code, 0, r.out + r.err);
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

test("confirmRepoChecks: several checks after one live check, all or nothing, one audit line each, the same via and device", async () => {
  const dir = state();
  const base = { repo: PRODUCT, checkIds: ["secret-scanning", "push-protection"], stateDir: dir, managed: [PRODUCT], via: "console-remote", device: "my-phone", gh: fakeGh(routes()), rules, catalogue, harness: HARNESS, now: () => T0 };
  for (const [over, re] of [[{ checkIds: [] }, /name each check once/], [{ checkIds: ["secret-scanning", "secret-scanning"] }, /name each check once/], [{ checkIds: ["secret-scanning", "nope"] }, /unknown check/]]) {
    await assert.rejects(confirmRepoChecks({ ...base, ...over }), re, JSON.stringify(over));
  }
  // One check cannot be confirmed (it is readable): nothing is written for the other either.
  await assert.rejects(confirmRepoChecks({ ...base, checkIds: ["secret-scanning", "dependabot-alerts"] }), (e) => e.code === 3);
  // The caller can refuse a check too (the Console refuses one that is already confirmed).
  await assert.rejects(confirmRepoChecks({ ...base, only: (c) => { if (c.id === "push-protection") throw new C.ConfirmError("no", 3); } }), /no/);
  assert.equal(C.loadValid(dir, T0).length, 0);
  // A write fails on the second check: the first is rolled back (here to its earlier record), and the audit says so.
  await confirmRepoChecks({ ...base, checkIds: ["secret-scanning"], via: "cli", device: undefined });
  const earlier = readFileSync(join(dir, "director", "confirmations", ID + ".json"), "utf8");
  let writes = 0;
  const failing = (file, text, mode) => { if (++writes === 2) throw Object.assign(new Error("disk"), { code: "EIO" }); return writeAtomic(file, text, mode); };
  await assert.rejects(confirmRepoChecks({ ...base, now: () => T0 + DAY, write: failing }), /disk/);
  assert.equal(readFileSync(join(dir, "director", "confirmations", ID + ".json"), "utf8"), earlier, "the first record is back as it was");
  assert.equal(C.loadValid(dir, T0 + DAY).length, 1, "the second was never written");
  assert.deepEqual(readFileSync(C.confirmationPaths(dir).audit, "utf8").trim().split("\n").map((l) => JSON.parse(l).action).slice(1), ["confirm", "confirm", "confirm-failed", "confirm-rolled-back"]);
  for (const f of C.loadValid(dir, T0)) C.clearRecord(dir, f.id, T0);
  rmSync(C.confirmationPaths(dir).audit);
  const out = await confirmRepoChecks(base);
  assert.deepEqual(out.map((x) => x.rec.checkId), ["secret-scanning", "push-protection"]);
  assert.equal(C.loadValid(dir, T0).length, 2);
  const audit = readFileSync(C.confirmationPaths(dir).audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((a) => [a.action, a.via, a.device]), [["confirm", "console-remote", "my-phone"], ["confirm", "console-remote", "my-phone"]]);
});

test("the catalogue names the settings page of every check that has one; the name never changes what a confirmation covers", () => {
  const byPath = new Map();
  for (const [id, e] of Object.entries(catalogue)) {
    if (e.settings === undefined || e.settings === "") { assert.equal(e.page, undefined, `${id} has a page name but no settings page`); continue; }
    assert.match(e.page, /^[A-Za-z][A-Za-z0-9 →-]{2,39}$/, `${id}: a fixed, plain page name`);
    if (byPath.has(e.settings)) assert.equal(byPath.get(e.settings), e.page, `${id}: one name per settings page`);
    byPath.set(e.settings, e.page);
  }
  assert.equal(new Set(byPath.values()).size, byPath.size, "different pages have different names");
  const entry = catalogue["secret-scanning"];
  const { page: _p, ...without } = entry;
  assert.equal(C.catalogueHash(entry), C.catalogueHash(without));
  assert.notEqual(C.catalogueHash(entry), C.catalogueHash({ ...without, what: "other" }));
});

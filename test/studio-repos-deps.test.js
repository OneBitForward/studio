// Repositories health: the npm settings check (deps-npmrc) and the rollout of a new required check
// (security / dependency-policy), with stubbed GitHub answers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "../lib/repos.js";
import { rules, catalogue, ok, err, fakeGh, healthyRoutes, treeRoutes, rootTreeSha, crOf, ruleSet, file, callerText, PINNED_OTHER, HEAD, HARNESS, PRODUCT, SUITE_Q, SUITE_S, NPMRC_OK } from "./repo-fixtures.js";

// Built from parts so secret scanners do not read the test value as a credential.
const TOKEN_LINE = ["//registry.npmjs.org/:_auth", "Token=", "npm_", "SECRET", "123"].join("");
const byId = (res, id) => res.checks.find((c) => c.id === id);
const WORKFLOWS = { ".github/workflows/studio-quality.yml": callerText("a".repeat(40), HARNESS), ".github/workflows/other.yml": PINNED_OTHER };
const run = (over = {}, ruleset = rules, kind = "product") => {
  const repo = kind === "product" ? PRODUCT : HARNESS;
  return R.checkRepo(repo, { gh: fakeGh(healthyRoutes(repo, kind, over)), rules: ruleset, catalogue, harness: HARNESS });
};
const withFiles = (files) => treeRoutes(PRODUCT, { ...WORKFLOWS, ...files });

test("deps-npmrc: pass, missing, wrong settings, symbolic link, too large, not applicable", async () => {
  const pass = byId(await run(), "deps-npmrc");
  assert.equal(pass.status, "pass");
  assert.match(pass.detail, /\.npmrc on ccccccc sets ignore-scripts=true and min-release-age of at least 14 days/);
  assert.equal(byId(await run({}, rules, "harness"), "deps-npmrc").status, "pass", "the harness follows the same rule");

  const missing = byId(await run(withFiles({ "package.json": "{}" })), "deps-npmrc");
  assert.equal(missing.status, "fail");
  assert.match(missing.detail, /has no \.npmrc at the root/);
  assert.deepEqual(missing.fix.copy, ["ignore-scripts=true", "min-release-age=14"]);
  assert.ok(missing.fix.steps.length > 0);

  const noNotifier = byId(await run(withFiles({ "package.json": "{}", ".npmrc": "ignore-scripts=true\nmin-release-age=14\n" })), "deps-npmrc");
  assert.equal(noNotifier.status, "warn", "a missing update-notifier=false is a warning, never a failure");
  assert.match(noNotifier.detail, /but not update-notifier=false/);
  assert.deepEqual(noNotifier.fix.copy, ["update-notifier=false"]);
  assert.match(noNotifier.detail, /Add the line update-notifier=false to \.npmrc\./);
  const trueNotifier = byId(await run(withFiles({ "package.json": "{}", ".npmrc": "ignore-scripts=true\nmin-release-age=14\nupdate-notifier=true\n" })), "deps-npmrc");
  assert.equal(trueNotifier.status, "warn");
  assert.match(trueNotifier.detail, /Replace the existing update-notifier line in \.npmrc with update-notifier=false/);
  assert.equal(byId(await run(withFiles({ "package.json": "{}", ".npmrc": "ignore-scripts=true\nmin-release-age=14\nupdate-notifier=false\n" })), "deps-npmrc").status, "pass");

  const wrong = byId(await run(withFiles({ "package.json": "{}", ".npmrc": `ignore-scripts=false\n${TOKEN_LINE}\n` })), "deps-npmrc");
  assert.equal(wrong.status, "fail");
  assert.match(wrong.detail, /line 1: ignore-scripts must be true \(value not shown\); line 2: not a plain key=value line[\s\S]*content not shown; min-release-age=14 is missing/);
  assert.doesNotMatch(wrong.detail, /SECRET/);

  const link = byId(await run(withFiles({ "package.json": "{}", ".npmrc": { symlink: "elsewhere" } })), "deps-npmrc");
  assert.equal(link.status, "fail");
  assert.match(link.detail, /is a symbolic link/);
  const dir = byId(await run(withFiles({ "package.json": "{}", ".npmrc/x": "y" })), "deps-npmrc");
  assert.match(dir.detail, /not a regular file/);
  const big = byId(await run(withFiles({ "package.json": "{}", ".npmrc": `${NPMRC_OK}#${"x".repeat(70 * 1024)}\n` })), "deps-npmrc");
  assert.match(big.detail, /larger than 65536 bytes/);

  const none = byId(await run(withFiles({ ".npmrc": "x=1\n" })), "deps-npmrc");
  assert.equal(none.status, "info");
  assert.match(none.detail, /no package\.json at the root/);
});

test("deps-npmrc: an .npmrc in any folder below the root fails; an incomplete listing warns", async () => {
  const routes = withFiles({ "package.json": "{}", ".npmrc": NPMRC_OK, "packages/ui/.npmrc": "x=1\n", "node_modules/x/.npmrc": "y" });
  const nested = byId(await run(routes), "deps-npmrc");
  assert.equal(nested.status, "fail");
  assert.match(nested.detail, /Only the root file named exactly \.npmrc is allowed, but ccccccc also has: packages\/ui\/\.npmrc\. Remove them\./);
  // any spelling, below the root or a case variant at the root
  const cased = byId(await run(withFiles({ "package.json": "{}", ".npmrc": NPMRC_OK, "packages/ui/.NPMRC": "x=1\n", ".Npmrc": "x=1\n" })), "deps-npmrc");
  assert.equal(cased.status, "fail");
  assert.match(cased.detail, /also has: .*\.Npmrc/);
  assert.match(cased.detail, /packages\/ui\/\.NPMRC/);
  const listing = `repos/${PRODUCT}/git/trees/${HEAD}?recursive=1`;
  const truncated = byId(await run({ ...routes, [listing]: ok({ truncated: true, tree: [] }) }), "deps-npmrc");
  assert.equal(truncated.status, "warn");
  assert.match(truncated.detail, /truncated the file list/);
  const failed = byId(await run({ ...routes, [listing]: err("ratelimit") }), "deps-npmrc");
  assert.equal(failed.status, "warn");
  assert.match(failed.detail, /could not be listed to look for other \.npmrc files \(rate limit\)/);
  const many = {};
  for (let i = 0; i < 12; i++) many[`p${i}/.npmrc`] = "a";
  assert.match(byId(await run(withFiles({ "package.json": "{}", ".npmrc": NPMRC_OK, ...many })), "deps-npmrc").detail, /and 2 more/);
});

test("deps-npmrc: anything unreadable is a warning, never a pass", async () => {
  const routes = withFiles({ "package.json": "{}", ".npmrc": NPMRC_OK });
  const root = rootTreeSha(routes, PRODUCT);
  const broken = { ...routes, [`repos/${PRODUCT}/git/trees/${root}`]: err("timeout") };
  const c = byId(await run(broken), "deps-npmrc");
  assert.equal(c.status, "warn");
  assert.match(c.detail, /Could not read \.npmrc on ccccccc \(timeout\)/);
  const blob = Object.keys(routes).find((k) => k.includes("/git/blobs/") && Buffer.from(routes[k].data.content, "base64").toString() === NPMRC_OK);
  const badBlob = byId(await run({ ...routes, [blob]: err("error", 500) }), "deps-npmrc");
  assert.equal(badBlob.status, "warn");
  assert.match(badBlob.detail, /HTTP 500/);
  const noHead = byId(await run({ [`repos/${PRODUCT}/branches/main`]: ok({ commit: {} }) }), "deps-npmrc");
  assert.equal(noHead.status, "warn");
  assert.match(noHead.detail, /head could not be read/);
});

test("a rollout check that does not run yet warns with the upgrade note; once it runs it must be required", async () => {
  const older = rules.kinds.product.requiredChecks.filter((n) => n !== "security / dependency-policy");
  const rulesOver = { [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(older)) };
  const pending = byId(await run(rulesOver), "rules-required-checks");
  assert.equal(pending.status, "warn");
  assert.match(pending.detail, /Every current required check is in place, but security \/ dependency-policy is not required yet\. Not running on the default branch yet/);
  assert.match(pending.detail, /docs\/product-repos\.md/);
  assert.deepEqual(pending.fix.copy, ["security / dependency-policy"]);

  const runs = crOf(
    { name: "quality / coverage-check", check_suite: { id: SUITE_Q } },
    { name: "quality / test", check_suite: { id: SUITE_Q } },
    { name: "security / workflow-lint", check_suite: { id: SUITE_S } },
    { name: "security / dependency-policy", check_suite: { id: SUITE_S } },
  );
  const running = byId(await run({ ...rulesOver, [`repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`]: ok(runs) }), "rules-required-checks");
  assert.equal(running.status, "fail");
  assert.match(running.detail, /Missing required checks: security \/ dependency-policy\./);

  // the same name from another app does not count as running
  const spoofRuns = crOf({ name: "security / dependency-policy", app: { id: 999 } });
  assert.equal(byId(await run({ ...rulesOver, [`repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`]: ok(spoofRuns) }), "rules-required-checks").status, "warn");

  // a missing current check still fails, and the rollout note is added
  const both = byId(await run({ [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(older.slice(1))) }), "rules-required-checks");
  assert.equal(both.status, "fail");
  assert.match(both.detail, /Missing required checks: quality \/ test, security \/ dependency-policy\.[\s\S]*Not running on the default branch yet/);

  // without rolloutChecks the old behaviour applies: missing fails
  const strict = { ...rules, rolloutChecks: undefined };
  assert.equal(byId(await run(rulesOver, strict), "rules-required-checks").status, "fail");
});

test("open pull requests: a rollout check is expected only once the pull request produces it", async () => {
  const listPath = `repos/${PRODUCT}/pulls?state=open&per_page=100`;
  const req = rules.kinds.product.requiredChecks;
  const older = req.filter((n) => n !== "security / dependency-policy");
  const shaOf = (n) => String(n).repeat(40);
  const routes = {
    [listPath]: ok([{ number: 1, title: "old pin", head: { sha: shaOf(1) } }, { number: 2, title: "new pin", head: { sha: shaOf(2) } }]),
    [`repos/${PRODUCT}/commits/${shaOf(1)}/check-runs?per_page=100`]: ok(crOf(...older.map((name) => ({ name })))),
    [`repos/${PRODUCT}/commits/${shaOf(2)}/check-runs?per_page=100`]: ok(crOf(...older.map((name) => ({ name })), { name: "security / dependency-policy", conclusion: "failure" })),
  };
  // not required yet: the pull request that does not produce it is excused
  const notYet = byId(await run({ ...routes, [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(older)) }), "open-prs");
  assert.equal(notYet.status, "warn");
  assert.doesNotMatch(notYet.detail, /#1/);
  assert.match(notYet.detail, /#2 new pin: failing 1/);
  // required already: a pull request where it never starts cannot merge, so it is reported
  const required = byId(await run(routes), "open-prs");
  assert.match(required.detail, /#1 old pin: 1 pending; #2 new pin: failing 1/);
  // rules unreadable: no excuse either
  const unknown = byId(await run({ ...routes, [`repos/${PRODUCT}/rules/branches/main`]: err("timeout") }), "open-prs");
  assert.match(unknown.detail, /#1 old pin: 1 pending/);
  // a ruleset whose enforcement cannot be read: no excuse
  const unread = byId(await run({ ...routes, [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(older)), [`repos/${PRODUCT}/rulesets/1`]: err("error", 500) }), "open-prs");
  assert.match(unread.detail, /#1 old pin: 1 pending/);
  // an inactive ruleset does not enforce anything
  const inactive = byId(await run({ ...routes, [`repos/${PRODUCT}/rulesets/1`]: ok({ name: "r", enforcement: "evaluate", bypass_actors: [] }) }), "open-prs");
  assert.doesNotMatch(inactive.detail, /#1/);
  assert.ok(R.CHECK_IDS.includes("deps-npmrc"));
  assert.ok(catalogue["deps-npmrc"].steps.length >= 2);
  assert.equal(file("x.yml", "a").name, "x.yml");
});

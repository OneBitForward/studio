// The roles were renamed (planner to Product Lead, implementer-opus and implementer-sonnet to Senior Engineer and
// Engineer, security-gate and architecture-gate to Security and Architecture Reviewers). The old names live on only
// as the aliases listed in docs/setup.md ("Renamed roles"), each removed after 2027-03-31. This test fails on any
// use of an old name outside the files below, and on a file below that no longer needs its entry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
// The old role names. "security gate" with a space is the CI workflow's own name (reusable-security.yml), not a role.
export const OLD_NAME = /planner|implementer|\b(?:security|architecture)-gate\b/i;

// File: why it may still say an old name.
export const ALLOWED = Object.freeze({
  "bin/studio": "STALE_LINKS: the old Claude links studio link removes",
  "config/claude-permissions.json": "an approved text is the Director's historical record, kept verbatim",
  "config/health-checks.json": "the claude-link-stale-* check names the old links",
  "config/product-lead-permissions.json": "the approved text is the Director's historical record, kept verbatim",
  "dashboard/app.js": "the #planner-<name> address alias",
  "dashboard/lifecycle-page.js": "the /lifecycle/planner/* and /products/planner/* route aliases",
  "dashboard/server.js": "comments on the route and address aliases",
  "docs/commands-and-settings.md": "Renamed keys: the STUDIO_PLANNER_* config aliases",
  "docs/doctor-and-console.md": "the old #planner- Console address that is still moved on",
  "docs/lessons.md": "the planner lesson source alias",
  "docs/product-kickoff.md": "the <state>/planner folder alias",
  "docs/setup.md": "the Renamed roles table of every alias",
  "lib/config.sh": "CONFIG_ALIASES: the STUDIO_PLANNER_* config aliases",
  "lib/doctor.sh": "the warning about both <state>/planner and <state>/product-lead",
  "lib/lessons.js": "ALIASES: the planner lesson source",
  "lib/product-lead-hook.js": "leadRoot and validDir: the <state>/planner folder alias",
  "lib/research-state.js": "startedBy: a research run stored as started by planner",
  "test/console-lessons.test.js": "tests of the lesson source alias",
  "test/lessons.test.js": "tests of the lesson source alias",
  "test/lifecycle-model.test.js": "an old role name must be refused",
  "test/lifecycle-product-lead.test.js": "tests of the route aliases",
  "test/product-cli.test.js": "tests of the state folder alias and the doctor warning",
  "test/product-lead-remote.test.js": "STUDIO_PLANNER_REMOTE is no longer read",
  "test/product-lead.test.js": "tests of the state folder alias",
  "test/research-hook.test.js": "tests of the research startedBy alias",
  "test/research.test.js": "STUDIO_PLANNER_PRODUCT is no longer read",
  "test/studio-cli.test.js": "tests of the stale link removal",
  "test/studio-config.test.js": "tests of the config key aliases",
});

// tracked: the repository's tracked text files (the vendored design system and the lockfile are not ours to word).
function tracked() {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((f) => f && !f.startsWith("dashboard/vendor/") && f !== "package-lock.json" && f !== "test/role-names.test.js" && !/\.(png|jpe?g|gif|ico|woff2?|ttf|otf|pdf)$/i.test(f));
}

export function offenders(files, read, allowed = ALLOWED) {
  const hits = new Set();
  for (const f of files) {
    let text;
    try {
      text = read(f);
    } catch {
      continue; // deleted in the working tree
    }
    if (OLD_NAME.test(text)) hits.add(f);
  }
  return { unexpected: [...hits].filter((f) => !Object.hasOwn(allowed, f)).sort(), unused: Object.keys(allowed).filter((f) => !hits.has(f)).sort() };
}

test("old role names appear only in the alias files listed in docs/setup.md", () => {
  const { unexpected, unused } = offenders(tracked(), (f) => readFileSync(resolve(ROOT, f), "utf8"));
  assert.deepEqual(unexpected, [], "use the new role name (or, for a real alias, add it to the Renamed roles table and to ALLOWED)");
  assert.deepEqual(unused, [], "these files no longer name an old role: remove them from ALLOWED");
});

test("the guard catches each old name and leaves the CI workflow's security gates alone", () => {
  for (const t of ["the planner", "implementer-opus", "an implementer", "security-gate", "Architecture-Gate"]) assert.ok(OLD_NAME.test(t), t);
  for (const t of ["the security gates of CI", "a security gate workflow", "Product Lead", "security-reviewer", "gate"]) assert.ok(!OLD_NAME.test(t), t);
  const files = { "lib/new.js": "const planner = 1;", "lib/ok.js": "Product Lead", "bin/studio": "implementer-opus" };
  assert.deepEqual(offenders(Object.keys(files), (f) => files[f], { "bin/studio": "x", "docs/gone.md": "y" }), { unexpected: ["lib/new.js"], unused: ["docs/gone.md"] });
  assert.deepEqual(offenders(["missing"], () => { throw new Error("gone"); }, {}), { unexpected: [], unused: [] });
});

test("every alias file is named in the Renamed roles table, with the removal date", () => {
  const setup = readFileSync(resolve(ROOT, "docs/setup.md"), "utf8");
  const table = /## Renamed roles\n[^]*?\n\n(\| Old name[^]*?)\n\n/.exec(setup)?.[1] ?? "";
  assert.ok(table, "the table is there");
  const rows = table.split("\n").slice(2);
  assert.ok(rows.length >= 7);
  for (const r of rows) assert.match(r, /\| 2027-03-31 \|$/, r);
  for (const f of ["lib/config.sh", "lib/product-lead-hook.js", "lib/lessons.js", "lib/research-state.js", "dashboard/lifecycle-page.js", "dashboard/app.js", "bin/studio", "lib/doctor.sh", "config/health-checks.json"]) assert.ok(table.includes(`\`${f}\``), f);
});

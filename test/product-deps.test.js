import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkNpmrc, npmrcWarnings, checkPolicy, loadConfig, main, matchesWorkspace, parseKey, parseWorkspaces, InputError } from "../lib/product-deps.js";
import { isPackageName, packumentUrl, tarballUrl, EXACT_VERSION } from "../lib/npm-registry.js";
import { APPROVAL, H, NPMRC, clone, goodRepo, reg, url, writeRepo } from "./product-deps-fixtures.js";

const CLI = resolve("lib/product-deps.js");
const NOW = Date.parse("2026-12-29T12:00:00Z");

// Runs the policy over goodRepo() changed by `edit(files)`; returns the result and cleans up.
function policy(edit = () => {}) {
  const files = goodRepo();
  edit(files);
  const dir = writeRepo(files);
  try {
    return checkPolicy(dir, { now: NOW });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const text = (r) => r.problems.map((p) => `${p.file}: ${p.message}`).join("\n");
function fails(edit, re, label = String(re)) {
  const r = policy(edit);
  assert.equal(r.ok, false, `${label}: expected a failure`);
  assert.match(text(r), re, label);
  return r;
}
const lockOf = (f) => f["package-lock.json"].packages;
const escapeRe = (t) => t.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

test("a healthy workspace repository passes, with notes for bundled and aliased packages", () => {
  const r = policy();
  assert.equal(r.ok, true, text(r));
  assert.equal(r.count, 8);
  assert.match(r.notes.map((n) => n.message).join("\n"), /1 bundled package/);
  assert.match(r.notes.map((n) => n.message).join("\n"), /string-width-cjs is string-width/);
});

test("shared registry rules: names, versions, URLs", () => {
  for (const ok of ["left-pad", "@scope/name", "JSONStream", "a.b-c_d", "1"]) assert.ok(isPackageName(ok), ok);
  for (const bad of ["", "../x", "@scope/../x", "a%2fb", "@scope%2fname", ".hidden", "_under", "@scope", "@/x", "a/b", "@s/a/b", "node_modules", "favicon.ico", "a b", "a\\b", "x".repeat(215), 7, null]) assert.ok(!isPackageName(bad), String(bad));
  assert.equal(packumentUrl("@scope/name"), "https://registry.npmjs.org/@scope%2Fname");
  assert.equal(packumentUrl("left-pad"), "https://registry.npmjs.org/left-pad");
  for (const bad of ["../x", "@scope/../x", "a%2fb", "x/../../y", "http://evil", "//evil.example/x", "?q", "#h"]) assert.throws(() => packumentUrl(bad), /not a valid package name/, bad);
  assert.equal(tarballUrl("@s/n", "1.0.0-rc.1"), "https://registry.npmjs.org/@s/n/-/n-1.0.0-rc.1.tgz");
  for (const v of ["1.2.3", "0.0.0", "1.2.3-rc.1", "1.0.0-alpha-1"]) assert.ok(EXACT_VERSION.test(v), v);
  for (const v of ["^1.2.3", "~1.2.3", "1.2", "v1.2.3", "=1.2.3", "01.2.3", "1.2.3+build", "latest", "1.2.3 || 2.0.0", "*", ""]) assert.ok(!EXACT_VERSION.test(v), v);
});

test(".npmrc: one strict form, allowlisted keys once each, the two settings required", () => {
  assert.deepEqual(checkNpmrc(NPMRC), []);
  assert.deepEqual(checkNpmrc("; comment\r\n# comment\r\n\r\nignore-scripts=true\r\nmin-release-age=30\r\nregistry=https://registry.npmjs.org/\r\nsave-exact=true\r\nengine-strict=false\r\nfund=false\r\naudit=true\r\npackage-lock=true\r\nlockfile-version=3\r\n"), []);
  const MALFORMED = /line (\d+): not a plain key=value line/;
  const TOKEN = ["//registry.npmjs.org/:_auth", "Token=", "npm_", "SECRETVALUE", "123"].join("");
  const cases = [
    ["", /ignore-scripts=true is missing[\s\S]*min-release-age=14 is missing/],
    ["ignore-scripts=false\nmin-release-age=14", /line 1: ignore-scripts must be true/],
    ["ignore-scripts\nmin-release-age=14", MALFORMED],
    ["ignore-scripts=true\nmin-release-age=7", /line 2: min-release-age must be a whole number of days, at least 14/],
    ["ignore-scripts=true\nmin-release-age=14d", /min-release-age must be/],
    ["ignore-scripts=true\nmin-release-age=14\nignore-scripts=true", /line 3: ignore-scripts is set again \(first on line 1\)/],
    // the gate's npmrc probes
    ["ignore-scripts=true\nmin-release-age=14\n[x\nignore-scripts=false\nmin-release-age=0\nregistry=https://evil.example/", /line 3: not a plain/, "badsection"],
    ["ignore-scripts=true\nmin-release-age=14\nbefore=2099-01-01\nmin-release-age-exclude[]=*", /line 3: before is not an allowed setting[\s\S]*line 4: not a plain/, "before"],
    ["\ufeffignore-scripts=true\nmin-release-age=14", /line 1: not a plain[\s\S]*ignore-scripts=true is missing/, "bom"],
    ["ignore-scripts=true\nmin-release-age=14\nignore-scripts${NOPE_X?}=false\nmin-release-age${NOPE_X?}=0", /line 3: not a plain[\s\S]*line 4: not a plain/, "envq"],
    ["ignore-scripts=true\nmin-release-age=14\nignore-scripts=fal\\\\se", /line 3: not a plain/, "escq"],
    ['ignore-scripts=true\nmin-release-age=14\n"ignore-scripts"=false\n"min-release-age"=0', /line 3: not a plain[\s\S]*line 4: not a plain/, "quotedkey"],
    ["ignore-scripts=true\nmin-release-age=14\nregistry${NOPE_X?}=https://evil.example/", /line 3: not a plain/, "regenv"],
    ['ignore-scripts=true\nmin-release-age=14\n"registry"=https://evil.example/', /line 3: not a plain/, "regquoted"],
    ["ignore-scripts=true\nmin-release-age=14\nreplace-registry-host=always", /line 3: replace-registry-host is not an allowed setting/, "replhost"],
    ["ignore-scripts=true\nmin-release-age=14\n@acme:registry=https://evil.example/", /line 3: not a plain/, "scoped"],
    [" ignore-scripts=true\nmin-release-age=14", /line 1: not a plain/, "spacekey"],
    ["ignore-scripts=true\nmin-release-age=14\n [x]\nignore-scripts=false", /line 3: not a plain[\s\S]*line 4: ignore-scripts is set again/, "spacesection"],
    ["ignore_scripts=true\nmin-release-age=14", /line 1: not a plain/, "under"],
    ["IGNORE-SCRIPTS=true\nmin-release-age=14", /line 1: not a plain/, "upper"],
    // other forms
    [`${NPMRC}registry=https://npm.evil.example/`, /line 3: registry must be https:\/\/registry\.npmjs\.org\/ \(value not shown\)/],
    [`${NPMRC}registry=https://registry.npmjs.org`, /registry must be/],
    [`${NPMRC}${TOKEN}`, /line 3: not a plain[\s\S]*content not shown/],
    [`${NPMRC}_auth=dXNlcjpwYXNz`, /line 3: not a plain/],
    [`${NPMRC}ignore-scripts =true`, /line 3: not a plain/],
    [`${NPMRC}fund=no`, /line 3: fund must be true or false/],
    [`${NPMRC}package-lock=false`, /package-lock must be true/],
    [`${NPMRC}   `, /line 3: not a plain/],
    [`ignore-scripts=true\rmin-release-age=14`, /line 1: not a plain/],
  ];
  for (const refused of ["before", "min-release-age-exclude", "allow-scripts", "dangerously-allow-all-scripts", "replace-registry-host", "userconfig", "globalconfig", "node-options", "ca", "cafile", "strict-ssl", "script-shell", "git", "prefix"]) {
    cases.push([`${NPMRC}${refused}=x`, new RegExp(`line 3: ${refused} is not an allowed setting`)]);
  }
  for (const [rc, re, label = rc] of cases) {
    const out = checkNpmrc(rc).join("\n");
    assert.match(out, re, label);
    assert.doesNotMatch(out, /SECRETVALUE|dXNlcjpwYXNz|evil\.example|2099|NOPE/, "values and malformed lines are never printed");
  }
  fails((f) => (f[".npmrc"] = null), /\.npmrc: missing; it must contain ignore-scripts=true and min-release-age=14/);
  fails((f) => (f[".npmrc"] = "ignore-scripts=true\n"), /\.npmrc: min-release-age=14 is missing/);
});

test(".studio/dependencies.json: entries are validated, duplicates and stale script approvals fail", () => {
  const cfg = (c) => (f) => (f[".studio/dependencies.json"] = c);
  fails(cfg({ allowInstallScripts: [], extra: 1 }), /unknown key "extra"/);
  fails(cfg({ allowInstallScripts: {} }), /allowInstallScripts must be a list/);
  fails(cfg({ allowInstallScripts: ["x"] }), /allowInstallScripts\[0\]: must be an object/);
  fails(cfg({ allowInstallScripts: [{ name: "../x", version: "^1", reason: "short", approvedBy: "me", approved: "2026-13-01", note: 1 }] }), /needs a valid package name[\s\S]*needs an exact version[\s\S]*needs a reason[\s\S]*approvedBy must be "Product Director"[\s\S]*approval date[\s\S]*unknown key "note"/);
  fails(cfg({ allowInstallScripts: [{ name: "@scope/tool", version: "2.0.0-rc.1", ...APPROVAL, approved: "2027-06-01" }] }), /not in the future/);
  fails(cfg({ allowInstallScripts: [{ name: "@scope/tool", version: "2.0.0-rc.1", ...APPROVAL, approved: "2026-02-30" }] }), /approval date/);
  const entry = { name: "@scope/tool", version: "2.0.0-rc.1", ...APPROVAL };
  fails(cfg({ allowInstallScripts: [entry, entry] }), /@scope\/tool@2\.0\.0-rc\.1 is listed twice/);
  fails(cfg({ allowInstallScripts: [entry, { ...entry, name: "left-pad", version: "1.3.0" }] }), /allowInstallScripts lists left-pad@1\.3\.0, which no locked package with install scripts uses/);
  fails(cfg({ ageExceptions: "no" }), /ageExceptions must be a list/);
  // a missing file means empty lists: the install script is then unapproved
  fails(cfg(null), /@scope\/tool@2\.0\.0-rc\.1 has install scripts and is not listed/);
  const d = writeRepo({ ".studio/dependencies.json": "{ not json" });
  try {
    assert.throws(() => loadConfig(d), (e) => e instanceof InputError && /is not valid JSON/.test(e.message));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("install scripts: only exact name and version from the allowlist; nested, optional, peer and bundled entries count too", () => {
  fails((f) => (lockOf(f)["node_modules/left-pad"].hasInstallScript = true), /"node_modules\/left-pad": left-pad@1\.3\.0 has install scripts and is not listed/);
  fails((f) => (lockOf(f)["node_modules/@scope/tool/node_modules/left-pad"].hasInstallScript = true), /left-pad@1\.1\.0 has install scripts/);
  fails((f) => (lockOf(f)["node_modules/fs-native"].hasInstallScript = true), /fs-native@1\.0\.0 has install scripts/);
  fails((f) => (lockOf(f)["node_modules/react"].hasInstallScript = true), /react@19\.0\.0 has install scripts/);
  fails((f) => (lockOf(f)["node_modules/bundler/node_modules/inside"].hasInstallScript = true), /inside@3\.0\.0 has install scripts/);
  fails((f) => (lockOf(f)["node_modules/string-width-cjs"].hasInstallScript = true), /string-width@4\.2\.3 has install scripts/, "alias is judged by its real name");
  fails((f) => (lockOf(f)["node_modules/is-thing"] = reg("is-thing", "1.0.0", { hasInstallScript: "yes" })), /is-thing@1\.0\.0 has install scripts/, "any truthy value counts");
  fails((f) => {
    lockOf(f)["node_modules/@scope/tool"] = reg("@scope/tool", "2.0.0", { hasInstallScript: true });
    f["package.json"].devDependencies["@scope/tool"] = "2.0.0";
    lockOf(f)[""].devDependencies["@scope/tool"] = "2.0.0";
  }, /@scope\/tool@2\.0\.0 has install scripts and is not listed/, "a new version needs a new approval");
});

test("registry, URL, integrity and version rules for every locked package", () => {
  const set = (key, patch) => (f) => Object.assign(lockOf(f)[key], patch);
  fails(set("node_modules/left-pad", { resolved: "https://npm.evil.example/left-pad/-/left-pad-1.3.0.tgz" }), /must be resolved from https:\/\/registry\.npmjs\.org\//, "another registry");
  fails(set("node_modules/left-pad", { resolved: "git+https://github.com/x/left-pad.git#abc" }), /git, http and file sources are not allowed/);
  fails(set("node_modules/left-pad", { resolved: "file:../left-pad-1.3.0.tgz" }), /must be resolved from/);
  fails(set("node_modules/left-pad", { resolved: "http://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" }), /must be resolved from/);
  fails(set("node_modules/left-pad", { resolved: undefined }), /found "nothing"/);
  fails(set("node_modules/left-pad", { resolved: url("evil-pad", "1.3.0") }), /resolved URL must be exactly https:\/\/registry\.npmjs\.org\/left-pad\/-\/left-pad-1\.3\.0\.tgz/);
  fails(set("node_modules/left-pad", { resolved: url("left-pad", "1.3.1") }), /resolved URL must be exactly/);
  fails(set("node_modules/left-pad", { integrity: undefined }), /needs exactly one sha512 integrity hash/);
  fails(set("node_modules/left-pad", { integrity: "sha1-abcdef=" }), /sha512/);
  fails(set("node_modules/left-pad", { integrity: `${H()} sha1-abc=` }), /exactly one sha512/);
  fails(set("node_modules/left-pad", { version: "^1.3.0" }), /needs an exact version/);
  fails(set("node_modules/react", { resolved: "https://npm.evil.example/react.tgz" }), /"node_modules\/react": must be resolved from/, "peer entries are checked");
  fails(set("node_modules/fs-native", { integrity: "sha512-short" }), /"node_modules\/fs-native": needs exactly one sha512/, "optional entries are checked");
  fails(set("node_modules/@scope/tool/node_modules/left-pad", { resolved: "https://npm.evil.example/x.tgz" }), /"node_modules\/@scope\/tool\/node_modules\/left-pad": must be resolved/, "nested entries are checked");
  fails(set("packages/ui/node_modules/is-thing", { resolved: url("is-thing", "9.9.9") }), /resolved URL must be exactly/, "entries inside workspaces are checked");
  // aliases: the tarball must be the real package's
  fails(set("node_modules/string-width-cjs", { resolved: url("string-width-cjs", "4.2.3") }), /resolved URL must be exactly https:\/\/registry\.npmjs\.org\/string-width\//);
  fails(set("node_modules/string-width-cjs", { name: "../evil" }), /the real package name "\.\.\/evil" is not valid/);
  fails((f) => (lockOf(f)["node_modules/left-pad"] = "x"), /entry must be an object/);
});

test("lockfile structure: version 3, no v1 section, hostile keys, links and bundles", () => {
  fails((f) => (f["package-lock.json"].lockfileVersion = 2), /must be lockfileVersion 3/);
  fails((f) => (f["package-lock.json"].dependencies = {}), /top-level dependencies section/);
  fails((f) => (f["package-lock.json"].packages = []), /needs a packages object/);
  fails((f) => delete lockOf(f)[""], /needs a packages object with the root entry/);
  for (const key of ["node_modules/../x", "node_modules/@scope/../x", "node_modules/a%2fb", "../outside", "node_modules/@scope", "node_modules/.bin", "node_modules/x/node_modules", "node_modules//x", "/abs", "packages/ui/node_modules/x/../y", "node_modules/x\\y"]) {
    fails((f) => (lockOf(f)[key] = reg("x", "1.0.0")), /not a|scope without|too long/, key);
  }
  fails((f) => (lockOf(f)["vendor/x"] = { version: "1.0.0" }), /"vendor\/x": a local folder that package.json does not declare as a workspace/);
  fails((f) => (lockOf(f)["node_modules/x"] = { resolved: "vendor/x", link: true }), /is a link to "vendor\/x"; links are only allowed to declared workspaces/);
  fails((f) => (lockOf(f)["node_modules/x"] = { resolved: "../../etc", link: true }), /links are only allowed to declared workspaces/);
  fails((f) => (lockOf(f)["node_modules/x"] = { resolved: "packages/ui", link: "true" }), /links are only allowed/);
  fails((f) => (lockOf(f)["node_modules/other"] = { resolved: "packages/ui", link: true }), /links to workspace "packages\/ui", whose package is named "@acme\/ui"/);
  fails((f) => (lockOf(f)["apps/web/node_modules/x"] = reg("x", "1.0.0")), /lies inside "apps\/web", which is not a declared workspace/);
  fails((f) => (lockOf(f)["packages/ui"].resolved = "https://registry.npmjs.org/x.tgz"), /a workspace folder must not have resolved, link or integrity/);
  fails((f) => (lockOf(f)["packages/ui"] = 1), /entry must be an object/);
  fails((f) => (lockOf(f)["node_modules/evil"] = { version: "1.0.0", inBundle: true }), /"node_modules\/evil": is marked as bundled but is not inside an installed package that lists it in bundleDependencies/, "a fake bundle at the top skips nothing");
  fails((f) => (lockOf(f)["node_modules/ghost/node_modules/evil"] = { version: "1.0.0", inBundle: true }), /is marked as bundled/, "the parent must exist");
  fails((f) => (lockOf(f)["node_modules/bundler/node_modules/inside"].resolved = "https://npm.evil.example/x.tgz"), /inside": must be resolved from/, "a bundled entry with a source is checked");
  fails((f) => (f["package-lock.json"].packages["node_modules/x"] = { resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz", integrity: H(), version: "1.0.0", link: 1 }), /links are only allowed/);
});

test("package.json specs: exact versions only (root and workspaces), workspace references and peer ranges", () => {
  fails((f) => {
    f["package.json"].dependencies["left-pad"] = "^1.3.0";
    lockOf(f)[""].dependencies["left-pad"] = "^1.3.0";
  }, /package\.json: dependencies: not an exact version: left-pad "\^1\.3\.0"/);
  fails((f) => {
    f["packages/ui/package.json"].dependencies["is-thing"] = "~2.0.0";
    lockOf(f)["packages/ui"].dependencies["is-thing"] = "~2.0.0";
  }, /packages\/ui\/package\.json: dependencies: not an exact version: is-thing "~2\.0\.0"/, "range in a workspace");
  for (const spec of ["latest", "git+https://github.com/x/y.git", "github:x/y", "https://example.com/x.tgz", "file:../x", "npm:evil@1.0.0", "1.x", "*", ">=1.0.0", "workspace:*"]) {
    fails((f) => {
      f["package.json"].dependencies["left-pad"] = spec;
      lockOf(f)[""].dependencies["left-pad"] = spec;
    }, /dependencies: not an exact version/, spec);
  }
  fails((f) => {
    f["packages/ui/package.json"].peerDependencies.react = "latest";
    lockOf(f)["packages/ui"].peerDependencies.react = "latest";
  }, /peerDependencies: not an exact version or semver range: react "latest"/);
  fails((f) => {
    f["packages/ui/package.json"].peerDependencies.react = "npm:evil@1";
    lockOf(f)["packages/ui"].peerDependencies.react = "npm:evil@1";
  }, /peerDependencies/);
  for (const ok of [">=18 <20", "18.x", "1.2.3 - 2.0.0", "~1.2", "*"]) {
    const r = policy((f) => {
      f["packages/ui/package.json"].peerDependencies.react = ok;
      lockOf(f)["packages/ui"].peerDependencies.react = ok;
    });
    assert.equal(r.ok, true, `${ok}: ${text(r)}`);
  }
  fails((f) => (f["package.json"].devDependencies = []), /devDependencies must be an object/);
  fails((f) => {
    f["package.json"].dependencies["../x"] = "1.0.0";
    lockOf(f)[""].dependencies["../x"] = "1.0.0";
  }, /"\.\.\/x" \(not a valid package name\)/);
  fails((f) => {
    f["package.json"].dependencies["left-pad"] = 1;
    lockOf(f)[""].dependencies["left-pad"] = 1;
  }, /left-pad \(not a string\)/);
  const many = fails((f) => {
    for (let i = 0; i < 25; i++) f["package.json"].dependencies[`p${i}`] = "^1";
  }, /and 5 more/);
  assert.ok(many);
});

test("overrides: only exact versions or $references; URLs, ranges and aliases fail", () => {
  const ov = (o) => (f) => (f["package.json"].overrides = o);
  fails(ov({ "left-pad": "https://evil.example/left-pad.tgz" }), /overrides: only exact versions[\s\S]*left-pad "https:\/\/evil\.example/);
  fails(ov({ "left-pad": "^1.0.0" }), /overrides/);
  fails(ov({ "left-pad": "npm:evil@1.0.0" }), /overrides/);
  fails(ov({ "@scope/tool": { "inner-dep": "github:x/y" } }), /@scope\/tool > inner-dep "github:x\/y"/);
  fails(ov({ "left-pad": "$unknown" }), /"\$unknown"/);
  fails(ov({ "../x": "1.0.0" }), /\.\.\/x \(not a package name\)/);
  fails(ov([]), /overrides \(must be an object\)/);
  assert.equal(policy(ov({ "left-pad@1": "1.3.0", "@scope/tool@2": { ".": "2.0.0-rc.1" } })).ok, true);
});

test("package.json and the lockfile must agree (root, workspaces, resolution)", () => {
  fails((f) => (f["package.json"].dependencies.extra = "1.0.0"), /package\.json: dependencies disagree with package-lock\.json packages\[""\]: extra is not in package-lock\.json/);
  fails((f) => (lockOf(f)[""].dependencies.sneaky = "1.0.0"), /sneaky is only in package-lock\.json/);
  fails((f) => (lockOf(f)[""].devDependencies["@scope/tool"] = "2.0.0"), /@scope\/tool is "2\.0\.0-rc\.1" here but "2\.0\.0" in package-lock\.json/);
  fails((f) => (lockOf(f)["packages/ui"].dependencies = {}), /packages\/ui\/package\.json: dependencies disagree with package-lock\.json "packages\/ui"/);
  fails((f) => (lockOf(f)[""].workspaces = ["apps/*"]), /workspaces disagree with package-lock\.json/);
  fails((f) => (f["packages/extra/package.json"] = { name: "extra" }), /packages\/extra\/package\.json: this workspace is not in package-lock\.json/);
  fails((f) => (f["packages/ui/package.json"] = null), /packages\/ui\/package\.json: missing; package-lock\.json lists "packages\/ui"/);
  fails((f) => (f["packages/ui/package.json"].name = "@acme/other"), /name "@acme\/other" disagrees with package-lock\.json/);
  // resolution: the declared name must find an entry of that exact version
  fails((f) => (lockOf(f)["node_modules/left-pad"].version = "1.3.1") && (lockOf(f)["node_modules/left-pad"].resolved = url("left-pad", "1.3.1")), /dependencies: left-pad is "1\.3\.0" but "node_modules\/left-pad" in package-lock\.json is "1\.3\.1"/);
  fails((f) => delete lockOf(f)["node_modules/left-pad"], /dependencies: left-pad has no entry in package-lock\.json/);
  fails((f) => (lockOf(f)["node_modules/left-pad"].name = "evil-pad") && (lockOf(f)["node_modules/left-pad"].resolved = url("evil-pad", "1.3.0")), /left-pad resolves to "node_modules\/left-pad", which is the package "evil-pad" \(an alias\)/);
  fails((f) => {
    f["package.json"].devDependencies["@acme/ui"] = "0.2.0";
    lockOf(f)[""].devDependencies["@acme/ui"] = "0.2.0";
  }, /@acme\/ui "0\.2\.0" resolves to the workspace "packages\/ui" at "0\.1\.0"/);
  // npm records optional dependencies for every platform, so a missing entry fails too
  fails((f) => delete lockOf(f)["node_modules/fs-native"], /optionalDependencies: fs-native has no entry in package-lock\.json/);
  // the workspace exact version is a valid reference too
  assert.equal(policy((f) => {
    f["package.json"].devDependencies["@acme/ui"] = "0.1.0";
    lockOf(f)[""].devDependencies["@acme/ui"] = "0.1.0";
  }).ok, true);
});

test("workspace patterns", () => {
  assert.deepEqual(parseWorkspaces(["./packages/*/", "apps/web"]).patterns, ["packages/*", "apps/web"]);
  assert.deepEqual(parseWorkspaces({ packages: ["libs/*"] }).patterns, ["libs/*"]);
  assert.match(parseWorkspaces("packages/*").problems[0], /must be a list/);
  for (const bad of ["packages/**", "!packages/x", "packages/?", "../x", "/abs", ".hidden/*", "a/{b,c}", "", 3]) assert.equal(parseWorkspaces([bad]).problems.length, 1, String(bad));
  assert.ok(matchesWorkspace("packages/ui", ["packages/*"]));
  assert.ok(matchesWorkspace("apps/web-1", ["apps/web-*"]));
  assert.ok(!matchesWorkspace("packages/ui/deep", ["packages/*"]));
  assert.ok(!matchesWorkspace("packages/.git", ["packages/*"]));
  assert.ok(!matchesWorkspace("packagesXui", ["packages.ui"]), "dots are literal");
  fails((f) => (f["package.json"].workspaces = ["packages/**"]), /workspaces entry "packages\/\*\*" is not supported/);
  assert.equal(parseKey("").kind, "root");
  assert.deepEqual(parseKey("packages/ui/node_modules/@s/n/node_modules/x"), { kind: "package", prefix: "packages/ui", name: "x", depth: 2, parentKey: "packages/ui/node_modules/@s/n" });
  assert.equal(parseKey("x".repeat(1001)).kind, "bad");
});

test("no lockfile: a skip only when nothing is declared; a shrinkwrap always fails", () => {
  const run = (files) => {
    const d = writeRepo(files);
    try {
      return checkPolicy(d, { now: NOW });
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  };
  assert.deepEqual(run({}), { ok: true, skipped: true, problems: [], notes: [], count: 0 });
  assert.equal(run({ "package.json": { name: "x", scripts: { test: "true" }, dependencies: {} } }).skipped, true);
  for (const pkg of [{ dependencies: { a: "1.0.0" } }, { devDependencies: { a: "1.0.0" } }, { workspaces: ["p/*"] }, { overrides: {} }]) {
    const r = run({ "package.json": pkg });
    assert.equal(r.ok, false);
    assert.match(text(r), /package-lock\.json: missing; package\.json declares dependencies/);
  }
  assert.match(text(run({ "npm-shrinkwrap.json": {} })), /npm-shrinkwrap\.json: npm would install from this file/);
  const files = goodRepo();
  files["npm-shrinkwrap.json"] = {};
  assert.match(text(run(files)), /npm-shrinkwrap\.json/);
  const noPkg = goodRepo();
  noPkg["package.json"] = null;
  assert.match(text(run(noPkg)), /package\.json: missing next to package-lock\.json/);
});

test("unreadable input: invalid JSON, symbolic links and folders outside the repository are exit 2", async () => {
  const base = mkdtempSync(join(tmpdir(), "product-deps-in-"));
  try {
    const bad = writeRepo({ "package.json": "{", "package-lock.json": "{}" }, join(base, "a"));
    assert.throws(() => checkPolicy(bad), /package\.json: is not valid JSON/);
    const arr = writeRepo({ "package.json": "[]" }, join(base, "b"));
    assert.throws(() => checkPolicy(arr), /must be a JSON object/);
    const files = goodRepo();
    const link = writeRepo({ ...files, "package-lock.json": null }, join(base, "c"));
    writeFileSync(join(base, "real-lock.json"), JSON.stringify(files["package-lock.json"]));
    symlinkSync(join(base, "real-lock.json"), join(link, "package-lock.json"));
    assert.throws(() => checkPolicy(link), /package-lock\.json: is a symbolic link/);
    // a workspace folder that is a symbolic link to somewhere outside
    const out = writeRepo({ ...files, "packages/ui/package.json": null }, join(base, "d"));
    mkdirSync(join(out, "packages"), { recursive: true });
    writeRepo({ "package.json": files["packages/ui/package.json"] }, join(base, "outside"));
    symlinkSync(join(base, "outside"), join(out, "packages/ui"));
    const outR = checkPolicy(out);
    assert.equal(outR.ok, false);
    assert.match(text(outR), /packages\/ui: is a symbolic link on a workspace path/);
    // a symbolic link anywhere on the path fails, even to a folder inside the repository
    const inner = writeRepo({ ...files, "packages/ui/package.json": null, "real/ui/package.json": files["packages/ui/package.json"] }, join(base, "f"));
    rmSync(join(inner, "packages"), { recursive: true, force: true });
    symlinkSync("real", join(inner, "packages"));
    const innerR = checkPolicy(inner);
    assert.equal(innerR.ok, false);
    assert.match(text(innerR), /^packages: is a symbolic link on a workspace path/m);
    const dirLock = writeRepo({ "package.json": files["package.json"] }, join(base, "e"));
    mkdirSync(join(dirLock, "package-lock.json"));
    assert.throws(() => checkPolicy(dirLock), /package-lock\.json: is not a regular file/);
    const lines = [];
    assert.equal(await main(["--policy", bad], { out: (s) => lines.push(s) }), 2);
    assert.match(lines.join(""), /is not valid JSON/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("command line: usage, exit codes, sanitised output", async () => {
  const run = async (argv) => {
    const lines = [];
    const code = await main(argv, { out: (s) => lines.push(s), now: NOW });
    return { code, out: lines.join("") };
  };
  for (const argv of [[], ["--policy"], ["--policy", "a", "b"], ["--age", "."], ["--age", ".", "--base"], ["--age", ".", "--bse", "x"], ["--other", "."], ["--policy", "-x"]]) {
    assert.equal((await run(argv)).code, 2, argv.join(" "));
  }
  assert.match((await run(["--policy", "/nonexistent-studio-dir"])).out, /not a readable directory/);
  const good = writeRepo(goodRepo());
  const empty = writeRepo({});
  const files = goodRepo();
  lockOf(files)["node_modules/evil\u001b[31m\u202e"] = reg("x", "1.0.0");
  const hostile = writeRepo(files);
  try {
    const g = await run(["--policy", good]);
    assert.equal(g.code, 0);
    assert.match(g.out, /note: 1 bundled[\s\S]*dependency policy passed: 8 registry package\(s\) checked/);
    const e = await run(["--policy", empty]);
    assert.equal(e.code, 0);
    assert.match(e.out, /nothing to check \(skipped\)/);
    const h = await run(["--policy", hostile]);
    assert.equal(h.code, 1);
    assert.doesNotMatch(h.out, /[\u001b\u202e]/);
    assert.match(h.out, /dependency policy failed: 1 problem/);
    // the real CLI, also through a symbolic link to the script
    const cli = spawnSync(process.execPath, [CLI, "--policy", good], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    const linkDir = mkdtempSync(join(tmpdir(), "product-deps-link-"));
    symlinkSync(CLI, join(linkDir, "pd.js"));
    const viaLink = spawnSync(process.execPath, [join(linkDir, "pd.js"), "--policy", hostile], { encoding: "utf8" });
    assert.equal(viaLink.status, 1);
    rmSync(linkDir, { recursive: true, force: true });
  } finally {
    for (const d of [good, empty, hostile]) rmSync(d, { recursive: true, force: true });
  }
});

test("self-test fixtures in .github/fixtures/dependency-policy give the expected exit codes", async () => {
  const root = resolve(".github/fixtures/dependency-policy");
  const dirs = readdirSync(root);
  assert.ok(dirs.includes("pass") && dirs.length >= 4, dirs.join(","));
  // stored as `npmrc` (the studio repository may only have a root .npmrc); materialised as .npmrc in a copy
  for (const d of dirs) {
    const copy = mkdtempSync(join(tmpdir(), "product-deps-fixture-"));
    try {
      cpSync(join(root, d), copy, { recursive: true });
      renameSync(join(copy, "npmrc"), join(copy, ".npmrc"));
      const code = await main(["--policy", copy], { out: () => {}, now: NOW });
      assert.equal(code, d === "pass" ? 0 : 1, d);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }
});

test("goodRepo is not shared between runs", () => {
  const a = goodRepo();
  lockOf(a)["node_modules/left-pad"].version = "x";
  assert.equal(lockOf(goodRepo())["node_modules/left-pad"].version, "1.3.0");
  assert.deepEqual(clone({ a: 1 }), { a: 1 });
});

test(".npmrc: update-notifier=false is recommended, so its absence is a warning and never a failure", () => {
  assert.deepEqual(npmrcWarnings("ignore-scripts=true\nmin-release-age=14\nupdate-notifier=false\n"), []);
  assert.deepEqual(npmrcWarnings("ignore-scripts=true\r\nupdate-notifier=false\r\n"), []);
  for (const rc of ["ignore-scripts=true\nmin-release-age=14\n", "# update-notifier=false\n"]) assert.match(npmrcWarnings(rc)[0], /update-notifier=false is missing.*add the line update-notifier=false/, rc);
  // The key already there with another value: say to replace it (a second line is a duplicate key that fails).
  assert.match(npmrcWarnings("update-notifier=true\n")[0], /replace the existing update-notifier line in \.npmrc with update-notifier=false \(do not add a second one/);
  assert.doesNotMatch(npmrcWarnings("update-notifier=true\n")[0], /add the line/);
  assert.ok(checkNpmrc("ignore-scripts=true\nmin-release-age=14\nupdate-notifier=true\nupdate-notifier=false\n").some((m) => /set again/.test(m)));
  // the key is allowed (any boolean) so an existing repository that sets it never fails
  assert.deepEqual(checkNpmrc("ignore-scripts=true\nmin-release-age=14\nupdate-notifier=true\n"), []);
  const r = policy((f) => (f[".npmrc"] = "ignore-scripts=true\nmin-release-age=14\n"));
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.match(r.notes.map((n) => n.message).join("\n"), /^warning: update-notifier=false is missing/m);
  const set = policy((f) => (f[".npmrc"] = "ignore-scripts=true\nmin-release-age=14\nupdate-notifier=false\n"));
  assert.equal(set.ok, true);
  assert.doesNotMatch(set.notes.map((n) => n.message).join("\n"), /update-notifier/);
});

test("the product repo templates satisfy the policy", () => {
  const dir = resolve("templates/product-repo");
  assert.deepEqual(loadConfig(dir, NOW).problems, []);
  assert.deepEqual(checkNpmrc(readFileSync(join(dir, "npmrc"), "utf8")), []);
  assert.deepEqual(npmrcWarnings(readFileSync(join(dir, "npmrc"), "utf8")), [], "the template sets update-notifier=false");
});

test("other package managers and packageManager are refused, at the root and in workspaces", () => {
  for (const f of ["yarn.lock", ".yarnrc", ".yarnrc.yml", ".yarn/releases/x.cjs", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs", "bun.lock", "bun.lockb"]) {
    const top = escapeRe(f.split("/")[0]);
    fails((files) => (files[f] = "x"), new RegExp(`${top}: belongs to another package manager`), f);
    fails((files) => (files[`packages/ui/${f}`] = "x"), new RegExp(`packages/ui/${top}: belongs to another package manager`), `workspace ${f}`);
  }
  for (const v of ["yarn@4.0.0", "pnpm@9.0.0", "npm@^10", "npm@10", "npm@10.0.0+sha512.abc", 10, "npm@"]) {
    fails((f) => (f["package.json"].packageManager = v), /package\.json: packageManager must be npm@<exact version>/, String(v));
    fails((f) => (f["packages/ui/package.json"].packageManager = v), /packages\/ui\/package\.json: packageManager must be npm@<exact version>/, `ws ${v}`);
  }
  assert.equal(policy((f) => (f["package.json"].packageManager = "npm@11.6.2")).ok, true);
});

test("only the root .npmrc: one in a workspace or any other folder fails; the walk is bounded", () => {
  fails((f) => (f["packages/ui/.npmrc"] = NPMRC), /packages\/ui\/\.npmrc: only the root \.npmrc is allowed/);
  fails((f) => (f["tools/deep/x/.npmrc"] = ""), /tools\/deep\/x\/\.npmrc: only the root \.npmrc is allowed/);
  // node_modules, .git and the studio checkout at the root are not walked
  assert.equal(policy((f) => {
    f["node_modules/x/.npmrc"] = "a";
    f[".git/.npmrc"] = "a";
    f[".studio-ci/.npmrc"] = "a";
  }).ok, true);
  fails((f) => (f["sub/.studio-ci/.npmrc"] = "a"), /sub\/\.studio-ci\/\.npmrc/, ".studio-ci is skipped only at the root");
  const deep = {};
  deep[`${Array.from({ length: 42 }, (_, i) => `d${i}`).join("/")}/f`] = "x";
  assert.throws(() => policy((f) => Object.assign(f, deep)), /nested deeper than 40 levels/);
});

test("bundled entries need an ancestor that declares bundleDependencies", () => {
  fails((f) => delete lockOf(f)["node_modules/bundler"].bundleDependencies, /"node_modules\/bundler\/node_modules\/inside": is marked as bundled but is not inside an installed package that lists it in bundleDependencies/);
  // the name directly below the ancestor must be on its list
  fails((f) => (lockOf(f)["node_modules/bundler"].bundleDependencies = ["other"]), /bundler\/node_modules\/inside": is marked as bundled/, "a list without that name");
  fails((f) => (lockOf(f)["node_modules/bundler"].bundleDependencies = ["inside2", "@x/inside"]), /is marked as bundled/, "near misses do not count");
  fails((f) => {
    lockOf(f)["node_modules/bundler"].bundleDependencies = ["inside"];
    lockOf(f)["node_modules/bundler/node_modules/sneak"] = { version: "1.0.0", inBundle: true };
  }, /bundler\/node_modules\/sneak": is marked as bundled/, "one listed name does not cover a sibling");
  // `true` covers names in that package's own dependencies only
  fails((f) => (lockOf(f)["node_modules/bundler"].bundleDependencies = true), /inside": is marked as bundled/, "true without a dependency of that name");
  assert.equal(policy((f) => {
    lockOf(f)["node_modules/bundler"].bundleDependencies = true;
    lockOf(f)["node_modules/bundler"].dependencies = { inside: "3.0.0" };
  }).ok, true);
  assert.equal(policy((f) => {
    lockOf(f)["node_modules/bundler"].bundleDependencies = ["@s/inside"];
    lockOf(f)["node_modules/bundler/node_modules/@s/inside"] = { version: "1.0.0", inBundle: true };
    delete lockOf(f)["node_modules/bundler/node_modules/inside"];
  }).ok, true, "a scoped bundled name");
  fails((f) => (lockOf(f)["node_modules/bundler"].bundleDependencies = []), /is marked as bundled/);
  fails((f) => (lockOf(f)["node_modules/left-pad/node_modules/z"] = { version: "1.0.0", inBundle: true }), /left-pad\/node_modules\/z": is marked as bundled/, "a parent that bundles nothing");
  fails((f) => (lockOf(f)["node_modules/@acme/ui/node_modules/z"] = { version: "1.0.0", inBundle: true }), /is marked as bundled/, "a link is no bundle root");
  // a bundled package of a bundled package inherits the root
  assert.equal(policy((f) => (lockOf(f)["node_modules/bundler/node_modules/inside/node_modules/deeper"] = { version: "1.0.0", inBundle: true })).ok, true);
});

test("stale ageExceptions fail in --policy; config keys are own properties only", () => {
  const ex = (name, version) => ({ name, version, ...APPROVAL, reason: "Security fix for an advisory" });
  fails((f) => (f[".studio/dependencies.json"].ageExceptions = [ex("left-pad", "9.9.9")]), /ageExceptions lists left-pad@9\.9\.9, which is not in package-lock\.json; remove it/);
  assert.equal(policy((f) => (f[".studio/dependencies.json"].ageExceptions = [ex("left-pad", "1.3.0"), ex("inside", "3.0.0")])).ok, true);
  for (const key of ["constructor", "toString", "__defineGetter__", "hasOwnProperty"]) {
    fails((f) => (f[".studio/dependencies.json"] = { [key]: [] }), new RegExp(`unknown key "${key}"`), key);
  }
  fails((f) => (f[".studio/dependencies.json"] = JSON.parse('{"__proto__": []}')), /unknown key "__proto__"/);
  // inherited names in package.json and the lockfile are compared as own keys
  fails((f) => (f["package.json"].dependencies.constructor = "1.0.0"), /constructor is not in package-lock\.json/);
  fails((f) => (lockOf(f)[""].dependencies.constructor = "1.0.0"), /constructor is only in package-lock\.json/);
});

test("workspace patterns are matched in linear time, with limits", () => {
  for (const k of [8, 20, 1000]) {
    const pat = "*a".repeat(k) + "*b";
    assert.equal(parseWorkspaces([pat]).problems.length, 1, "more than one * per segment is refused");
    const t = Date.now();
    matchesWorkspace("a".repeat(5000), [pat]);
    assert.ok(Date.now() - t < 1000, `matching took ${Date.now() - t} ms`);
  }
  assert.match(parseWorkspaces(Array(101).fill("p/*")).problems[0], /more than 100 entries/);
  assert.equal(parseWorkspaces([`p/${"x".repeat(199)}`]).problems.length, 1, "over 200 characters");
  assert.equal(parseWorkspaces(["a*b/c*"]).problems.length, 0);
  assert.ok(matchesWorkspace("ab/cd", ["a*b/c*"]));
  assert.ok(!matchesWorkspace("a/cd", ["a*b/c*"]), "prefix and suffix may not overlap");
  assert.ok(!matchesWorkspace(".x", ["*"]));
});

test("versions longer than 256 characters are not exact versions", () => {
  const v = `1.0.0-${Array(16).fill("a".repeat(64)).join(".")}`;
  assert.ok(!EXACT_VERSION.test(v));
  fails((f) => (lockOf(f)["node_modules/x"] = reg("x", v)), /needs an exact version/);
});

test("a * reference must resolve to the link to the sibling workspace, never a registry package", () => {
  // the workspace name is also published; "*" must not pick up the registry copy
  fails((f) => (lockOf(f)["node_modules/@acme/ui"] = reg("@acme/ui", "9.9.9")), /devDependencies: @acme\/ui "\*" must resolve to the link to the workspace of that name, but "node_modules\/@acme\/ui" in package-lock\.json is a registry package/);
  fails((f) => {
    lockOf(f)["node_modules/@acme/ui"] = { resolved: "packages/other", link: true };
  }, /@acme\/ui/, "a link to another folder");
  // inside a workspace, a nested registry copy is found first and fails
  fails((f) => {
    f["packages/ui/package.json"].devDependencies = { "@acme/ui": "*" };
    lockOf(f)["packages/ui"].devDependencies = { "@acme/ui": "*" };
    lockOf(f)["packages/ui/node_modules/@acme/ui"] = reg("@acme/ui", "9.9.9");
  }, /packages\/ui\/package\.json: devDependencies: @acme\/ui "\*" must resolve to the link/);
});

test("workspace patterns refuse extglob characters", () => {
  for (const bad of ["packages/@(a|b)", "packages/+(x)", "packages/a|b", "packages/(x)", "packages/a+b"]) {
    assert.equal(parseWorkspaces([bad]).problems.length, 1, bad);
  }
  assert.equal(parseWorkspaces(["packages/a-b_c.d"]).problems.length, 0);
});

test(".npmrc in any spelling: below the root, or a case variant at the root", () => {
  fails((f) => (f["packages/ui/.NPMRC"] = "registry=https://npm.evil.example/\n"), /packages\/ui\/\.NPMRC: only the root \.npmrc is allowed/);
  fails((f) => (f["tools/.Npmrc"] = ""), /tools\/\.Npmrc: only the root \.npmrc is allowed/);
  // a second root file only differs in case on a case-sensitive disk; a case-insensitive one cannot hold both
  let caseSensitive = true;
  const probe = mkdtempSync(join(tmpdir(), "product-deps-case-"));
  try {
    writeFileSync(join(probe, "a"), "");
    writeFileSync(join(probe, "A"), "");
    caseSensitive = readdirSync(probe).length === 2;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
  if (caseSensitive) fails((f) => (f[".NPMRC"] = "x=1\n"), /^\.NPMRC: only a root file named exactly \.npmrc is allowed/m);
  // a root file named only .NPMRC fails on any disk, even where npm would read it as .npmrc
  fails((f) => {
    f[".npmrc"] = null;
    f[".NPMRC"] = NPMRC;
  }, /^\.NPMRC: only a root file named exactly \.npmrc is allowed/m);
});

test("other package managers' files and package.json fields are refused", () => {
  for (const f of [".pnp.cjs", ".pnp.loader.mjs", "yarn.config.cjs", "bunfig.toml", "deno.json", "deno.jsonc", "deno.lock"]) {
    const re = escapeRe(f);
    fails((files) => (files[f] = "{}"), new RegExp(`^${re}: belongs to another package manager`, "m"), f);
    fails((files) => (files[`packages/ui/${f}`] = "{}"), new RegExp(`packages/ui/${re}: belongs to another package manager`), `workspace ${f}`);
  }
  fails((f) => (f["packages/ui/npm-shrinkwrap.json"] = "{}"), /packages\/ui\/npm-shrinkwrap\.json: npm would install from this file instead of package-lock\.json/);
  for (const field of ["pnpm", "resolutions"]) {
    fails((f) => (f["package.json"][field] = { "left-pad": "1.3.0" }), new RegExp(`^package\\.json: the ${field} field belongs to another package manager`, "m"), field);
    fails((f) => (f["packages/ui/package.json"][field] = {}), new RegExp(`packages/ui/package\\.json: the ${field} field belongs`), `workspace ${field}`);
  }
});

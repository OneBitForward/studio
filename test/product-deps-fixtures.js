// Builds small product repositories on disk for the dependency policy tests. All package names are made up
// or harmless; integrity values are well-formed but fake (nothing is downloaded).
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const H = (c = "A") => `sha512-${c.repeat(86)}==`;
export const url = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
export const reg = (name, version, extra = {}) => ({ version, resolved: url(name, version), integrity: H(), ...extra });
export const NPMRC = "ignore-scripts=true\nmin-release-age=14\n";
export const APPROVAL = { reason: "Builds the native binary it needs", approvedBy: "Product Director", approved: "2026-12-01" };

// A healthy monorepo: two workspaces, a hoisted and a nested package, an optional and a peer entry, a
// transitive alias, a bundled dependency and one approved install script.
export function goodRepo() {
  const rootPkg = {
    name: "acme",
    private: true,
    workspaces: ["packages/*"],
    dependencies: { "left-pad": "1.3.0" },
    devDependencies: { "@acme/ui": "*", "@scope/tool": "2.0.0-rc.1" },
    overrides: { "left-pad": "1.3.0", "@scope/tool": { "inner-dep": "$left-pad" } },
  };
  const uiPkg = { name: "@acme/ui", version: "0.1.0", dependencies: { "is-thing": "2.0.0" }, peerDependencies: { react: "^18.0.0 || ^19.0.0" }, optionalDependencies: { "fs-native": "1.0.0" } };
  const lock = {
    name: "acme",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "acme", workspaces: ["packages/*"], dependencies: { ...rootPkg.dependencies }, devDependencies: { ...rootPkg.devDependencies } },
      "node_modules/@acme/ui": { resolved: "packages/ui", link: true },
      "node_modules/left-pad": reg("left-pad", "1.3.0"),
      "node_modules/@scope/tool": reg("@scope/tool", "2.0.0-rc.1", { dev: true, hasInstallScript: true }),
      "node_modules/@scope/tool/node_modules/left-pad": reg("left-pad", "1.1.0", { dev: true }),
      "node_modules/string-width-cjs": reg("string-width", "4.2.3", { name: "string-width" }),
      "node_modules/react": reg("react", "19.0.0", { peer: true }),
      "node_modules/bundler": reg("bundler", "1.0.0", { bundleDependencies: ["inside"] }),
      "node_modules/bundler/node_modules/inside": { version: "3.0.0", inBundle: true },
      "packages/ui": { name: "@acme/ui", version: "0.1.0", dependencies: { ...uiPkg.dependencies }, peerDependencies: { ...uiPkg.peerDependencies }, optionalDependencies: { ...uiPkg.optionalDependencies } },
      "packages/ui/node_modules/is-thing": reg("is-thing", "2.0.0"),
      "node_modules/fs-native": reg("fs-native", "1.0.0", { optional: true }),
    },
  };
  return {
    "package.json": rootPkg,
    "package-lock.json": lock,
    ".npmrc": NPMRC,
    ".studio/dependencies.json": { allowInstallScripts: [{ name: "@scope/tool", version: "2.0.0-rc.1", ...APPROVAL }], ageExceptions: [] },
    "packages/ui/package.json": uiPkg,
  };
}

// writeRepo(files) -> directory. Objects are written as JSON, strings as they are, null is skipped.
export function writeRepo(files, dir = mkdtempSync(join(tmpdir(), "product-deps-"))) {
  for (const [rel, v] of Object.entries(files)) {
    if (v === null || v === undefined) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), typeof v === "string" ? v : JSON.stringify(v, null, 2));
  }
  return dir;
}

export const clone = (v) => JSON.parse(JSON.stringify(v));

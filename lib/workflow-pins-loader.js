// Loads lib/workflow-pins.js only after proving that its `yaml` dependency resolves to the copy installed
// in this harness folder, never to a package found further up (for example in a product repository's
// checkout). Nothing here imports `yaml` or workflow-pins.js statically, so a missing install is an error
// the caller can catch and show ("not verified: harness dependencies missing, run npm ci") instead of a
// crash at startup.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HARNESS_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
// The studio files this loader loads by a built path. The pin-currency check (SHARED_PATH_FILES in repos.js)
// must cover each; a test fails when it does not.
export const LOADED_FILES = ["lib/workflow-pins.js"];
const MODULE = join(HARNESS_DIR, ...LOADED_FILES[0].split("/"));

export class HarnessDependencyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HarnessDependencyError";
    this.code = code; // HARNESS_DEPS_MISSING | HARNESS_DEPS_FOREIGN | HARNESS_DEPS_MISMATCH
  }
}

// yamlLocation(harness): the real path `yaml` resolves to from harness/lib, or a HarnessDependencyError.
export function yamlLocation(harness = HARNESS_DIR) {
  let where;
  try {
    where = realpathSync(createRequire(join(harness, "lib", "workflow-pins.js")).resolve("yaml"));
  } catch {
    throw new HarnessDependencyError("HARNESS_DEPS_MISSING", `not verified: harness dependencies missing; run \`npm ci\` in ${harness}`);
  }
  const pkg = join(harness, "node_modules", "yaml");
  let expected = null;
  try {
    expected = realpathSync(pkg) + sep;
  } catch {
    /* not installed here: any resolved copy is foreign */
  }
  if (!expected || !where.startsWith(expected)) {
    throw new HarnessDependencyError("HARNESS_DEPS_FOREIGN", `not verified: yaml resolves outside the harness folder (${where}); run \`npm ci\` in ${harness}`);
  }
  // Comparing real paths alone would accept a symbolic link at node_modules or node_modules/yaml
  // that points elsewhere. Every component from the harness folder to the entry file must be real.
  const parts = ["node_modules", "yaml", ...relative(expected, where).split(sep).filter(Boolean)];
  let cur = harness;
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      st = null;
    }
    if (!st || st.isSymbolicLink()) {
      throw new HarnessDependencyError("HARNESS_DEPS_FOREIGN", `not verified: ${relative(harness, cur)} is ${st ? "a symbolic link" : "missing"}; run \`npm ci\` in ${harness}`);
    }
  }
  // The installed package must be the one the lockfile names, at the locked version.
  let meta;
  let locked;
  try {
    meta = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    locked = JSON.parse(readFileSync(join(harness, "package-lock.json"), "utf8")).packages?.["node_modules/yaml"]?.version;
  } catch {
    meta = null;
  }
  if (!meta || meta.name !== "yaml" || typeof locked !== "string" || meta.version !== locked) {
    throw new HarnessDependencyError("HARNESS_DEPS_MISMATCH", `not verified: node_modules/yaml is not yaml ${locked ?? "(unknown version)"} from package-lock.json; run \`npm ci\` in ${harness}`);
  }
  return where;
}

// loadWorkflowPins(): the workflow-pins module, or a rejected HarnessDependencyError.
export async function loadWorkflowPins() {
  yamlLocation();
  return import(pathToFileURL(MODULE).href);
}

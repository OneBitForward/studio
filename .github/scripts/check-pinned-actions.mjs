// Fail unless every action, reusable workflow and docker image the workflows use is pinned:
// owner/repo[/path]@<40-character lowercase commit SHA>, docker://...@sha256:<digest>, or a local
// ./path inside the repository whose action.yml is itself checked. Parses YAML with a real parser
// (lib/workflow-pins.js); anything it cannot classify with certainty fails.
//
// Usage: node .github/scripts/check-pinned-actions.mjs [workflow-dir]
//   no argument          scan the repository in the current directory (.github/workflows, .github/actions)
//   <repo>/.github/workflows   scan that repository
//   any other directory  scan its workflow files; local ./ references resolve against the current directory
// Exit 0 when clean, 1 on any problem (including a missing or misplaced `yaml` package).
//
// Needs the harness's own dependencies: run `npm ci` (lockfile only, scripts off) in the harness folder.
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HARNESS = fileURLToPath(new URL("../../", import.meta.url));
const MODULE = join(HARNESS, "lib", "workflow-pins.js");

// loadPins: import lib/workflow-pins.js only after proving that `yaml` resolves to the copy installed in
// this harness folder, never to a package found further up (for example in a product repository).
export async function loadPins() {
  let where;
  try {
    where = realpathSync(createRequire(MODULE).resolve("yaml"));
  } catch {
    throw new Error(`the yaml package is not installed for the harness; run \`npm ci\` in ${HARNESS}`);
  }
  let expected = null;
  try {
    expected = realpathSync(join(HARNESS, "node_modules", "yaml")) + sep;
  } catch {
    /* not installed here: any resolved copy is foreign */
  }
  if (!expected || !where.startsWith(expected)) throw new Error(`yaml resolves outside the harness folder (${where}); refusing to run`);
  return import(pathToFileURL(MODULE).href);
}

export function runCheck(pins, arg, cwd = process.cwd()) {
  let report;
  if (arg === undefined) report = pins.scanRepo(cwd);
  else {
    const abs = resolve(cwd, arg);
    if (basename(abs) === "workflows" && basename(dirname(abs)) === ".github") report = pins.scanRepo(dirname(dirname(abs)));
    else report = pins.scanRepo(cwd, { workflowsDir: abs });
  }
  const lines = { out: [], err: [] };
  for (const n of report.notes) lines.out.push(`note: ${pins.formatProblem(n)}`);
  for (const p of report.problems) lines.err.push(pins.formatProblem(p));
  const unpinned = report.problems.length;
  lines.out.push(`checked ${report.files.length} file(s) and ${report.uses.length} reference(s): ${unpinned ? `${unpinned} problem(s)` : "all pinned"}`);
  return { code: unpinned ? 1 : 0, ...lines, report };
}

// Compare real paths: on macOS the temp folder is reached through a symbolic link.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const r = runCheck(await loadPins(), process.argv[2]);
    for (const l of r.out) console.log(l);
    for (const l of r.err) console.error(l);
    process.exitCode = r.code;
  } catch (e) {
    console.error(`check-pinned-actions: ${e.message}`);
    process.exitCode = 1;
  }
}

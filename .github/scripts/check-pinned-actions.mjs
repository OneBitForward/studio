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
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorkflowPins } from "../../lib/workflow-pins-loader.js";

// loadPins: the scan module, after the loader has proven `yaml` is the harness's own copy.
export const loadPins = loadWorkflowPins;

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

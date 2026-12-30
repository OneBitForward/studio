// `studio repo check --json` for the Console. One check covers every managed repository; each repository
// page reads its part of the last report, which the Console keeps in memory (health-refresh.js).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// With --autofix the run may also open or merge self-fix pull requests (several GitHub writes per repository).
const CHECK_TIMEOUT_MS = 600_000;
export const FIX_TIMEOUT_MS = 300_000;
export const RECHECK_GAP_MS = 60_000;
const CATALOGUE = join(dirname(fileURLToPath(import.meta.url)), "..", "config", "repo-checks.json");

// loadRepoCatalogue: explanations per check id; the pages still render without them.
export function loadRepoCatalogue(file = CATALOGUE) {
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    return c && typeof c === "object" && !Array.isArray(c) ? c : {};
  } catch {
    return {};
  }
}

export const REPO_FAILURE = { timedOut: "The repository check timed out.", invalid: "The repository check did not return a valid result." };

// repoCheckRun STUDIO: one `studio repo check --json` for the refresher (health-refresh.js), which keeps the
// last result and runs it in the background; manual re-checks are limited to one a minute there. It passes
// --autofix: the checks that fix themselves open or merge their pull requests unless STUDIO_REPO_AUTOFIX is off
// (studio repo check reads the setting itself).
export function repoCheckRun(studio, timeoutMs = CHECK_TIMEOUT_MS) {
  return async () => {
    const r = await studio(["repo", "check", "--json", "--autofix"], timeoutMs);
    let value = null;
    try {
      const parsed = JSON.parse(r.stdout);
      if (parsed && Array.isArray(parsed.repos)) value = parsed;
    } catch {
      // value stays null
    }
    return { value, error: value ? "" : r.timedOut ? REPO_FAILURE.timedOut : REPO_FAILURE.invalid, timedOut: Boolean(r.timedOut) };
  };
}

// repoFixRun STUDIO: "Fix now" on a repository page, `studio repo fix <repo> <check> --json` for one check that
// fixes itself. The caller re-checks afterwards. Only a managed repository and a check id of the fixed list.
export const FIXABLE_CHECKS = Object.freeze(["deps-npmrc", "workflows-pinned", "workflows-current", "workflows-present"]);
export function repoFixRun(studio, timeoutMs = FIX_TIMEOUT_MS) {
  return async (repo, check) => {
    if (!FIXABLE_CHECKS.includes(check)) return { ok: false, code: "fix-skipped", actions: [] };
    const r = await studio(["repo", "fix", repo, check, "--json"], timeoutMs);
    let actions = [];
    try {
      const parsed = JSON.parse(r.stdout);
      if (parsed && Array.isArray(parsed.actions)) actions = parsed.actions;
    } catch {
      actions = [];
    }
    const has = (k) => actions.some((a) => a && a.action === k);
    // A fixed code for the page (FIX_NOTICES in health-pages.js); never text from the run.
    const code = r.timedOut ? "fix-timeout" : !actions.length || has("error") ? "fix-error" : has("deferred") ? "fix-deferred" : has("skipped") ? "fix-skipped" : "";
    return { ok: !code, code, actions, timedOut: Boolean(r.timedOut) };
  };
}

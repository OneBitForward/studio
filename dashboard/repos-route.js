// `studio repo check --json` for the Console. One check covers every managed repository; each repository
// page reads its part of the last report, which the Console keeps in memory (health-refresh.js).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CHECK_TIMEOUT_MS = 120_000;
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
// last result and runs it in the background; manual re-checks are limited to one a minute there.
export function repoCheckRun(studio, timeoutMs = CHECK_TIMEOUT_MS) {
  return async () => {
    const r = await studio(["repo", "check", "--json"], timeoutMs);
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

// Cached, single-flight access to `studio repo check --json` for the Console (same pattern as doctor).
// One check covers every managed repository; each repository page reads its part of the last report.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CHECK_TIMEOUT_MS = 120_000;
const CACHE_MS = 60_000;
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

// onResult(report|null) runs after every finished check, so the menu's status summary stays current.
export function createRepoHealth({ studio, now = Date.now, cacheMs = CACHE_MS, recheckMs = CACHE_MS, onResult = () => {} }) {
  let cache = null; // { at, report }
  let flight = null;
  let lastAttempt = null; // time of the last check started, whether or not it succeeded

  async function get(fresh) {
    if (!fresh && cache && now() - cache.at < cacheMs) return { report: cache.report, at: cache.at };
    // At most one attempt per minute, forced or not, success or failure: GitHub's rate limit is shared with every other tool.
    if (!flight && lastAttempt !== null && now() - lastAttempt < recheckMs) return { report: cache ? cache.report : null, at: cache ? cache.at : null, throttled: true };
    if (!flight) {
      lastAttempt = now();
      flight = studio(["repo", "check", "--json"], CHECK_TIMEOUT_MS)
        .then((r) => {
          let report = null;
          try {
            const parsed = JSON.parse(r.stdout);
            if (parsed && Array.isArray(parsed.repos)) report = parsed;
          } catch {
            // report stays null
          }
          cache = report ? { at: now(), report } : null;
          onResult(report);
          return { report, at: cache ? cache.at : null, timedOut: r.timedOut };
        })
        .finally(() => {
          flight = null;
        });
    }
    return flight;
  }

  return { get };
}

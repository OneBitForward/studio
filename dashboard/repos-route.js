// Cached, single-flight access to `studio repo check --json` for the dashboard (same pattern as doctor).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reposPage } from "./repos-page.js";
import { errorPage, cliCommand } from "./pages.js";

const CHECK_TIMEOUT_MS = 120_000;
const CACHE_MS = 60_000;
const CATALOGUE = join(dirname(fileURLToPath(import.meta.url)), "..", "config", "repo-checks.json");

export function createRepoHealth({ studio, now = Date.now, cacheMs = CACHE_MS, recheckMs = CACHE_MS }) {
  let cache = null; // { at, report }
  let flight = null;
  let lastAttempt = null; // time of the last check started, whether or not it succeeded

  async function get(fresh) {
    if (!fresh && cache && now() - cache.at < cacheMs) return { report: cache.report };
    // At most one attempt per minute, forced or not, success or failure: GitHub's rate limit is shared with every other tool.
    if (!flight && lastAttempt !== null && now() - lastAttempt < recheckMs) return { report: cache ? cache.report : null, throttled: true };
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
          return { report, timedOut: r.timedOut };
        })
        .finally(() => {
          flight = null;
        });
    }
    return flight;
  }

  // page: ctx is the page context from the server (CSRF token, harness status, command prefix, toast).
  async function page(html, ctx = {}, { throttled = false } = {}) {
    const { report, timedOut } = await get(false);
    if (!report) {
      const why = timedOut ? "The repository check timed out." : "The repository check did not return a valid result.";
      return html(502, errorPage("Repository check failed", why, ctx, { command: cliCommand(ctx, "repo check"), retry: "/repos", current: "repos" }));
    }
    let catalogue = {};
    try {
      catalogue = JSON.parse(readFileSync(CATALOGUE, "utf8"));
    } catch {
      // the page still renders without the explanations
    }
    return html(200, reposPage(report, catalogue, ctx, { throttled }));
  }

  return { get, page };
}

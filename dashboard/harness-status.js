// The harness checkout the Console runs from: branch, local changes, commit, and whether the
// last fetched main has newer commits. Feeds the "not on a clean main" banner and the version line.
// Runs git directly (execFile, fixed arguments, no shell), read-only: no fetch, no index refresh.
import { execFile } from "node:child_process";

const TIMEOUT_MS = 5_000;
const CACHE_MS = 30_000;

// git ARGS in CWD: resolves with trimmed stdout, or null on any failure.
export function runGit(cwd, args) {
  return new Promise((done) => {
    execFile(
      "git",
      // fsmonitor off: never start a configured helper. Optional locks off: status does not rewrite the index.
      ["-c", "core.fsmonitor=false", "-C", cwd, ...args],
      { timeout: TIMEOUT_MS, maxBuffer: 256 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout) => done(err ? null : String(stdout).trim()),
    );
  });
}

// readStatus: one snapshot. Every field is validated; anything odd becomes null ("unknown").
export async function readStatus(cwd, git = runGit) {
  const [branch, porcelain, head, counts] = await Promise.all([
    git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(cwd, ["status", "--porcelain", "--untracked-files=normal"]), // untracked files count as changes; ignored ones do not
    git(cwd, ["log", "-1", "--format=%h%x09%cs"]),
    git(cwd, ["rev-list", "--left-right", "--count", "HEAD...origin/main"]),
  ]);
  const [commit, date] = (head ?? "").split("\t");
  const m = /^(\d+)\s+(\d+)$/.exec(counts ?? "");
  return {
    branch: branch && /^[A-Za-z0-9._/-]{1,200}$/.test(branch) ? branch : null,
    clean: porcelain === null ? null : porcelain === "",
    commit: /^[0-9a-f]{4,40}$/.test(commit ?? "") ? commit : null,
    date: /^\d{4}-\d{2}-\d{2}$/.test(date ?? "") ? date : null,
    ahead: m ? Number(m[1]) : null,
    behind: m ? Number(m[2]) : null,
  };
}

// createHarnessStatus: cached for 30 seconds, one git run at a time.
export function createHarnessStatus({ cwd, git = runGit, now = Date.now, cacheMs = CACHE_MS }) {
  let cache = null;
  let flight = null;
  return async function get() {
    if (cache && now() - cache.at < cacheMs) return cache.status;
    if (!flight) {
      flight = readStatus(cwd, git)
        .then((status) => {
          cache = { at: now(), status };
          return status;
        })
        .finally(() => {
          flight = null;
        });
    }
    return flight;
  };
}

// onCleanMain: true only when known to be main without local changes.
export const onCleanMain = (s) => Boolean(s && s.branch === "main" && s.clean === true);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// friendlyDate "2026-12-28" -> "28 Dec 2026".
export function friendlyDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return "an unknown date";
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

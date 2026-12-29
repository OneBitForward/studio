// The in-memory health status the Console's menu and Health overview read: one small summary per
// area ("This machine" and each managed repository), recorded only when a doctor run or a repository
// check finishes (the Console's background checks, health-refresh.js, and every re-check). Reading it never
// starts a check, runs a process or calls GitHub, so every page can show the indicators without getting
// slower. Results older than `freshMs`, or whose last run failed, are shown as unknown (grey).
import { isValidRepo } from "../lib/repos.js";
import { held, summaryConfirmations } from "./health-confirmations.js";

export const FRESH_MS = 60 * 60_000;
const KEYS = ["pass", "warn", "fail", "manual", "info"];

// counts from a list of normalised checks (see health-ui.js); missing fields count as zero.
export function cleanCounts(c) {
  const out = {};
  for (const k of KEYS) out[k] = Math.max(0, Math.trunc(Number(c && c[k])) || 0);
  return out;
}

// statusOfCounts: fail beats warn; "needs you" is amber; nothing checked is unknown.
export function statusOfCounts(counts) {
  const c = cleanCounts(counts);
  if (c.fail) return "fail";
  if (c.warn || c.manual) return "warn";
  return c.pass || c.info ? "pass" : "unknown";
}

// countsOf CHECKS: the same counting the Health pages use. A doctor check marked manual that warns
// or fails counts once for its status and once as needs you; a repository check with status manual
// counts only as needs you. Pointers (doctor's one line per managed repository, kind "pointer") are
// not this area's checks: each repository has its own area, so they are not counted again here.
export function countsOf(checks) {
  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 };
  for (const c of Array.isArray(checks) ? checks : []) {
    if (!c || typeof c !== "object" || c.kind === "pointer") continue;
    if (c.status === "manual" || c.status === "needs-you") counts.manual++;
    else {
      counts[Object.hasOwn(counts, c.status) ? c.status : "info"]++;
      if (c.manual === true && (c.status === "warn" || c.status === "fail")) counts.manual++;
    }
  }
  return counts;
}

// shortNames: the menu shows a repository by its name; owners are added only where names collide.
export function shortNames(repos) {
  const seen = new Map();
  for (const r of repos) {
    const n = r.split("/")[1];
    seen.set(n, (seen.get(n) || 0) + 1);
  }
  return Object.fromEntries(repos.map((r) => [r, seen.get(r.split("/")[1]) > 1 ? r : r.split("/")[1]]));
}

export const repoHref = (repo) => `/health/repos/${repo}`; // repo is validated (owner/name, URL-safe characters)

export function createStatusBoard({ now = Date.now, freshMs = FRESH_MS, verify = () => false } = {}) {
  // An entry: {at, counts, repoId?, confirmations?, failure?}. counts is null while there is no result;
  // failure ({at, error}) is the last run when it failed (the result before it, if any, is kept).
  let machine = null;
  const repos = new Map();
  let managed = null; // the managed list as last read, or null before the first read
  const fresh = { machine: freshMs, repos: freshMs };
  const running = { machine: false, repos: false };
  const failed = (entry, at, error) => ({ ...(entry ?? { at: null, counts: null }), failure: { at, error: typeof error === "string" && error ? error : "The check did not finish." } });

  const board = {
    // recordMachine: after every doctor run (report null when it failed or timed out: the last result stays).
    recordMachine(report, at = now(), error = "") {
      machine = report && Array.isArray(report.checks) ? { at, counts: countsOf(report.checks) } : failed(machine, at, error);
    },
    // recordRepos: after every repository check. A failed check marks every managed repository as failed
    // and keeps its last result. Which repositories are managed comes from the settings (setManaged).
    recordRepos(report, at = now(), error = "") {
      if (!report || !Array.isArray(report.repos)) {
        for (const r of managed ?? [...repos.keys()]) repos.set(r, failed(repos.get(r), at, error));
        return;
      }
      const t = Date.parse(report.at);
      const when = Number.isNaN(t) ? at : Math.min(t, at);
      for (const r of report.repos) {
        if (!r || !isValidRepo(r.repo)) continue;
        repos.set(r.repo, { at: when, counts: Array.isArray(r.checks) ? countsOf(r.checks) : cleanCounts(r.counts), repoId: r.repoId, confirmations: summaryConfirmations(r.checks) });
      }
    },
    // seedRepos: the slim cache `studio repo check` writes (lib/repos.js readCache), read once at start.
    // It only provides results; it never defines which repositories are managed (only setManaged does).
    // Its confirmations count only when the verified reader agrees (see effectiveCounts).
    seedRepos(cache) {
      if (!cache || !Array.isArray(cache.repos)) return;
      const t = Date.parse(cache.at);
      if (Number.isNaN(t)) return;
      for (const r of cache.repos) {
        if (r && isValidRepo(r.repo) && !repos.has(r.repo)) repos.set(r.repo, { at: t, counts: cleanCounts(r.counts), repoId: r.repoId, confirmations: Array.isArray(r.confirmations) ? r.confirmations : [] });
      }
    },
    setManaged(list) {
      const clean = [];
      for (const r of Array.isArray(list) ? list : []) if (isValidRepo(r) && !clean.includes(r)) clean.push(r);
      managed = clean;
    },
    // setFresh: how long a result counts as current, per kind (the Console sets twice the check interval).
    setFresh(kind, ms) {
      if (Object.hasOwn(fresh, kind) && Number.isFinite(ms) && ms >= 0) fresh[kind] = ms;
    },
    setRunning(kind, on) {
      if (Object.hasOwn(running, kind)) running[kind] = Boolean(on);
    },
    running: (kind) => Boolean(running[kind]),
    managed: () => (managed ? [...managed] : []),
    known: () => managed !== null,
    isManaged: (repo) => typeof repo === "string" && managed !== null && managed.includes(repo),
    // view: what the menu and the overview show, computed from the stored summaries only.
    view() {
      const t = now();
      const area = (kind, key, label, href, entry) => {
        const base = { key, label, href, running: running[kind] };
        if (!entry || !entry.counts) {
          if (running[kind]) return { ...base, state: "checking", status: "unknown", counts: null, at: null };
          if (entry && entry.failure) return { ...base, state: "error", status: "unknown", counts: null, at: entry.failure.at, error: entry.failure.error };
          return { ...base, state: "missing", status: "unknown", counts: null, at: null };
        }
        const { counts, soon: expiring } = applyConfirmations(entry, { verify, now: t });
        const failure = entry.failure && entry.failure.at >= entry.at ? entry.failure : null;
        const current = !failure && t - entry.at <= fresh[kind];
        return { ...base, state: current ? "fresh" : "stale", status: current ? statusOfCounts(counts) : "unknown", counts, at: entry.at, result: statusOfCounts(counts), ...(expiring ? { expiring } : {}), ...(failure ? { error: failure.error, failedAt: failure.at } : {}) };
      };
      const list = board.managed();
      const names = shortNames(list);
      const areas = [area("machine", "machine", "This machine", "/health/machine", machine), ...list.map((r) => ({ ...area("repos", `repo:${r}`, names[r], repoHref(r), repos.get(r)), repo: r }))];
      return { areas, overall: overallStatus(areas), now: t };
    },
  };
  return board;
}

// effectiveCounts: the stored counts with each Director confirmation that still holds moved out of "needs
// you" into "confirmed" (and counted as a warning too while it expires within 14 days).
export const effectiveCounts = (entry, opts) => applyConfirmations(entry, opts).counts;

// expiringCount: how many of those confirmations expire within 14 days (the ones also counted as
// warnings); the home page lists them so the Director renews them in time.
export const expiringCount = (entry, opts) => applyConfirmations(entry, opts).soon;

function applyConfirmations(entry, { verify, now = Date.now() } = {}) {
  const c = { ...cleanCounts(entry && entry.counts), confirmed: 0 };
  let soon = 0;
  for (const x of Array.isArray(entry && entry.confirmations) ? entry.confirmations : []) {
    if (c.manual <= 0) break;
    const h = held(x, { repoId: entry.repoId, verify, now });
    if (!h.counted) continue;
    c.manual--;
    c.confirmed++;
    if (h.soon) {
      c.warn++;
      soon++;
    }
  }
  return { counts: c, soon };
}

// overallStatus: the worst known status; unknown when nothing is known or when the rest is all green.
export function overallStatus(areas) {
  const s = areas.map((a) => a.status);
  if (s.includes("fail")) return "fail";
  if (s.includes("warn")) return "warn";
  if (!s.length || s.includes("unknown")) return "unknown";
  return "pass";
}

// Director confirmations as the Console shows them (read-only). `studio repo check` already applies them
// (lib/confirmations.js applyConfirmations: a valid, unexpired record whose fingerprint matches the live
// result adds `confirmation: {confirmedAt, expiresAt}` to a `manual` check). The Console narrows that
// further and never widens it: a check counts as confirmed here only while
//   - it is `manual` with a reason GitHub hides from this account (CONFIRMABLE_REASONS),
//   - the result carries well-formed confirmation dates and it has not expired by now, and
//   - the verified reader (loadValid, the one `studio confirm --list` uses) still has a record for this
//     repository id and check with exactly those dates.
// So a record that fails verification (forged, wrong mode, a symbolic link, a broken fingerprint), one
// cleared since the last check, and one that expired since then all leave the item as "Needs you".
// The Console records one only through POST /repos/confirm (server.js: the same function as `studio
// confirm repo`); it never clears one.
import { CONFIRMABLE_REASONS, EXPIRY_NOTICE_DAYS, daysLeft, loadValid } from "../lib/confirmations.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const isoTime = (s) => (typeof s === "string" && ISO.test(s) ? Date.parse(s) : NaN);
export const SOON_DAYS = EXPIRY_NOTICE_DAYS;

// createConfirmationReader: verify(repoId, checkId, expiresAt, confirmedAt?) against the verified records.
// The records are read at most once per `ttlMs` (pages and the menu ask several times per request). No
// state folder means nothing is confirmed.
export function createConfirmationReader({ stateDir = null, now = Date.now, ttlMs = 2_000, load = loadValid } = {}) {
  let cache = null; // {at, records}
  const records = () => {
    if (typeof stateDir !== "string" || !stateDir.startsWith("/")) return [];
    const t = now();
    if (!cache || t - cache.at >= ttlMs || t < cache.at) {
      let list;
      try {
        list = load(stateDir, t);
      } catch {
        list = [];
      }
      cache = { at: t, records: Array.isArray(list) ? list : [] };
    }
    return cache.records;
  };
  const verify = function verify(repoId, checkId, expiresAt, confirmedAt) {
    if (!Number.isSafeInteger(repoId) || repoId <= 0 || typeof checkId !== "string" || typeof expiresAt !== "string") return false;
    return records().some(
      (r) => r && r.scope === "repo" && r.repoId === repoId && r.checkId === checkId && r.expiresAt === expiresAt && (confirmedAt === undefined || r.confirmedAt === confirmedAt),
    );
  };
  // reset: read the records again on the next question (the Console just wrote one).
  verify.reset = () => {
    cache = null;
  };
  return verify;
}

// confirmationOf CHECK {repoId, verify, now}: {confirmedAt, expiresAt, daysLeft, soon} or null.
export function confirmationOf(check, { repoId, verify, now = Date.now() } = {}) {
  if (!check || typeof check !== "object" || check.status !== "manual" || !CONFIRMABLE_REASONS.includes(check.reason)) return null;
  const c = check.confirmation;
  if (!c || typeof c !== "object") return null;
  const from = isoTime(c.confirmedAt);
  const until = isoTime(c.expiresAt);
  if (!Number.isFinite(from) || !Number.isFinite(until) || until <= from || until <= now) return null;
  if (typeof verify !== "function" || verify(repoId, check.id, c.expiresAt, c.confirmedAt) !== true) return null;
  const left = daysLeft(c.expiresAt, now);
  return { confirmedAt: c.confirmedAt, expiresAt: c.expiresAt, daysLeft: left, soon: left <= SOON_DAYS };
}

// confirmableOf CHECK: a `manual` check the Director could confirm (the producer marks it; the reason must
// also be on the code allowlist).
export const confirmableOf = (check) => Boolean(check && check.status === "manual" && check.confirmable === true && CONFIRMABLE_REASONS.includes(check.reason));

// summaryConfirmations: what the status board keeps of a repository's confirmed checks.
export function summaryConfirmations(checks) {
  const out = [];
  for (const c of Array.isArray(checks) ? checks : []) {
    if (!c || c.status !== "manual" || !CONFIRMABLE_REASONS.includes(c.reason) || !c.confirmation || typeof c.id !== "string") continue;
    const { confirmedAt, expiresAt } = c.confirmation;
    if (Number.isFinite(isoTime(expiresAt))) out.push({ checkId: c.id, expiresAt, ...(Number.isFinite(isoTime(confirmedAt)) ? { confirmedAt } : {}) });
  }
  return out;
}

// held: whether one kept confirmation still counts now ({counted, soon}).
export function held(entry, { repoId, verify, now = Date.now() }) {
  const until = isoTime(entry && entry.expiresAt);
  if (!Number.isFinite(until) || until <= now || typeof verify !== "function") return { counted: false, soon: false };
  if (verify(repoId, entry.checkId, entry.expiresAt, entry.confirmedAt) !== true) return { counted: false, soon: false };
  return { counted: true, soon: daysLeft(entry.expiresAt, now) <= SOON_DAYS };
}

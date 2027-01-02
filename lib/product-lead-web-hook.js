#!/usr/bin/env node
// The Product Lead session's web hook: PreToolUse for every MCP tool (matcher mcp__.*), PostToolUse for the two web
// tools (lib/product-lead-web.js writes the settings). Node built-ins, the shared web policy and the shared hook
// I/O only. Usage, as the generated settings run it:
//   '<node>' '<studio>/lib/product-lead-web-hook.js' '<state>/product-lead/<name>/web' || exit 2
//
// Fail closed: no permission rule allows the two web tools, so a call runs only when this hook answers allow. An
// error exits 2, which the settings' `|| exit 2` keeps, and Claude Code refuses the call. The decision runs in a
// child process (lib/web-hook-io.js runHook): when it has not answered in WEB_HOOK_DEADLINE_MS, whatever it waits
// on, it is killed and the call is denied. Should the hook itself not answer within the settings' timeout, the
// call would go to the permission flow, and the settings' PermissionRequest hook (a fixed printf, no files, no
// node) denies every MCP permission request, so it ends as a refusal, not a prompt. The policy file and this
// hook are in the studio checkout, and the session's records in the state folder: the Product Lead can write
// neither (Edit deny rules, and its sandbox writes only the worktree).
//
// PreToolUse:  mcp__studio-search__search  a query queryProblem() accepts (never six words in a row from the
//                                          product's brief, spec or architecture), under the session and day caps;
//              mcp__studio-fetch__fetch    an exact address from this session's own search results, or a page on a
//                                          documentation host (leadFetchProblem), never a local address, under
//                                          the caps; the normalised address is what the page reader gets
//                                          (updatedInput);
//              any other MCP tool          denied.
// The session's character budget holds exactly: before an allowed call, under the quota lock, the hook reserves
// an allowance of min(caps.pageChars, what is left) characters (refused below MIN_ALLOWANCE) against the call's
// tool_use_id; a page read gets max_length set to at most that allowance (updatedInput), also when it gave none.
// PostToolUse: the response is cut to the call's allowance (updatedMCPToolOutput, checked with Claude Code
//              2.1.352), and the reservation is settled to the characters it actually brought in; the addresses a
//              search returned (at most SEARCH_LINKS_MAX per search, caps.searchLinks in all), only when it
//              succeeded, from the text as cut.
// Every decision is a line of <web>/log.jsonl (studio product web-log <name>): time, session, tool, query or
// address, decision and why. A query or address refused for an email or a secret shape is logged as withheld.
import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { briefRuns, extractUrls, leadFetchProblem, normaliseUrl, queryProblem, responseFailed, responseText, SEARCH_LINKS_MAX } from "./web-policy.js";
import { secretKind } from "./secret-shapes.js";
import { readSeen, recordSeen } from "./seen-urls.js";
import { appendText, countLines, decide, fetchInputProblem, readFileCapped, readRecords, runHook, searchInputProblem, toolInput, withLock } from "./web-hook-io.js";
import { CAP_LIMITS, FETCH_TOOL, LOG_FILE, LOG_KEEP, LOG_ROTATE_BYTES, SEARCH_TOOL, SESSION_RE, WEB_HOOK_DEADLINE_MS } from "./product-lead-web.js";

const PLAIN = /^\/[A-Za-z0-9_.\/+@:-]+$/;
const DOC_BYTES = 1024 * 1024; // a full brief is up to about 480 KB
const LABEL = "Product Lead web hook";
const TOPIC = "what you need to know";
const SOURCE = "the product's brief, spec or architecture";

function plainDir(p, what) {
  if (typeof p !== "string" || !PLAIN.test(p) || p.split("/").some((s) => s === ".." || s === ".")) throw new Error(`not a ${what}`);
  const st = lstatSync(p);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`not a ${what}`);
  return p;
}

/** loadSession(webDir) -> the session's settings from hook.json (written by studio product start). */
export function loadSession(webDir) {
  plainDir(webDir, "web folder");
  const h = JSON.parse(readFileCapped(join(webDir, "hook.json"), 64 * 1024));
  if (!h || h.v !== 1 || typeof h.session !== "string" || !SESSION_RE.test(h.session)) throw new Error("hook.json names no session");
  if (!Array.isArray(h.hosts) || !h.hosts.every((x) => typeof x === "string") || !Array.isArray(h.docs) || !h.docs.every((d) => typeof d === "string" && /^docs\/products\/[a-z0-9-]+\/[a-z]+\.md$/.test(d))) throw new Error("hook.json is not a web session");
  const caps = {};
  for (const [k, max] of Object.entries(CAP_LIMITS)) {
    if (!Number.isSafeInteger(h.caps?.[k]) || h.caps[k] < 1 || h.caps[k] > max) throw new Error(`hook.json has no cap ${k}`);
    caps[k] = h.caps[k];
  }
  const sdir = plainDir(join(webDir, "sessions", h.session), "session folder");
  return { session: h.session, worktree: h.worktree, docs: h.docs, hosts: new Set(h.hosts), caps, sdir, webDir };
}

/**
 * docRuns(worktree, docs) -> the six-word runs of the product's documents as they are now. A missing document
 * adds nothing; a document or folder on the way that is a link, a document that is not a regular file (a named
 * pipe, a device, a folder), or one over DOC_BYTES, is an error (so the search is refused: the hook never reads
 * through a link the Product Lead made, and never waits on a pipe it made).
 */
export function docRuns(worktree, docs) {
  plainDir(worktree, "worktree");
  let text = "";
  for (const rel of docs) {
    let p = worktree;
    let missing = false;
    const parts = rel.split("/");
    for (const [i, part] of parts.entries()) {
      p = join(p, part);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) {
        missing = true;
        break;
      }
      if (st.isSymbolicLink()) throw new Error(`${rel} is a link`);
      if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) throw new Error(`${rel} is not a regular file in plain folders`);
    }
    if (!missing) text += `\n\n${readFileCapped(p, DOC_BYTES)}`;
  }
  return briefRuns(text);
}

function dayDir(webDir, now) {
  const d = join(webDir, "days", new Date(now).toISOString().slice(0, 10));
  mkdirSync(d, { recursive: true, mode: 0o700 });
  plainDir(d, "day folder");
  return d;
}

// logged(s): a query or address as the log keeps it: withheld when it holds an email address or a secret shape.
const logged = (s) => {
  const t = String(s ?? "").slice(0, 2100);
  return /@/.test(t) || secretKind(t) ? "[withheld: it looked like an email address or a secret]" : t;
};

// The product's quota lock: every count, check and update of the session and day records (and the characters
// read), and every write of the web log, happens under it, so two calls at once never both pass a cap, a refused
// call takes nothing, and the log is rotated once when it crosses its size (two hooks never rotate it twice and
// lose a whole log). Never taken while held: callers run appendLog outside quota().
const quota = (webDir, fn) => withLock(join(webDir, "quota.lock"), fn);

/**
 * appendLog(webDir, record): one line of the Director's web log (0600), under the quota lock; at 2 MB the file
 * is rotated, the older ones kept as log.jsonl.1 to .LOG_KEEP. A session's log lines are bounded (its caps, and
 * at most REFUSAL_CAP + 1 refusals), so it cannot rotate the audit away by itself.
 */
export function appendLog(webDir, record) {
  quota(webDir, () => appendLogLocked(webDir, record));
}

function appendLogLocked(webDir, record) {
  const file = join(webDir, LOG_FILE);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error("the web log is not a plain file");
  if (st && st.size > LOG_ROTATE_BYTES) {
    for (let i = LOG_KEEP - 1; i >= 1; i--) {
      if (lstatSync(`${file}.${i}`, { throwIfNoEntry: false })?.isFile()) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    }
    renameSync(file, `${file}.1`);
  }
  appendText(file, `${JSON.stringify(record)}\n`);
}

// refusal(s, webDir, entry): under the quota lock, count one refusal in the session's record and log it; the
// REFUSAL_CAP-th refusal after that is logged once as the cap, and later ones are neither counted nor logged.
export const REFUSAL_CAP = 50;
export const REFUSAL_CAP_WHY = `this session reached its limit of ${REFUSAL_CAP} refused web calls; every further web call is refused, and not logged`;
function refusal(s, webDir, entry) {
  quota(webDir, () => {
    const file = join(s.sdir, "refused.jsonl");
    const n = countLines(file);
    if (n > REFUSAL_CAP) return;
    if (n === REFUSAL_CAP) {
      appendText(file, `${JSON.stringify({ ts: entry.ts, cap: true })}\n`);
      appendLogLocked(webDir, { ...entry, why: REFUSAL_CAP_WHY });
      return;
    }
    appendText(file, `${JSON.stringify({ ts: entry.ts })}\n`);
    appendLogLocked(webDir, entry);
  });
}
const refusalCapReached = (s) => countLines(join(s.sdir, "refused.jsonl")) > REFUSAL_CAP;

// underCap(pairs, record): under the quota lock, true and the record appended to each (session, day) file when
// every one is below its cap; false, and nothing appended, otherwise.
function underCap(pairs, record) {
  if (pairs.some(([file, cap]) => countLines(file) >= cap)) return false;
  for (const [file] of pairs) appendText(file, `${JSON.stringify(record)}\n`);
  return true;
}

// The character ledger (chars.jsonl): {id, chars, at} reserves chars for a call before it runs; {id, settle: true,
// chars} (zero or negative) gives back what the call did not use. Its sum is what the session has read or may
// still be reading, never more than caps.sessionChars. A failed call (PostToolUseFailure) settles to the length
// of its error text, and a reservation unsettled after RESERVATION_MS is given back in full (a late answer for it
// is then cut to nothing). Only one settling line per call, never giving back more than was reserved.
export const MIN_ALLOWANCE = 500;
export const RESERVATION_MS = 120_000;
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const charsUsed = (s) => `this session has read its ${s.caps.sessionChars} characters from the web; go on without it, or tell the Director`;
const ledger = (s) => join(s.sdir, "chars.jsonl");
const sumChars = (records) => records.reduce((n, r) => n + (Number.isSafeInteger(r?.chars) ? r.chars : 0), 0);

// reserve(s, id, want): under the quota lock, the allowance for one call (null: too little left).
function reserve(s, id, want, now) {
  expire(s, now);
  const records = readRecords(ledger(s));
  const left = s.caps.sessionChars - sumChars(records);
  const allowance = Math.min(want, left);
  if (allowance < Math.min(MIN_ALLOWANCE, want) || allowance <= 0) return null;
  return { allowance, record: { id, chars: allowance, at: now } };
}

// expire(s, now): under the quota lock, give back every reservation older than RESERVATION_MS that has no
// settling line (a reservation without a time counts as old).
function expire(s, now) {
  const records = readRecords(ledger(s));
  const settled = new Set(records.filter((r) => r?.settle === true).map((r) => r.id));
  const stale = records.filter((r) => r?.settle !== true && typeof r?.id === "string" && Number.isSafeInteger(r.chars) && r.chars > 0 && !settled.has(r.id) && !(Number.isSafeInteger(r.at) && now - r.at < RESERVATION_MS));
  if (stale.length) appendText(ledger(s), stale.map((r) => `${JSON.stringify({ id: r.id, settle: true, chars: -r.chars, expired: true })}\n`).join(""));
}

// settle(s, id, got): under the quota lock, the call's allowance (0 when it has none, or was settled already)
// and the settling line written: allowance - min(got, allowance) given back.
function settle(s, id, got) {
  const records = readRecords(ledger(s));
  const mine = TOOL_USE_ID.test(String(id ?? "")) ? records.filter((r) => r?.id === id) : [];
  const held = mine.find((r) => r.settle !== true && Number.isSafeInteger(r.chars) && r.chars > 0);
  if (!held || mine.some((r) => r.settle === true)) return 0;
  appendText(ledger(s), `${JSON.stringify({ id, settle: true, chars: Math.min(got, held.chars) - held.chars })}\n`);
  return held.chars;
}

/** preToolUse(event, webDir, now) -> the hook's answer object. */
export function preToolUse(ev, webDir, now = Date.now()) {
  const s = loadSession(webDir);
  const tool = ev?.tool_name;
  const input = toolInput(ev);
  const ts = new Date(now).toISOString();
  const kind = tool === SEARCH_TOOL ? "search" : tool === FETCH_TOOL ? "fetch" : "other";
  const what = kind === "search" ? { query: logged(input?.query) } : kind === "fetch" ? { url: logged(input?.url) } : { name: String(tool).slice(0, 80) };
  const deny = (why) => {
    refusal(s, webDir, { ts, session: s.session, tool: kind, ...what, decision: "refused", why: why.slice(0, 200) });
    return decide("deny", why);
  };
  if (refusalCapReached(s)) return decide("deny", REFUSAL_CAP_WHY);
  if (kind === "other") return deny("the Product Lead's only MCP tools are the harness's web search and page reader; tell the Director if you need another (studio notify)");
  if (!input) return deny("the tool input is not an object");
  const id = ev?.tool_use_id;
  if (typeof id !== "string" || !TOOL_USE_ID.test(id)) return deny("the call has no tool_use_id the character budget can be kept against");
  const day = dayDir(webDir, now);
  if (kind === "search") {
    const bad = searchInputProblem(input) ?? queryProblem(input.query, { runs: docRuns(s.worktree, s.docs), topic: TOPIC, source: SOURCE });
    if (bad) return deny(bad);
    const over = quota(webDir, () => {
      const r = reserve(s, id, s.caps.pageChars, now);
      if (!r) return charsUsed(s);
      if (!underCap([[join(s.sdir, "searches.jsonl"), s.caps.searchesPerSession], [join(day, "searches.jsonl"), s.caps.searchesPerDay]], { ts, session: s.session })) {
        return `the web search limit (${s.caps.searchesPerSession} a session, ${s.caps.searchesPerDay} a day) is used up; go on without it, or tell the Director`;
      }
      appendText(ledger(s), `${JSON.stringify(r.record)}\n`);
      return null;
    });
    if (over) return deny(over);
    appendLog(webDir, { ts, session: s.session, tool: kind, ...what, decision: "allowed" });
    return decide("allow", "a search within the Product Lead's web limits");
  }
  const bad = fetchInputProblem(input, s.caps.pageChars);
  if (bad) return deny(bad);
  const why = leadFetchProblem(input.url, readSeen(join(s.sdir, "seen.jsonl")), s.hosts);
  if (why) return deny(why);
  const url = normaliseUrl(input.url);
  let maxLength = 0;
  const over = quota(webDir, () => {
    const r = reserve(s, id, input.max_length ?? s.caps.pageChars, now);
    if (!r) return charsUsed(s);
    if (!underCap([[join(s.sdir, "fetches.jsonl"), s.caps.fetchesPerSession], [join(day, "fetches.jsonl"), s.caps.fetchesPerDay]], { ts, session: s.session, url })) {
      return `the page limit (${s.caps.fetchesPerSession} a session, ${s.caps.fetchesPerDay} a day) is used up; go on without it, or tell the Director`;
    }
    appendText(ledger(s), `${JSON.stringify(r.record)}\n`);
    maxLength = r.allowance;
    return null;
  });
  if (over) return deny(over);
  appendLog(webDir, { ts, session: s.session, tool: kind, url, decision: "allowed" });
  return decide("allow", "a page within the Product Lead's web limits", { ...input, url, max_length: maxLength });
}

export const CUT_NOTE = "\n[cut here: the rest is over this session's web character budget]";

/**
 * postToolUse(event, webDir, now): settle what a search or a page read brought in against its allowance. Returns
 * null, or, when the response is longer than its allowance (none: 0), an answer that replaces it with its first
 * allowance characters.
 */
export function postToolUse(ev, webDir, now = Date.now()) {
  const s = loadSession(webDir);
  const tool = ev?.tool_name;
  if (tool !== SEARCH_TOOL && tool !== FETCH_TOOL) return null;
  // A response with no text the hook can read (an unknown shape) counts as unreadable: it is replaced by the note
  // alone, never passed through.
  const extracted = responseText(ev?.tool_response);
  const unknown = extracted === "" && !emptyResponse(ev?.tool_response);
  const full = unknown ? "" : extracted;
  const failed = unknown || responseFailed(ev?.tool_response);
  const ts = new Date(now).toISOString();
  let text = full;
  quota(webDir, () => {
    const allowance = settle(s, ev?.tool_use_id, full.length);
    text = full.slice(0, allowance);
    if (tool === SEARCH_TOOL && !failed) recordSeen(join(s.sdir, "seen.jsonl"), extractUrls(text, SEARCH_LINKS_MAX), "search", s.caps.searchLinks);
  });
  if (tool === SEARCH_TOOL) {
    appendLog(webDir, { ts, session: s.session, tool: "search", query: logged(ev?.tool_input?.query), decision: failed ? "failed" : "read", chars: text.length });
  } else {
    appendLog(webDir, { ts, session: s.session, tool: "fetch", url: logged(normaliseUrl(ev?.tool_input?.url) ?? ev?.tool_input?.url), decision: failed ? "failed" : "read", chars: text.length });
  }
  if (text.length === full.length && !unknown) return null;
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: `${text}${CUT_NOTE}` }] } };
}

// emptyResponse(r): nothing at all came back (no text and nothing else), as opposed to a shape the hook cannot read.
const emptyResponse = (r) => r === undefined || r === null || r === "" || (Array.isArray(r) && r.length === 0) || (typeof r === "object" && !Array.isArray(r) && Array.isArray(r.content) && r.content.length === 0 && Object.keys(r).every((k) => ["content", "isError", "is_error"].includes(k)));

/**
 * postToolUseFailure(event, webDir, now): a web call that failed (its server answered an error or went away) is
 * settled to the length of the error text Claude Code shows the model, and logged as failed. Returns null.
 */
export function postToolUseFailure(ev, webDir, now = Date.now()) {
  const s = loadSession(webDir);
  const tool = ev?.tool_name;
  if (tool !== SEARCH_TOOL && tool !== FETCH_TOOL) return null;
  const err = typeof ev?.error === "string" ? ev.error : "";
  const ts = new Date(now).toISOString();
  quota(webDir, () => settle(s, ev?.tool_use_id, err.length));
  const what = tool === SEARCH_TOOL ? { tool: "search", query: logged(ev?.tool_input?.query) } : { tool: "fetch", url: logged(normaliseUrl(ev?.tool_input?.url) ?? ev?.tool_input?.url) };
  appendLog(webDir, { ts, session: s.session, ...what, decision: "failed", chars: 0 });
  return null;
}

runHook(import.meta.url, LABEL, (ev) => {
  const webDir = process.argv[2];
  if (ev?.hook_event_name === "PreToolUse") return preToolUse(ev, webDir);
  if (ev?.hook_event_name === "PostToolUse") return postToolUse(ev, webDir);
  if (ev?.hook_event_name === "PostToolUseFailure") return postToolUseFailure(ev, webDir);
  throw new Error("unexpected hook event");
}, { deadlineMs: WEB_HOOK_DEADLINE_MS });

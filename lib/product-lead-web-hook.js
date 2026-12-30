#!/usr/bin/env node
// The Product Lead session's web hook: PreToolUse for every MCP tool (matcher mcp__.*), PostToolUse for the two web
// tools (lib/product-lead-web.js writes the settings). Node built-ins, the shared web policy and the shared hook
// I/O only. Usage, as the generated settings run it:
//   '<node>' '<studio>/lib/product-lead-web-hook.js' '<state>/product-lead/<name>/web' || exit 2
//
// Fail closed: no permission rule allows the two web tools, so a call runs only when this hook answers allow. An
// error exits 2, which the settings' `|| exit 2` keeps, and Claude Code refuses the call; a hook that cannot
// answer in WEB_HOOK_DEADLINE_MS answers deny itself; one killed at the settings' timeout leaves the call to the
// rules, and with none that allows it, Claude Code asks the Director at the terminal. The policy file and this
// hook are in the studio checkout, and the session's records in the state folder: the Product Lead can write
// neither (Edit deny rules, and its sandbox writes only the worktree).
//
// PreToolUse:  mcp__studio-search__search  a query queryProblem() accepts (never six words in a row from the
//                                          product's brief, spec or architecture), under the session and day caps;
//              mcp__studio-fetch__fetch    an exact address from this session's own search results, or a page on a
//                                          documentation host (leadFetchProblem), never a local address, under
//                                          the caps and the session's character budget; the normalised address is
//                                          what the page reader gets (updatedInput);
//              any other MCP tool          denied.
// PostToolUse: the addresses a search returned (at most SEARCH_LINKS_MAX per search, caps.searchLinks in all),
//              only when it succeeded; the characters every response brought in.
// Every decision is a line of <web>/log.jsonl (studio product web-log <name>): time, session, tool, query or
// address, decision and why. A query or address refused for an email or a secret shape is logged as withheld.
import { appendFileSync, lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { briefRuns, extractUrls, leadFetchProblem, normaliseUrl, queryProblem, responseFailed, responseText, SEARCH_LINKS_MAX } from "./web-policy.js";
import { secretKind } from "./secret-shapes.js";
import { readSeen, recordSeen } from "./seen-urls.js";
import { countAfterAppend, countLines, decide, fetchInputProblem, readFileCapped, readRecords, runHook, searchInputProblem, toolInput } from "./web-hook-io.js";
import { CAP_LIMITS, FETCH_TOOL, LOG_FILE, LOG_ROTATE_BYTES, SEARCH_TOOL, SESSION_RE, WEB_HOOK_DEADLINE_MS } from "./product-lead-web.js";

const PLAIN = /^\/[A-Za-z0-9_.\/+@:-]+$/;
const DOC_BYTES = 256 * 1024;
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
 * adds nothing; a document or folder on the way that is a link, or a document over DOC_BYTES, is an error (so
 * the search is refused: the hook never reads through a link the Product Lead made).
 */
export function docRuns(worktree, docs) {
  plainDir(worktree, "worktree");
  let text = "";
  for (const rel of docs) {
    let p = worktree;
    let missing = false;
    for (const part of rel.split("/")) {
      p = join(p, part);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) {
        missing = true;
        break;
      }
      if (st.isSymbolicLink()) throw new Error(`${rel} is a link`);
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

/** appendLog(webDir, record): one line of the Director's web log (0600); the file is rotated once at 2 MB. */
export function appendLog(webDir, record) {
  const file = join(webDir, LOG_FILE);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error("the web log is not a plain file");
  if (st && st.size > LOG_ROTATE_BYTES) renameSync(file, `${file}.1`);
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "a" });
}

// underCap(files, caps): append the record to each (session, day) file and refuse when any is now over its cap;
// a file already at its cap is refused without a new line, so a refused loop does not grow it.
function underCap(pairs, record) {
  for (const [file, cap] of pairs) if (countLines(file) >= cap) return false;
  let ok = true;
  for (const [file, cap] of pairs) if (countAfterAppend(file, record) > cap) ok = false;
  return ok;
}

const sumChars = (file) => readRecords(file).reduce((n, r) => n + (Number.isSafeInteger(r?.chars) && r.chars > 0 ? r.chars : 0), 0);

/** preToolUse(event, webDir, now) -> the hook's answer object. */
export function preToolUse(ev, webDir, now = Date.now()) {
  const s = loadSession(webDir);
  const tool = ev?.tool_name;
  const input = toolInput(ev);
  const ts = new Date(now).toISOString();
  const kind = tool === SEARCH_TOOL ? "search" : tool === FETCH_TOOL ? "fetch" : "other";
  const what = kind === "search" ? { query: logged(input?.query) } : kind === "fetch" ? { url: logged(input?.url) } : { name: String(tool).slice(0, 80) };
  const deny = (why) => {
    appendLog(webDir, { ts, session: s.session, tool: kind, ...what, decision: "refused", why: why.slice(0, 200) });
    return decide("deny", why);
  };
  if (kind === "other") return deny("the Product Lead's only MCP tools are the harness's web search and page reader; tell the Director if you need another (studio notify)");
  if (!input) return deny("the tool input is not an object");
  const day = dayDir(webDir, now);
  if (kind === "search") {
    const bad = searchInputProblem(input) ?? queryProblem(input.query, { runs: docRuns(s.worktree, s.docs), topic: TOPIC, source: SOURCE });
    if (bad) return deny(bad);
    if (!underCap([[join(s.sdir, "searches.jsonl"), s.caps.searchesPerSession], [join(day, "searches.jsonl"), s.caps.searchesPerDay]], { ts, session: s.session })) {
      return deny(`the web search limit (${s.caps.searchesPerSession} a session, ${s.caps.searchesPerDay} a day) is used up; go on without it, or tell the Director`);
    }
    appendLog(webDir, { ts, session: s.session, tool: kind, ...what, decision: "allowed" });
    return decide("allow", "a search within the Product Lead's web limits");
  }
  const bad = fetchInputProblem(input, s.caps.pageChars);
  if (bad) return deny(bad);
  if (sumChars(join(s.sdir, "chars.jsonl")) >= s.caps.sessionChars) return deny(`this session has read its ${s.caps.sessionChars} characters from the web; go on without it, or tell the Director`);
  const why = leadFetchProblem(input.url, readSeen(join(s.sdir, "seen.jsonl")), s.hosts);
  if (why) return deny(why);
  const url = normaliseUrl(input.url);
  if (!underCap([[join(s.sdir, "fetches.jsonl"), s.caps.fetchesPerSession], [join(day, "fetches.jsonl"), s.caps.fetchesPerDay]], { ts, session: s.session, url })) {
    return deny(`the page limit (${s.caps.fetchesPerSession} a session, ${s.caps.fetchesPerDay} a day) is used up; go on without it, or tell the Director`);
  }
  appendLog(webDir, { ts, session: s.session, tool: kind, url, decision: "allowed" });
  return decide("allow", "a page within the Product Lead's web limits", { ...input, url });
}

/** postToolUse(event, webDir, now): record what a search or a page read brought in. Returns null. */
export function postToolUse(ev, webDir, now = Date.now()) {
  const s = loadSession(webDir);
  const tool = ev?.tool_name;
  if (tool !== SEARCH_TOOL && tool !== FETCH_TOOL) return null;
  const text = responseText(ev?.tool_response);
  const failed = responseFailed(ev?.tool_response);
  const ts = new Date(now).toISOString();
  countAfterAppend(join(s.sdir, "chars.jsonl"), { ts, chars: text.length });
  if (tool === SEARCH_TOOL) {
    if (!failed) recordSeen(join(s.sdir, "seen.jsonl"), extractUrls(text, SEARCH_LINKS_MAX), "search", s.caps.searchLinks);
    appendLog(webDir, { ts, session: s.session, tool: "search", query: logged(ev?.tool_input?.query), decision: failed ? "failed" : "read", chars: text.length });
  } else {
    appendLog(webDir, { ts, session: s.session, tool: "fetch", url: logged(normaliseUrl(ev?.tool_input?.url) ?? ev?.tool_input?.url), decision: failed ? "failed" : "read", chars: text.length });
  }
  return null;
}

runHook(import.meta.url, LABEL, (ev) => {
  const webDir = process.argv[2];
  if (ev?.hook_event_name === "PreToolUse") return preToolUse(ev, webDir);
  if (ev?.hook_event_name === "PostToolUse") return postToolUse(ev, webDir);
  throw new Error("unexpected hook event");
}, { deadlineMs: WEB_HOOK_DEADLINE_MS });

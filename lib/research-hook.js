#!/usr/bin/env node
// The research session's PreToolUse and PostToolUse hook (lib/research.js). Node built-ins and the shared web
// policy (lib/web-policy.js) only. Usage, as the generated settings run it:
//   '<node>' '<studio>/lib/research-hook.js' '<run folder>' || exit 2
//
// Fail closed by construction: the two web tools are NOT in the session's permissions.allow, and the session runs
// in dontAsk mode, so a tool call runs only when this hook answers permissionDecision "allow". A hook that fails,
// is killed, times out or prints nothing leaves the call denied (and `|| exit 2` makes a failure a block).
//
// PreToolUse:  mcp__duckduckgo__search  allowed while under the search cap, for a query queryProblem() accepts;
//              mcp__fetch__fetch        allowed while under the fetch cap, only for an exact URL seen in this run
//                                       (search results, or links on a page read in this run), known arguments only;
//              anything else            denied (the runner also stops the run on it).
// PostToolUse: records the URLs a search returned and the links on a page that was read (seen.jsonl), and the
//              pages read (opened.jsonl), only when the call succeeded; a fetch that failed is recorded as not
//              read (failed.jsonl), and nothing in its response is accepted as a link.
// Every count is an append to a JSON-lines file followed by a count of its lines, so two calls at once can only
// both be refused at the cap, never both let through.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { briefRuns, extractUrls, fetchProblem, normaliseUrl, PAGE_LINKS_MAX, queryProblem, responseFailed, responseText, RUN_PAGE_LINKS_MAX, SEARCH_LINKS_MAX } from "./web-policy.js";
import { readSeen, recordSeen } from "./seen-urls.js";
import { countAfterAppend, decide, fetchInputProblem, FETCH_MAX_LENGTH, readFileCapped, runHook, searchInputProblem, SEARCH_MAX_RESULTS, toolInput, withLock } from "./web-hook-io.js";

export { countAfterAppend, FETCH_MAX_LENGTH, SEARCH_MAX_RESULTS };
export const SEARCH_TOOL = "mcp__duckduckgo__search";
export const FETCH_TOOL = "mcp__fetch__fetch";
export const TOOLS = Object.freeze([SEARCH_TOOL, FETCH_TOOL]);
const PLAIN = /^\/[A-Za-z0-9_.\/+@:-]+$/;

/** loadRun(dir) -> { caps: {searches, fetches}, runs }: the run's settings the harness wrote (hook.json, brief.txt). */
export function loadRun(dir) {
  if (typeof dir !== "string" || !PLAIN.test(dir) || dir.split("/").some((s) => s === ".." || s === ".")) throw new Error("not a run folder");
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("not a run folder");
  const cfg = JSON.parse(readFileCapped(join(dir, "hook.json"), 4096));
  const caps = { searches: cfg?.caps?.searches, fetches: cfg?.caps?.fetches };
  if (![caps.searches, caps.fetches].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 200)) throw new Error("hook.json has no caps");
  return { caps, runs: briefRuns(readFileCapped(join(dir, "brief.txt"), 256 * 1024)) };
}

/** preToolUse(event, dir) -> the hook's answer object. Pure but for the run folder's files. */
export function preToolUse(ev, dir) {
  const run = loadRun(dir);
  const tool = ev?.tool_name;
  const input = toolInput(ev);
  const now = new Date().toISOString();
  if (!TOOLS.includes(tool) || !input) {
    countAfterAppend(join(dir, "refused.jsonl"), { ts: now, tool: String(tool).slice(0, 80) });
    return decide("deny", "the Market Analyst session has two tools only: the web search and the page reader");
  }
  if (tool === SEARCH_TOOL) {
    const bad = searchInputProblem(input);
    if (bad) return decide("deny", bad);
    const why = queryProblem(input.query, { runs: run.runs });
    if (why) return decide("deny", why);
    const n = countAfterAppend(join(dir, "searches.jsonl"), { ts: now, query: input.query });
    if (n > run.caps.searches) return decide("deny", `the search limit of this run (${run.caps.searches}) is used up; write the document now`);
    return decide("allow", "a search within the research limits");
  }
  const bad = fetchInputProblem(input);
  if (bad) return decide("deny", bad);
  const why = fetchProblem(input.url, readSeen(join(dir, "seen.jsonl")));
  if (why) return decide("deny", why);
  const url = normaliseUrl(input.url);
  const n = countAfterAppend(join(dir, "fetches.jsonl"), { ts: now, url });
  if (n > run.caps.fetches) return decide("deny", `the page limit of this run (${run.caps.fetches}) is used up; write the document now`);
  return decide("allow", "an address seen in this run, within the research limits", { ...input, url });
}

/** postToolUse(event, dir): record what a search or a page read made visible. Returns null (nothing to say). */
export function postToolUse(ev, dir) {
  loadRun(dir);
  const tool = ev?.tool_name;
  const text = responseText(ev?.tool_response);
  const failed = responseFailed(ev?.tool_response);
  // recordSeen reads the record, then appends what still fits its caps: under the run's lock, so two responses
  // at once never both fit into the same room.
  const seen = (urls, from, max) => withLock(join(dir, "seen.lock"), () => recordSeen(join(dir, "seen.jsonl"), urls, from, max));
  if (tool === SEARCH_TOOL) {
    if (!failed) seen(extractUrls(text, SEARCH_LINKS_MAX), "search");
  } else if (tool === FETCH_TOOL) {
    const url = normaliseUrl(ev?.tool_input?.url);
    if (failed) {
      if (url) countAfterAppend(join(dir, "failed.jsonl"), { url });
    } else {
      if (url) countAfterAppend(join(dir, "opened.jsonl"), { url });
      seen(extractUrls(text, PAGE_LINKS_MAX), "page", RUN_PAGE_LINKS_MAX);
    }
  }
  return null;
}

runHook(import.meta.url, "research hook", (ev) => {
  const dir = process.argv[2];
  if (ev?.hook_event_name === "PreToolUse") return preToolUse(ev, dir);
  if (ev?.hook_event_name === "PostToolUse") return postToolUse(ev, dir);
  throw new Error("unexpected hook event");
});

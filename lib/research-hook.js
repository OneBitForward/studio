#!/usr/bin/env node
// The research session's PreToolUse and PostToolUse hook (lib/research.js). Node built-ins and the shared web
// policy (lib/web-policy.js) only. Usage, as the generated settings run it:
//   '<node>' '<studio>/lib/research-hook.js' '<run folder>' || exit 2
//
// Fail closed by construction: the two web tools are NOT in the session's permissions.allow, and the session runs
// in dontAsk mode, so a tool call runs only when this hook answers permissionDecision "allow". A hook that fails,
// is killed, times out or prints nothing leaves the call denied (and `|| exit 2` makes a failure a block).
//
// PreToolUse:  mcp__duckduckgo__search  allowed for a query queryProblem() accepts (per query: length, hygiene);
//              mcp__fetch__fetch        allowed only for an exact URL seen in this run (search results, or links on
//                                       a page read in this run), known arguments only;
//              anything else            denied (the runner also stops the run on it).
// PostToolUse: records the URLs a search returned and the links on a page that was read (seen/, lib/research-seen.js), and the
//              pages read (opened.jsonl), only when the call succeeded; a fetch that failed is recorded as not
//              read (failed.jsonl), and nothing in its response is accepted as a link.
// No volume limit: a run has no cap on searches, pages read or links kept (the Director's decision of 2026-12-31
// for the Validation stage). Every record is one append to a JSON-lines file (O_APPEND, one write per line), so
// the hook never reads a record file to count it; the worker counts them once, when the run ends.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { briefRuns, extractUrls, fetchProblem, normaliseUrl, PAGE_LINKS_MAX, queryProblem, responseFailed, responseText, SEARCH_LINKS_MAX } from "./web-policy.js";
import { FULL_MESSAGE, recordSeen, seenFull, seenHas } from "./research-seen.js";
import { appendText, decide, fetchInputProblem, FETCH_MAX_LENGTH, readFileCapped, runHook, searchInputProblem, SEARCH_MAX_RESULTS, toolInput } from "./web-hook-io.js";

export { FETCH_MAX_LENGTH, SEARCH_MAX_RESULTS };
// hook.json marks a run folder the harness made; HOOK_VERSION 2 is the run without volume limits.
export const HOOK_VERSION = 2;
// fetchProblem's answer for an address not seen in this run (lib/web-policy.js); when the run's store is full it
// becomes FULL_MESSAGE, so the model knows why.
const SEARCH_FIRST = fetchProblem("https://a.invalid.example.org/", { has: () => false });
export const SEARCH_TOOL = "mcp__duckduckgo__search";
export const FETCH_TOOL = "mcp__fetch__fetch";
export const TOOLS = Object.freeze([SEARCH_TOOL, FETCH_TOOL]);
const PLAIN = /^\/[A-Za-z0-9_.\/+@:-]+$/;

/** loadRun(dir) -> { runs }: the run's settings the harness wrote (hook.json, brief.txt). */
export function loadRun(dir) {
  if (typeof dir !== "string" || !PLAIN.test(dir) || dir.split("/").some((s) => s === ".." || s === ".")) throw new Error("not a run folder");
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("not a run folder");
  const cfg = JSON.parse(readFileCapped(join(dir, "hook.json"), 4096));
  if (cfg?.v !== HOOK_VERSION) throw new Error("hook.json is not this harness's run settings");
  return { runs: briefRuns(readFileCapped(join(dir, "brief.txt"), 256 * 1024)) };
}

/** appendRecord(file, record): one JSON line appended to a plain file (never through a link); nothing is read. */
export const appendRecord = (file, record) => appendText(file, `${JSON.stringify(record)}\n`);

/** preToolUse(event, dir) -> the hook's answer object. Pure but for the run folder's files. */
export function preToolUse(ev, dir) {
  const run = loadRun(dir);
  const tool = ev?.tool_name;
  const input = toolInput(ev);
  const now = new Date().toISOString();
  if (!TOOLS.includes(tool) || !input) {
    appendRecord(join(dir, "refused.jsonl"), { ts: now, tool: String(tool).slice(0, 80) });
    return decide("deny", "the Market Analyst session has two tools only: the web search and the page reader");
  }
  if (tool === SEARCH_TOOL) {
    const bad = searchInputProblem(input);
    if (bad) return decide("deny", bad);
    const why = queryProblem(input.query, { runs: run.runs });
    if (why) return decide("deny", why);
    appendRecord(join(dir, "searches.jsonl"), { ts: now, query: input.query });
    return decide("allow", "a search query that passed the checks");
  }
  const bad = fetchInputProblem(input);
  if (bad) return decide("deny", bad);
  // The seen addresses: one shard of the run's store per lookup (lib/research-seen.js), however long the run.
  const why = fetchProblem(input.url, { has: (u) => seenHas(dir, u) });
  if (why) return decide("deny", why === SEARCH_FIRST && seenFull(dir) ? FULL_MESSAGE : why);
  const url = normaliseUrl(input.url);
  appendRecord(join(dir, "fetches.jsonl"), { ts: now, url });
  return decide("allow", "an address seen in this run", { ...input, url });
}

/** postToolUse(event, dir): record what a search or a page read made visible. Returns null (nothing to say). */
export function postToolUse(ev, dir) {
  loadRun(dir);
  const tool = ev?.tool_name;
  const text = responseText(ev?.tool_response);
  const failed = responseFailed(ev?.tool_response);
  // recordSeen checks and appends under the run's lock, so two responses at once never record an address twice.
  const seen = (urls) => recordSeen(dir, urls);
  if (tool === SEARCH_TOOL) {
    if (!failed) seen(extractUrls(text, SEARCH_LINKS_MAX));
  } else if (tool === FETCH_TOOL) {
    const url = normaliseUrl(ev?.tool_input?.url);
    if (failed) {
      if (url) appendRecord(join(dir, "failed.jsonl"), { url });
    } else {
      if (url) appendRecord(join(dir, "opened.jsonl"), { url });
      seen(extractUrls(text, PAGE_LINKS_MAX));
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

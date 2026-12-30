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
import { appendFileSync, closeSync, constants as FS, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { briefRuns, extractUrls, fetchProblem, normaliseUrl, PAGE_LINKS_MAX, queryProblem, responseFailed, responseText, RUN_PAGE_LINKS_MAX, SEARCH_LINKS_MAX } from "./web-policy.js";
import { readSeen, recordSeen } from "./seen-urls.js";

export const SEARCH_TOOL = "mcp__duckduckgo__search";
export const FETCH_TOOL = "mcp__fetch__fetch";
export const TOOLS = Object.freeze([SEARCH_TOOL, FETCH_TOOL]);
export const FETCH_MAX_LENGTH = 20000;
export const SEARCH_MAX_RESULTS = 20;
const INPUT_MAX = 16 * 1024 * 1024;
const PLAIN = /^\/[A-Za-z0-9_.\/+@:-]+$/;

function readFileCapped(file, max) {
  const fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) throw new Error(`${file} is not a plain file of at most ${max} bytes`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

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

/** countAfterAppend(file, record) -> how many records the file holds once this one is appended. */
export function countAfterAppend(file, record) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error(`${file} is not a plain file`);
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "a" });
  return readFileCapped(file, 4 * 1024 * 1024).split("\n").filter(Boolean).length;
}

// updatedInput (allow only) replaces the tool's input: the page reader gets the normalised address, so the string
// the hook checked is the string fetched (verified with Claude Code 2.1.352 in test/research-e2e.test.js).
const decide = (decision, reason, updatedInput) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason, ...(updatedInput ? { updatedInput } : {}) } });

/** preToolUse(event, dir) -> the hook's answer object. Pure but for the run folder's files. */
export function preToolUse(ev, dir) {
  const run = loadRun(dir);
  const tool = ev?.tool_name;
  const input = ev?.tool_input && typeof ev.tool_input === "object" && !Array.isArray(ev.tool_input) ? ev.tool_input : null;
  const now = new Date().toISOString();
  if (!TOOLS.includes(tool) || !input) {
    countAfterAppend(join(dir, "refused.jsonl"), { ts: now, tool: String(tool).slice(0, 80) });
    return decide("deny", "the Market Analyst session has two tools only: the web search and the page reader");
  }
  if (tool === SEARCH_TOOL) {
    const keys = Object.keys(input);
    if (keys.some((k) => !["query", "max_results", "region"].includes(k))) return decide("deny", "the search takes query, max_results and region only");
    if (input.max_results !== undefined && !(Number.isSafeInteger(input.max_results) && input.max_results >= 1 && input.max_results <= SEARCH_MAX_RESULTS)) return decide("deny", `max_results is 1 to ${SEARCH_MAX_RESULTS}`);
    if (input.region !== undefined && !(typeof input.region === "string" && /^(?:[a-z]{2}-[a-z]{2})?$/.test(input.region))) return decide("deny", 'region is a code such as "us-en", or empty');
    const why = queryProblem(input.query, { runs: run.runs });
    if (why) return decide("deny", why);
    const n = countAfterAppend(join(dir, "searches.jsonl"), { ts: now, query: input.query });
    if (n > run.caps.searches) return decide("deny", `the search limit of this run (${run.caps.searches}) is used up; write the document now`);
    return decide("allow", "a search within the research limits");
  }
  const keys = Object.keys(input);
  if (keys.some((k) => !["url", "max_length", "start_index", "raw"].includes(k))) return decide("deny", "the page reader takes url, max_length, start_index and raw only");
  if (input.max_length !== undefined && !(Number.isSafeInteger(input.max_length) && input.max_length >= 1 && input.max_length <= FETCH_MAX_LENGTH)) return decide("deny", `max_length is 1 to ${FETCH_MAX_LENGTH}`);
  if (input.start_index !== undefined && !(Number.isSafeInteger(input.start_index) && input.start_index >= 0 && input.start_index <= 10_000_000)) return decide("deny", "start_index is a character position");
  if (input.raw !== undefined && typeof input.raw !== "boolean") return decide("deny", "raw is true or false");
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
  if (tool === SEARCH_TOOL) {
    if (!failed) recordSeen(join(dir, "seen.jsonl"), extractUrls(text, SEARCH_LINKS_MAX), "search");
  } else if (tool === FETCH_TOOL) {
    const url = normaliseUrl(ev?.tool_input?.url);
    if (failed) {
      if (url) countAfterAppend(join(dir, "failed.jsonl"), { url });
    } else {
      if (url) countAfterAppend(join(dir, "opened.jsonl"), { url });
      recordSeen(join(dir, "seen.jsonl"), extractUrls(text, PAGE_LINKS_MAX), "page", RUN_PAGE_LINKS_MAX);
    }
  }
  return null;
}

async function main() {
  const dir = process.argv[2];
  const chunks = [];
  let size = 0;
  for await (const c of process.stdin) {
    size += c.length;
    if (size > INPUT_MAX) throw new Error("hook input too large");
    chunks.push(c);
  }
  const ev = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (ev?.hook_event_name === "PreToolUse") process.stdout.write(JSON.stringify(preToolUse(ev, dir)));
  else if (ev?.hook_event_name === "PostToolUse") postToolUse(ev, dir);
  else throw new Error("unexpected hook event");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(0),
    (e) => {
      process.stderr.write(`research hook: ${String(e?.message ?? e).slice(0, 200)}\n`);
      process.exit(2);
    },
  );
}

#!/usr/bin/env node
// The research session's PreToolUse, PostToolUse and PostToolUseFailure hook (lib/research.js). Node built-ins,
// the shared web policy (lib/web-policy.js) and the backend's shapes (lib/research-backend.js) only. Usage, as the
// generated settings run it:
//   '<node>' '<studio>/lib/research-hook.js' '<run folder>' || exit 2
//
// Fail closed by construction: the two web tools are NOT in the session's permissions.allow, and the session runs
// in dontAsk mode, so a tool call runs only when this hook answers permissionDecision "allow". A hook that fails,
// is killed, times out or prints nothing leaves the call denied (and `|| exit 2` makes a failure a block).
//
// PreToolUse:  WebSearch  allowed while under the search cap, for a query queryProblem() accepts and no domain
//                         filter; passed on as { query } exactly (updatedInput);
//              WebFetch   allowed while under the fetch cap, only for an exact https URL seen in this run's own
//                         search results, a public host by name that resolves to public addresses only, and a
//                         prompt in the model's own words (queryProblem's verbatim-brief rule); passed on as the
//                         normalised URL (updatedInput), so the string checked is the string fetched;
//              anything else denied (the runner also stops the run on it).
// PostToolUse: records the URLs a search returned (seen.jsonl, from its structured results only) and how many
//              searches it ran (searched.jsonl); a page that was read (opened.jsonl), or, for a redirect to another
//              host or an error code, not read (failed.jsonl). Nothing a page read returns is accepted as an
//              address: its text is a model's answer to a prompt the Market Analyst wrote.
// PostToolUseFailure: a page that could not be read (failed.jsonl).
// Every count is an append to a JSON-lines file followed by a count of its lines, so two calls at once can only
// both be refused at the cap, never both let through.
import { lookup as dnsLookup } from "node:dns/promises";
import { lstatSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { FETCH_TOOL, fetchInput, fetchRead, SEARCH_TOOL, searchInput, searchResults, TOOLS } from "./research-backend.js";
import { briefRuns, fetchProblem, normaliseUrl, queryProblem, SEARCH_LINKS_MAX, verbatimRun } from "./web-policy.js";
import { readSeen, recordSeen } from "./seen-urls.js";
import { countAfterAppend, decide, readFileCapped, runHook, withLock } from "./web-hook-io.js";

export { countAfterAppend, FETCH_TOOL, SEARCH_TOOL, TOOLS };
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

/** preToolUse(event, dir) -> the hook's answer object. Pure but for the run folder's files (no name lookup). */
export function preToolUse(ev, dir) {
  const run = loadRun(dir);
  const tool = ev?.tool_name;
  const now = new Date().toISOString();
  if (!TOOLS.includes(tool)) {
    countAfterAppend(join(dir, "refused.jsonl"), { ts: now, tool: String(tool).slice(0, 80) });
    return decide("deny", "the Market Analyst session has two tools only: the web search and the page reader");
  }
  if (tool === SEARCH_TOOL) {
    const s = searchInput(ev?.tool_input);
    if (s.problem) return decide("deny", s.problem);
    const why = queryProblem(s.query, { runs: run.runs });
    if (why) return decide("deny", why);
    const n = countAfterAppend(join(dir, "searches.jsonl"), { ts: now, query: s.query });
    if (n > run.caps.searches) return decide("deny", `the search limit of this run (${run.caps.searches}) is used up; write the document now`);
    return decide("allow", "a search within the research limits", { query: s.query });
  }
  const f = fetchInput(ev?.tool_input);
  if (f.problem) return decide("deny", f.problem);
  if (verbatimRun(f.prompt, run.runs)) return decide("deny", "the page reader's prompt says what to find in your own words; it never quotes the brief (6 or more of its words in a row)");
  const url = normaliseUrl(f.url);
  if (url && !url.startsWith("https:")) return decide("deny", "only https addresses can be read");
  const why = fetchProblem(f.url, readSeen(join(dir, "seen.jsonl")));
  if (why) return decide("deny", why.replace(", or a link on a page fetched in this session,", ""));
  const n = countAfterAppend(join(dir, "fetches.jsonl"), { ts: now, url });
  if (n > run.caps.fetches) return decide("deny", `the page limit of this run (${run.caps.fetches}) is used up; write the document now`);
  return decide("allow", "an address from this run's search results, within the research limits", { ...f, url });
}

// Addresses a page read never goes to: everything that is not the public internet (IANA special-purpose).
const PRIVATE = new BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]]) PRIVATE.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 127], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) PRIVATE.addSubnet(a, p, "ipv6");

/** privateAddress(ip) -> true when ip is not a public internet address (or not an address at all). */
export function privateAddress(ip) {
  const v = isIP(String(ip ?? ""));
  if (!v) return true;
  if (v === 4) return PRIVATE.check(ip, "ipv4");
  // An IPv4-mapped address (::ffff:a.b.c.d, or its hex form) is the IPv4 address it maps: not a rule of its own,
  // because BlockList matches IPv4 addresses against ::ffff:0:0/96.
  const m = /^::ffff:(?:0{1,4}:)?(.+)$/i.exec(ip);
  if (m) {
    if (isIP(m[1]) === 4) return PRIVATE.check(m[1], "ipv4");
    const h = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(m[1]);
    if (!h) return true;
    const n = (parseInt(h[1], 16) << 16) | parseInt(h[2], 16);
    return PRIVATE.check([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."), "ipv4");
  }
  return PRIVATE.check(ip, "ipv6");
}

/**
 * resolvesPrivate(url, lookup) -> Promise<null | reason>: the page's host name resolved now; any address that is
 * not public, or no address, refuses the read. Claude Code's page reader has no such check of its own. A name
 * that changes its answer between this lookup and the fetch (DNS rebinding) is a residual (docs/threat-model.md).
 */
export async function resolvesPrivate(url, lookup = dnsLookup) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return "not an address";
  }
  let addrs;
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    return "the page's host name does not resolve";
  }
  if (!Array.isArray(addrs) || !addrs.length) return "the page's host name does not resolve";
  if (addrs.some((a) => privateAddress(a?.address))) return "a web session never reads a local or private address";
  return null;
}

/**
 * decidePre(event, dir, lookup) -> Promise<answer>: preToolUse, then, for a page read it allowed, the name
 * lookup. A read refused at the lookup gives its place under the cap back to nobody (it stays counted).
 */
export async function decidePre(ev, dir, lookup = dnsLookup) {
  const answer = preToolUse(ev, dir);
  const out = answer.hookSpecificOutput;
  if (ev?.tool_name !== FETCH_TOOL || out.permissionDecision !== "allow") return answer;
  const why = await resolvesPrivate(out.updatedInput.url, lookup);
  if (!why) return answer;
  countAfterAppend(join(dir, "failed.jsonl"), { url: out.updatedInput.url });
  return decide("deny", why);
}

/** postToolUse(event, dir): record what a search or a page read made visible. Returns null (nothing to say). */
export function postToolUse(ev, dir) {
  loadRun(dir);
  const tool = ev?.tool_name;
  if (tool === SEARCH_TOOL) {
    if (ev?.hook_event_name === "PostToolUseFailure") return null;
    const r = searchResults(ev?.tool_response, SEARCH_LINKS_MAX);
    if (!r.ok) return null;
    countAfterAppend(join(dir, "searched.jsonl"), { count: r.count, results: r.urls.length });
    // recordSeen reads the record, then appends what still fits its caps: under the run's lock, so two responses
    // at once never both fit into the same room.
    withLock(join(dir, "seen.lock"), () => recordSeen(join(dir, "seen.jsonl"), r.urls, "search"));
  } else if (tool === FETCH_TOOL) {
    const url = normaliseUrl(ev?.tool_input?.url);
    if (url) countAfterAppend(join(dir, fetchRead(ev) ? "opened.jsonl" : "failed.jsonl"), { url });
  }
  return null;
}

runHook(import.meta.url, "research hook", (ev) => {
  const dir = process.argv[2];
  if (ev?.hook_event_name === "PreToolUse") return decidePre(ev, dir);
  if (ev?.hook_event_name === "PostToolUse" || ev?.hook_event_name === "PostToolUseFailure") return postToolUse(ev, dir);
  throw new Error("unexpected hook event");
});

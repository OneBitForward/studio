// The web policy every agent session that reaches the web through the Director's MCP servers goes through: today
// the research session (lib/research-hook.js); next, the planner's own web tools (feat/planner-web-guard, which
// is to reuse this module unchanged). Node built-ins and lib/director.js's secret shapes only.
//
// The rule that carries the weight: a page may be fetched only when its exact, normalised URL was seen in this
// session first, in a search result or on a page fetched in this session (seen()). So nothing the model makes up
// leaves the machine as a URL: not brief text in a query string, not a host of an attacker's choosing. A page
// that was fetched can only offer links it already contains. Search queries are the one thing the model writes
// that leaves the machine; queryProblem() keeps them short and free of addresses and secret shapes.
//
// What this module never does: resolve a host name. Private, loopback and link-local addresses are refused by
// the fetch server itself, at every redirect hop, with the address pinned (mcp-server-fetch without
// --allow-private-ips); a second check here, before its own lookup, would add a race and nothing else.
//
// The verbatim-brief check (BRIEF_RUN words in a row taken from the brief) is hygiene, not a boundary: it stops
// the obvious mistake of pasting the brief into a search box; a paraphrase passes, and the Director chose to let
// queries about the idea go to the search provider.
import { appendFileSync, closeSync, constants as FS, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { secretKind } from "./director.js";

export const URL_MAX = 2048;
export const QUERY_MAX = 200;
export const BRIEF_RUN = 6;
// The seen-URL file of one session: at most this many URLs are recorded, and it is read at most this large.
export const SEEN_MAX = 5000;
export const SEEN_BYTES = 4 * 1024 * 1024;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}/;

/**
 * normaliseUrl(raw) -> the URL as compared and recorded, or null when it is not one a session may fetch:
 * http or https only, no user name or password, the default port only, at most URL_MAX characters, no control
 * or invisible characters. The fragment is dropped (never sent) and the host is lowercased by the URL parser;
 * the path and query are kept exactly, so a changed query string is a different URL.
 */
export function normaliseUrl(raw) {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (!t || t.length > URL_MAX || CONTROL.test(t) || INVISIBLE.test(t)) return null;
  let u;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.port !== "" || !u.hostname) return null;
  u.hash = "";
  return u.href.length <= URL_MAX ? u.href : null;
}

// The characters a URL found in text may end with that are almost always the sentence around it.
const TRAIL = /[.,;:!?'"*_>]+$/;

/** extractUrls(text) -> the distinct normalised http(s) URLs in text (search results, fetched pages), at most `max`. */
export function extractUrls(text, max = 500) {
  const out = new Set();
  for (const m of String(text ?? "").matchAll(/https?:\/\/[^\s<>"'`\\]+/gi)) {
    let u = m[0];
    for (;;) {
      const before = u;
      u = u.replace(TRAIL, "");
      // A closing bracket without its opening one belongs to the text around the URL (markdown, prose).
      for (const [o, c] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
        if (u.endsWith(c) && u.split(c).length > u.split(o).length) u = u.slice(0, -1);
      }
      if (u === before) break;
    }
    const n = normaliseUrl(u);
    if (n) out.add(n);
    if (out.size >= max) break;
  }
  return [...out];
}

/** responseText(toolResponse) -> the text of an MCP tool response as Claude Code hands it to a PostToolUse hook. */
export function responseText(r) {
  if (typeof r === "string") return r;
  const parts = Array.isArray(r) ? r : Array.isArray(r?.content) ? r.content : [];
  return parts.map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : "")).join("\n");
}

const words = (s) => String(s ?? "").toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** briefRuns(brief) -> the set of BRIEF_RUN-word runs of the brief (for the verbatim check). */
export function briefRuns(brief) {
  const w = words(brief);
  const out = new Set();
  for (let i = 0; i + BRIEF_RUN <= w.length; i++) out.add(w.slice(i, i + BRIEF_RUN).join(" "));
  return out;
}

/** verbatimRun(text, runs) -> true when text holds BRIEF_RUN words in a row from the brief. */
export function verbatimRun(text, runs) {
  if (!runs || !runs.size) return false;
  const w = words(text);
  for (let i = 0; i + BRIEF_RUN <= w.length; i++) if (runs.has(w.slice(i, i + BRIEF_RUN).join(" "))) return true;
  return false;
}

/** queryProblem(q, { runs }) -> null when a search query may leave the machine, else why not (shown to the model). */
export function queryProblem(q, { runs } = {}) {
  if (typeof q !== "string" || !q.trim()) return "a search needs a query";
  if (q.length > QUERY_MAX) return `a search query is at most ${QUERY_MAX} characters; describe the market in a few words`;
  if (CONTROL.test(q) || INVISIBLE.test(q)) return "a search query is plain text on one line";
  if (EMAIL.test(q)) return "a search query never holds an email address";
  if (/https?:\/\//i.test(q)) return "a search query never holds a web address; fetch a URL from the search results instead";
  const k = secretKind(q);
  if (k) return `a search query never holds a ${k}`;
  if (verbatimRun(q, runs)) return `a search query describes the market in your own words; it never quotes the brief (${BRIEF_RUN} or more of its words in a row)`;
  return null;
}

// ---------- the seen-URL record of one session (a JSON-lines file in its private run folder) ----------

/** readSeen(file) -> Set of normalised URLs recorded so far; a missing file is an empty set. Never follows a link. */
export function readSeen(file) {
  let fd;
  try {
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW);
  } catch (e) {
    if (e.code === "ENOENT") return new Set();
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("the seen-URL record is not a plain file");
    const len = Math.min(st.size, SEEN_BYTES);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, off);
      if (n <= 0) break;
      off += n;
    }
    const out = new Set();
    for (const line of buf.subarray(0, off).toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        const o = JSON.parse(line);
        const n = normaliseUrl(o?.url);
        if (n) out.add(n);
      } catch {
        // a torn last line
      }
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

/** recordSeen(file, urls, from): append the URLs not yet recorded, with where they were seen ("search" | "page"). */
export function recordSeen(file, urls, from) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error("the seen-URL record is not a plain file");
  const have = readSeen(file);
  const add = urls.map(normaliseUrl).filter((u) => u && !have.has(u));
  const room = Math.max(0, SEEN_MAX - have.size);
  const lines = [...new Set(add)].slice(0, room).map((url) => `${JSON.stringify({ url, from })}\n`).join("");
  if (lines) appendFileSync(file, lines, { mode: 0o600, flag: "a" });
}

/** fetchProblem(url, seen) -> null when the URL may be fetched (seen exactly in this session), else why not. */
export function fetchProblem(url, seen) {
  const n = normaliseUrl(url);
  if (!n) return "only http and https addresses on the default port, without a user name, can be fetched";
  if (!seen.has(n)) return "only an exact address from this session's search results, or a link on a page fetched in this session, can be fetched; search first";
  return null;
}

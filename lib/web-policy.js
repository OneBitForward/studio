// The web policy every agent session with web tools goes through: the research session (lib/research-hook.js) and
// the Product Lead session (lib/product-lead-web-hook.js), both on the harness's own hash-locked MCP servers
// (lib/research-mcp.js), never the Director's. Pure checks only: no file, network or process access; its one
// import is the leaf lib/secret-shapes.js. The seen-URL record a session keeps on disk is lib/seen-urls.js.
//
// The rule that carries the weight: a page may be fetched only when its exact, normalised URL was seen in this
// session first, in a search result or on a page fetched in this session (seen()). So nothing the model makes up
// leaves the machine as a URL: not brief text in a query string, not a host of an attacker's choosing. A page
// that was fetched can only offer links it already contains. Search queries are the one thing the model writes
// that leaves the machine; queryProblem() keeps them short and free of addresses and secret shapes.
//
// What this module never does: resolve a host name. Private, loopback and link-local addresses are refused by
// the fetch server itself, at every redirect hop, with the address pinned (mcp-server-fetch without
// --allow-private-ips); a second check here, before its own lookup, would add a race and nothing else. What it
// does refuse before any lookup is an address written as one: every IP literal, a host without a dot, and the
// local-only names (localHostProblem), so a search result cannot point a session at the machine or its network.
//
// The verbatim-brief check (BRIEF_RUN words in a row taken from the brief) is hygiene, not a boundary: it stops
// the obvious mistake of pasting the brief into a search box; a paraphrase passes, and the Director chose to let
// queries about the idea go to the search provider.
import { secretKind } from "./secret-shapes.js";

export const URL_MAX = 2048;
export const QUERY_MAX = 200;
export const BRIEF_RUN = 6;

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

// How many addresses a web session may later read from: the first links of each search result and page, and of
// all pages together. Every address the model may fetch is one of these, so choosing among them carries at most
// log2(SEARCH_LINKS_MAX * searches + RUN_PAGE_LINKS_MAX) bits per page read (docs/threat-model.md). The research run
// keeps no total (lib/research-seen.js), so for it the bound is log2 of all addresses its searches returned.
export const SEARCH_LINKS_MAX = 30;
export const PAGE_LINKS_MAX = 50;
export const RUN_PAGE_LINKS_MAX = 300;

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

/**
 * responseFailed(toolResponse) -> true when the tool call did not succeed: the response is flagged as an error
 * (isError or is_error), holds no text, or its text is an error report (an MCP error, "Error...", or the fetch
 * server's "Failed to fetch ..."). A failed call made nothing visible: no page was read and no link is accepted.
 */
export function responseFailed(r) {
  if (r && typeof r === "object" && !Array.isArray(r) && (r.isError === true || r.is_error === true)) return true;
  if (Array.isArray(r) && r.some((p) => p && typeof p === "object" && (p.isError === true || p.is_error === true))) return true;
  const text = responseText(r).trim();
  return !text || /^(?:MCP error\b|Error\b|Failed to fetch\b|<tool_use_error>)/i.test(text);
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

/**
 * queryProblem(q, { runs, topic, source }) -> null when a search query may leave the machine, else why not (shown
 * to the model). topic: what a query describes ("the market"); source: what it never quotes ("the brief").
 */
export function queryProblem(q, { runs, topic = "the market", source = "the brief" } = {}) {
  if (typeof q !== "string" || !q.trim()) return "a search needs a query";
  if (q.length > QUERY_MAX) return `a search query is at most ${QUERY_MAX} characters; describe ${topic} in a few words`;
  if (CONTROL.test(q) || INVISIBLE.test(q)) return "a search query is plain text on one line";
  if (EMAIL.test(q)) return "a search query never holds an email address";
  if (/https?:\/\//i.test(q)) return "a search query never holds a web address; fetch a URL from the search results instead";
  const k = secretKind(q);
  if (k) return `a search query never holds a ${k}`;
  if (verbatimRun(q, runs)) return `a search query describes ${topic} in your own words; it never quotes ${source} (${BRIEF_RUN} or more of its words in a row)`;
  return null;
}

// Names that only ever mean this machine or its local network (RFC 6761, RFC 6762, RFC 8375, common practice).
const LOCAL_SUFFIXES = ["localhost", "local", "internal", "home.arpa", "lan", "intranet", "corp", "private"];

/**
 * localHostProblem(url) -> null when the normalised URL names a public host by name, else why not: an IP literal
 * (any, v4 or v6: the URL parser has already turned 0x7f.1, 2130706433 and the like into dotted form), a host
 * without a dot, or a local-only name (localhost, *.local, *.internal, ...). No name is resolved.
 */
export function localHostProblem(url) {
  let h;
  try {
    h = new URL(url).hostname;
  } catch {
    return "not an address";
  }
  const why = "a web session never reads a local or private address, nor one written as an IP number";
  if (h.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(h)) return why;
  const bare = h.endsWith(".") ? h.slice(0, -1) : h;
  if (!bare.includes(".")) return why;
  if (LOCAL_SUFFIXES.some((s) => bare === s || bare.endsWith(`.${s}`))) return why;
  return null;
}

/** fetchProblem(url, seen) -> null when the URL may be fetched (seen exactly in this session), else why not. */
export function fetchProblem(url, seen) {
  const n = normaliseUrl(url);
  if (!n) return "only http and https addresses on the default port, without a user name, can be fetched";
  const local = localHostProblem(n);
  if (local) return local;
  if (!seen.has(n)) return "only an exact address from this session's search results, or a link on a page fetched in this session, can be fetched; search first";
  return null;
}

// ---------- documentation hosts (the Product Lead's allowlist, config/product-lead-web.json) ----------

export const DOCS_PATH_MAX = 200;
// An exact DNS name of letters, digits and hyphens, with a dot and a letter-only top-level label: no wildcard,
// no IP, no port, no trailing dot, no user name, already in the form the URL parser gives (lowercase ASCII, so an
// internationalised name must be written in its xn-- form to match anything).
const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** validDocsHost(h) -> true when h can be an entry of the documentation allowlist (an exact host name). */
export function validDocsHost(h) {
  if (typeof h !== "string" || !HOST_RE.test(h)) return false;
  try {
    return new URL(`https://${h}/`).hostname === h && localHostProblem(`https://${h}/`) === null;
  } catch {
    return false;
  }
}

/**
 * docsUrlProblem(url, hosts) -> null when the URL is a documentation page the allowlist covers, else why not.
 * url is the address as the Product Lead wrote it (not normalised: the "as written" checks need the original);
 * the host and allowlist checks use its normalised form. https only; the host exactly one of hosts (a Set of validDocsHost names: a subdomain, a look-alike suffix, a
 * user name, a port or a trailing dot never match); no query string (search boxes and redirectors take one);
 * a path of at most DOCS_PATH_MAX characters of A-Z a-z 0-9 / . _ ~ - and %-escapes, with no empty segment
 * (//), no . or .. segment, no backslash and no escaped slash, backslash or dot (%2F %5C %2E, any case, and
 * double-encoded as %252F %255C %252E), checked on the path as written and again once normalised.
 */
export function docsUrlProblem(url, hosts) {
  const n = normaliseUrl(url);
  if (!n) return "not an address that can be read";
  const u = new URL(n);
  if (u.protocol !== "https:" || !hosts || !hosts.has(u.hostname)) return "not on a documentation host of the allowlist";
  if (n.includes("?")) return "a documentation page is read without a query string";
  if (u.pathname.length > DOCS_PATH_MAX || !/^\/(?:[A-Za-z0-9\/._~-]|%[0-9A-Fa-f]{2})*$/.test(u.pathname)) return `a documentation page has a plain path of at most ${DOCS_PATH_MAX} characters`;
  const raw = typeof url === "string" ? url : String(url ?? "");
  const rawPath = raw.trim().replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\\]*/, "").split(/[?#]/)[0];
  const odd = (path) => {
    const seg = path.split("/");
    return /%(?:25)*(?:2f|5c|2e)/i.test(path) || seg.some((x, i) => x === "." || x === ".." || (x === "" && i > 0 && i < seg.length - 1));
  };
  if (raw.includes("\\") || odd(rawPath) || odd(u.pathname)) return "a documentation page has a plain path: no empty, . or .. segments, no backslash, and no %2F, %5C or %2E";
  return null;
}

/**
 * leadFetchProblem(url, seen, hosts) -> null when the Product Lead may read the URL: an exact address from its
 * own search results in this session (seen, matched normalised), or a documentation page (docsUrlProblem, given
 * the address as written). Never a local address.
 */
export function leadFetchProblem(url, seen, hosts) {
  const n = normaliseUrl(url);
  if (!n) return "only http and https addresses on the default port, without a user name, can be read";
  const local = localHostProblem(n);
  if (local) return local;
  // The original address goes to docsUrlProblem, which checks it as written and normalises it itself.
  if (seen.has(n) || docsUrlProblem(url, hosts) === null) return null;
  return "only an exact address from this session's search results, or a page on a documentation host of the harness allowlist (https, no query string), can be read. Do not try another way: tell the Director which page you need and why (studio notify)";
}

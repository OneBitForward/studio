// Product kickoff: the STATUS.md stage tracker and the spec <-> prototype consistency check.
//
// Standalone on purpose (Node built-ins only, no other studio module), so a product repository can copy
// this file and run the same check in its own tests:
//
//   import { loadProduct, checkProduct } from "./product-check.js";
//   const problems = checkProduct(loadProduct(repoRoot, "meals"));
//
// - parseStatus(text, name): the stage tracker, or errors when it is malformed.
// - checkProduct(input): pure. Takes the spec text, map.json text, the prototype files and the status, and
//   returns a list of problems { code, where, message }. Every scan is a single forward pass (no
//   backtracking regular expressions), so hostile input costs time linear in its size.
// - loadProduct(root, name): reads those inputs from a checkout without following symbolic links.
import { closeSync, constants as FS, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join, posix } from "node:path";

export const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])$/;
export const STAGES = ["Brief", "Validation", "Spec and prototype", "Architecture", "Build", "Launch"];
// Validation is the second row: is the product worth building (lib/research.js writes the desk research, the
// Director answers go, no-go or change direction). A STATUS.md written before it existed has no such row and
// is still read: parseStatus adds the row as "not recorded" (legacy: true), outside the order rules, but only
// when Spec and prototype is already approved (a Director decision approvalProblems verifies). Otherwise a missing
// row is an error, so leaving it out can never skip the gate.
export const VALIDATION = "Validation";
// The state of a stage the tracker has no row for (only Validation, in an older STATUS.md).
export const NOT_RECORDED = "not recorded";
// "stopped": the Director answered no-go at Validation. Only Validation can be stopped; nothing after it starts
// until a new Director answer reopens it.
export const STOPPED = "stopped";
// Maintain is the sixth row. It is not a gate and never finishes; a STATUS.md written with five rows has no such row
// and is read as Maintain not started (parseStatus adds it to the stages it returns).
export const MAINTAIN = "Maintain";
// Stages the Director must approve with a recorded `studio ask` ref; the others may simply be done.
export const DIRECTOR_GATES = new Set(["Validation", "Spec and prototype", "Architecture", "Launch"]);
export const STATES = ["not started", "in progress", "waiting for Director", "changes requested", "approved", "done", STOPPED];
export const UNDECIDED = "undecided";
// fileBytes: a text file the check reads; binaryBytes: any other file (an image), the same limit the preview
// serves; totalBytes: the whole prototype, which the preview holds in memory as the snapshot it checked.
export const LIMITS = Object.freeze({ files: 500, fileBytes: 1024 * 1024, binaryBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, depth: 6, mapBytes: 256 * 1024, specBytes: 1024 * 1024 });

const ID_KIND = { S: "screen", F: "flow", R: "requirement" };
const ID_RE = /^[SFR]-\d{2,3}$/;
const STATE_RE = /^[a-z][a-z0-9-]{0,31}$/;
// A screen page: flat, lowercase, no "--" (screenshot names use "--" before a state, so names never collide).
export const PAGE_RE = /^(?!.*--)[a-z0-9][a-z0-9-]{0,62}\.html$/;
// A state inside a page (map.json "page.html#state"): lowercase, so screenshot names differ on any file system.
export const STATE_FRAGMENT_RE = /^[a-z][a-z0-9-]{0,62}$/;
const FRAGMENT_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
// The only files a prototype may contain, with the type the preview serves them as (one list for both). No
// JavaScript of any kind: the only scripts a page may load are the design system's own (DS_SCRIPTS).
export const PROTOTYPE_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
});
const TEXT_EXT = new Set([".html", ".css", ".json", ".svg"]);
const SCRIPT_EXT = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".wasm"]);
// The design system is reached only through absolute /ds/<file> URLs (studio product preview serves them from
// packages/design-system/dist as committed on origin). Any other path into the monorepo is refused.
export const DS_PREFIX = "ds";
// The design system's scripts a page may load, by exact src. Nothing else runs in a prototype.
export const DS_SCRIPTS = Object.freeze(["theme-init.js", "theme-switch.js", "copy.js"]);
const SCRIPT_SRCS = new Set(DS_SCRIPTS.map((f) => `/${DS_PREFIX}/${f}`));
const CROSS_PROJECT = new Set(["node_modules", "packages", "products", "docs", "src", "design-system"]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "data", "xlink:href", "background", "cite", "manifest", "srcset", "imagesrcset", "longdesc", "lowsrc", "dynsrc", "codebase", "classid", "archive", "profile", "usemap", "itemtype", "itemid", "icon", "attributionsrc"]);
const NAV_TAGS = { a: "href", area: "href", form: "action", button: "formaction", input: "formaction" };
// Elements that embed other documents or code, change how URLs resolve, or parse differently in HTML and SVG.
const FORBIDDEN_TAGS = {
  iframe: "embeds another document",
  frame: "embeds another document",
  frameset: "embeds other documents",
  fencedframe: "embeds another document",
  portal: "embeds another document",
  object: "embeds a plug-in or document",
  embed: "embeds a plug-in or document",
  applet: "embeds a plug-in",
  base: "changes how every link resolves",
  xmp: "is parsed as raw text",
  noembed: "is parsed as raw text",
  noframes: "is parsed as raw text",
  noscript: "is parsed differently with and without scripts",
  plaintext: "turns the rest of the page into text",
  foreignobject: "embeds HTML inside SVG",
  set: "animates attributes (it can rewrite a link)",
  animate: "animates attributes (it can rewrite a link)",
  animatemotion: "animates attributes",
  animatetransform: "animates attributes",
  animatecolor: "animates attributes",
  discard: "changes the document over time",
};
const FORBIDDEN_ATTRS = {
  srcdoc: "embeds a document",
  ping: "sends a request when a link is followed",
  download: "starts a download",
  "xml:base": "changes how links resolve",
};
const COLON_ATTRS = new Set(["xlink:href", "xmlns:xlink", "xml:lang", "xml:space"]);
// Namespace declarations name these fixed URIs; nothing fetches them.
const NAMESPACES = new Set(["http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink", "http://www.w3.org/1999/xhtml", "http://www.w3.org/1998/Math/MathML"]);
const META_NAMES = new Set(["viewport", "description", "color-scheme", "theme-color", "robots"]);
// The raw-text elements: the HTML parser reads their content as text, an SVG parser as markup. Their content
// may not contain "<" at all, so both readings agree.
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
const REMOTE_VALUE = /^[\u0000-\u0020]*(?:\/\/|(?:https?|wss?|ftp|file|data|javascript|vbscript|blob|filesystem):)/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REF_RE = /^Q-\d{1,9}$/;

const problem = (code, where, message) => ({ code, where, message });
const ext = (p) => {
  const i = p.lastIndexOf(".");
  return i > p.lastIndexOf("/") ? p.slice(i).toLowerCase() : "";
};
// Printable: control, bidi and invisible characters become spaces, so a file name or id in a message cannot
// rewrite the terminal line.
export const shown = (s, max = 80) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, " ").slice(0, max);

// ---------- STATUS.md ----------

function tableCells(line) {
  const t = line.trim();
  if (!t.startsWith("|") || !t.endsWith("|") || t.length < 2) return null;
  return t.slice(1, -1).split("|").map((c) => c.trim());
}

function validDate(s) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// parseStatus(text, name) -> { ok, errors, fields: {product, character, accent, branch}, stages: [{stage, state, date, approval, legacy?}], current, stopped }
// stopped: the Director answered no-go at Validation (current stays "Validation").
export function parseStatus(text, name) {
  const errors = [];
  const fields = {};
  const stages = [];
  const FIELD_KEYS = { product: "product", character: "character", accent: "accent", branch: "branch" };
  if (typeof text !== "string") return { ok: false, errors: ["STATUS.md is missing"], fields, stages, current: null };
  if (text.length > 64 * 1024) return { ok: false, errors: ["STATUS.md is larger than 64 KB"], fields, stages, current: null };
  let inStageTable = false;
  for (const line of text.split("\n")) {
    const cells = tableCells(line);
    if (!cells) {
      inStageTable = false;
      continue;
    }
    const key = cells[0].toLowerCase();
    if (key === "stage") inStageTable = true;
    if (cells.length === 2 && Object.hasOwn(FIELD_KEYS, key)) {
      if (Object.hasOwn(fields, key)) errors.push(`field ${cells[0]} appears twice`);
      fields[key] = cells[1].replace(/^`|`$/g, "");
      continue;
    }
    const stage = [...STAGES, MAINTAIN].find((s) => s.toLowerCase() === key);
    if (!stage) {
      // A row in the stage table that is not a stage name (a typo) is an error, never dropped silently.
      if (inStageTable && key !== "stage" && !cells.every((c) => /^:?-+:?$/.test(c))) errors.push(`unknown stage ${shown(cells[0], 40)}: the stage table lists ${STAGES.join(", ")} and ${MAINTAIN}`);
      continue;
    }
    if (cells.length !== 4) {
      errors.push(`stage ${stage}: needs four columns (Stage, State, Date, Director approval)`);
      continue;
    }
    stages.push({ stage, state: cells[1], date: cells[2], approval: cells[3] });
  }
  if (name !== undefined && fields.product !== name) errors.push(`field Product must be ${name}`);
  for (const k of ["character", "accent"]) {
    if (!fields[k]) errors.push(`field ${k[0].toUpperCase()}${k.slice(1)} is missing (a design-system value or ${UNDECIDED})`);
    else if (!/^[a-z]{1,20}$/.test(fields[k])) errors.push(`field ${k} must be one lowercase word`);
  }
  const seen = stages.map((s) => s.stage);
  // Validation and Maintain are optional rows (older trackers); every other stage is required, once, in order.
  const hasV = seen.includes(VALIDATION);
  const want = [...STAGES.filter((s) => hasV || s !== VALIDATION), ...(seen.includes(MAINTAIN) ? [MAINTAIN] : [])];
  if (seen.length !== want.length || seen.some((s, i) => s !== want[i])) {
    errors.push(`the stage table must list ${STAGES.join(", ")} and ${MAINTAIN} once each, in that order (a table without ${VALIDATION} or ${MAINTAIN} is still read)`);
  }
  let current = null;
  let open = false;
  let stopped = false;
  for (const s of stages) {
    const where = `stage ${s.stage}`;
    if (!STATES.includes(s.state)) errors.push(`${where}: state must be one of: ${STATES.join(", ")}`);
    if (s.date && !validDate(s.date)) errors.push(`${where}: date must be YYYY-MM-DD`);
    if (s.approval && !REF_RE.test(s.approval)) errors.push(`${where}: Director approval must be a studio ask ref such as Q-12`);
    const finished = s.state === "approved" || s.state === "done";
    if ((finished || s.state === STOPPED) && !s.date) errors.push(`${where}: a ${s.state === STOPPED ? "stopped" : "finished"} stage needs its date`);
    if (DIRECTOR_GATES.has(s.stage) && s.state === "done") errors.push(`${where}: this gate is finished only when the Director approved it (state approved, with the Q ref)`);
    if (s.state === "approved" && !s.approval) errors.push(`${where}: approved needs the Director approval ref (Q-n)`);
    if (s.state === STOPPED && s.stage !== VALIDATION) errors.push(`${where}: only ${VALIDATION} can be stopped (the Director's no-go)`);
    if (s.state === STOPPED && !s.approval) errors.push(`${where}: stopped needs the ref of the Director's no-go answer (Q-n)`);
    if (open && s.state !== "not started") errors.push(`${where}: started before the stage above it was finished`);
    if (s.stage === MAINTAIN && finished) errors.push(`${where}: Maintain never finishes, so its state cannot be ${s.state}; use in progress while the product is maintained`);
    if (s.stage === MAINTAIN) continue; // never finishes: the product stays in Maintain
    if (s.state === STOPPED && s.stage === VALIDATION) stopped = true;
    if (!finished) {
      if (current === null) current = s.stage;
      open = true;
    }
  }
  if (current === null && stages.length) current = MAINTAIN;
  if (stages.length && !hasV && stages.find((s) => s.stage === "Spec and prototype")?.state !== "approved") {
    errors.push(`the stage table has no ${VALIDATION} row: add "| ${VALIDATION} | not started | | |" under Brief (only a product whose Spec and prototype is already approved may lack it)`);
  }
  if (stages.length && !hasV) stages.splice(stages[0]?.stage === "Brief" ? 1 : 0, 0, { stage: VALIDATION, state: NOT_RECORDED, date: "", approval: "", legacy: true });
  if (stages.length && !stages.some((s) => s.stage === MAINTAIN)) stages.push({ stage: MAINTAIN, state: "not started", date: "", approval: "" });
  return { ok: errors.length === 0, errors, fields, stages, current, stopped };
}

// ---------- HTML and SVG scanning (one forward pass) ----------
//
// Follows the HTML tokenizer where it decides what is a tag: comments end as the HTML standard says, end tags
// parse their attributes, quoted values may contain ">". Anything a browser could read in more than one way
// (comments, CDATA, processing instructions, markup inside raw-text elements) is reported as an issue, and the
// check fails on every issue, so the tags the scanner reports are the tags the browser sees.

const WS = new Set([" ", "\t", "\n", "\r", "\f"]);

// finder(s): indexOf with memory. A search for the same needle from a later position reuses the earlier
// answer while it is still ahead, so repeated searches over one text stay linear in its length.
export function finder(s) {
  const memo = new Map();
  return (needle, from) => {
    const m = memo.get(needle);
    if (m && from >= m.from && (m.at === -1 || m.at >= from)) return m.at;
    const at = s.indexOf(needle, from);
    memo.set(needle, { from, at });
    return at;
  };
}
const isAlpha = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
// ASCII-only lowercase: keeps every index identical to the original text (toLowerCase can change lengths).
export const asciiLower = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const XML_DECL = /^<\?xml(?:[ \t\r\n]+version=(?:"1\.[01]"|'1\.[01]'))?(?:[ \t\r\n]+encoding=(?:"utf-8"|'utf-8'))?(?:[ \t\r\n]+standalone=(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/i;

// scanHtml(text, { svg }) -> { tags: [{name, attrs: [{name, value}], line, content?}], issues: [{code, line, message}] }
export function scanHtml(text, { svg = false } = {}) {
  const tags = [];
  const issues = [];
  const lower = asciiLower(text);
  const find = finder(text);
  const findLower = finder(lower);
  const n = text.length;
  let i = 0;
  let line = 1;
  let counted = 0;
  const lineAt = (pos) => {
    for (; counted < pos && counted < n; counted++) if (text[counted] === "\n") line++;
    return line;
  };
  const issue = (code, pos, message) => issues.push({ code, line: lineAt(pos), message });
  const skipTo = (from, needle) => {
    const e = text.indexOf(needle, from);
    return e < 0 ? n : e + needle.length;
  };
  // parseTag(at): the tag starting at text[at] === "<" (start or end tag); returns { name, attrs, end }.
  const parseTag = (at, nameStart) => {
    let j = nameStart;
    while (j < n && !WS.has(text[j]) && text[j] !== ">" && text[j] !== "/") j++;
    const name = lower.slice(nameStart, j);
    const attrs = [];
    let closed = false;
    while (j < n) {
      while (j < n && (WS.has(text[j]) || text[j] === "/")) j++;
      if (j >= n) break;
      if (text[j] === ">") {
        j++;
        closed = true;
        break;
      }
      let k = j;
      while (k < n && !WS.has(text[k]) && text[k] !== "/" && text[k] !== ">" && (text[k] !== "=" || k === j)) k++;
      const an = lower.slice(j, k);
      j = k;
      while (j < n && WS.has(text[j])) j++;
      let value = null;
      if (text[j] === "=") {
        j++;
        while (j < n && WS.has(text[j])) j++;
        const q = text[j];
        if (q === '"' || q === "'") {
          const e = text.indexOf(q, j + 1);
          const stop = e < 0 ? n : e;
          value = text.slice(j + 1, stop);
          j = stop + 1;
        } else {
          let k2 = j;
          while (k2 < n && !WS.has(text[k2]) && text[k2] !== ">") k2++;
          value = text.slice(j, k2);
          j = k2;
        }
      }
      attrs.push({ name: an, value });
    }
    if (!closed) issue("unclosed-tag", at, "a tag is not closed before the end of the file");
    return { name, attrs, end: Math.min(j, n) };
  };
  if (text.includes("\0")) issue("nul", 0, "the file contains a NUL character");
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    i = lt;
    const next = text[i + 1] ?? "";
    if (text.startsWith("<!--", i)) {
      issue("comment", i, "HTML comment: prototypes carry no comments (put notes in spec.md)");
      // The HTML standard: "<!-->" and "<!--->" end at once; otherwise the first "-->" or "--!>".
      if (text[i + 4] === ">") i += 5;
      else if (text.startsWith("->", i + 4)) i += 6;
      else {
        const a = find("-->", i + 4);
        const b = find("--!>", i + 4);
        if (a < 0 && b < 0) i = n;
        else if (b < 0 || (a >= 0 && a < b)) i = a + 3;
        else i = b + 4;
      }
      continue;
    }
    if (next === "!") {
      if (lower.startsWith("<!doctype", i)) {
        const e = skipTo(i, ">");
        if (text.slice(i, e).includes("[")) issue("doctype", i, "a DOCTYPE with an internal subset (entity definitions)");
        i = e;
      } else {
        issue(text.startsWith("<![CDATA[", i) ? "cdata" : "comment", i, "markup declaration (<!…>): prototypes carry no comments or CDATA");
        i = skipTo(i, ">");
      }
      continue;
    }
    if (next === "?") {
      const m = svg && i === (text.charCodeAt(0) === 0xfeff ? 1 : 0) ? XML_DECL.exec(text.slice(i, i + 200)) : null;
      if (m) i += m[0].length;
      else {
        issue("processing-instruction", i, "processing instruction (<?…?>): only an SVG file's own <?xml version encoding=\"utf-8\"?> line is allowed");
        i = skipTo(i, ">");
      }
      continue;
    }
    if (next === "/") {
      if (isAlpha(text[i + 2] ?? "")) i = parseTag(i, i + 2).end;
      else if (text[i + 2] === ">") i += 3;
      else {
        issue("comment", i, "a bogus comment (</ followed by something other than a tag name)");
        i = skipTo(i, ">");
      }
      continue;
    }
    if (!isAlpha(next)) {
      i++;
      continue;
    }
    const tagLine = lineAt(i);
    const t = parseTag(i, i + 1);
    const tag = { name: t.name, attrs: t.attrs, line: tagLine };
    tags.push(tag);
    i = t.end;
    if (RAW_TEXT.has(tag.name)) {
      // Content runs to the first </name followed by whitespace, "/" or ">" (the earliest end any parser uses).
      let e = i;
      for (;;) {
        e = findLower(`</${tag.name}`, e);
        if (e < 0) break;
        const after = text[e + 2 + tag.name.length] ?? "";
        if (WS.has(after) || after === "/" || after === ">") break;
        e += 2;
      }
      const stop = e < 0 || tag.name === "plaintext" ? n : e;
      tag.content = text.slice(i, stop);
      if (tag.content.includes("<")) issue("raw-text-markup", i, `<${tag.name}> contains "<": HTML reads it as text and SVG as markup, so it may not contain any`);
      if (e < 0 && tag.name !== "plaintext") issue("unclosed-tag", i, `<${tag.name}> is never closed`);
      i = stop;
    }
  }
  return { tags, issues };
}

const attr = (tag, name) => {
  const a = tag.attrs.find((x) => x.name === name);
  return a ? (a.value ?? "") : undefined;
};

// attrText(value) -> { text } or { why }: attribute values may use &amp; and nothing else, so what the check
// reads is what the browser reads (HTML has over 2,000 named references, SVG files may define more).
export function attrText(value) {
  const s = String(value);
  let out = "";
  let i = 0;
  for (;;) {
    const amp = s.indexOf("&", i);
    if (amp < 0) return { text: out + s.slice(i) };
    if (!s.startsWith("&amp;", amp)) return { why: "uses a character reference (only &amp; is allowed in links)" };
    out += `${s.slice(i, amp)}&`;
    i = amp + 5;
  }
}

// classifyUrl(raw, fromPage) -> { kind: "local"|"fragment"|"design-system"|"ignore"|"bad", path, fragment, why }
// raw is the attribute text after attrText. Normalises the way a browser does before deciding: tabs and
// newlines removed, C0 controls and spaces trimmed. Any scheme, host or way out of the prototype is bad.
export function classifyUrl(raw, fromPage = "index.html") {
  // eslint-disable-next-line no-control-regex
  const v = String(raw).replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/.test(v)) return { kind: "bad", why: "has control or invisible characters" };
  if (v.includes("\\")) return { kind: "bad", why: "has a backslash" };
  if (v.startsWith("//")) return { kind: "bad", why: "points to another site" };
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(v);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    if (s === "javascript") return { kind: "bad", why: "is a javascript: URL" };
    if (s === "data") return { kind: "bad", why: "is a data: URL (blocked by the Content-Security-Policy)" };
    return { kind: "bad", why: `is an absolute URL (${shown(s, 20)}:); a prototype links only to its own pages, so write an outside address as plain text` };
  }
  const hashAt = v.indexOf("#");
  const fragment = hashAt < 0 ? null : v.slice(hashAt + 1);
  let path = hashAt < 0 ? v : v.slice(0, hashAt);
  const q = path.indexOf("?");
  if (q >= 0) path = path.slice(0, q);
  if (path === "") {
    if (fragment === null) return { kind: "ignore" };
    if (fragment === "") return { kind: "bad", why: "is an empty # link; link to the real screen or state" };
    return { kind: "fragment", path: fromPage, fragment };
  }
  // The preview splits a path at "/" before decoding and refuses encoded separators, so such a link would 404.
  if (/%(2f|5c)/i.test(path)) return { kind: "bad", why: "has an encoded slash or backslash (%2F, %5C); write the path with plain /" };
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return { kind: "bad", why: "has a broken percent-encoding" };
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return { kind: "bad", why: "has an encoded NUL or backslash" };
  const absolute = decoded.startsWith("/");
  const base = absolute ? [] : posix.dirname(fromPage).split("/").filter((s) => s && s !== ".");
  const segs = [...base];
  for (const s of decoded.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (!segs.length) return { kind: "bad", why: "climbs out of the prototype folder" };
      segs.pop();
    } else segs.push(s);
  }
  // Decided on the resolved path, as the server does: a relative "ds/x.css" from index.html is /ds/x.css.
  if (segs[0] === DS_PREFIX) return { kind: "design-system", path: segs.slice(1).join("/"), fragment };
  if (CROSS_PROJECT.has(segs[0])) return { kind: "bad", why: `reaches outside the prototype (/${segs[0]}/); only /${DS_PREFIX}/ is shared` };
  return { kind: "local", path: segs.join("/"), fragment };
}

// cssUrls(text) -> { urls: [raw], issues: [message] }: every URL a stylesheet (or a style-like attribute
// value) can fetch. Comments are removed outside strings and url( tokens, the way the CSS tokenizer does.
export function cssUrls(text) {
  const t = cssTokens(text);
  return { urls: t.urls, issues: t.issues };
}

/**
 * cssTokens(text) -> { urls, issues, code }: one linear pass that reads CSS the way a browser tokenizes it.
 * Comments are dropped; a string's contents are blanked in `code` (its quotes stay), so the layer check never
 * takes text inside a string for a brace. urls are the url() tokens (quoted or not) and the string argument of
 * @import, PLUS every url( and @import of the raw text (rawCssUrls), because URL discovery must not depend on
 * the tokenizer's notion of context. Constructs whose boundaries a browser could read differently fail: a
 * comment or quote inside parentheses (other than url("...")), { } or ; inside a string. Anything ambiguous fails: escapes, NUL, unterminated strings, comments or url()s,
 * and quotes, spaces or parentheses inside an unquoted url().
 */
export function cssTokens(text) {
  const issues = [];
  const urls = [];
  if (text.includes("\\")) issues.push("uses a backslash escape (CSS escapes can spell any URL or function)");
  // CSS preprocessing (CSS Syntax 3.3) turns CR, FF and CRLF into newlines and NUL and surrogates into U+FFFD;
  // other control characters end an unquoted url(). Rather than model each, refuse them: product CSS needs
  // only tabs and LF line ends. A leading BOM is dropped as the browser drops it.
  if (/\r/.test(text)) issues.push("contains a carriage return (CR): save the file with LF line ends");
  if (/\f/.test(text)) issues.push("contains a form feed");
  if (/\0/.test(text)) issues.push("contains a NUL character");
  if (/[\x01-\x08\x0b\x0e-\x1f\x7f]/.test(text)) issues.push("contains a control character");
  if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) issues.push("contains a lone surrogate");
  if (text.indexOf("\ufeff", 1) >= 0) issues.push("contains a byte order mark (U+FEFF) after the start");
  if (text.startsWith("\ufeff")) text = text.slice(1);
  const lower = asciiLower(text);
  const n = text.length;
  const out = [];
  let importAt = -1; // position in `out` right after an @import keyword
  const readString = (i) => {
    const q = text[i];
    let j = i + 1;
    // A string ends at its quote; a newline (LF, CR or FF) first makes it a bad string, which fails.
    while (j < n && text[j] !== q && text[j] !== "\n" && text[j] !== "\r" && text[j] !== "\f") j++;
    if (j >= n || text[j] !== q) {
      issues.push("has an unterminated string");
      return { value: text.slice(i + 1, j), end: j };
    }
    const value = text.slice(i + 1, j);
    if (/[{};]/.test(value)) issues.push(`has a string with { } or ; inside ("${shown(value, 30)}"): write it without them`);
    return { value, end: j + 1 };
  };
  let depth = 0; // open parentheses outside strings, comments and url()
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      if (e < 0) issues.push("has an unterminated comment");
      if (depth > 0) issues.push("has a comment inside parentheses");
      out.push(" ");
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      if (depth > 0) issues.push("has a quote inside parentheses (other than url(\"...\")): write attribute selectors and values without quotes");
      const s = readString(i);
      out.push(c, " ".repeat(Math.max(0, s.end - i - 2)), c);
      if (importAt >= 0 && out.slice(importAt, -3).every((x) => !x.trim())) urls.push(s.value);
      importAt = -1;
      i = s.end;
      continue;
    }
    if (lower.startsWith("url(", i)) {
      let j = i + 4;
      while (j < n && WS.has(text[j])) j++;
      if (text[j] === '"' || text[j] === "'") {
        const s = readString(j);
        urls.push(s.value);
        let k = s.end;
        while (k < n && WS.has(text[k])) k++;
        if (text[k] !== ")") issues.push(`url(${shown(s.value, 40)}) is not closed right after its string`);
        out.push("url()");
        i = k < n && text[k] === ")" ? k + 1 : k;
      } else {
        let k = j;
        while (k < n && text[k] !== ")" && !WS.has(text[k]) && text[k] !== '"' && text[k] !== "'" && text[k] !== "(") k++;
        const value = text.slice(j, k);
        let e = k;
        while (e < n && WS.has(text[e])) e++;
        if (text[e] !== ")") issues.push(`url(${shown(value, 40)}...) is not a plain url(): no quotes, spaces or parentheses inside, and it must be closed`);
        urls.push(value);
        out.push("url()");
        i = e < n && text[e] === ")" ? e + 1 : e;
      }
      importAt = -1;
      continue;
    }
    if (c === "@" && lower.startsWith("@import", i)) {
      out.push("@import");
      importAt = out.length;
      i += 7;
      continue;
    }
    if (importAt >= 0 && !WS.has(c)) importAt = -1;
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    out.push(c);
    i++;
  }
  const code = out.join("");
  const lc = asciiLower(code);
  // On the raw text too: inside a string or comment counts (see rawCssUrls).
  for (const fn of ["image-set(", "src(", "image(", "element(", "paint("]) if (lower.includes(fn) || lc.includes(fn)) issues.push(`uses ${fn.slice(0, -1)}(): load images with url() and a path inside the prototype`);
  const raw = rawCssUrls(text, lower);
  for (const m of raw.issues) issues.push(m);
  const all = [...new Set([...urls, ...raw.urls])];
  return { urls: all, issues: [...new Set(issues)], code };
}

const NAME_BEFORE_URL = /[A-Za-z0-9_\-@#\u0080-\uffff]/;
const RAW_URL_MAX = 2048;

/**
 * rawCssUrls(text, lower) -> { urls, issues }: the context-free backstop. EVERY case-insensitive url( and @import
 * in the raw text, wherever the tokenizer thinks it is, is extracted and checked. A URL-looking text inside a
 * string or comment is refused on purpose: the scanner does not trust its own notion of context. The result is
 * added to the tokenizer's, so a problem from either fails the check.
 */
function rawCssUrls(text, lower) {
  const urls = [];
  const issues = [];
  const n = text.length;
  const find = finder(text);
  const findLc = finder(lower);
  const take = (from, to) => {
    if (to - from > RAW_URL_MAX) {
      issues.push(`has a url() or @import argument longer than ${RAW_URL_MAX} characters`);
      return text.slice(from, from + RAW_URL_MAX);
    }
    return text.slice(from, to);
  };
  const quoted = (j) => {
    const q = text[j];
    const e = find(q, j + 1);
    const nl = find("\n", j + 1);
    const stop = e < 0 || (nl >= 0 && nl < e) ? (nl < 0 ? n : nl) : e;
    return take(j + 1, stop);
  };
  for (let at = findLc("url(", 0); at >= 0; at = findLc("url(", at + 4)) {
    // url( right after a name character is another function to the browser (xurl(, -url(, @url(, #url(, 1url(),
    // which the tokenizer would read differently: refused.
    if (at > 0 && NAME_BEFORE_URL.test(text[at - 1])) issues.push(`has "${shown(text.slice(Math.max(0, at - 8), at + 4), 20)}": url( must not follow a name character`);
    let j = at + 4;
    while (j < n && WS.has(text[j])) j++;
    if (text[j] === '"' || text[j] === "'") urls.push(quoted(j));
    else {
      const e = find(")", j);
      urls.push(take(j, e < 0 ? n : e).trim());
    }
  }
  for (let at = findLc("@import", 0); at >= 0; at = findLc("@import", at + 7)) {
    let j = at + 7;
    while (j < n && WS.has(text[j])) j++;
    if (text[j] === '"' || text[j] === "'") urls.push(quoted(j));
  }
  return { urls, issues };
}

/**
 * layerProblems(text) -> [message]: product CSS is only `@layer product { ... }` blocks at the top level, plus
 * `@layer product;` order statements and `@charset "...";`. Read from the tokens, so a comment or a string that
 * says "@layer product" does not count, and every rule outside the block is reported.
 */
export function layerProblems(text) {
  const code = cssTokens(text).code;
  const n = code.length;
  const found = [];
  let i = 0;
  let blocks = 0;
  const skipBlock = (k) => {
    let depth = 0;
    for (; k < n; k++) {
      if (code[k] === "{") depth++;
      else if (code[k] === "}" && --depth === 0) return k + 1;
    }
    found.push("a { block is never closed");
    return n;
  };
  while (i < n) {
    if (WS.has(code[i])) {
      i++;
      continue;
    }
    let k = i;
    while (k < n && code[k] !== "{" && code[k] !== ";" && code[k] !== "}") k++;
    const prelude = code.slice(i, k).trim();
    const pl = asciiLower(prelude);
    if (code[k] === "}") {
      found.push("an unmatched }");
      i = k + 1;
      continue;
    }
    if (code[k] === ";") {
      const ok = (/^@charset[ \t\n]+"[ \t\n]*"$/.test(prelude) && /^\ufeff?@charset "utf-8";/i.test(text) && i === 0) || /^@layer[ \t\n]+product([ \t\n]*,[ \t\n]*product)*$/.test(pl);
      if (!ok) found.push(`${shown(prelude, 50)}; is outside @layer product`);
      i = k + 1;
      continue;
    }
    if (k >= n) {
      if (prelude) found.push(`${shown(prelude, 50)} is outside @layer product`);
      break;
    }
    if (/^@layer[ \t\n]+product$/.test(pl)) blocks++;
    else found.push(`${shown(prelude || "{", 50)} { ... } is outside @layer product`);
    i = skipBlock(k);
  }
  if (!blocks) found.unshift("has no @layer product { ... } block");
  return found;
}

// ---------- spec.md ----------

// specIds(text) -> { defined: Map(id -> [lines]), referenced: Set(id) }. A definition is an id at the start of a
// heading, list item or table row; ids inside fenced code blocks and HTML comments are ignored, and ids inside
// inline code spans are not references.
export function specIds(text) {
  const defined = new Map();
  const referenced = new Set();
  let fence = false;
  let comment = false;
  text.split("\n").forEach((raw, idx) => {
    let line = raw;
    if (comment) {
      const end = line.indexOf("-->");
      if (end < 0) return;
      comment = false;
      line = line.slice(end + 3);
    }
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      return;
    }
    if (fence) return;
    // Remove inline comments; an unclosed one runs to its end.
    let out = "";
    let pos = 0;
    while (pos < line.length) {
      const start = line.indexOf("<!--", pos);
      if (start < 0) {
        out += line.slice(pos);
        break;
      }
      out += line.slice(pos, start);
      const end = line.indexOf("-->", start + 4);
      if (end < 0) {
        comment = true;
        break;
      }
      pos = end + 3;
    }
    line = out;
    // A definition needs a heading, list item or table row marker; a paragraph that starts with an id only mentions it.
    const def = /^\s{0,3}(?:#{1,6}[ \t]+|[-*+][ \t]+|\d{1,3}\.[ \t]+|\|[ \t]*)(?:\*\*|`)?([SFR]-\d{2,3})(?:\*\*|`)?(?=$|[\s:.|)—–-])/.exec(line);
    if (def) {
      const id = def[1];
      if (!defined.has(id)) defined.set(id, []);
      defined.get(id).push(idx + 1);
    }
    // References: ids anywhere outside inline code spans.
    for (const m of line.replace(/`[^`]*`/g, " ").matchAll(/(?<![A-Za-z0-9-])([SFR]-\d{2,3})(?![0-9])/g)) referenced.add(m[1]);
  });
  return { defined, referenced };
}

// ---------- the check ----------

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// parseMap(text) -> { map, problems }: map.json shape errors as problems; map is null when unusable.
export function parseMap(text) {
  const problems = [];
  const bad = (msg) => problems.push(problem("map-invalid", "map.json", msg));
  if (typeof text !== "string") return { map: null, problems: [problem("map-missing", "map.json", "prototype/map.json is missing")] };
  if (text.length > LIMITS.mapBytes) return { map: null, problems: [problem("map-invalid", "map.json", "map.json is larger than 256 KB")] };
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { map: null, problems: [problem("map-invalid", "map.json", `not valid JSON (${shown(e.message, 120)})`)] };
  }
  if (!isObject(raw)) return { map: null, problems: [problem("map-invalid", "map.json", "must be a JSON object")] };
  for (const k of ["screens", "flows", "requirements"]) {
    if (!isObject(raw[k])) bad(`"${k}" must be an object keyed by id`);
  }
  if (problems.length) return { map: null, problems };
  const map = { product: raw.product, screens: new Map(), flows: new Map(), requirements: new Map() };
  for (const [kind, prefix] of [["screens", "S"], ["flows", "F"], ["requirements", "R"]]) {
    for (const [id, v] of Object.entries(raw[kind])) {
      if (!ID_RE.test(id) || id[0] !== prefix) {
        bad(`${kind} key "${shown(id, 40)}" is not a ${ID_KIND[prefix]} id (${prefix}-01)`);
        continue;
      }
      map[kind].set(id, v);
    }
  }
  return { map, problems };
}

// refParts("S-01:empty") -> { screen, state }
function refParts(ref) {
  if (typeof ref !== "string") return null;
  const [screen, state, extra] = ref.split(":");
  if (extra !== undefined || !ID_RE.test(screen) || screen[0] !== "S" || (state !== undefined && !STATE_RE.test(state))) return null;
  return { screen, state: state ?? null };
}

// pageTarget("s-01.html#empty") -> { page, fragment } or null when it is not a flat page name with an optional id.
function pageTarget(v) {
  if (typeof v !== "string") return null;
  const [page, fragment, extra] = v.split("#");
  if (extra !== undefined || !PAGE_RE.test(page) || (fragment !== undefined && !STATE_FRAGMENT_RE.test(fragment))) return null;
  return { page, fragment: fragment ?? null };
}

// urlValues(name, value): the URLs one attribute holds (srcset lists several).
function urlValues(name, text) {
  if (!name.endsWith("srcset")) return [text];
  return text
    .split(",")
    .map((c) => c.trim().split(/[ \t\n\r\f]+/)[0])
    .filter(Boolean);
}

// analyseHtml: everything one prototype file says about itself (problems, ids, outgoing links).
function analyseHtml(path, text, status, out, svg = false) {
  const { tags, issues } = scanHtml(text, { svg });
  for (const x of issues) out.push(problem(x.code, `${path}:${x.line}`, x.message));
  const ids = new Set();
  const copyTargets = [];
  const links = [];
  const urls = [];
  let root = null;
  for (const tag of tags) {
    const where = `${path}:${tag.line}`;
    if (tag.name === "html" && !root) root = tag;
    if (tag.name.includes(":")) out.push(problem("forbidden-element", where, `<${shown(tag.name, 30)}>: no namespace prefixes on elements`));
    if (Object.hasOwn(FORBIDDEN_TAGS, tag.name)) out.push(problem("forbidden-element", where, `<${tag.name}> ${FORBIDDEN_TAGS[tag.name]}; a prototype is static HTML and CSS`));
    if (tag.name === "script") {
      const srcs = tag.attrs.filter((a) => a.name === "src").map((a) => a.value);
      const ok = srcs.length === 1 && SCRIPT_SRCS.has(srcs[0]) && !tag.attrs.some((a) => a.name === "href" || a.name === "xlink:href") && (tag.content ?? "").trim() === "";
      if (!ok) out.push(problem("script", where, `prototypes carry no JavaScript; the only scripts allowed are the design system's own: ${[...SCRIPT_SRCS].map((s) => `<script src="${s}"></script>`).join(", ")}`));
    }
    if (tag.name === "style") out.push(problem("inline-style", where, "<style> element: put product CSS in a stylesheet inside @layer product"));
    if (tag.name === "meta") {
      if (tag.attrs.some((a) => !["charset", "name", "content"].includes(a.name))) out.push(problem("meta", where, "<meta> may only have charset, or name and content (no http-equiv)"));
      const name = attr(tag, "name");
      if (name !== undefined && !META_NAMES.has(asciiLower(name))) out.push(problem("meta", where, `<meta name="${shown(name, 30)}">: allowed names are ${[...META_NAMES].join(", ")}`));
    }
    // The preview serves GET and HEAD only: a form posts nowhere, and only a GET form navigates (an absent or
    // unknown method is GET; method="dialog" closes a dialog and goes nowhere).
    const method = asciiLower(attr(tag, tag.name === "form" ? "method" : "formmethod") ?? "");
    if ((tag.name === "form" || tag.name === "button" || tag.name === "input") && method === "post") {
      out.push(problem("form-method", where, `<${tag.name} ${tag.name === "form" ? "method" : "formmethod"}="post">: the preview serves GET only; link to the next state page instead`));
    }
    const navigates = !(tag.name === "form" && method === "dialog");
    for (const a of tag.attrs) {
      if (a.name === "id" && a.value) ids.add(a.value);
      if (a.name === "data-ob-copy-target") copyTargets.push({ where, id: a.value ?? "" });
      if (a.name.includes(":") && !COLON_ATTRS.has(a.name)) out.push(problem("forbidden-attribute", where, `${shown(a.name, 30)}: no namespaced attributes other than ${[...COLON_ATTRS].join(", ")}`));
      if (a.name === "data-ob-copy-text") out.push(problem("forbidden-attribute", where, "data-ob-copy-text copies text the page does not show; use data-ob-copy-target with the id of the shown text"));
      if (a.name === "style") out.push(problem("inline-style", where, "style attribute: use design-system classes or product CSS"));
      else if (a.name.length > 2 && a.name.startsWith("on")) out.push(problem("event-handler", where, `${shown(a.name, 30)} attribute: prototypes carry no JavaScript`));
      else if (Object.hasOwn(FORBIDDEN_ATTRS, a.name)) out.push(problem("forbidden-attribute", where, `${a.name} ${FORBIDDEN_ATTRS[a.name]}`));
      if (a.value === null) continue;
      if ((a.name === "xmlns" || a.name === "xmlns:xlink") && NAMESPACES.has(a.value)) continue;
      const lowerValue = asciiLower(a.value);
      const cssLike = lowerValue.includes("url(") || lowerValue.includes("image-set(");
      if (!URL_ATTRS.has(a.name) && !cssLike) {
        if (REMOTE_VALUE.test(a.value)) out.push(problem("bad-link", where, `${shown(a.name, 30)}="${shown(a.value, 60)}": no outside addresses in attributes; write them as plain text`));
        continue;
      }
      const t = attrText(a.value);
      if (t.why) {
        out.push(problem("bad-link", where, `${shown(a.name, 30)}="${shown(a.value, 60)}" ${t.why}`));
        continue;
      }
      if (URL_ATTRS.has(a.name)) {
        for (const v of urlValues(a.name, t.text)) {
          const c = classifyUrl(v, path);
          urls.push({ where, c, raw: v });
          if (!svg && navigates && NAV_TAGS[tag.name] === a.name && (c.kind === "local" || c.kind === "fragment")) links.push(c);
        }
      }
      if (cssLike) {
        const css = cssUrls(t.text);
        for (const m of css.issues) out.push(problem("css", where, `${shown(a.name, 30)} ${m}`));
        for (const v of css.urls) urls.push({ where, c: classifyUrl(v, path), raw: v });
      }
    }
  }
  // A copy button copies the text of an element the page shows, so the copied text is what the reader sees.
  for (const c of copyTargets) if (!ids.has(c.id)) out.push(problem("dangling-link", c.where, `data-ob-copy-target="${shown(c.id, 40)}": no element on this page has that id`));
  if (svg) return { ids, links: [], urls };
  if (!root) out.push(problem("root-attributes", path, "no <html> element: every page sets data-character and data-accent on <html>"));
  else if (status) {
    for (const k of ["character", "accent"]) {
      const want = status[k];
      const got = attr(root, `data-${k}`);
      if (!want || want === UNDECIDED) continue;
      if (got !== want) out.push(problem("root-attributes", `${path}:${root.line}`, `<html data-${k}> is ${got === undefined ? "missing" : `"${shown(got, 30)}"`}; the product's ${k} is ${want}`));
    }
  }
  return { ids, links, urls };
}

function analyseCss(path, text, out) {
  const layer = layerProblems(text);
  for (const m of layer.slice(0, 5)) out.push(problem("css-layer", path, `product CSS goes inside @layer product { ... }: ${m}`));
  if (layer.length > 5) out.push(problem("css-layer", path, `${layer.length - 5} more rules outside @layer product`));
  const css = cssUrls(text);
  for (const m of css.issues) out.push(problem("css", path, m));
  return css.urls.map((v) => ({ where: path, c: classifyUrl(v, path), raw: v }));
}

/**
 * checkProduct(input) -> problems[]
 * input: { name, spec: string|null, map: string|null, status: {character, accent}|null,
 *          files: Map(relativePath -> string|null) (null for binary files), symlinks: string[],
 *          designSystemFiles: Set(relativePath)|null, loadProblems: problems[] }
 */
export function checkProduct(input) {
  const out = [...(input.loadProblems ?? [])];
  const files = input.files instanceof Map ? input.files : new Map();
  for (const s of input.symlinks ?? []) out.push(problem("symlink", s, "symbolic link in the prototype: use a real file"));
  if (typeof input.spec !== "string") out.push(problem("spec-missing", `docs/products/${input.name}/spec.md`, "spec.md is missing"));
  if (!files.size && typeof input.map !== "string") {
    out.push(problem("prototype-missing", `products/${input.name}/prototype`, "the prototype folder is missing or empty"));
    return out;
  }
  const { map, problems: mapProblems } = parseMap(input.map);
  out.push(...mapProblems);
  const { defined, referenced } = specIds(typeof input.spec === "string" ? input.spec : "");
  for (const [id, lines] of defined) {
    if (lines.length > 1) out.push(problem("duplicate-id", `spec.md:${lines[1]}`, `${id} is defined more than once (lines ${lines.join(", ")})`));
  }
  for (const id of referenced) {
    if (!defined.has(id)) out.push(problem("undefined-id", "spec.md", `${id} is mentioned but never defined (start a heading, list item or table row with it)`));
  }
  const specOf = (prefix) => [...defined.keys()].filter((id) => id[0] === prefix);

  // Per-file analysis.
  const pages = new Map();
  const urls = [];
  for (const [path, text] of files) {
    const e = ext(path);
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (path.split("/").some((seg) => seg.startsWith("."))) {
      out.push(problem("file-type", path, "hidden files are not served; remove it"));
      continue;
    }
    if (path.split("/")[0] === DS_PREFIX) {
      out.push(problem("file-type", path, `the folder ${DS_PREFIX}/ is reserved for the design system (/${DS_PREFIX}/<file>)`));
      continue;
    }
    if (SCRIPT_EXT.has(e)) {
      out.push(problem("script", path, `prototypes carry no JavaScript (${shown(base, 40)}); use native HTML elements and the design system's own scripts`));
      continue;
    }
    if (!Object.hasOwn(PROTOTYPE_TYPES, e)) {
      out.push(problem("file-type", path, `${shown(base, 40)}: a prototype holds only ${Object.keys(PROTOTYPE_TYPES).join(" ")} files`));
      continue;
    }
    if (typeof text !== "string") continue;
    if (e === ".html") pages.set(path, analyseHtml(path, text, input.status, out));
    // Loops, not push(...): a hostile file can hold hundreds of thousands of URLs.
    else if (e === ".svg") for (const u of analyseHtml(path, text, null, out, true).urls) urls.push(u);
    else if (e === ".css") for (const u of analyseCss(path, text, out)) urls.push(u);
  }
  for (const p of pages.values()) for (const u of p.urls) urls.push(u);
  let dsUnknown = false;
  for (const u of urls) {
    const { c } = u;
    if (c.kind === "bad") out.push(problem("bad-link", u.where, `"${shown(u.raw, 60)}" ${c.why}`));
    else if (c.kind === "design-system") {
      if (!(input.designSystemFiles instanceof Set)) dsUnknown = true;
      else if (!input.designSystemFiles.has(c.path)) out.push(problem("dangling-link", u.where, `/${DS_PREFIX}/${shown(c.path, 60)} is not a file in the design system's dist (as committed on origin)`));
    } else if (c.kind === "local" || c.kind === "fragment") {
      if (!files.has(c.path)) out.push(problem("dangling-link", u.where, `"${shown(u.raw, 60)}" points to a file that does not exist`));
      else if (c.fragment && pages.has(c.path) && !pages.get(c.path).ids.has(c.fragment)) out.push(problem("dangling-link", u.where, `"${shown(u.raw, 60)}": ${shown(c.path, 40)} has no element with id ${shown(c.fragment, 40)}`));
    }
  }
  if (dsUnknown) out.push(problem("design-system-missing", `/${DS_PREFIX}/`, shown(input.designSystemError ?? "the design system's file list is not available, so /ds/ links cannot be checked", 300)));
  if (!pages.has("index.html")) out.push(problem("index-missing", "index.html", "the prototype needs index.html as its entry page"));
  else {
    // Every page must be reachable from index.html by following links.
    const seen = new Set(["index.html"]);
    const queue = ["index.html"];
    while (queue.length) {
      const p = queue.shift();
      for (const l of pages.get(p).links) {
        if (pages.has(l.path) && !seen.has(l.path)) {
          seen.add(l.path);
          queue.push(l.path);
        }
      }
    }
    for (const p of pages.keys()) if (!seen.has(p)) out.push(problem("unreachable-page", p, "no link leads here from index.html"));
  }
  if (!map) return out;

  if (map.product !== undefined && map.product !== input.name) out.push(problem("map-invalid", "map.json", `"product" is "${shown(map.product, 40)}", expected ${input.name}`));

  // Screens and their states.
  const referencedPages = new Set(["index.html"]);
  const screenPages = new Map(); // screen -> Set(page)
  const states = new Map(); // screen -> Set(state)
  for (const [id, s] of map.screens) {
    const where = `map.json screens.${id}`;
    if (!defined.has(id)) out.push(problem("screen-not-in-spec", where, `${id} is in map.json but not defined in spec.md`));
    if (!isObject(s)) {
      out.push(problem("map-invalid", where, "must be an object with page, states and requirements"));
      continue;
    }
    const own = new Set();
    screenPages.set(id, own);
    states.set(id, new Set());
    const resolve = (value, label) => {
      const t = pageTarget(value);
      if (!t) {
        out.push(problem("bad-page", where, `${label} "${shown(value, 60)}" must be a page in the prototype folder, like s-01.html or s-01.html#empty`));
        return;
      }
      own.add(t.page);
      referencedPages.add(t.page);
      if (!pages.has(t.page)) out.push(problem("page-missing", where, `${label} ${t.page} does not exist`));
      else if (t.fragment && !pages.get(t.page).ids.has(t.fragment)) out.push(problem("page-missing", where, `${label}: ${t.page} has no element with id ${t.fragment}`));
    };
    resolve(s.page, "page");
    if (s.states !== undefined) {
      if (!isObject(s.states)) out.push(problem("map-invalid", where, "states must be an object: state name -> page"));
      else {
        for (const [state, value] of Object.entries(s.states)) {
          if (!STATE_RE.test(state)) {
            out.push(problem("map-invalid", where, `state name "${shown(state, 40)}" must be lowercase letters, digits and dashes`));
            continue;
          }
          states.get(id).add(state);
          resolve(value, `state ${state}`);
        }
      }
    }
    if (s.requirements !== undefined && !(Array.isArray(s.requirements) && s.requirements.every((r) => typeof r === "string"))) {
      out.push(problem("map-invalid", where, "requirements must be a list of requirement ids"));
    }
  }
  for (const id of specOf("S")) if (!map.screens.has(id)) out.push(problem("screen-not-in-map", "map.json", `${id} is defined in spec.md but has no prototype page in map.json`));
  for (const p of pages.keys()) {
    if (!referencedPages.has(p)) out.push(problem("orphan-page", p, "this page is not a screen or state in map.json"));
  }

  // Requirements: every one is shown somewhere or says why it cannot be.
  const shownBy = new Map(); // requirement -> Set(screen)
  for (const [id, r] of map.requirements) {
    const where = `map.json requirements.${id}`;
    if (!defined.has(id)) out.push(problem("requirement-not-in-spec", where, `${id} is in map.json but not defined in spec.md`));
    if (!isObject(r)) {
      out.push(problem("map-invalid", where, 'must be an object with "shownBy" or "notShown"'));
      continue;
    }
    const hasShown = Array.isArray(r.shownBy) && r.shownBy.length > 0;
    const hasReason = typeof r.notShown === "string" && r.notShown.trim().length >= 10;
    if (hasShown === hasReason) {
      out.push(problem("requirement-unmapped", where, 'give either "shownBy" (screens or screen:state that demonstrate it) or "notShown" (why a static prototype cannot show it, at least 10 characters)'));
      continue;
    }
    if (!hasShown) continue;
    const set = new Set();
    shownBy.set(id, set);
    for (const ref of r.shownBy) {
      const parts = refParts(ref);
      if (!parts) out.push(problem("map-invalid", where, `"${shown(ref, 40)}" must be a screen id or screen:state, like S-01 or S-01:empty`));
      else if (!map.screens.has(parts.screen)) out.push(problem("unknown-screen", where, `${parts.screen} is not a screen in map.json`));
      else if (parts.state && !states.get(parts.screen)?.has(parts.state)) out.push(problem("unknown-state", where, `${parts.screen} has no state ${parts.state}`));
      else set.add(parts.screen);
    }
  }
  for (const id of specOf("R")) if (!map.requirements.has(id)) out.push(problem("requirement-unmapped", "map.json", `${id} is defined in spec.md but not in map.json requirements`));
  // The two directions must agree: a screen lists exactly the requirements that name it.
  for (const [id, s] of map.screens) {
    if (!isObject(s) || !Array.isArray(s.requirements)) continue;
    for (const r of s.requirements) {
      if (!map.requirements.has(r)) out.push(problem("coverage-mismatch", `map.json screens.${id}`, `${shown(r, 20)} is not in map.json requirements`));
      else if (shownBy.has(r) && !shownBy.get(r).has(id)) out.push(problem("coverage-mismatch", `map.json screens.${id}`, `lists ${r}, but requirements.${r}.shownBy does not name ${id}`));
      else if (!shownBy.has(r)) out.push(problem("coverage-mismatch", `map.json screens.${id}`, `lists ${r}, which is marked notShown`));
    }
  }
  for (const [r, set] of shownBy) {
    for (const id of set) {
      const s = map.screens.get(id);
      if (isObject(s) && !(Array.isArray(s.requirements) && s.requirements.includes(r))) out.push(problem("coverage-mismatch", `map.json requirements.${r}`, `shownBy names ${id}, but screens.${id}.requirements does not list ${r}`));
    }
  }

  // Flows: each step links to the next.
  for (const [id, steps] of map.flows) {
    const where = `map.json flows.${id}`;
    if (!defined.has(id)) out.push(problem("flow-not-in-spec", where, `${id} is in map.json but not defined in spec.md`));
    if (!Array.isArray(steps) || steps.length < 1 || !steps.every((s) => typeof s === "string")) {
      out.push(problem("map-invalid", where, "must be a list of screen ids in order, like [\"S-01\", \"S-02\"]"));
      continue;
    }
    for (const s of steps) if (!map.screens.has(s)) out.push(problem("unknown-screen", where, `${shown(s, 20)} is not a screen in map.json`));
    for (let k = 0; k + 1 < steps.length; k++) {
      const from = screenPages.get(steps[k]);
      const to = screenPages.get(steps[k + 1]);
      if (!from || !to) continue;
      const linked = [...from].some((p) => pages.has(p) && pages.get(p).links.some((l) => to.has(l.path)));
      if (!linked) out.push(problem("flow-link-missing", where, `no page of ${steps[k]} links to a page of ${steps[k + 1]}`));
    }
  }
  for (const id of specOf("F")) if (!map.flows.has(id)) out.push(problem("flow-not-in-map", "map.json", `${id} is defined in spec.md but not in map.json flows`));
  return out;
}

// ---------- reading from disk (no symbolic links followed) ----------

function readSmall(path, max) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return { missing: true };
  if (st.isSymbolicLink()) return { symlink: true };
  if (!st.isFile()) return { notFile: true };
  if (st.size > max) return { tooLarge: true };
  return { text: readFileSync(path, "utf8") };
}

// safeDir(root, rel): true when every component of rel below root is a real directory (no symbolic links).
export function safeDir(root, rel) {
  let p = root;
  for (const seg of rel.split("/").filter(Boolean)) {
    p = join(p, seg);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });
// utf8(buffer) -> text, or null when the bytes are not valid UTF-8 (a UTF-16 byte order mark is not).
function utf8(buf) {
  try {
    return UTF8.decode(buf);
  } catch {
    return null;
  }
}

// readOnce(path, max) -> Buffer, or null when it is not a regular file or larger than max (opened with
// O_NOFOLLOW, then checked with fstat on the open file: never follows a symbolic link).
export function readOnce(path, max) {
  let fd;
  try {
    fd = openSync(path, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0) | (FS.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const got = readSync(fd, buf, off, st.size - off, off);
      if (got === 0) break;
      off += got;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/**
 * walk(dir) -> { files: Map(rel -> text|null), buffers: Map(rel -> Buffer), symlinks: [], problems: [] }
 * Every file of a served type (PROTOTYPE_TYPES) is read exactly once; the text the check validates is decoded
 * from the same bytes the preview later serves (buffers), so nothing can change between the two.
 */
export function walk(dir, { textExt = TEXT_EXT, limits = LIMITS, read = true } = {}) {
  const files = new Map();
  const buffers = new Map();
  const symlinks = [];
  const problems = [];
  let total = 0;
  const visit = (abs, rel, depth) => {
    if (depth > limits.depth) {
      problems.push(problem("too-deep", rel, `folders nest deeper than ${limits.depth} levels`));
      return;
    }
    // Checked right before listing: a folder swapped for a symbolic link is never followed.
    const dst = lstatSync(abs, { throwIfNoEntry: false });
    if (!dst || dst.isSymbolicLink() || !dst.isDirectory()) {
      symlinks.push(rel || ".");
      return;
    }
    for (const ent of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        symlinks.push(r);
        continue;
      }
      if (ent.isDirectory()) {
        visit(join(abs, ent.name), r, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (files.size >= limits.files) {
        problems.push(problem("too-many-files", r, `more than ${limits.files} files`));
        return;
      }
      const e = ext(r);
      if (!read || !Object.hasOwn(PROTOTYPE_TYPES, e)) {
        files.set(r, null);
        continue;
      }
      const text = textExt.has(e);
      const max = text ? limits.fileBytes : limits.binaryBytes;
      const st = lstatSync(join(abs, ent.name));
      if (st.size > max) {
        problems.push(problem("too-large", r, `larger than ${Math.round(max / (1024 * 1024))} MB (${text ? "too large to check" : "the preview's limit for one file"})`));
        continue;
      }
      if (total + st.size > limits.totalBytes) {
        problems.push(problem("too-large", r, `the prototype is larger than ${Math.round(limits.totalBytes / (1024 * 1024))} MB in total; make images smaller`));
        continue;
      }
      const buf = readOnce(join(abs, ent.name), max);
      if (!buf) {
        problems.push(problem("too-large", r, "changed while it was read, or is not a regular file"));
        continue;
      }
      // The cap counts the bytes actually read (a file can grow between lstat and the read).
      if (total + buf.length > limits.totalBytes) {
        problems.push(problem("too-large", r, `the prototype is larger than ${Math.round(limits.totalBytes / (1024 * 1024))} MB in total; make images smaller`));
        continue;
      }
      total += buf.length;
      buffers.set(r, buf);
      if (!text) {
        files.set(r, null);
        continue;
      }
      const decoded = utf8(buf);
      if (decoded === null) problems.push(problem("encoding", r, "not valid UTF-8 (the preview serves every text file as UTF-8)"));
      files.set(r, decoded);
    }
  };
  visit(dir, "", 0);
  return { files, buffers, symlinks, problems };
}

/**
 * loadProduct(root, name, { designSystemFiles, designSystemError }) -> the input of checkProduct (plus the
 * snapshot of bytes it checked), read from a
 * checkout (or worktree) at root. Paths: docs/products/<name>/{spec.md,STATUS.md}, products/<name>/prototype/.
 * designSystemFiles: the files of packages/design-system/dist the preview will serve (studio passes the list
 * committed on origin's default branch). Without it, the checkout's own dist folder is listed.
 */
export function loadProduct(root, name, { designSystemFiles, designSystemError } = {}) {
  if (!NAME_RE.test(String(name))) throw new TypeError("invalid product name");
  const loadProblems = [];
  const docs = `docs/products/${name}`;
  const proto = `products/${name}/prototype`;
  let spec = null;
  let status = null;
  if (safeDir(root, docs)) {
    const s = readSmall(join(root, docs, "spec.md"), LIMITS.specBytes);
    if (s.text !== undefined) spec = s.text;
    else if (!s.missing) loadProblems.push(problem("spec-missing", `${docs}/spec.md`, "spec.md must be a regular file under 1 MB"));
    const st = readSmall(join(root, docs, "STATUS.md"), 64 * 1024);
    if (st.text !== undefined) {
      const parsed = parseStatus(st.text, name);
      status = parsed.fields;
      for (const e of parsed.errors) loadProblems.push(problem("status-invalid", `${docs}/STATUS.md`, e));
    } else loadProblems.push(problem("status-invalid", `${docs}/STATUS.md`, "STATUS.md is missing or not a regular file"));
  } else loadProblems.push(problem("spec-missing", docs, "the docs folder is missing or is a symbolic link"));
  let files = new Map();
  let snapshot = new Map();
  let symlinks = [];
  let map = null;
  if (safeDir(root, proto)) {
    const w = walk(join(root, proto));
    files = w.files;
    snapshot = w.buffers;
    symlinks = w.symlinks;
    loadProblems.push(...w.problems);
    map = files.get("map.json") ?? null;
    files.delete("map.json");
  } else if (lstatSync(join(root, proto), { throwIfNoEntry: false })) loadProblems.push(problem("symlink", proto, "the prototype folder must be a real folder, not a symbolic link"));
  let dsFiles = designSystemFiles instanceof Set ? designSystemFiles : null;
  const ds = "packages/design-system/dist";
  if (!dsFiles && designSystemError === undefined && safeDir(root, ds)) {
    const w = walk(join(root, ds), { textExt: new Set(), limits: { ...LIMITS, files: 2000 }, read: false });
    dsFiles = new Set(w.files.keys());
  }
  // snapshot: the exact bytes of every prototype file the check read (map.json included); the preview serves
  // these and nothing from disk.
  return { name, spec, map, status, files, snapshot, symlinks, designSystemFiles: dsFiles, designSystemError, loadProblems };
}

// formatProblems: one line each, "code  where  message".
export function formatProblems(problems) {
  return problems.map((p) => `${p.code}  ${shown(p.where, 120)}  ${shown(p.message, 300)}`).join("\n");
}

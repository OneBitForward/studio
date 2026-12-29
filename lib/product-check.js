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
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

export const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])$/;
export const STAGES = ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"];
// Stages the Director must approve with a recorded `studio ask` ref; the others may simply be done.
export const DIRECTOR_GATES = new Set(["Spec and prototype", "Architecture", "Launch"]);
export const STATES = ["not started", "in progress", "waiting for Director", "changes requested", "approved", "done"];
export const UNDECIDED = "undecided";
export const LIMITS = Object.freeze({ files: 500, fileBytes: 1024 * 1024, totalBytes: 20 * 1024 * 1024, depth: 6, mapBytes: 256 * 1024, specBytes: 1024 * 1024 });

const ID_KIND = { S: "screen", F: "flow", R: "requirement" };
const ID_RE = /^[SFR]-\d{2,3}$/;
const STATE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const PAGE_RE = /^[a-z0-9][a-z0-9-]{0,62}\.html$/;
const FRAGMENT_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TEXT_EXT = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg", ".md", ".txt"]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "data", "xlink:href", "background", "cite", "ping", "manifest", "srcset", "imagesrcset"]);
const NAV_TAGS = { a: "href", area: "href", form: "action", button: "formaction", input: "formaction" };
const NETWORK_JS = ["fetch(", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "importScripts", "RTCPeerConnection", "import(", "http://", "https://"];
// The design system is reached only through absolute /ds/<file> URLs (studio product preview maps them to
// packages/design-system/dist). Any other path into the monorepo is a cross-project reference.
export const DS_PREFIX = "ds";
const CROSS_PROJECT = new Set(["node_modules", "packages", "products", "docs", "src"]);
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

// parseStatus(text, name) -> { ok, errors, fields: {product, character, accent, branch}, stages: [{stage, state, date, approval}], current }
export function parseStatus(text, name) {
  const errors = [];
  const fields = {};
  const stages = [];
  const FIELD_KEYS = { product: "product", character: "character", accent: "accent", branch: "branch" };
  if (typeof text !== "string") return { ok: false, errors: ["STATUS.md is missing"], fields, stages, current: null };
  if (text.length > 64 * 1024) return { ok: false, errors: ["STATUS.md is larger than 64 KB"], fields, stages, current: null };
  for (const line of text.split("\n")) {
    const cells = tableCells(line);
    if (!cells) continue;
    const key = cells[0].toLowerCase();
    if (cells.length === 2 && Object.hasOwn(FIELD_KEYS, key)) {
      if (Object.hasOwn(fields, key)) errors.push(`field ${cells[0]} appears twice`);
      fields[key] = cells[1].replace(/^`|`$/g, "");
      continue;
    }
    const stage = STAGES.find((s) => s.toLowerCase() === key);
    if (!stage) continue;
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
  if (seen.length !== STAGES.length || seen.some((s, i) => s !== STAGES[i])) {
    errors.push(`the stage table must list ${STAGES.join(", ")} once each, in that order`);
  }
  let current = null;
  let open = false;
  for (const s of stages) {
    const where = `stage ${s.stage}`;
    if (!STATES.includes(s.state)) errors.push(`${where}: state must be one of: ${STATES.join(", ")}`);
    if (s.date && !validDate(s.date)) errors.push(`${where}: date must be YYYY-MM-DD`);
    if (s.approval && !REF_RE.test(s.approval)) errors.push(`${where}: Director approval must be a studio ask ref such as Q-12`);
    const finished = s.state === "approved" || s.state === "done";
    if (finished && !s.date) errors.push(`${where}: a finished stage needs its date`);
    if (DIRECTOR_GATES.has(s.stage) && s.state === "done") errors.push(`${where}: this gate is finished only when the Director approved it (state approved, with the Q ref)`);
    if (s.state === "approved" && !s.approval) errors.push(`${where}: approved needs the Director approval ref (Q-n)`);
    if (open && s.state !== "not started") errors.push(`${where}: started before the stage above it was finished`);
    if (!finished) {
      if (current === null) current = s.stage;
      open = true;
    }
  }
  if (current === null && stages.length) current = "launched";
  return { ok: errors.length === 0, errors, fields, stages, current };
}

// ---------- HTML scanning (one forward pass) ----------

const WS = new Set([" ", "\t", "\n", "\r", "\f"]);
const isAlpha = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");

// scanHtml(text) -> { tags: [{name, attrs: [{name, value}], line}], scripts: [{line, inline, empty}] }
export function scanHtml(text) {
  const tags = [];
  const lower = text.toLowerCase();
  const n = text.length;
  let i = 0;
  let line = 1;
  let counted = 0;
  const lineAt = (pos) => {
    for (; counted < pos && counted < n; counted++) if (text[counted] === "\n") line++;
    return line;
  };
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    i = lt;
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    const next = text[i + 1] ?? "";
    if (next === "/" || next === "!" || next === "?") {
      const end = text.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (!isAlpha(next)) {
      i++;
      continue;
    }
    const tagLine = lineAt(i);
    let j = i + 1;
    while (j < n && !WS.has(text[j]) && text[j] !== ">" && text[j] !== "/") j++;
    const name = lower.slice(i + 1, j);
    const attrs = [];
    while (j < n) {
      while (j < n && (WS.has(text[j]) || text[j] === "/")) j++;
      if (j >= n) break;
      if (text[j] === ">") {
        j++;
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
    const tag = { name, attrs, line: tagLine };
    tags.push(tag);
    i = j;
    if (name === "script" || name === "style" || name === "textarea" || name === "title") {
      const e = lower.indexOf(`</${name}`, i);
      tag.content = text.slice(i, e < 0 ? n : e);
      i = e < 0 ? n : e;
    }
  }
  return { tags };
}

const attr = (tag, name) => {
  const a = tag.attrs.find((x) => x.name === name);
  return a ? (a.value ?? "") : undefined;
};

// decodeEntities: the character references a browser would resolve in an attribute value.
export function decodeEntities(s) {
  const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", sol: "/", bsol: "\\", tab: "\t", newline: "\n", period: ".", num: "#", quest: "?", percnt: "%" };
  let out = "";
  let i = 0;
  while (i < s.length) {
    const amp = s.indexOf("&", i);
    if (amp < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, amp);
    let j = amp + 1;
    let code = null;
    if (s[j] === "#") {
      j++;
      const hex = s[j] === "x" || s[j] === "X";
      if (hex) j++;
      const start = j;
      while (j < s.length && j - start < 8 && (hex ? /[0-9a-fA-F]/.test(s[j]) : s[j] >= "0" && s[j] <= "9")) j++;
      if (j > start) code = Number.parseInt(s.slice(start, j), hex ? 16 : 10);
      if (code !== null) {
        out += code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
        if (s[j] === ";") j++;
        i = j;
        continue;
      }
    } else {
      const start = j;
      while (j < s.length && j - start < 10 && isAlpha(s[j])) j++;
      const word = s.slice(start, j).toLowerCase();
      if (Object.hasOwn(NAMED, word)) {
        out += NAMED[word];
        if (s[j] === ";") j++;
        i = j;
        continue;
      }
    }
    out += "&";
    i = amp + 1;
  }
  return out;
}

// classifyUrl(raw) -> { kind: "local"|"fragment"|"design-system"|"ignore"|"bad", path, fragment, why }
// Normalises the way a browser does before deciding: tabs and newlines removed, C0 controls and spaces trimmed.
export function classifyUrl(raw, fromPage = "index.html") {
  // eslint-disable-next-line no-control-regex
  const v = decodeEntities(String(raw)).replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/.test(v)) return { kind: "bad", why: "has control or invisible characters" };
  if (v.includes("\\")) return { kind: "bad", why: "has a backslash" };
  if (v.startsWith("//")) return { kind: "bad", why: "points to another site" };
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(v);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    if (s === "mailto" || s === "tel") return { kind: "ignore" };
    if (s === "javascript") return { kind: "bad", why: "is a javascript: URL" };
    if (s === "data") return { kind: "bad", why: "is a data: URL (blocked by the Content-Security-Policy)" };
    return { kind: "bad", why: `points outside the prototype (${shown(s, 20)}:)` };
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
  if (absolute && segs[0] === DS_PREFIX) return { kind: "design-system", path: segs.slice(1).join("/"), fragment };
  if (absolute && segs[0] === "design-system") return { kind: "bad", why: `reaches the design system by another path; use /${DS_PREFIX}/<file>` };
  if (absolute && CROSS_PROJECT.has(segs[0])) return { kind: "bad", why: `reaches outside the prototype (/${segs[0]}/); only /${DS_PREFIX}/ is shared` };
  return { kind: "local", path: segs.join("/"), fragment };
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
    const def = /^\s{0,3}(?:#{1,6}[ \t]+|[-*+][ \t]+|\d{1,3}\.[ \t]+|\|[ \t]*)?(?:\*\*|`)?([SFR]-\d{2,3})(?:\*\*|`)?(?=$|[\s:.|)—–-])/.exec(line);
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
  if (extra !== undefined || !PAGE_RE.test(page) || (fragment !== undefined && !FRAGMENT_RE.test(fragment))) return null;
  return { page, fragment: fragment ?? null };
}

// analyseHtml: everything one prototype file says about itself (problems, ids, outgoing links).
function analyseHtml(path, text, status, out, svg = false) {
  const { tags } = scanHtml(text);
  const ids = new Set();
  const links = [];
  const urls = [];
  let root = null;
  for (const tag of tags) {
    const where = `${path}:${tag.line}`;
    if (tag.name === "html" && !root) root = tag;
    if (tag.name === "script") {
      const src = attr(tag, "src");
      if (src === undefined) out.push(problem("inline-script", where, "inline <script>: put scripts in a file next to the page (the preview's policy blocks inline code)"));
    }
    if (tag.name === "style") out.push(problem("inline-style", where, "<style> element: put product CSS in a stylesheet inside @layer product"));
    if (tag.name === "base") out.push(problem("base-element", where, "<base> changes how every link resolves; remove it"));
    if (tag.name === "meta" && String(attr(tag, "http-equiv") ?? "").toLowerCase() === "refresh") out.push(problem("meta-refresh", where, "<meta http-equiv=refresh>: link to the next screen instead"));
    for (const a of tag.attrs) {
      if (a.name === "id" && a.value) ids.add(a.value);
      if (a.name === "style") out.push(problem("inline-style", where, "style attribute: use design-system classes or product CSS"));
      else if (a.name.length > 2 && a.name.startsWith("on")) out.push(problem("event-handler", where, `${shown(a.name, 30)} attribute: inline event handlers are blocked; use a script file only if a native element cannot do it`));
      else if (URL_ATTRS.has(a.name) && a.value !== null) {
        const values = a.name.endsWith("srcset") ? a.value.split(",").map((c) => c.trim().split(/\s+/)[0]).filter(Boolean) : [a.value];
        for (const v of values) {
          const c = classifyUrl(v, path);
          urls.push({ where, c, raw: v });
          if (NAV_TAGS[tag.name] === a.name && (c.kind === "local" || c.kind === "fragment")) links.push(c);
        }
      }
    }
  }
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
  const urls = [];
  if (!text.includes("@layer product")) out.push(problem("css-layer", path, "product CSS goes inside @layer product"));
  let i = 0;
  const lower = text.toLowerCase();
  while (i < text.length) {
    const at = lower.indexOf("url(", i);
    const imp = lower.indexOf("@import", i);
    if (at < 0 && imp < 0) break;
    if (imp >= 0 && (at < 0 || imp < at)) {
      let j = imp + 7;
      while (j < text.length && WS.has(text[j])) j++;
      const q = text[j];
      if (q === '"' || q === "'") {
        const e = text.indexOf(q, j + 1);
        urls.push({ where: path, c: classifyUrl(text.slice(j + 1, e < 0 ? text.length : e), path), raw: "" });
        i = e < 0 ? text.length : e + 1;
      } else i = j;
      continue;
    }
    let j = at + 4;
    while (j < text.length && WS.has(text[j])) j++;
    const q = text[j];
    let value;
    if (q === '"' || q === "'") {
      const e = text.indexOf(q, j + 1);
      value = text.slice(j + 1, e < 0 ? text.length : e);
      i = e < 0 ? text.length : e + 1;
    } else {
      const e = text.indexOf(")", j);
      value = text.slice(j, e < 0 ? text.length : e).trim();
      i = e < 0 ? text.length : e + 1;
    }
    urls.push({ where: path, c: classifyUrl(value, path), raw: value });
  }
  return urls;
}

function analyseJs(path, text, out) {
  for (const needle of NETWORK_JS) {
    if (text.includes(needle)) out.push(problem("network", path, `uses ${needle.replace("(", "")}: a prototype makes no network requests and loads nothing remote`));
  }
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
    if (typeof text !== "string") continue;
    const e = ext(path);
    if (e === ".html") pages.set(path, analyseHtml(path, text, input.status, out));
    else if (e === ".svg") urls.push(...analyseHtml(path, text, null, out, true).urls);
    else if (e === ".css") urls.push(...analyseCss(path, text, out));
    else if (e === ".js" || e === ".mjs") analyseJs(path, text, out);
  }
  for (const p of pages.values()) urls.push(...p.urls);
  for (const u of urls) {
    const { c } = u;
    if (c.kind === "bad") out.push(problem("bad-link", u.where, `"${shown(u.raw, 60)}" ${c.why}`));
    else if (c.kind === "design-system") {
      if (input.designSystemFiles && !input.designSystemFiles.has(c.path)) out.push(problem("dangling-link", u.where, `/${DS_PREFIX}/${shown(c.path, 60)} is not a file in packages/design-system/dist`));
    } else if (c.kind === "local" || c.kind === "fragment") {
      if (!files.has(c.path)) out.push(problem("dangling-link", u.where, `"${shown(u.raw, 60)}" points to a file that does not exist`));
      else if (c.fragment && pages.has(c.path) && !pages.get(c.path).ids.has(c.fragment)) out.push(problem("dangling-link", u.where, `"${shown(u.raw, 60)}": ${shown(c.path, 40)} has no element with id ${shown(c.fragment, 40)}`));
    }
  }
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

// walk(dir) -> { files: Map(rel -> text|null), symlinks: [], problems: [] }
export function walk(dir, { textExt = TEXT_EXT, limits = LIMITS } = {}) {
  const files = new Map();
  const symlinks = [];
  const problems = [];
  let total = 0;
  const visit = (abs, rel, depth) => {
    if (depth > limits.depth) {
      problems.push(problem("too-deep", rel, `folders nest deeper than ${limits.depth} levels`));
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
      const st = lstatSync(join(abs, ent.name));
      if (textExt.has(ext(r))) {
        if (st.size > limits.fileBytes || total + st.size > limits.totalBytes) {
          problems.push(problem("too-large", r, "file is too large to check"));
          continue;
        }
        total += st.size;
        files.set(r, readFileSync(join(abs, ent.name), "utf8"));
      } else files.set(r, null);
    }
  };
  visit(dir, "", 0);
  return { files, symlinks, problems };
}

/**
 * loadProduct(root, name) -> the input of checkProduct, read from a checkout (or worktree) at root.
 * Paths: docs/products/<name>/{spec.md,STATUS.md}, products/<name>/prototype/, packages/design-system/dist/.
 */
export function loadProduct(root, name) {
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
  let symlinks = [];
  let map = null;
  if (safeDir(root, proto)) {
    const w = walk(join(root, proto));
    files = w.files;
    symlinks = w.symlinks;
    loadProblems.push(...w.problems);
    map = files.get("map.json") ?? null;
    files.delete("map.json");
  } else if (lstatSync(join(root, proto), { throwIfNoEntry: false })) loadProblems.push(problem("symlink", proto, "the prototype folder must be a real folder, not a symbolic link"));
  let designSystemFiles = null;
  const ds = "packages/design-system/dist";
  if (safeDir(root, ds)) {
    const w = walk(join(root, ds), { textExt: new Set(), limits: { ...LIMITS, files: 2000 } });
    designSystemFiles = new Set(w.files.keys());
  }
  return { name, spec, map, status, files, symlinks, designSystemFiles, loadProblems };
}

// formatProblems: one line each, "code  where  message".
export function formatProblems(problems) {
  return problems.map((p) => `${p.code}  ${shown(p.where, 120)}  ${shown(p.message, 300)}`).join("\n");
}

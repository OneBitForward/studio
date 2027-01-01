// Studio Console: the small Markdown renderer for the stored documents (the research view and the product documents).
//
// The text is untrusted: written by agents or derived from web pages. The renderer is hand-written and deliberately
// small. Every character that reaches the page goes through esc(); no HTML from the source is passed on (tags,
// entities and comments come out as text, or not at all for comments); the only links are bare http(s) addresses
// that normaliseUrl() accepts (rel="noopener noreferrer nofollow", a new tab, the host shown beside each). A
// Markdown link [label](relative/path) shows its label as plain text; any other link form stays as typed.
//
// Recognised: headings 1-6, paragraphs, bullet, numbered and task lists (nested up to 4 levels, wrapped lines), fenced code
// blocks, pipe tables, block quotes, horizontal rules, and inline `code`, **bold**, *emphasis*, \ escapes. HTML
// comments outside code blocks are removed.
//
// Cost: linear in the size of the text. There is no regular expression that can backtrack on a long line; the inline
// scanner reads each character once, looks for a closing backtick run through per-length position lists with a
// forward-only pointer, and pairs emphasis delimiters on stacks whose entries are popped at most once. The few
// bounded look-aheads (a link's label and target) read at most a few hundred characters.
import { esc, tableScroll } from "./ui.js";
import { normaliseUrl } from "../lib/web-policy.js";

const LABEL_MAX = 200;
const TARGET_MAX = 300;
const LIST_DEPTH = 4;
const QUOTE_DEPTH = 4;

const isWs = (c) => c === undefined || /\s/.test(c);
const isPunct = (c) => c !== undefined && /[\p{P}\p{S}]/u.test(c);
const ASCII_PUNCT = "!\"#$%&'()*+,-./:;<=>?@[\\]^_{|}~";

// A URL ends at white space or one of < > " ' `; trailing punctuation is not part of it.
const URL_STOP = new Set(["<", ">", '"', "'", "`"]);
const URL_TRAIL = new Set([".", ",", ";", ":", "!", "?", "'", '"', "*", "_", ")", "]"]);

/**
 * inline(text) -> HTML of one run of text: `code`, **bold**, *emphasis* and bare http(s) addresses as safe links (host
 * beside each), everything else escaped. noLinks: inside a link label no further label is parsed.
 */
export function inline(text, noLinks = false) {
  const s = String(text);
  const n = s.length;
  const nodes = [];
  let buf = "";
  const flush = () => {
    if (buf) {
      nodes.push({ h: esc(buf) });
      buf = "";
    }
  };

  // Every run of backticks, by length, so a span's closing run is found without scanning back and forth.
  const runs = new Map();
  if (s.includes("`")) {
    for (let i = 0; i < n; ) {
      if (s[i] !== "`") {
        i++;
        continue;
      }
      let j = i;
      while (j < n && s[j] === "`") j++;
      const list = runs.get(j - i);
      if (list) list.push(i);
      else runs.set(j - i, [i]);
      i = j;
    }
  }
  const ptr = new Map();

  // Emphasis: a stack of open delimiters per character, and one global stack so that crossing pairs can be dropped.
  const stacks = { "*": [], _: [] };
  const all = [];

  const delimiter = (ch, len, open, close) => {
    flush();
    const d = { d: true, ch, len, open, close, opens: [], closes: [], dead: false, at: nodes.length };
    nodes.push(d);
    while (d.len > 0 && d.close) {
      const st = stacks[ch];
      while (st.length && st.at(-1).dead) st.pop();
      const o = st.at(-1);
      if (!o || d.at - o.at < 2) break;
      const use = d.len >= 2 && o.len >= 2 ? 2 : 1;
      o.len -= use;
      d.len -= use;
      o.opens.push(use === 2 ? "strong" : "em");
      d.closes.push(use === 2 ? "strong" : "em");
      while (all.at(-1) !== o) all.pop().dead = true;
      if (o.len === 0) {
        all.pop();
        st.pop();
        o.dead = true;
      }
    }
    if (d.len > 0 && d.open) {
      stacks[ch].push(d);
      all.push(d);
    }
  };

  for (let i = 0; i < n; ) {
    const c = s[i];
    if (c === "\\" && i + 1 < n && s[i + 1] !== "`" && ASCII_PUNCT.includes(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
    } else if (c === "`") {
      let j = i;
      while (j < n && s[j] === "`") j++;
      const len = j - i;
      const list = runs.get(len);
      let p = ptr.get(len) ?? 0;
      while (p < list.length && list[p] < j) p++;
      if (p < list.length) {
        let code = s.slice(j, list[p]);
        if (code.length > 2 && code[0] === " " && code.at(-1) === " " && code.trim() !== "") code = code.slice(1, -1);
        flush();
        nodes.push({ h: `<code>${esc(code)}</code>` });
        ptr.set(len, p + 1);
        i = list[p] + len;
      } else {
        ptr.set(len, p);
        buf += s.slice(i, j);
        i = j;
      }
    } else if ((c === "h" || c === "H") && /^https?:\/\//i.test(s.slice(i, i + 8))) {
      let j = i;
      while (j < n && !URL_STOP.has(s[j]) && !/\s/.test(s[j])) j++;
      while (j > i && URL_TRAIL.has(s[j - 1])) j--;
      const raw = s.slice(i, j);
      const url = normaliseUrl(raw);
      if (url) {
        flush();
        const host = new URL(url).host;
        nodes.push({ h: `<a class="ob-link" href="${esc(url)}" rel="noopener noreferrer nofollow" target="_blank">${esc(raw)}</a> <span class="muted small">(${esc(host)})</span>` });
      } else buf += raw;
      i = j;
    } else if (c === "[" && !noLinks) {
      // [label](relative/path): the label as text. A target with a scheme or starting with // is not a relative path.
      let close = -1;
      for (let j = i + 1; j < n && j <= i + LABEL_MAX; j++) {
        if (s[j] === "[") break;
        if (s[j] === "]") {
          close = j;
          break;
        }
      }
      let end = -1;
      if (close > i + 1 && s[close + 1] === "(") {
        for (let j = close + 2; j < n && j <= close + 2 + TARGET_MAX; j++) {
          const t = s[j];
          if (t === ")") {
            end = j;
            break;
          }
          if (t === "(" || t === "[" || t === "]" || /\s/.test(t)) break;
        }
      }
      const target = end > 0 ? s.slice(close + 2, end) : "";
      if (end > 0 && target && !target.includes(":") && !target.startsWith("//")) {
        flush();
        nodes.push({ h: inline(s.slice(i + 1, close), true) });
        i = end + 1;
      } else {
        buf += c;
        i++;
      }
    } else if (c === "*" || c === "_") {
      let j = i;
      while (j < n && s[j] === c) j++;
      const len = j - i;
      const prev = s[i - 1];
      const next = s[j];
      const L = !isWs(next) && (!isPunct(next) || isWs(prev) || isPunct(prev));
      const R = !isWs(prev) && (!isPunct(prev) || isWs(next) || isPunct(next));
      let open = c === "_" ? L && (!R || isPunct(prev)) : L;
      let close = c === "_" ? R && (!L || isPunct(next)) : R;
      // Paths and globs (src/*.js, **/*.md): a star next to a slash is text.
      if (len > 3 || (c === "*" && (prev === "/" || prev === "\\" || next === "/"))) open = close = false;
      if (open || close) delimiter(c, len, open, close);
      else buf += s.slice(i, j);
      i = j;
    } else {
      buf += c;
      i++;
    }
  }
  flush();
  return nodes
    .map((x) => {
      if (!x.d) return x.h;
      const rest = x.ch.repeat(x.len);
      return `${x.closes.map((t) => `</${t}>`).join("")}${rest}${[...x.opens].reverse().map((t) => `<${t}>`).join("")}`;
    })
    .join("");
}

// ---- blocks ----

const indentOf = (line) => {
  let w = 0;
  for (const ch of line) {
    if (ch === " ") w++;
    else if (ch === "\t") w += 4;
    else break;
  }
  return w;
};

// fenceOpen(line) -> { ch, len, indent } of an opening code fence, or null.
function fenceOpen(line) {
  const t = line.trimStart();
  const ch = t[0];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (t[len] === ch) len++;
  if (len < 3) return null;
  if (ch === "`" && t.slice(len).includes("`")) return null;
  return { ch, len, indent: line.length - t.length };
}
function closesFence(line, f) {
  const t = line.trim();
  if (t.length < f.len) return false;
  for (let i = 0; i < t.length; i++) if (t[i] !== f.ch) return false;
  return true;
}

// stripComments(lines): the HTML comments outside code blocks removed (a comment that is never closed stays text).
function stripComments(lines) {
  const lastClose = lines.findLastIndex((l) => l.includes("-->"));
  const out = [];
  let fence = null;
  let inside = false;
  for (let k = 0; k < lines.length; k++) {
    let l = lines[k];
    if (inside) {
      const e = l.indexOf("-->");
      if (e < 0) {
        out.push("");
        continue;
      }
      l = l.slice(e + 3);
      inside = false;
    } else if (fence) {
      out.push(l);
      if (closesFence(l, fence)) fence = null;
      continue;
    }
    let res = "";
    let pos = 0;
    let removed = false;
    for (;;) {
      const a = l.indexOf("<!--", pos);
      if (a < 0) {
        res += l.slice(pos);
        break;
      }
      const b = l.indexOf("-->", a + 4);
      if (b >= 0) {
        res += l.slice(pos, a);
        pos = b + 3;
        removed = true;
      } else if (k < lastClose) {
        res += l.slice(pos, a);
        inside = true;
        removed = true;
        break;
      } else {
        res += l.slice(pos);
        break;
      }
    }
    if (removed && !res.trim()) res = "";
    if (!inside) fence = fenceOpen(res);
    out.push(res);
  }
  return out;
}

function heading(line) {
  let p = 0;
  while (line[p] === " ") p++;
  if (p > 3) return null;
  let q = p;
  while (line[q] === "#") q++;
  const level = q - p;
  if (level < 1 || level > 6) return null;
  if (q < line.length && line[q] !== " " && line[q] !== "\t") return null;
  let t = line.slice(q).trim();
  let e = t.length;
  while (e > 0 && t[e - 1] === "#") e--;
  if (e < t.length && (e === 0 || t[e - 1] === " " || t[e - 1] === "\t")) t = t.slice(0, e).trim();
  return { level, text: t };
}

function isHr(line) {
  const t = line.trim();
  const c = t[0];
  if (c !== "-" && c !== "*" && c !== "_") return false;
  let count = 0;
  for (const x of t) {
    if (x === c) count++;
    else if (x !== " " && x !== "\t") return false;
  }
  return count >= 3;
}

const quoteBody = (line) => {
  const t = line.trimStart();
  if (t[0] !== ">" || line.length - t.length > 3) return null;
  return t[1] === " " ? t.slice(2) : t.slice(1);
};

// listMarker(line) -> { indent, ordered, num, text } or null (an item needs some text after its marker).
function listMarker(line) {
  const indent = indentOf(line);
  const t = line.trimStart();
  let p = 0;
  let ordered = false;
  let num = 1;
  if ((t[0] === "-" || t[0] === "*" || t[0] === "+") && (t[1] === " " || t[1] === "\t")) p = 1;
  else {
    while (p < t.length && p < 9 && t.charCodeAt(p) >= 48 && t.charCodeAt(p) <= 57) p++;
    if (p === 0 || (t[p] !== "." && t[p] !== ")") || (t[p + 1] !== " " && t[p + 1] !== "\t")) return null;
    ordered = true;
    num = Number(t.slice(0, p));
    p++;
  }
  const text = t.slice(p).trim();
  return text ? { indent, ordered, num, text } : null;
}

// splitRow(line) -> the cells of a pipe-table row (\| is a literal pipe).
function splitRow(line) {
  let t = line.trim();
  if (t[0] === "|") t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\\" && t[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (t[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
}
function delimRow(line) {
  if (!line.includes("-")) return null;
  const cells = splitRow(line);
  const align = [];
  for (const c of cells) {
    let a = 0;
    let b = c.length;
    const left = c[0] === ":";
    const right = c.length > 1 && c.at(-1) === ":";
    if (left) a++;
    if (right) b--;
    if (b - a < 1) return null;
    for (let i = a; i < b; i++) if (c[i] !== "-") return null;
    align.push(left && right ? "c" : right ? "r" : left ? "l" : "");
  }
  return align;
}
const tableStart = (lines, k) => k + 1 < lines.length && lines[k].includes("|") && lines[k + 1].includes("-") && (() => {
  const a = delimRow(lines[k + 1]);
  return a !== null && a.length === splitRow(lines[k]).length;
})();

// Does line k start a block that ends a paragraph?
function startsBlock(lines, k) {
  const line = lines[k];
  if (fenceOpen(line) || heading(line) || isHr(line) || quoteBody(line) !== null || tableStart(lines, k)) return true;
  const m = listMarker(line);
  return m !== null && (!m.ordered || m.num === 1);
}

function buildLists(flat) {
  const roots = [];
  const stack = [];
  for (const it of flat) {
    while (stack.length && it.indent < stack.at(-1).indent) stack.pop();
    let top = stack.at(-1);
    if (top && it.indent === top.indent && top.list.ordered !== it.ordered) {
      stack.pop();
      top = stack.at(-1);
    }
    const item = { text: it.text, task: it.task, kids: [] };
    if (top && it.indent === top.indent) top.list.items.push(item);
    else if (top && stack.length >= LIST_DEPTH) top.list.items.push(item);
    else {
      const list = { ordered: it.ordered, start: it.num, items: [item] };
      const parent = top?.list.items.at(-1);
      if (parent) parent.kids.push(list);
      else roots.push(list);
      stack.push({ indent: it.indent, list });
    }
  }
  return roots;
}
function listHtml(list) {
  const tag = list.ordered ? "ol" : "ul";
  const start = list.ordered && list.start !== 1 ? ` start="${list.start}"` : "";
  const items = list.items.map((it) => {
    const mark = it.task === null ? "" : `<span class="lc-doc__box" aria-hidden="true">${it.task ? "\u2611" : "\u2610"}</span><span class="ob-visually-hidden">${it.task ? "Done: " : "To do: "}</span>`;
    return `<li${it.task === null ? "" : ' class="lc-doc__task"'}>${mark}${inline(it.text)}${it.kids.map(listHtml).join("")}</li>`;
  });
  return `<${tag}${start}>${items.join("")}</${tag}>`;
}
function taskOf(text) {
  if (text.length >= 3 && text[0] === "[" && text[2] === "]" && (text[1] === " " || text[1] === "x" || text[1] === "X") && (text.length === 3 || text[3] === " ")) {
    return { task: text[1] !== " ", text: text.slice(4).trim() };
  }
  return { task: null, text };
}

function blocks(lines, depth) {
  const out = [];
  const n = lines.length;
  let i = 0;
  while (i < n) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const f = fenceOpen(line);
    if (f) {
      const body = [];
      i++;
      while (i < n && !closesFence(lines[i], f)) {
        let l = lines[i];
        let cut = 0;
        while (cut < f.indent && l[cut] === " ") cut++;
        body.push(l.slice(cut));
        i++;
      }
      i++;
      out.push(`<div class="ob-code lc-doc__code"><pre class="ob-code__pre" tabindex="0" role="region" aria-label="Code block"><code>${esc(body.join("\n"))}</code></pre></div>`);
      continue;
    }
    const h = heading(line);
    if (h) {
      const lv = Math.min(h.level + 1, 6);
      out.push(`<h${lv}>${inline(h.text)}</h${lv}>`);
      i++;
      continue;
    }
    if (isHr(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    if (depth < QUOTE_DEPTH && quoteBody(line) !== null) {
      const inner = [];
      while (i < n && quoteBody(lines[i]) !== null) inner.push(quoteBody(lines[i++]));
      out.push(`<blockquote class="lc-research__header">${blocks(inner, depth + 1).join("")}</blockquote>`);
      continue;
    }
    if (tableStart(lines, i)) {
      const head = splitRow(line);
      const align = delimRow(lines[i + 1]);
      const cls = (k) => (align[k] ? ` class="lc-doc__al-${align[k]}"` : "");
      const rows = [];
      i += 2;
      while (i < n && lines[i].trim() && lines[i].includes("|") && !fenceOpen(lines[i]) && !heading(lines[i]) && quoteBody(lines[i]) === null) {
        const cells = splitRow(lines[i++]);
        rows.push(head.map((_, k) => cells[k] ?? ""));
      }
      const thead = `<thead><tr>${head.map((c, k) => `<th scope="col"${cls(k)}>${inline(c)}</th>`).join("")}</tr></thead>`;
      const tbody = rows.length ? `<tbody>${rows.map((r) => `<tr>${r.map((c, k) => `<td${cls(k)}>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody>` : "";
      out.push(tableScroll("Table", `<table class="ob-table lc-doc__table">${thead}${tbody}</table>`));
      continue;
    }
    const m = listMarker(line);
    if (m) {
      const flat = [];
      let blank = false;
      while (i < n) {
        const l = lines[i];
        if (!l.trim()) {
          blank = true;
          i++;
          continue;
        }
        const lm = listMarker(l);
        if (isHr(l) || fenceOpen(l) || heading(l) || quoteBody(l) !== null) break;
        if (lm) {
          const t = taskOf(lm.text);
          flat.push({ indent: lm.indent, ordered: lm.ordered, num: lm.num, task: t.task, text: t.text });
        } else if (flat.length && (!blank || indentOf(l) >= 2) && !tableStart(lines, i)) {
          flat.at(-1).text += ` ${l.trim()}`;
        } else break;
        blank = false;
        i++;
      }
      if (!flat.length) i++;
      out.push(...buildLists(flat).map(listHtml));
      continue;
    }
    const para = [line.trim()];
    i++;
    while (i < n && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++].trim());
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out;
}

/**
 * renderDocument(text, { max }) -> HTML of the stored document: every character escaped, the Markdown above
 * recognised. max: at most this many lines, each at most this many characters (research documents are checked to
 * fit; a product document passes Infinity and is shown whole).
 */
export function renderDocument(text, { max = 4000 } = {}) {
  const lines = String(text)
    .split("\n")
    .slice(0, max)
    .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l).slice(0, max));
  return blocks(stripComments(lines), 0).join("\n");
}

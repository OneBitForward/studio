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
// comments outside code are replaced by a short "Comment not shown" note; output is capped (about 2 MB).
//
// Cost: linear in the size of the text. There is no regular expression that can backtrack on a long line; the inline
// scanner reads each character once, looks for a closing backtick run through per-length position lists with a
// forward-only pointer, and pairs emphasis delimiters on stacks whose entries are popped at most once. The few
// bounded look-aheads (a link's label and target) read at most a few hundred characters.
import { esc, tableScroll } from "./ui.js";
import { normaliseUrl } from "../lib/web-policy.js";

const ESC_COST = { "&": 5, "<": 4, ">": 4, '"': 6, "'": 5 };
const MAX_LINKS = 500;
const HARD_SOURCE = 1024 * 1024; // at least lib/product-docs.js DOC_MAX: every document the reader accepts is shown in full
const LABEL_MAX = 200;
const TARGET_MAX = 300;
const LIST_DEPTH = 4;
const QUOTE_DEPTH = 4;
const MAX_COLS = 30;
const MAX_CELLS = 20000;
const BUDGET = 2_000_000;

const isWs = (c) => c === undefined || /\s/.test(c);
const isPunct = (c) => c !== undefined && /[\p{P}\p{S}]/u.test(c);
const ASCII_PUNCT = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

// A URL ends at white space or one of < > " ' `; trailing punctuation is not part of it.
const URL_STOP = new Set(["<", ">", '"', "'", "`"]);
const URL_TRAIL = new Set([".", ",", ";", ":", "!", "?", "'", '"', "*", "_", ")", "]"]);

/**
 * inline(text) -> HTML of one run of text: `code`, **bold**, *emphasis* and bare http(s) addresses as safe links (host
 * beside each), everything else escaped. noLinks: inside a link label no further label is parsed.
 */
export const inline = (text, noLinks = false) => inlineImpl(text, noLinks, false);

// marks: the renderer's own "comment not shown" markers (private-use characters that renderDocument first removes from
// the source) become a muted note; in the exported inline() they stay plain text, so a document cannot forge one.
function inlineImpl(text, noLinks, marks, bud = null) {
  const s = String(text);
  const n = s.length;
  const nodes = [];
  // The output is bounded while it is built: used counts the HTML made so far, bufCost what buf will escape to, and
  // nothing is added that would pass the budget's remaining size (then the scan stops and the budget is marked cut).
  const limit = bud ? Math.max(bud.left, 0) : Infinity;
  let used = 0;
  let bufCost = 0;
  let over = false;
  let buf = "";
  const add = (str) => {
    let c = 0;
    for (let k = 0; k < str.length; k++) c += ESC_COST[str[k]] ?? 1;
    if (used + bufCost + c > limit) over = true;
    else {
      buf += str;
      bufCost += c;
    }
  };
  const put = (h) => {
    if (used + bufCost + h.length > limit) {
      over = true;
      return false;
    }
    used += h.length;
    nodes.push({ h });
    return true;
  };
  const flush = () => {
    if (buf) {
      const h = esc(buf);
      used += h.length;
      nodes.push({ h });
      buf = "";
      bufCost = 0;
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
    used += 30; // room for the tags it may carry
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

  let i = 0;
  while (i < n && !over) {
    const c = s[i];
    if (c === "\\" && i + 1 < n && ASCII_PUNCT.includes(s[i + 1])) {
      add(s[i + 1]);
      i += 2;
    } else if (c === "`") {
      let j = i;
      while (j < n && s[j] === "`") j++;
      const len = j - i;
      const list = runs.get(len) ?? [];
      let p = ptr.get(len) ?? 0;
      while (p < list.length && list[p] < j) p++;
      if (p < list.length) {
        let code = s.slice(j, list[p]);
        if (code.length > 2 && code[0] === " " && code.at(-1) === " " && code.trim() !== "") code = code.slice(1, -1);
        flush();
        if (code.includes("\uE000")) code = code.replace(/\uE000\d{1,9}\uE001/g, "[comment]");
        if (!put(`<code>${esc(code)}</code>`)) break;
        ptr.set(len, p + 1);
        i = list[p] + len;
      } else {
        ptr.set(len, p);
        add(s.slice(i, j));
        i = j;
      }
    } else if ((c === "h" || c === "H") && /^https?:\/\//i.test(s.slice(i, i + 8))) {
      let j = i;
      while (j < n && !URL_STOP.has(s[j]) && s[j] !== "\uE000" && !/\s/.test(s[j])) j++;
      while (j > i && URL_TRAIL.has(s[j - 1])) j--;
      const raw = s.slice(i, j);
      const url = normaliseUrl(raw);
      if (url && !noLinks && (!bud || bud.links < MAX_LINKS)) {
        flush();
        const host = new URL(url).host;
        if (!put(`<a class="ob-link" href="${esc(url)}" rel="noopener noreferrer nofollow" target="_blank">${esc(raw)}</a> <span class="muted small">(${esc(host)})</span>`)) break;
        if (bud) bud.links++;
      } else add(raw);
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
        if (!put(inlineImpl(s.slice(i + 1, close), true, marks))) break;
        i = end + 1;
      } else {
        add(c);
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
      else add(s.slice(i, j));
      i = j;
    } else if (marks && c === "\uE000" && s.indexOf("\uE001", i) > i && s.indexOf("\uE001", i) - i <= 12) {
      const e = s.indexOf("\uE001", i);
      flush();
      if (!put(`<span class="muted small">Comment not shown (${esc(s.slice(i + 1, e))} characters)</span>`)) break;
      i = e + 1;
    } else {
      add(c);
      i++;
    }
  }
  flush();
  const html = nodes
    .map((x) => {
      if (!x.d) return x.h;
      const rest = x.ch.repeat(x.len);
      return `${x.closes.map((t) => `</${t}>`).join("")}${rest}${[...x.opens].reverse().map((t) => `<${t}>`).join("")}`;
    })
    .join("");
  if (bud) {
    bud.left -= html.length;
    bud.inl += html.length;
    if (i < n || over) bud.cut = true;
  }
  return html;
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

// The code spans of one line, as [start, end) pairs, found the way inline() finds them (a backslash escapes a
// backtick outside a span; the closing run has the same length), so a comment marker inside a span stays code.
function codeSpans(line) {
  const n = line.length;
  const runs = new Map();
  for (let i = 0; i < n; ) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (j < n && line[j] === "`") j++;
    (runs.get(j - i) ?? runs.set(j - i, []).get(j - i)).push(i);
    i = j;
  }
  const ptr = new Map();
  const spans = [];
  for (let i = 0; i < n; ) {
    if (line[i] === "\\" && i + 1 < n) i += 2;
    else if (line[i] === "`") {
      let j = i;
      while (j < n && line[j] === "`") j++;
      const list = runs.get(j - i) ?? [];
      let p = ptr.get(j - i) ?? 0;
      while (p < list.length && list[p] < j) p++;
      if (p < list.length) {
        spans.push([i, list[p] + (j - i)]);
        ptr.set(j - i, p + 1);
        i = list[p] + (j - i);
      } else {
        ptr.set(j - i, p);
        i = j;
      }
    } else i++;
  }
  return spans;
}

const COMMENT_LINES = 200;
// peel(line): the line without its leading block quote markers (so a fence inside a quote is found).
function peel(l) {
  let p = 0;
  for (;;) {
    while (l[p] === " " || l[p] === "\t") p++;
    if (l[p] !== ">") break;
    p++;
    if (l[p] === " ") p++;
  }
  return l.slice(p);
}
// stripComments(lines): one output line per input line, each HTML comment outside code blocks and code spans replaced
// by a marker that says how much text it held (inline() shows it as a muted note). A comment that is not closed within
// COMMENT_LINES lines stays text. The scan is linear: the next line holding --> is looked up in a table.
function stripComments(lines) {
  const out = [];
  const nextClose = new Array(lines.length + 1).fill(-1);
  const pre = [0];
  for (let j = lines.length - 1; j >= 0; j--) nextClose[j] = lines[j].includes("-->") ? j : nextClose[j + 1];
  for (const l of lines) pre.push(pre.at(-1) + l.length + 1);
  const closeAt = new Map();
  let fence = null;
  let endLine = -1;
  for (let k = 0; k < lines.length; k++) {
    let l = lines[k];
    if (endLine >= 0) {
      if (k < endLine) {
        out.push("");
        continue;
      }
      l = l.slice(l.indexOf("-->") + 3);
      endLine = -1;
    } else if (fence) {
      out.push(l);
      if (closesFence(peel(l), fence)) fence = null;
      continue;
    }
    const spans = l.includes("<!--") && l.includes("`") ? codeSpans(l) : [];
    let sp = 0;
    const find = (from) => {
      let a = l.indexOf("<!--", from);
      while (a >= 0) {
        while (sp < spans.length && spans[sp][1] <= a) sp++;
        if (sp < spans.length && spans[sp][0] <= a) a = l.indexOf("<!--", spans[sp][1]);
        else break;
      }
      return a;
    };
    let res = "";
    let pos = 0;
    for (;;) {
      const a = find(pos);
      if (a < 0) {
        res += l.slice(pos);
        break;
      }
      const b = l.indexOf("-->", a + 4);
      if (b >= 0) {
        res += `${l.slice(pos, a)}\uE000${b + 3 - a}\uE001`;
        pos = b + 3;
        continue;
      }
      const e = nextClose[k + 1];
      if (e < 0 || e > k + COMMENT_LINES) res += l.slice(pos);
      else {
        let x = closeAt.get(e);
        if (x === undefined) closeAt.set(e, (x = lines[e].indexOf("-->")));
        const count = l.length - a + (pre[e] - pre[k + 1]) + 1 + x + 3;
        res += `${l.slice(pos, a)}\uE000${count}\uE001`;
        endLine = e;
      }
      break;
    }
    if (endLine < 0) fence = fenceOpen(peel(res));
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
  return a !== null && a.length <= MAX_COLS && a.length === splitRow(lines[k]).length;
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
// listHtml(list, bud, w): w.n counts the tags added around the text, so the budget also stops a list of many tiny items.
function listHtml(list, bud, w) {
  const tag = list.ordered ? "ol" : "ul";
  const start = list.ordered && list.start !== 1 ? ` start="${list.start}"` : "";
  const items = [];
  for (const it of list.items) {
    w.n += it.task === null ? 40 : 220;
    if (bud.cut || bud.left - w.n <= 0) {
      bud.cut = true;
      break;
    }
    const mark = it.task === null ? "" : `<span class="lc-doc__box" aria-hidden="true">${it.task ? "\u2611" : "\u2610"}</span><span class="ob-visually-hidden">${it.task ? "Done: " : "To do: "}</span>`;
    items.push(`<li${it.task === null ? "" : ' class="lc-doc__task"'}>${mark}${inlineImpl(it.text, false, true, bud)}${it.kids.map((k) => listHtml(k, bud, w)).join("")}</li>`);
  }
  return `<${tag}${start}>${items.join("")}</${tag}>`;
}
function taskOf(text) {
  if (text.length >= 3 && text[0] === "[" && text[2] === "]" && (text[1] === " " || text[1] === "x" || text[1] === "X") && (text.length === 3 || text[3] === " ")) {
    return { task: text[1] !== " ", text: text.slice(4).trim() };
  }
  return { task: null, text };
}

// blocks(lines, raw, depth, ctx) -> the HTML blocks of lines (comments already replaced); raw is the same lines as
// written, which is what a code block shows. ctx is the output budget: { left, cut, links, inl }. Every inline
// text is built against what is left (inlineImpl stops at it), and the builders below stop adding items and rows
// once it is used up, closing what they opened, so the output never passes the budget by more than a few tags.
function blocks(lines, raw, depth, ctx) {
  const out = [];
  const il = (t) => inlineImpl(t, false, true, ctx);
  // emit: a finished leaf block. The inline text in it was counted as it was built (ctx.inl); the tags around it are counted here.
  const emit = (h) => {
    out.push(h);
    ctx.left -= h.length - ctx.inl;
    ctx.inl = 0;
    if (ctx.left <= 0) ctx.cut = true;
  };
  const n = lines.length;
  let i = 0;
  while (i < n && !ctx.cut) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const f = fenceOpen(line);
    if (f) {
      const body = [];
      let cost = 0;
      let trunc = false;
      i++;
      while (i < n && !closesFence(raw[i], f)) {
        if (!trunc) {
          let l = raw[i];
          let cut = 0;
          while (cut < f.indent && l[cut] === " ") cut++;
          l = l.slice(cut);
          let c = 1;
          for (let k = 0; k < l.length; k++) c += ESC_COST[l[k]] ?? 1;
          if (cost + c + 200 > ctx.left) trunc = true;
          else {
            body.push(l);
            cost += c;
          }
        }
        i++;
      }
      i++;
      if (trunc) ctx.cut = true;
      emit(`<div class="ob-code lc-doc__code"><pre class="ob-code__pre" tabindex="0" role="region" aria-label="Code block"><code>${esc(body.join("\n"))}</code></pre></div>`);
      continue;
    }
    const h = heading(line);
    if (h) {
      const lv = Math.min(h.level + 1, 6);
      emit(`<h${lv}>${il(h.text)}</h${lv}>`);
      i++;
      continue;
    }
    if (isHr(line)) {
      emit("<hr>");
      i++;
      continue;
    }
    if (depth < QUOTE_DEPTH && quoteBody(line) !== null) {
      const inner = [];
      const innerRaw = [];
      while (i < n && quoteBody(lines[i]) !== null) {
        inner.push(quoteBody(lines[i]));
        innerRaw.push(quoteBody(raw[i]) ?? quoteBody(lines[i]));
        i++;
      }
      ctx.left -= 90;
      out.push(`<blockquote class="lc-research__header">${blocks(inner, innerRaw, depth + 1, ctx).join("")}</blockquote>`);
      continue;
    }
    if (tableStart(lines, i)) {
      const head = splitRow(line);
      const align = delimRow(lines[i + 1]);
      const cls = (k) => (align[k] ? ` class="lc-doc__al-${align[k]}"` : "");
      const rows = [];
      const maxRows = Math.max(1, Math.floor(MAX_CELLS / head.length));
      let dropped = 0;
      i += 2;
      while (i < n && lines[i].trim() && lines[i].includes("|") && !fenceOpen(lines[i]) && !heading(lines[i]) && quoteBody(lines[i]) === null) {
        if (rows.length < maxRows) {
          const cells = splitRow(lines[i]);
          rows.push(head.map((_, k) => cells[k] ?? ""));
        } else dropped++;
        i++;
      }
      const thead = `<thead><tr>${head.map((c, k) => `<th scope="col"${cls(k)}>${il(c)}</th>`).join("")}</tr></thead>`;
      let wrap = 60 + head.length * 20;
      const trs = [];
      for (const r of rows) {
        wrap += 20 + r.length * 20;
        if (ctx.cut || ctx.left - wrap <= 0) {
          ctx.cut = true;
          break;
        }
        trs.push(`<tr>${r.map((c, k) => `<td${cls(k)}>${il(c)}</td>`).join("")}</tr>`);
      }
      const tbody = trs.length ? `<tbody>${trs.join("")}</tbody>` : "";
      emit(tableScroll("Table", `<table class="ob-table lc-doc__table">${thead}${tbody}</table>`));
      if (dropped) emit(`<p class="muted small">Table cut short: ${dropped} more rows not shown</p>`);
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
      for (const l of buildLists(flat)) {
        if (ctx.cut) break;
        emit(listHtml(l, ctx, { n: 0 }));
      }
      continue;
    }
    const para = [line.trim()];
    i++;
    while (i < n && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++].trim());
    emit(`<p>${il(para.join(" "))}</p>`);
  }
  return out;
}

/**
 * renderDocument(text, { max }) -> HTML of the stored document: every character escaped, the Markdown above
 * recognised. max: at most this many lines, each at most this many characters (research documents are checked to
 * fit; a product document passes Infinity and is shown whole).
 */
export function renderDocument(text, { max = 4000, budget = BUDGET } = {}) {
  try {
    // A hard cap on the source first, so every later pass is bounded: at most HARD_SOURCE characters, cut at a line end.
    let t = String(text);
    let cut = false;
    if (t.length > HARD_SOURCE) {
      t = t.slice(0, HARD_SOURCE);
      const nl = t.lastIndexOf("\n");
      if (nl > 0) t = t.slice(0, nl);
      cut = true;
    }
    const lines = t
      .split("\n")
      .slice(0, max)
      .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l).slice(0, max).replace(/[\uE000\uE001]/g, "\uFFFD"));
    const ctx = { left: budget, cut: false, links: 0, inl: 0 };
    const out = blocks(stripComments(lines), lines, 0, ctx);
    if (cut || ctx.cut) out.push('<p class="muted small">Document cut short here.</p>');
    // No private marker ever reaches the page.
    return out.join("\n").replace(/[\uE000\uE001]/g, "");
  } catch {
    return '<p class="muted small">This document could not be shown here. Read it at a terminal.</p>';
  }
}

// formatQuestion SUMMARY -> { lead, items, tail }: a question summary written as one paragraph with an inline
// enumeration ("1) ... 2) ... Agree, or say what to change.") split into the text before the points, the points
// and a closing instruction, so every surface can show them one after the other. Pure: structure only. The
// markers (1) 2) / 1. 2. / (a) (b) / a) b) / "- " lines) are removed from the items; nothing else is dropped,
// added or reordered, and no text is interpreted (no Markdown, HTML or links). Without a recognised
// enumeration the whole text is the lead.

const ORD = (n) => n;
const LET = (n) => String.fromCharCode(96 + n);
// Each style: a pattern for one marker (preceded by start or a non-word character, followed by whitespace)
// and how its n-th marker reads. "1." must not follow a word character, dot, slash, colon or dash (so "v1.",
// "1.5", "12.05.2026" and "https://x/1. " never count) and needs whitespace and more text after it.
const STYLES = [
  { re: /(?<![\p{L}\p{N}(.:/\-])(\d{1,2})\)(?=\s)/gu, at: ORD },
  { re: /(?<![\p{L}\p{N}.:/\-])(\d{1,2})\.(?=\s+\S)/gu, at: ORD },
  { re: /(?<![\p{L}\p{N}])\(([a-z])\)(?=\s)/gu, at: LET },
  { re: /(?<![\p{L}\p{N}(])([a-z])\)(?=\s)/gu, at: LET },
];
const OPENER = /^(?:Agree|Approve|Reply|Answer|Choose|Pick|Say|OK to|Proceed)\b/u;
const BOUNDARY = /(?<=[.!?])\s+(?=[\p{Lu}])/gu;

const squash = (s) => s.replace(/\s+/gu, " ").trim();

// The marker run 1,2,3... (a,b,c...) of one style: consecutive from the first, at least two.
function run(text, { re, at }) {
  const marks = [];
  let want = 1;
  for (const m of text.matchAll(re)) {
    const v = at === LET ? m[1].charCodeAt(0) - 96 : Number(m[1]);
    if (v === want) {
      marks.push({ start: m.index, end: m.index + m[0].length });
      want += 1;
    }
  }
  return marks.length >= 2 ? marks : null;
}

// The last sentence of the last item is the tail when it is an instruction or a question.
function splitTail(last) {
  let at = -1;
  for (const m of last.matchAll(BOUNDARY)) at = m.index + m[0].length;
  if (at <= 0) return { item: last, tail: "" };
  const final = last.slice(at).trim();
  if (!final || !(OPENER.test(final) || final.endsWith("?"))) return { item: last, tail: "" };
  return { item: last.slice(0, at).trim(), tail: final };
}

// "- " (or "* ") bullet lines: at least two; lines before the first are the lead, unindented lines after the last
// bullet are the tail; any other plain line continues the bullet above it (text is never dropped).
function bullets(text) {
  const lines = text.split(/\r?\n/u);
  const isBullet = (l) => /^\s*[-*]\s+\S/u.test(l);
  if (lines.filter(isBullet).length < 2) return null;
  const first = lines.findIndex(isBullet);
  let lastB = lines.length - 1 - [...lines].reverse().findIndex(isBullet);
  while (lastB + 1 < lines.length && /^\s+\S/u.test(lines[lastB + 1])) lastB += 1;
  const items = [];
  for (const l of lines.slice(first, lastB + 1)) {
    if (isBullet(l)) items.push(l.replace(/^\s*[-*]\s+/u, ""));
    else if (l.trim()) items[items.length - 1] += ` ${l.trim()}`;
  }
  return { lead: squash(lines.slice(0, first).join(" ")), items: items.map(squash), tail: squash(lines.slice(lastB + 1).join(" ")) };
}

export function formatQuestion(summary) {
  const text = typeof summary === "string" ? summary : "";
  if (/[\r\n]/u.test(text)) {
    const b = bullets(text);
    if (b) return b;
  }
  const flat = squash(text);
  for (const style of STYLES) {
    const marks = run(flat, style);
    if (!marks) continue;
    const items = marks.map((m, i) => flat.slice(m.end, i + 1 < marks.length ? marks[i + 1].start : flat.length).trim());
    if (items.some((t) => !t)) continue;
    const { item, tail } = splitTail(items[items.length - 1]);
    items[items.length - 1] = item;
    if (!item) continue;
    return { lead: flat.slice(0, marks[0].start).trim(), items, tail };
  }
  return { lead: flat, items: [], tail: "" };
}

// questionLines SUMMARY: the plain-text lines for a terminal or chat message: the lead, one numbered line per
// point, a blank line, then the tail. Without points: the one line, unchanged.
export function questionLines(summary, { indent = "", numbered = true } = {}) {
  const { lead, items, tail } = formatQuestion(summary);
  if (!items.length) return [lead];
  return [...(lead ? [lead] : []), ...items.map((t, i) => `${indent}${numbered ? `${i + 1}) ` : ""}${t}`), ...(tail ? ["", tail] : [])];
}

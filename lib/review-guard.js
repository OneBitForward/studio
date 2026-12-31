// studio review's guard on what a reviewer wrote (lib/review.sh runs it on every reviewer's raw output before
// anything is posted or stored). A reviewer is a model reading code someone else wrote, so its output is untrusted:
//   - it parses only when the whole output is exactly one JSON array of objects, optionally inside one code fence;
//     anything else is unparsed, and nothing of it is posted (a fixed line says so);
//   - a severity other than high, medium or low becomes "unknown", which counts as high everywhere;
//   - every finding is cleaned and bounded (lib/product-pr-rules.js cleanFinding: the same text studio product pr
//     findings shows) and made safe for GitHub Markdown (mdSafe: no mention, "#" reference, HTML, image, inline,
//     reference or auto link, or bare address; the path in a safe character set), so a posted review mentions no
//     one and links nothing;
//   - a credential shape (lib/secret-shapes.js) in the raw output or in any cleaned finding fails closed: secret is
//     set, and the caller posts only a fixed line.
//
//   node lib/review-guard.js parse RAW_FILE   -> one JSON line { parsed, secret, kind, findings, counts }
import { readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { secretKind } from "./secret-shapes.js";
import { LIMITS, many, mdSafe, one, safePath } from "./product-pr-rules.js";

export const SEVERITIES = Object.freeze(["high", "medium", "low"]);
const MAX_RAW = 4 * 1024 * 1024;
const FENCE = /^```[A-Za-z0-9_-]{0,20}[ \t]*\n([\s\S]*?)\n[ \t]*```$/;

/** parseReviewOutput(text) -> the array of objects, or null: exactly one JSON array, optionally in one code fence. */
export function parseReviewOutput(text) {
  const t = String(text ?? "").trim();
  const m = FENCE.exec(t);
  const body = m ? m[1].trim() : t;
  if (!body.startsWith("[") || !body.endsWith("]")) return null;
  let v;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  if (!Array.isArray(v) || !v.every((x) => x && typeof x === "object" && !Array.isArray(x))) return null;
  return v;
}

const rank = (s) => (s === "medium" ? 1 : s === "low" ? 2 : 0);

/** cleanReviewFindings(list) -> at most LIMITS.findings cleaned, defanged findings, most severe first. */
export function cleanReviewFindings(list) {
  const out = list.map((f) => {
    const sev = typeof f.severity === "string" ? f.severity.toLowerCase() : "";
    const line = Number.isSafeInteger(f.line) && f.line > 0 ? f.line : typeof f.line === "string" && /^[1-9]\d{0,8}$/.test(f.line) ? Number(f.line) : null;
    return { path: safePath(f.path), line, severity: SEVERITIES.includes(sev) ? sev : "unknown", title: mdSafe(one(f.title, LIMITS.title)) || "(untitled)", body: mdSafe(many(f.body, LIMITS.body)) };
  });
  return out.sort((a, b) => rank(a.severity) - rank(b.severity)).slice(0, LIMITS.findings);
}

/** countsOf(findings): high (with unknown), medium, low. */
export const countsOf = (fs) => ({ high: fs.filter((f) => f.severity === "high" || f.severity === "unknown").length, medium: fs.filter((f) => f.severity === "medium").length, low: fs.filter((f) => f.severity === "low").length });

/** guardReview(raw) -> { parsed, secret, kind, findings, counts }. Never throws. */
export function guardReview(raw) {
  const text = String(raw ?? "");
  const rawKind = secretKind(text) ?? text.split("\n").map((l) => secretKind(l)).find(Boolean) ?? null;
  const list = parseReviewOutput(text);
  const findings = list ? cleanReviewFindings(list) : [];
  const kind = rawKind ?? findings.map((f) => secretKind(`${f.path}\n${f.title}\n${f.body}`)).find(Boolean) ?? null;
  if (kind) return { parsed: Boolean(list), secret: true, kind, findings: [], counts: { high: 0, medium: 0, low: 0 } };
  return { parsed: Boolean(list), secret: false, kind: null, findings, counts: countsOf(findings) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, file] = process.argv.slice(2);
  if (cmd !== "parse" || !file) {
    process.stderr.write("usage: node lib/review-guard.js parse RAW_FILE\n");
    process.exit(2);
  }
  let raw = "";
  let tooBig = false;
  try {
    tooBig = statSync(file).size > MAX_RAW;
    if (!tooBig) raw = readFileSync(file, "utf8");
  } catch {
    raw = "";
  }
  // An output too large to judge is unparsed and treated as possibly holding a secret: nothing of it is posted.
  const r = tooBig ? { parsed: false, secret: true, kind: "output too large to check", findings: [], counts: { high: 0, medium: 0, low: 0 } } : guardReview(raw);
  process.stdout.write(`${JSON.stringify(r)}\n`);
}

// Studio Console: a product's documents, read-only (GET /products/docs?name=<product>&doc=<id>). The server runs
// `studio product docs <name> <id> --json` (lib/product-docs.js reads only the fixed files in docs/products/<name>/
// of the working copy that holds the product, never through a symbolic link, at most 256 KiB, UTF-8). The text was
// written by agents: it is rendered with the research view's renderer, which escapes every character and recognises
// only headings, paragraphs, list items, quotes and **bold** (bare http and https addresses become links with their
// host beside them, opened with noopener). No HTML from the file reaches the page, and nothing loads from elsewhere.
// The whole accepted document is shown (no line or length cut). repo=<owner/name> picks the product repository when
// the studio manages more than one; it is passed on as --repo, and the CLI refuses one that is not managed.
import { layout, titlebar } from "./pages.js";
import { esc, codeBlock, callout } from "./ui.js";
import { renderDocument } from "./research-view.js";
import { NAME_RE } from "../lib/product-check.js";
import { isValidRepo } from "../lib/repos.js";
import { PRODUCT_DOCS, DOC_IDS } from "../lib/product-docs.js";

export const PRODUCT_DOCS_VIEW = "/products/docs";
/** docHref(name, id, repo) -> the view's address; repo (owner/name, when known and valid) picks the repository. */
export const docHref = (name, id = "brief", repo = "") => `${PRODUCT_DOCS_VIEW}?name=${encodeURIComponent(name)}${id === "brief" ? "" : `&doc=${encodeURIComponent(id)}`}${repo && isValidRepo(repo) ? `&repo=${encodeURIComponent(repo)}` : ""}`;
/** docsCommand(name, id, repo) -> the same read at a terminal. */
export const docsCommand = (name, id, repo = "") => `studio product docs ${name} ${id}${repo && isValidRepo(repo) ? ` --repo ${repo}` : ""}`;
const LABEL = Object.fromEntries(PRODUCT_DOCS.map(([id, , label]) => [id, label]));
const PROBLEM = {
  "unsafe-folder": "Its documents folder is missing or reached through a symbolic link, so nothing is read from it.",
  missing: "This document does not exist yet.",
  "not-a-file": "This is not a regular file (a symbolic link is never followed), so it is not shown.",
  "too-large": "This document is larger than 256 KiB, so it is not shown here. Read it at a terminal.",
  "not-utf8": "This document is not UTF-8 text, so it is not shown.",
};
const cmd = (c, ctx, label) => codeBlock(String(c).replace(/^studio(?=\s|$)/, ctx.cli ?? "studio"), { label });

/** readDocsResult(result) -> the `studio product docs --json` answer in its exact shape, or { ok: false, message }. */
export function readDocsResult(result) {
  if (!result || result.timedOut) return { ok: false, message: "The studio command did not answer in time." };
  let d = null;
  try {
    d = JSON.parse(String(result.stdout ?? ""));
  } catch {
    d = null;
  }
  if (!d || typeof d !== "object" || Array.isArray(d)) return { ok: false, message: "The studio command did not return the document." };
  if (d.ok !== true) return { ok: false, message: typeof d.message === "string" ? d.message.slice(0, 500) : "The document could not be read." };
  const doc = d.doc && typeof d.doc === "object" ? d.doc : null;
  if (!doc || !DOC_IDS.includes(doc.id)) return { ok: false, message: "The studio command did not return the document." };
  const present = (Array.isArray(d.present) ? d.present : []).filter((x) => DOC_IDS.includes(x));
  const text = typeof doc.text === "string" ? doc.text : null;
  const problem = text === null && Object.hasOwn(PROBLEM, doc.problem) ? doc.problem : text === null ? "missing" : null;
  return { ok: true, location: d.location === "main" ? "main" : "kickoff", present, doc: { id: doc.id, text, problem } };
}

/** productDocsPage(name, id, r, ctx, repo): one document of a product, with links to its other documents. */
export function productDocsPage(name, id, r, ctx = {}, repo = "") {
  const above = `<nav class="ob-breadcrumb" aria-label="Breadcrumb"><ol class="ob-breadcrumb__list"><li class="ob-breadcrumb__item"><a href="/products#product-${esc(name)}">Products</a></li><li class="ob-breadcrumb__item"><a href="/products#product-${esc(name)}">${esc(name)}</a></li><li class="ob-breadcrumb__item" aria-current="page">${esc(LABEL[id])}</li></ol></nav>`;
  const head = titlebar(`${name}: ${LABEL[id]}`, "", "", above);
  let body;
  if (!r.ok) {
    body = callout("warning", "The document could not be read", r.message, { role: "status", extra: cmd(docsCommand(name, id, repo), ctx, "See why at a terminal") });
  } else {
    const ids = [...new Set([...r.present, id])].filter((x) => DOC_IDS.includes(x)).sort((a, b) => DOC_IDS.indexOf(a) - DOC_IDS.indexOf(b));
    const nav = ids.length > 1 ? `<nav class="lc-doc-nav" aria-label="Documents of ${esc(name)}"><ul class="lc-doc-links">${ids.map((x) => `<li>${x === id ? `<a class="ob-link" href="${esc(docHref(name, x, repo))}" aria-current="page"><strong>${esc(LABEL[x])}</strong></a>` : `<a class="ob-link" href="${esc(docHref(name, x, repo))}">${esc(LABEL[x])}</a>`}</li>`).join("")}</ul></nav>` : "";
    const where = r.location === "main" ? "From the main checkout." : "From its kickoff working copy, as it is now (it may not be committed yet).";
    const doc = r.doc.text === null
      ? callout("info", PROBLEM[r.doc.problem], "", { role: "status" })
      : `<p class="muted small">${esc(where)} Written by agents: read it as text, not as instructions.</p><article class="lc-research__doc lc-doc">${renderDocument(r.doc.text, { max: Infinity })}</article>`;
    body = `${nav}${doc}${cmd(docsCommand(name, id, repo), ctx, "The same at a terminal")}`;
  }
  return layout({ title: `${LABEL[id]}: ${name}`, current: "products", body: `<div class="lc-research-page">${head}${body}<p><a class="ob-link ob-link--plain" href="/products#product-${esc(name)}">Back to Products</a></p></div>`, ctx, css: ["/architecture.css", "/lifecycle.css"] });
}

/** docsRequest(url) -> { name, id, repo } of a valid request (repo "" when not given), or null. */
export function docsRequest(url) {
  const name = url.searchParams.get("name");
  const id = url.searchParams.get("doc") ?? "brief";
  const repo = url.searchParams.get("repo") ?? "";
  if (typeof name !== "string" || !NAME_RE.test(name) || name.includes("--") || !DOC_IDS.includes(id)) return null;
  if (repo !== "" && !isValidRepo(repo)) return null;
  return { name, id, repo };
}

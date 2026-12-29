// Pinned-actions scan for GitHub workflow and action metadata files.
//
// Parses YAML with a real parser (the `yaml` package) so aliases, merge keys, tags, flow collections,
// explicit and escaped keys and multi-document files are resolved the way a YAML loader resolves them.
// Anything the scan cannot classify with certainty is a problem, and every problem fails the gate.
//
//   scanText(input, { file, kind })  one file's contents (string or Buffer), no file system access.
//   scanRepo(root, { workflowsDir }) every workflow, every action under .github/actions and every
//                                    local action reached through `./`, read safely from disk.
//   scanTree(adapter, { workflowsDir }) the same as scanRepo over an injected, possibly asynchronous
//                                    source ({ list, read }; see "Tree scan" below), returns a promise.
//
// All return { uses, problems, notes } (scanRepo and scanTree add `files`):
//   uses:     [{ value, kind, file, line, pinned }]   kind: action | reusable-workflow | docker |
//             local-action | local-workflow | container-image | service-image
//   problems: [{ file, line, code, message }]          any entry means the gate fails
//   notes:    [{ file, line, code, message }]          informational, never fails
// scanText cannot see the repository, so it reports every local `./` reference as an unresolved
// problem with the stable code `local-unresolved` (callers that fetch files themselves can resolve
// them); scanRepo resolves them and removes that problem when the target is a safe, scanned file.
// Load this module through lib/workflow-pins-loader.js, which proves the `yaml` dependency is the
// harness's own copy first and reports a missing install as a catchable error.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { LineCounter, isAlias, isMap, isPair, isScalar, isSeq, parseAllDocuments } from "yaml";

export const LIMITS = Object.freeze({ maxBytes: 1024 * 1024, maxFiles: 500, maxDepth: 8, maxEntries: 5000, maxNodes: 200000 });

const SHA40 = /^[0-9a-f]{40}$/;
const REMOTE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)((?:\/[A-Za-z0-9_.-]+)*)@([^@]*)$/;
const DOCKER_PINNED = /^docker:\/\/[A-Za-z0-9._\/:-]+@sha256:[0-9a-f]{64}$/;
const IMAGE_PINNED = /^(?:docker:\/\/)?[A-Za-z0-9._\/:-]+@sha256:[0-9a-f]{64}$/;
const LOCAL_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const LOCAL_WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
// Characters YAML or another loader may read differently: C0/C1 controls (except tab, LF, CR), DEL,
// NEL, line and paragraph separators, a BOM after the start, and non-characters.
const UNUSUAL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029\uFEFF\uFFFE\uFFFF]|\r(?!\n)/;

const problem = (file, line, code, message) => ({ file, line, code, message });

// decodeSource: Buffer or string -> { text } or { problem }. Strips a UTF-8 BOM, rejects everything else unusual.
export function decodeSource(input, file = "<input>") {
  let text;
  if (typeof input === "string") text = input;
  else if (input instanceof Uint8Array) {
    const b = input;
    if (b.length > LIMITS.maxBytes) return { problem: problem(file, 0, "too-large", `file is larger than ${LIMITS.maxBytes} bytes`) };
    if (b.includes(0)) return { problem: problem(file, 0, "nul-byte", "file contains a NUL byte (binary or UTF-16/32)") };
    if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)) return { problem: problem(file, 0, "bad-encoding", "file starts with a UTF-16/32 byte order mark") };
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
    } catch {
      return { problem: problem(file, 0, "bad-encoding", "file is not valid UTF-8") };
    }
  } else return { problem: problem(file, 0, "bad-input", "contents must be a string or bytes") };
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (Buffer.byteLength(text) > LIMITS.maxBytes) return { problem: problem(file, 0, "too-large", `file is larger than ${LIMITS.maxBytes} bytes`) };
  const m = UNUSUAL.exec(text);
  if (m) {
    const line = text.slice(0, m.index).split("\n").length;
    const ch = m[0] === "\r" ? "a carriage return without a line feed" : `character U+${m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
    return { problem: problem(file, line, m[0] === "\0" ? "nul-byte" : "unusual-character", `file contains ${ch}, which YAML loaders may read differently`) };
  }
  return { text };
}

// classifyUses: one `uses` value -> { kind, pinned, why }. `where` is "step" or "job".
export function classifyUses(value, where = "step") {
  const remoteKind = where === "job" ? "reusable-workflow" : "action";
  if (typeof value !== "string") return { kind: remoteKind, pinned: false, why: "`uses` is not a text value" };
  if (value.includes("${{")) return { kind: remoteKind, pinned: false, why: "`uses` contains an expression; it must be a fixed, pinned reference" };
  if (value.startsWith("./")) {
    const kind = where === "job" ? "local-workflow" : "local-action";
    const path = localPath(value);
    if (!path) return { kind, pinned: false, why: "local reference is not a plain path inside the repository (no `..`, `.` or empty segments, letters, digits, `_`, `.` and `-` only)" };
    // The reusable security workflow checks the studio scripts out into .studio-ci inside the product
    // checkout; a product workflow must never reach them as its own local action.
    if (path.split("/")[0] === ".studio-ci") return { kind, pinned: false, why: "`.studio-ci` is reserved for the studio scripts checkout" };
    if (where === "job" && !LOCAL_WORKFLOW.test(path)) return { kind, pinned: false, why: "a local reusable workflow must be a file directly in .github/workflows" };
    return { kind, pinned: false, local: path, why: "local reference not checked against the repository yet" };
  }
  if (value.startsWith("docker://")) {
    if (where === "job") return { kind: "docker", pinned: false, why: "a job cannot call a docker image" };
    return DOCKER_PINNED.test(value) ? { kind: "docker", pinned: true } : { kind: "docker", pinned: false, why: "docker image is not pinned to a sha256 digest" };
  }
  const m = REMOTE.exec(value);
  if (!m) return { kind: remoteKind, pinned: false, why: "not of the form owner/repo[/path]@<40-character commit SHA>" };
  if (m[3].split("/").some((s) => s === "." || s === "..")) return { kind: remoteKind, pinned: false, why: "path contains `.` or `..` segments" };
  const ref = m[4];
  if (SHA40.test(ref)) return { kind: remoteKind, pinned: true };
  if (/^[0-9a-fA-F]{40}$/.test(ref)) return { kind: remoteKind, pinned: false, why: "commit SHA must be lowercase" };
  if (/^[0-9a-fA-F]{7,39}$/.test(ref)) return { kind: remoteKind, pinned: false, why: "short commit SHA; use all 40 characters" };
  return { kind: remoteKind, pinned: false, why: "pinned to a tag or branch, not a 40-character commit SHA" };
}

function localPath(value) {
  let p = value.slice(2);
  if (p.endsWith("/")) p = p.slice(0, -1);
  if (!p) return null;
  const parts = p.split("/");
  if (parts.some((s) => !LOCAL_SEGMENT.test(s) || s === "." || s === "..")) return null;
  return p;
}

function classifyImage(value) {
  if (typeof value !== "string") return { pinned: false, why: "image is not a text value" };
  if (value.includes("${{")) return { pinned: false, why: "image contains an expression; it must be a fixed image pinned to a digest" };
  if (value.includes("://") && !value.startsWith("docker://")) return { pinned: false, why: "image has a scheme other than lowercase docker://" };
  return IMAGE_PINNED.test(value) ? { pinned: true } : { pinned: false, why: "image is not pinned to a sha256 digest" };
}

// Where a mapping key leads, per file kind. Positions not listed are "other": still walked, so a
// stray `uses` anywhere is found.
const NEXT = {
  workflow: { root: { jobs: "jobs" }, jobs: "*job", job: { steps: "steps", container: "container", services: "services" }, container: { image: "image:container" }, services: "*service", service: { image: "image:service" } },
  action: { root: { runs: "runs" }, runs: { steps: "steps", image: "runs-image" } },
};
const USES_AT = { job: "job", step: "step" };

// scanText: parse one file's contents and classify every reference.
export function scanText(input, { file = "<input>", kind = "workflow" } = {}) {
  const out = { uses: [], problems: [], notes: [] };
  if (kind !== "workflow" && kind !== "action") throw new Error(`unknown kind ${kind}`);
  const dec = decodeSource(input, file);
  if (dec.problem) {
    out.problems.push(dec.problem);
    return out;
  }
  const lc = new LineCounter();
  let docs;
  try {
    docs = parseAllDocuments(dec.text, { lineCounter: lc, uniqueKeys: true, merge: true, strict: true, prettyErrors: true, keepSourceTokens: false });
  } catch (e) {
    out.problems.push(problem(file, 0, "parse-error", `could not parse: ${String(e?.message ?? e).split("\n")[0]}`));
    return out;
  }
  const list = Array.from(docs);
  // An empty stream carries its own errors (for example a lone directive).
  for (const e of [...(docs.errors ?? []), ...(docs.warnings ?? [])]) out.problems.push(problem(file, e.linePos?.[0]?.line ?? 0, "parse-error", `YAML: ${e.message.split("\n")[0]}`));
  if (list.length > 1) out.problems.push(problem(file, lineOf(lc, list[1].range?.[0]), "multi-document", `file holds ${list.length} YAML documents; a workflow file must hold one`));
  const lineAt = (node) => lineOf(lc, node?.range?.[0]);
  for (const doc of list) {
    for (const e of [...doc.errors, ...doc.warnings]) out.problems.push(problem(file, e.linePos?.[0]?.line ?? lineOf(lc, e.pos?.[0]), "parse-error", `YAML ${doc.errors.includes(e) ? "error" : "warning"}: ${e.message.split("\n")[0]}`));
    const st = { doc, file, kind, out, lineAt, nodes: 0, stack: new Set(), stopped: false };
    const root = doc.contents;
    if (root != null && !isMap(deref(st, root))) out.problems.push(problem(file, lineAt(root), "not-a-mapping", "top level is not a mapping"));
    visit(st, root, "root");
  }
  return out;
}

function lineOf(lc, offset) {
  if (typeof offset !== "number") return 0;
  return lc.linePos(offset).line;
}

function deref(st, node) {
  let n = node;
  for (let i = 0; i < 64 && isAlias(n); i++) n = n.resolve(st.doc);
  return isAlias(n) ? undefined : n;
}

function budget(st) {
  if (st.stopped) return false;
  if (++st.nodes > LIMITS.maxNodes) {
    st.stopped = true;
    st.out.problems.push(problem(st.file, 0, "too-complex", `file expands to more than ${LIMITS.maxNodes} nodes (aliases); not scanned further`));
    return false;
  }
  return true;
}

// Keys whose look-alikes fail (see walkPairs), and keys whose values are free-form data.
const STRUCTURAL = new Set(["jobs", "steps", "container", "services", "image", "runs", "uses", "using"]);
const DATA = new Set(["env", "with", "inputs", "outputs", "secrets", "matrix", "vars", "defaults", "branding", "permissions", "labels", "options", "credentials"]);

function child(kind, pos, key) {
  if (pos === "data" || (DATA.has(key) && pos !== "jobs" && pos !== "services")) return "data";
  const table = NEXT[kind][pos];
  if (typeof table === "string") return table.slice(1); // "*x": any key leads to x
  return (table && Object.hasOwn(table, key) && table[key]) || "other";
}

function visit(st, node, pos) {
  if (node == null || !budget(st)) return;
  const n = deref(st, node);
  if (n === undefined) {
    st.out.problems.push(problem(st.file, st.lineAt(node), "bad-alias", "alias could not be resolved"));
    return;
  }
  if (st.stack.has(n)) {
    st.out.problems.push(problem(st.file, st.lineAt(node), "alias-cycle", "alias refers to a node that contains it"));
    return;
  }
  // Positions that hold a value rather than a collection. A job container and a service may be
  // written as a bare image string.
  if (pos.startsWith("image:") || pos === "runs-image" || ((pos === "container" || pos === "service") && isScalar(n))) {
    recordImage(st, node, n, pos === "service" ? "image:service" : pos);
    if (!isScalar(n)) walkCollection(st, n, "other");
    return;
  }
  // Structural positions must hold the collection GitHub expects; a scalar or an expression there
  // (for example `services: ${{ fromJSON(vars.S) }}`) hides what will run.
  const want = SHAPE[pos];
  if (want && !(want === "list" ? isSeq(n) : isMap(n))) {
    const what = isScalar(n) && typeof n.value === "string" && n.value.includes("${{") ? "an expression" : isScalar(n) ? "a single value" : `a ${isSeq(n) ? "list" : "mapping"}`;
    st.out.problems.push(problem(st.file, st.lineAt(node), "unclear-structure", `${SHAPE_LABEL[pos]} must be a ${want}, not ${what}; the scan cannot tell what it runs`));
    if (!isScalar(n)) walkCollection(st, n, "other");
    return;
  }
  if (pos === "runs" && isMap(n)) checkDockerRuns(st, node, n);
  walkCollection(st, n, pos);
}

const DOCKERFILE_ACTION = "local actions that build from a Dockerfile are not allowed; publish the image and pin it by digest (runs.image: docker://<image>@sha256:<64 hex>)";

// checkDockerRuns: `runs.using: docker` must come with `runs.image` (GitHub would otherwise build the
// action's Dockerfile). Merge keys are followed so a merged `image` counts.
function checkDockerRuns(st, node, map) {
  const keys = new Map();
  const collect = (m, depth) => {
    if (depth > 8 || !isMap(m)) return;
    for (const pair of m.items) {
      const k = pair.key == null ? null : deref(st, pair.key);
      if (isScalar(k) && typeof k.value === "symbol") {
        const v = pair.value == null ? null : deref(st, pair.value);
        for (const src of isSeq(v) ? v.items : [pair.value]) collect(src == null ? null : deref(st, src), depth + 1);
      } else if (isScalar(k) && typeof k.value === "string" && !keys.has(k.value)) keys.set(k.value, pair.value == null ? null : deref(st, pair.value));
    }
  };
  collect(map, 0);
  const using = keys.get("using");
  const docker = isScalar(using) && typeof using.value === "string" && using.value.trim().toLowerCase() === "docker";
  const image = keys.get("image");
  if (docker && (image == null || (isScalar(image) && image.value == null))) st.out.problems.push(problem(st.file, st.lineAt(node), "dockerfile-action", `\`runs.using: docker\` without \`runs.image\`; ${DOCKERFILE_ACTION}`));
}

const SHAPE = { jobs: "mapping", job: "mapping", steps: "list", step: "mapping", services: "mapping", service: "mapping", container: "mapping", runs: "mapping" };
const SHAPE_LABEL = { jobs: "`jobs`", job: "a job", steps: "`steps`", step: "a step", services: "`services`", service: "a service", container: "`container`", runs: "`runs`" };

function walkCollection(st, n, pos) {
  st.stack.add(n);
  try {
    if (isMap(n)) walkPairs(st, n.items, pos);
    else if (isSeq(n)) {
      const itemPos = pos === "steps" ? "step" : "other";
      for (const item of n.items) {
        if (isPair(item)) walkPairs(st, [item], itemPos);
        else visit(st, item, itemPos);
      }
    }
  } finally {
    st.stack.delete(n);
  }
}

function walkPairs(st, pairs, pos) {
  for (const pair of pairs) {
    if (!budget(st)) return;
    const keyNode = pair.key;
    const k = keyNode == null ? null : deref(st, keyNode);
    const line = st.lineAt(keyNode ?? pair.value);
    if (isScalar(k) && typeof k.value === "symbol") {
      mergeInto(st, pair.value, pos);
      continue;
    }
    if (!isScalar(k) || typeof k.value !== "string") {
      st.out.problems.push(problem(st.file, line, "unclear-key", k == null || isScalar(k) ? "mapping key is not a text value" : "mapping key is a collection"));
      if (k != null && !isScalar(k)) visit(st, keyNode, "other");
      visit(st, pair.value, "other");
      continue;
    }
    const key = k.value;
    const norm = key.normalize("NFKC").trim().toLowerCase();
    // A key that reads as a structural key but is spelled differently (case, padding, fullwidth
    // letters) may mean that key to another loader. Free-form data maps (env, with, inputs, ...)
    // are exempt, except for `uses`, which is never allowed there.
    if (norm !== "uses" && STRUCTURAL.has(norm) && key !== norm && pos !== "data") {
      st.out.problems.push(problem(st.file, line, "unexpected-key", `key ${JSON.stringify(key)} looks like \`${norm}\`; write it exactly as \`${norm}\``));
      visit(st, pair.value, "other");
      continue;
    }
    if (norm === "uses") {
      if (key === "uses" && USES_AT[pos]) recordUses(st, pair.value, keyNode, USES_AT[pos]);
      else if (key !== "uses") {
        st.out.problems.push(problem(st.file, line, "unexpected-key", `key ${JSON.stringify(key)} looks like \`uses\`; write it exactly as \`uses\` and only where GitHub reads it`));
        visit(st, pair.value, "other");
      } else {
        st.out.problems.push(problem(st.file, line, "unexpected-uses", key === "uses" ? "`uses` in a place where GitHub does not read it; the scan cannot tell what it means" : `key ${JSON.stringify(key)} looks like \`uses\`; write it exactly as \`uses\` and only where GitHub reads it`));
        visit(st, pair.value, "other");
      }
      continue;
    }
    visit(st, pair.value, child(st.kind, pos, key));
  }
}

function mergeInto(st, valueNode, pos) {
  const v = valueNode == null ? null : deref(st, valueNode);
  const sources = isSeq(v) ? v.items : [valueNode];
  for (const s of sources) {
    const m = s == null ? null : deref(st, s);
    if (!isMap(m)) {
      st.out.problems.push(problem(st.file, st.lineAt(s ?? valueNode), "bad-merge", "merge key `<<` must refer to a mapping"));
      continue;
    }
    if (st.stack.has(m)) {
      st.out.problems.push(problem(st.file, st.lineAt(s), "alias-cycle", "merge key refers to a mapping that contains it"));
      continue;
    }
    st.stack.add(m);
    try {
      walkPairs(st, m.items, pos);
    } finally {
      st.stack.delete(m);
    }
  }
}

function recordUses(st, valueNode, keyNode, where) {
  const n = valueNode == null ? null : deref(st, valueNode);
  const line = st.lineAt(valueNode ?? keyNode);
  const value = isScalar(n) && typeof n.value === "string" ? n.value : null;
  const c = classifyUses(value, where);
  st.out.uses.push({ value: value ?? "", kind: c.kind, file: st.file, line, pinned: c.pinned, ...(c.local ? { local: c.local } : {}) });
  if (!c.pinned) st.out.problems.push(problem(st.file, line, c.local ? "local-unresolved" : "unpinned", `${c.why}: ${JSON.stringify(value ?? "")}`));
  if (n != null && !isScalar(n)) visit(st, valueNode, "other");
}

function recordImage(st, node, n, pos) {
  const line = st.lineAt(node);
  const value = isScalar(n) && typeof n.value === "string" ? n.value : null;
  if (pos === "runs-image") {
    // `runs.image` must be a registry image pinned by digest. Building from a Dockerfile is refused:
    // a Dockerfile's own grammar (stages, heredocs, mounts, frontends) would need a second parser to
    // prove what it pulls, so the safe rule is to publish the image and pin it.
    if (value !== null && /^docker:\/\//i.test(value)) {
      const pinned = DOCKER_PINNED.test(value);
      st.out.uses.push({ value, kind: "docker", file: st.file, line, pinned });
      if (!pinned) st.out.problems.push(problem(st.file, line, "unpinned", `docker image is not pinned to a sha256 digest (and the prefix must be lowercase docker://): ${JSON.stringify(value)}`));
      return;
    }
    st.out.uses.push({ value: value ?? "", kind: "docker", file: st.file, line, pinned: false });
    st.out.problems.push(problem(st.file, line, "dockerfile-action", `${DOCKERFILE_ACTION}: ${JSON.stringify(value ?? "")}`));
    return;
  }
  const kind = pos === "image:service" ? "service-image" : "container-image";
  const c = classifyImage(value);
  st.out.uses.push({ value: value ?? "", kind, file: st.file, line, pinned: c.pinned });
  if (!c.pinned) st.out.problems.push(problem(st.file, line, "unpinned", `${kind === "service-image" ? "service" : "job container"} ${c.why}: ${JSON.stringify(value ?? "")}`));
}

// ---------------------------------------------------------------------------------------------
// Tree scan. One walk (treeWalk) serves the local disk (scanRepo, synchronous) and any other
// file-system-like source (scanTree, asynchronous, for example a repository read through the GitHub
// API). The walk asks for two operations and never touches a file system itself:
//   list(path) -> [{ name, type, size }] or null when the directory does not exist.
//                 type: "file" | "dir" | "symlink" | anything else (refused like a device or submodule)
//   read(path) -> the file's bytes (Uint8Array) or string
// Either may throw; the walk records `unreadable` and carries on, so nothing is dropped silently.
// Paths are "/"-separated and relative to the repository root ("" is the root); an absolute path is
// only used for a `workflowsDir` outside the repository.

const childPath = (dir, name) => (dir === "" ? name : dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`);
const parentOf = (path) => {
  const i = path.lastIndexOf("/");
  return { dir: i < 0 ? "" : i === 0 ? "/" : path.slice(0, i), name: path.slice(i + 1) };
};
const why = (e) => String(e?.code ?? "error").slice(0, 80);
// shownName: a file name quoted for a message, with invisible and direction-changing characters escaped.
const shownName = (n) => JSON.stringify(String(n).slice(0, 120)).replace(/[\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function* treeWalk({ workflowsDir } = {}) {
  const result = { files: [], uses: [], problems: [], notes: [] };
  const listings = new Map();
  const queue = [];
  const seen = new Set();
  let files = 0;
  let entries = 0;
  let limitHit = false;

  // list: { value: entries | null } or { error }, cached per path.
  function* list(path) {
    if (!listings.has(path)) {
      let r = yield { op: "list", path };
      if (!r.error && r.value !== null && !Array.isArray(r.value)) r = { error: { code: "listing is not a list" } };
      if (!r.error && r.value) {
        const bad = r.value.find((e) => !e || typeof e.name !== "string" || !e.name || e.name === "." || e.name === ".." || e.name.includes("/") || e.name.includes("\0"));
        if (bad !== undefined) r = { error: { code: "listing holds an unusual entry" } };
        else collisions(path, r.value);
      }
      listings.set(path, r);
    }
    return listings.get(path);
  }
  // collisions: two names in one directory that a case-insensitive or width-folding file system (a
  // macOS or Windows runner's checkout) would store as one file. Which one wins is up to the checkout,
  // so the scan cannot know what runs: fail. Every listing the walk reads is checked, which includes
  // every directory on the path to each resolved local reference, from the repository root.
  function collisions(dir, list) {
    const seenNames = new Map();
    for (const e of list) {
      // NFKC + lower case, then a round trip through upper case so pairs such as final and medial
      // sigma, which file systems fold together, collide as well (a superset of plain lower case).
      const key = e.name.normalize("NFKC").toLowerCase().toUpperCase().toLowerCase();
      const first = seenNames.get(key);
      if (first === undefined) seenNames.set(key, e.name);
      else result.problems.push(problem(dir || ".", 0, "name-collision", `directory ${shownName(dir || ".")} holds ${shownName(first)} and ${shownName(e.name)}, which are the same name when case and character width are ignored; a case-insensitive checkout keeps only one of them`));
    }
  }
  // stat: { entry } | { missing } | { error }, read from the parent directory's listing.
  function* stat(path) {
    const { dir, name } = parentOf(path);
    const r = yield* list(dir);
    if (r.error) return { error: r.error };
    const entry = r.value && r.value.find((e) => e.name === name);
    return entry ? { entry } : { missing: true };
  }
  // safePath: every component of `rel` exists and none is a symbolic link. { entry } or { why, unreadable }.
  function* safePath(rel) {
    let cur = "";
    let s = null;
    for (const part of rel.split("/")) {
      cur = childPath(cur, part);
      s = yield* stat(cur);
      if (s.error) return { why: `${cur} could not be read (${why(s.error)})`, unreadable: true };
      if (s.missing) return { why: "does not exist" };
      if (s.entry.type === "symlink") return { why: `${cur} is a symbolic link` };
    }
    return { entry: s.entry };
  }

  const enqueue = (path, kind) => {
    if (seen.has(path)) return true;
    if (files >= LIMITS.maxFiles) {
      if (!limitHit) result.problems.push(problem(path, 0, "too-many-files", `more than ${LIMITS.maxFiles} files to scan; not scanned`));
      limitHit = true;
      return false;
    }
    files++;
    seen.add(path);
    queue.push({ path, kind });
    return true;
  };

  // Walk a directory that must be a plain directory; `pick(name)` returns a kind or null.
  function* walk(dir, depth, pick, top) {
    if (depth > LIMITS.maxDepth) {
      result.problems.push(problem(dir, 0, "too-deep", `nested more than ${LIMITS.maxDepth} directories deep; not scanned`));
      return;
    }
    const r = yield* list(dir);
    if (r.error || !r.value) {
      result.problems.push(problem(dir, 0, "unreadable", `directory cannot be read (${r.error ? why(r.error) : "gone"})`));
      return;
    }
    const sorted = [...r.value].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of sorted) {
      if (++entries > LIMITS.maxEntries) {
        if (entries === LIMITS.maxEntries + 1) result.problems.push(problem(dir, 0, "too-many-files", `more than ${LIMITS.maxEntries} directory entries; not scanned further`));
        return;
      }
      const p = childPath(dir, e.name);
      if (e.type === "symlink") result.problems.push(problem(p, 0, "symlink", "symbolic link; not followed, so it cannot be checked"));
      else if (e.type === "dir") yield* walk(p, depth + 1, pick, top);
      else {
        const kind = pick(e.name);
        if (!kind) continue;
        if (e.type !== "file") result.problems.push(problem(p, 0, "not-a-file", "not a regular file"));
        else {
          enqueue(p, kind);
          if (kind === "workflow" && dir !== top) result.notes.push(problem(p, 0, "nested-workflow", "GitHub does not run workflow files in subdirectories; scanned anyway"));
        }
      }
    }
  }

  function* plainDir(path, label, required) {
    const s = yield* stat(path);
    if (s.error) {
      result.problems.push(problem(path, 0, "unreadable", `${label} cannot be read (${why(s.error)})`));
      return false;
    }
    if (s.missing) {
      if (required) result.problems.push(problem(path, 0, "missing", `${label} does not exist`));
      return false;
    }
    if (s.entry.type !== "dir") {
      result.problems.push(problem(path, 0, "not-a-directory", `${label} is ${s.entry.type === "symlink" ? "a symbolic link" : "not a directory"}; it must be a plain directory`));
      return false;
    }
    return true;
  }

  const githubOk = yield* plainDir(".github", ".github", !workflowsDir);
  const wfDir = workflowsDir || ".github/workflows";
  if ((workflowsDir || githubOk) && (yield* plainDir(wfDir, workflowsDir ? "workflow directory" : ".github/workflows", true))) {
    yield* walk(wfDir, 0, (name) => (/\.ya?ml$/i.test(name) ? "workflow" : null), wfDir);
  }
  if (githubOk && (yield* plainDir(".github/actions", ".github/actions", false))) {
    yield* walk(".github/actions", 0, (name) => (/^action\.ya?ml$/i.test(name) ? "action" : null), ".github/actions");
  }

  while (queue.length) {
    const { path: file, kind } = queue.shift();
    result.files.push(file);
    let res;
    const s = yield* stat(file);
    const none = (code, message) => ({ uses: [], notes: [], problems: [problem(file, 0, code, message)] });
    if (s.error) res = none("unreadable", `file cannot be read (${why(s.error)})`);
    else if (!s.entry || s.entry.type !== "file") res = none("not-a-file", "not a regular file");
    else if (Number(s.entry.size) > LIMITS.maxBytes) res = none("too-large", `file is larger than ${LIMITS.maxBytes} bytes`);
    else {
      const r = yield { op: "read", path: file };
      res = r.error ? none("unreadable", `file cannot be read (${why(r.error)})`) : scanText(r.value, { file, kind });
    }
    for (const u of res.uses) {
      if (!u.local) continue;
      const target = yield* resolveLocal(u);
      const i = res.problems.findIndex((p) => p.code === "local-unresolved" && p.line === u.line);
      if (target) res.problems[i] = problem(file, u.line, target.unreadable ? "unreadable" : "local-target", `local reference ${JSON.stringify(u.value)}: ${target.why}`);
      else {
        res.problems.splice(i, 1);
        u.pinned = true;
      }
    }
    for (const u of res.uses) delete u.local;
    result.uses.push(...res.uses);
    result.problems.push(...res.problems);
    result.notes.push(...res.notes);
  }
  return result;

  // resolveLocal: null when the target is safe and queued for scanning, else { why, unreadable }.
  function* resolveLocal(u) {
    const s = yield* safePath(u.local);
    if (s.why) return s;
    if (u.kind === "local-workflow") {
      if (s.entry.type !== "file") return { why: "is not a regular file" };
      return enqueue(u.local, "workflow") ? null : { why: "too many files to scan" };
    }
    if (s.entry.type !== "dir") return { why: "is not a directory holding action.yml" };
    const found = [];
    for (const name of ["action.yml", "action.yaml"]) {
      const m = yield* stat(childPath(u.local, name));
      if (m.error) return { why: `${name} could not be read (${why(m.error)})`, unreadable: true };
      if (m.missing) continue;
      if (m.entry.type === "symlink") return { why: `${name} is a symbolic link` };
      if (m.entry.type !== "file") return { why: `${name} is not a regular file` };
      found.push(name);
    }
    if (!found.length) return { why: "has no action.yml or action.yaml" };
    for (const name of found) if (!enqueue(childPath(u.local, name), "action")) return { why: "too many files to scan" };
    return null;
  }
}

// One request from the walk, answered by the adapter: { value } or { error }.
function answer(adapter, req) {
  if (req.op !== "list" && req.op !== "read") return { error: { code: "unknown operation" } };
  return adapter[req.op](req.path);
}

function runSync(walker, adapter) {
  let input;
  for (;;) {
    const { value, done } = walker.next(input);
    if (done) return value;
    try {
      input = { value: answer(adapter, value) };
    } catch (error) {
      input = { error };
    }
  }
}

// scanTree(adapter, { workflowsDir }): the same scan as scanRepo over an injected source whose list
// and read may be asynchronous. Every failed read is a problem with code `unreadable`.
export async function scanTree(adapter, { workflowsDir } = {}) {
  if (!adapter || typeof adapter.list !== "function" || typeof adapter.read !== "function") throw new TypeError("scanTree needs an adapter with list and read");
  const walker = treeWalk({ workflowsDir });
  let input;
  for (;;) {
    const { value, done } = walker.next(input);
    if (done) return value;
    try {
      input = { value: await answer(adapter, value) };
    } catch (error) {
      input = { error };
    }
  }
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
}

const typeOf = (st) => (st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other");

// localAdapter(base): the local disk below `base`, never following a symbolic link.
export function localAdapter(base) {
  const abs = (p) => (isAbsolute(p) ? p : join(base, p));
  return {
    list(p) {
      const dir = abs(p);
      let names;
      try {
        names = readdirSync(dir);
      } catch (e) {
        if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
        throw e;
      }
      const out = [];
      for (const name of names) {
        const st = lstatOrNull(join(dir, name));
        if (st) out.push({ name, type: typeOf(st), size: st.size });
      }
      return out;
    },
    read(p) {
      const st = lstatOrNull(abs(p));
      if (!st || !st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "not a regular file" });
      return readFileSync(abs(p));
    },
  };
}

export function scanRepo(root, { workflowsDir } = {}) {
  const base = resolve(root);
  let wf;
  if (workflowsDir) {
    const a = resolve(workflowsDir);
    const r = relative(base, a);
    wf = r && !r.startsWith("..") && !isAbsolute(r) ? r.split(sep).join("/") : a;
  }
  return runSync(treeWalk({ workflowsDir: wf }), localAdapter(base));
}

export function formatProblem(p) {
  return `${p.file}${p.line ? `:${p.line}` : ""}: ${p.message}`;
}

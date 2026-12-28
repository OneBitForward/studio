// Pinned-actions scan for GitHub workflow and action metadata files.
//
// Parses YAML with a real parser (the `yaml` package) so aliases, merge keys, tags, flow collections,
// explicit and escaped keys and multi-document files are resolved the way a YAML loader resolves them.
// Anything the scan cannot classify with certainty is a problem, and every problem fails the gate.
//
//   scanText(input, { file, kind })  one file's contents (string or Buffer), no file system access.
//   scanRepo(root, { workflowsDir }) every workflow, every action under .github/actions and every
//                                    local action reached through `./`, read safely from disk.
//
// Both return { uses, problems, notes } (scanRepo adds `files`):
//   uses:     [{ value, kind, file, line, pinned }]   kind: action | reusable-workflow | docker |
//             local-action | local-workflow | container-image | service-image | dockerfile |
//             dockerfile-image (a FROM / --from image inside a Dockerfile named by runs.image)
//   scanDockerfile(input, { file }) checks one Dockerfile the same way (scanRepo calls it).
//   problems: [{ file, line, code, message }]          any entry means the gate fails
//   notes:    [{ file, line, code, message }]          informational, never fails
// scanText cannot see the repository, so it reports every local `./` reference as an unresolved
// problem with the stable code `local-unresolved` (callers that fetch files themselves can resolve
// them); scanRepo resolves them and removes that problem when the target is a safe, scanned file.
// Load this module through lib/workflow-pins-loader.js, which proves the `yaml` dependency is the
// harness's own copy first and reports a missing install as a catchable error.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

// dockerfilePath: a plain relative Dockerfile path, or null. Accepted file names: Dockerfile,
// dockerfile, Dockerfile.<name> and <name>.Dockerfile (the common names for variant Dockerfiles).
const DOCKERFILE_NAME = /^(?:[Dd]ockerfile|Dockerfile\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]+\.[Dd]ockerfile)$/;
export function dockerfilePath(value) {
  if (typeof value !== "string") return null;
  const p = value.startsWith("./") ? value.slice(2) : value;
  const parts = p.split("/");
  if (!p || parts.some((x) => !LOCAL_SEGMENT.test(x) || x === "." || x === "..")) return null;
  return DOCKERFILE_NAME.test(parts.at(-1)) ? parts.join("/") : null;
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
  walkCollection(st, n, pos);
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
    // `runs.image` is a registry image (docker://, digest-pinned) or a Dockerfile inside the
    // repository, relative to the action's folder. Anything else fails.
    if (value !== null && /^docker:\/\//i.test(value)) {
      const pinned = DOCKER_PINNED.test(value);
      st.out.uses.push({ value, kind: "docker", file: st.file, line, pinned });
      if (!pinned) st.out.problems.push(problem(st.file, line, "unpinned", `docker image is not pinned to a sha256 digest (and the prefix must be lowercase docker://): ${JSON.stringify(value)}`));
      return;
    }
    const path = value === null ? null : dockerfilePath(value);
    st.out.uses.push({ value: value ?? "", kind: "dockerfile", file: st.file, line, pinned: false, ...(path ? { local: path } : {}) });
    if (path) st.out.problems.push(problem(st.file, line, "local-unresolved", `Dockerfile not checked against the repository yet: ${JSON.stringify(value)}`));
    else st.out.problems.push(problem(st.file, line, "unpinned", `\`runs.image\` must be docker://<image>@sha256:<digest> or a plain relative path to a Dockerfile (no expressions, spaces, schemes or \`..\`): ${JSON.stringify(value ?? "")}`));
    return;
  }
  const kind = pos === "image:service" ? "service-image" : "container-image";
  const c = classifyImage(value);
  st.out.uses.push({ value: value ?? "", kind, file: st.file, line, pinned: c.pinned });
  if (!c.pinned) st.out.problems.push(problem(st.file, line, "unpinned", `${kind === "service-image" ? "service" : "job container"} ${c.why}: ${JSON.stringify(value ?? "")}`));
}

// ---------------------------------------------------------------------------------------------
// Dockerfiles named by `runs.image`. Only the images the build starts from are checked: every FROM
// (and COPY/ADD --from=, RUN --mount=...from=, and a `# syntax=` frontend) must be digest-pinned, an
// earlier stage or `scratch`. What the Dockerfile downloads while it builds is not checked.

const IMAGE_DIGEST = /^[A-Za-z0-9._\/:-]+@sha256:[0-9a-f]{64}$/;

// scanDockerfile: Buffer or string -> { uses, problems, notes }.
export function scanDockerfile(input, { file = "<input>" } = {}) {
  const out = { uses: [], problems: [], notes: [] };
  const dec = decodeSource(input, file);
  if (dec.problem) {
    out.problems.push(dec.problem);
    return out;
  }
  const lines = dec.text.split(/\r?\n/);
  const stages = new Set();
  let froms = 0;
  const image = (value, line, what) => {
    const pinned = IMAGE_DIGEST.test(value) && !value.includes("://");
    out.uses.push({ value, kind: "dockerfile-image", file, line, pinned });
    if (!pinned) out.problems.push(problem(file, line, "unpinned", `${what} ${value.includes("$") ? "uses a variable, so the image cannot be checked" : "is not pinned to a sha256 digest"}: ${JSON.stringify(value)}`));
  };
  const ref = (value, line, what) => {
    if (stages.has(value.toLowerCase()) || /^\d+$/.test(value)) return;
    image(value, line, what);
  };
  // Parser directives: only at the very top, before any other line.
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*#\s*([a-zA-Z]+)\s*=\s*(.*?)\s*$/.exec(lines[i]);
    if (!m) break;
    const name = m[1].toLowerCase();
    if (name === "syntax") image(m[2], i + 1, "the `# syntax=` frontend image");
    else if (name === "escape") {
      if (m[2] !== "\\") out.problems.push(problem(file, i + 1, "unclear-structure", "a custom escape character is not supported; the scan cannot read this Dockerfile"));
    }
    // Docker reads any other `# name=value` line here as a comment.
  }
  // Join continuation lines; skip comments and blank lines.
  for (let i = 0; i < lines.length; i++) {
    const start = i + 1;
    if (/^\s*(#|$)/.test(lines[i])) continue;
    let text = lines[i];
    while (/\\\s*$/.test(text) && i + 1 < lines.length) {
      text = text.replace(/\\\s*$/, " ");
      i++;
      if (!/^\s*#/.test(lines[i])) text += lines[i];
    }
    const words = text.trim().split(/\s+/);
    const op = words[0].toUpperCase();
    if (op === "FROM") {
      froms++;
      const args = words.slice(1);
      while (args[0]?.startsWith("--")) {
        if (!/^--platform=/.test(args[0])) out.problems.push(problem(file, start, "unclear-structure", `FROM flag ${JSON.stringify(args[0])} is not supported`));
        args.shift();
      }
      if (args.length !== 1 && !(args.length === 3 && args[1].toUpperCase() === "AS")) {
        out.problems.push(problem(file, start, "unclear-structure", "FROM must be `FROM <image> [AS <name>]`"));
        continue;
      }
      if (args[0].toLowerCase() !== "scratch") ref(args[0], start, "FROM image");
      if (args.length === 3) stages.add(args[2].toLowerCase());
    } else if (op === "COPY" || op === "ADD" || op === "RUN") {
      for (const w of words.slice(1)) {
        if (!w.startsWith("--")) break;
        const from = /^--from=(.*)$/.exec(w)?.[1] ?? /^--mount=(?:.*,)?from=([^,]*)/.exec(w)?.[1];
        if (from !== undefined) ref(from, start, w.startsWith("--mount") ? "RUN --mount from= image" : `${op} --from= image`);
      }
    }
  }
  if (froms === 0) out.problems.push(problem(file, 0, "unclear-structure", "Dockerfile has no FROM line"));
  return out;
}

// ---------------------------------------------------------------------------------------------
// File system scan.

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
}

// safePath: every component of `rel` below `root` exists and none is a symbolic link.
// Returns { stat } of the last component, or { why }.
function safePath(root, rel) {
  let cur = root;
  let st = null;
  for (const part of rel.split("/")) {
    cur = join(cur, part);
    st = lstatOrNull(cur);
    if (!st) return { why: "does not exist" };
    if (st.isSymbolicLink()) return { why: `${relative(root, cur).split(sep).join("/")} is a symbolic link` };
  }
  return { stat: st };
}

export function scanRepo(root, { workflowsDir } = {}) {
  const base = resolve(root);
  const result = { files: [], uses: [], problems: [], notes: [] };
  const show = (abs) => {
    const r = relative(base, abs);
    return r && !r.startsWith("..") && !isAbsolute(r) ? r.split(sep).join("/") : abs;
  };
  const queue = [];
  const seen = new Set();
  let files = 0;
  let entries = 0;
  let limitHit = false;
  const enqueue = (abs, kind) => {
    if (seen.has(abs)) return true;
    if (files >= LIMITS.maxFiles) {
      if (!limitHit) result.problems.push(problem(show(abs), 0, "too-many-files", `more than ${LIMITS.maxFiles} files to scan; not scanned`));
      limitHit = true;
      return false;
    }
    files++;
    seen.add(abs);
    queue.push({ abs, kind });
    return true;
  };

  // Walk a directory that must be a plain directory; `pick(name, depth)` returns a kind or null.
  const walk = (dir, depth, pick, top) => {
    if (depth > LIMITS.maxDepth) {
      result.problems.push(problem(show(dir), 0, "too-deep", `nested more than ${LIMITS.maxDepth} directories deep; not scanned`));
      return;
    }
    let names;
    try {
      names = readdirSync(dir).sort();
    } catch (e) {
      result.problems.push(problem(show(dir), 0, "unreadable", `directory cannot be read (${e.code ?? "error"})`));
      return;
    }
    for (const name of names) {
      if (++entries > LIMITS.maxEntries) {
        if (entries === LIMITS.maxEntries + 1) result.problems.push(problem(show(dir), 0, "too-many-files", `more than ${LIMITS.maxEntries} directory entries; not scanned further`));
        return;
      }
      const p = join(dir, name);
      const st = lstatOrNull(p);
      if (!st) continue;
      if (st.isSymbolicLink()) result.problems.push(problem(show(p), 0, "symlink", "symbolic link; not followed, so it cannot be checked"));
      else if (st.isDirectory()) walk(p, depth + 1, pick, top);
      else {
        const kind = pick(name);
        if (!kind) continue;
        if (!st.isFile()) result.problems.push(problem(show(p), 0, "not-a-file", "not a regular file"));
        else {
          enqueue(p, kind);
          if (kind === "workflow" && dir !== top) result.notes.push(problem(show(p), 0, "nested-workflow", "GitHub does not run workflow files in subdirectories; scanned anyway"));
        }
      }
    }
  };

  const plainDir = (abs, label, required) => {
    const st = lstatOrNull(abs);
    if (!st) {
      if (required) result.problems.push(problem(show(abs), 0, "missing", `${label} does not exist`));
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      result.problems.push(problem(show(abs), 0, "not-a-directory", `${label} is ${st.isSymbolicLink() ? "a symbolic link" : "not a directory"}; it must be a plain directory`));
      return false;
    }
    return true;
  };

  const github = join(base, ".github");
  const githubOk = plainDir(github, ".github", !workflowsDir);
  const wfDir = workflowsDir ? resolve(workflowsDir) : join(github, "workflows");
  if ((workflowsDir || githubOk) && plainDir(wfDir, workflowsDir ? "workflow directory" : ".github/workflows", true)) {
    walk(wfDir, 0, (name) => (/\.ya?ml$/i.test(name) ? "workflow" : null), wfDir);
  }
  const actionsDir = join(github, "actions");
  if (githubOk && plainDir(actionsDir, ".github/actions", false)) {
    walk(actionsDir, 0, (name) => (/^action\.ya?ml$/i.test(name) ? "action" : null), actionsDir);
  }

  while (queue.length) {
    const { abs, kind } = queue.shift();
    const file = show(abs);
    result.files.push(file);
    let res;
    const st = lstatOrNull(abs);
    if (!st || st.isSymbolicLink() || !st.isFile()) res = { uses: [], notes: [], problems: [problem(file, 0, "not-a-file", "not a regular file")] };
    else if (st.size > LIMITS.maxBytes) res = { uses: [], notes: [], problems: [problem(file, 0, "too-large", `file is larger than ${LIMITS.maxBytes} bytes`)] };
    else res = kind === "dockerfile" ? scanDockerfile(readFileSync(abs), { file }) : scanText(readFileSync(abs), { file, kind });
    for (const u of res.uses) {
      if (!u.local) continue;
      const why = resolveLocal(u, abs);
      const i = res.problems.findIndex((p) => p.code === "local-unresolved" && p.line === u.line);
      if (why) res.problems[i] = problem(file, u.line, "local-target", `local reference ${JSON.stringify(u.value)}: ${why}`);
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

  // resolveLocal: null when the target is safe and queued for scanning, else the reason it is not.
  function resolveLocal(u, from) {
    if (u.kind === "dockerfile") {
      // Relative to the folder of the action that names it.
      const dir = relative(base, dirname(from)).split(sep).join("/");
      if (dir.startsWith("..") || isAbsolute(dir)) return "the action is outside the repository";
      const rel = dir ? `${dir}/${u.local}` : u.local;
      const s = safePath(base, rel);
      if (s.why) return `${rel} ${s.why}`;
      if (!s.stat.isFile()) return `${rel} is not a regular file`;
      return enqueue(join(base, rel), "dockerfile") ? null : "too many files to scan";
    }
    if (u.kind === "local-workflow") {
      const s = safePath(base, u.local);
      if (s.why) return s.why;
      if (!s.stat.isFile()) return "is not a regular file";
      return enqueue(join(base, u.local), "workflow") ? null : "too many files to scan";
    }
    const d = safePath(base, u.local);
    if (d.why) return d.why;
    if (!d.stat.isDirectory()) return "is not a directory holding action.yml";
    const found = [];
    for (const name of ["action.yml", "action.yaml"]) {
      const st = lstatOrNull(join(base, u.local, name));
      if (!st) continue;
      if (st.isSymbolicLink()) return `${name} is a symbolic link`;
      if (!st.isFile()) return `${name} is not a regular file`;
      found.push(name);
    }
    if (!found.length) return "has no action.yml or action.yaml";
    for (const name of found) if (!enqueue(join(base, u.local, name), "action")) return "too many files to scan";
    return null;
  }
}

export function formatProblem(p) {
  return `${p.file}${p.line ? `:${p.line}` : ""}: ${p.message}`;
}

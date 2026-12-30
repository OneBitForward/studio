// Lessons: what went wrong and what fixed it, recorded so the studio can learn from it later (the capture half of
// The Loop, docs/lessons.md; analysis and rule proposals come later, on real data). Node built-ins only.
//
// Layout under STUDIO_STATE_DIR (dirs 700, files 600):
//   lessons/lessons.jsonl  one lesson per line, appended under the lock (a Director's remove rewrites it without
//                          that lesson, atomically, so removed text really leaves the disk)
//   lessons/audit.jsonl    append-only: one line per add and remove (id, source, time; never the text), written
//                          before the change
//   lessons/ids/L-n        one file per allocated id, created exclusively, so an id never repeats (also after a remove)
//   lessons/.lock          the lock directory (director.js withLock)
//
// Who: anyone may add (agents and planners are meant to); only the Director removes (the CLI refuses in an agent or CI
// session, the Console passes its own provenance). Accident protection, not a boundary (docs/threat-model.md).
// Text rules: control and invisible characters are stripped, every field has a limit, and text that looks like a
// secret (director.js secretKind), an email address or a code block is refused: a lesson never holds secrets, customer
// data or code.
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendLine, ensureDir, readLines, secretKind, withLock, writeAtomic } from "./director.js";
import { agentMarkers, agentRefusal } from "./agent-markers.js";
import { NAME_RE } from "./product-check.js";
import { clean } from "./text.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const STAGES = Object.freeze(["brief", "spec", "architecture", "build", "launch", "maintain", "harness"]);
export const KINDS = Object.freeze(["correction", "review", "failure", "idea"]);
// Where a lesson was recorded. The CLI derives it (never a flag); the Console passes console or console-remote.
export const SOURCES = Object.freeze(["planner", "agent", "director-terminal", "console", "console-remote"]);
export const DIRECTOR_SOURCES = Object.freeze(["director-terminal", "console", "console-remote"]);
export const LIMITS = Object.freeze({ title: 120, what: 1500, fix: 1500, ref: 200, reason: 200, stdin: 8192, storeBytes: 4 * 1024 * 1024 });
export const ID_RE = /^L-[1-9][0-9]{0,8}$/;
export const QREF_RE = /^Q-[1-9][0-9]{0,8}$/;
export const PR_NUMBER_RE = /^#[1-9][0-9]{0,6}$/;
// Exactly a pull request on github.com: owner/name as GitHub allows them, a number, nothing after it.
export const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_][A-Za-z0-9._-]{0,99})\/pull\/([1-9][0-9]{0,6})$/;

export class LessonError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

// ---------- text rules ----------

const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const CONTROL_KEEP_NL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/gu;
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

/**
 * cleanField(value, { field, max, multiline, required }) -> the text, or undefined when optional and empty.
 * NFKC; CRLF becomes LF; control characters (line breaks too unless multiline) become spaces and invisible or
 * direction characters are removed; spaces are collapsed, then trimmed. Refused when too long, or when it looks
 * like a secret, an email address or a code block.
 */
export function cleanField(value, { field, max, multiline = false, required = true }) {
  if (value === undefined || value === null) {
    if (required) throw new LessonError(`${field} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new LessonError(`${field} must be text`);
  let s = value.normalize("NFKC").replace(/\r\n?/g, "\n").replace(INVISIBLE, "");
  if (multiline) {
    s = s.replace(CONTROL_KEEP_NL, " ").split("\n").map((l) => l.replace(/[ \u00a0]+/g, " ").trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n");
  } else {
    s = s.replace(CONTROL_ALL, " ").replace(/\s+/gu, " ");
  }
  s = s.trim();
  if (!s) {
    if (required) throw new LessonError(`${field} must not be empty`);
    return undefined;
  }
  if (s.length > max) throw new LessonError(`${field} is too long (${s.length} > ${max} characters); keep it short`);
  const secret = secretKind(s);
  if (secret) throw new LessonError(`${field} looks like it contains a secret (${secret}); describe what happened without the value`);
  if (EMAIL_RE.test(s)) throw new LessonError(`${field} contains an email address; lessons never hold personal or customer data`);
  if (s.includes("```")) throw new LessonError(`${field} contains a code block; describe the cause and the fix in words, and point to the PR with --ref`);
  return s;
}

/** validLessonRef(value) -> "Q-12" | "#12" | "https://github.com/owner/name/pull/12" | undefined. */
export function validLessonRef(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new LessonError("ref must be text");
  const s = value.trim();
  if (s.length <= LIMITS.ref) {
    if (QREF_RE.test(s) || PR_URL_RE.test(s)) return s;
    if (/^#?[1-9][0-9]{0,6}$/.test(s)) return s.startsWith("#") ? s : `#${s}`;
  }
  throw new LessonError("ref must be a question ref (Q-12), a pull request number (#12) or a pull request URL (https://github.com/owner/name/pull/12)");
}

export function validId(id) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new LessonError("a lesson id looks like L-12");
  return id;
}

const oneOf = (value, list, flag) => {
  if (typeof value !== "string" || !list.includes(value)) throw new LessonError(`${flag} must be one of: ${list.join(", ")}`);
  return value;
};

/** validProduct(name, known) -> name | undefined: a product name of the strict form that is one of `known`. */
export function validProduct(name, known) {
  if (name === undefined || name === null || name === "") return undefined;
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new LessonError("--product must be a product name (lowercase letters, digits and hyphens)");
  const list = Array.isArray(known) ? known : [];
  if (!list.includes(name)) throw new LessonError(`unknown product ${name}; known products: ${list.length ? list.join(", ") : "none found"}`);
  return name;
}

/**
 * checkLesson(input, { known }) -> the validated fields: { stage, kind, product?, title, what, fix, ref? }.
 * Shared by the CLI and the Console, so both refuse the same things.
 */
export function checkLesson(input, { known = [] } = {}) {
  const out = {
    stage: oneOf(input.stage, STAGES, "--stage"),
    kind: oneOf(input.kind, KINDS, "--kind"),
  };
  const product = validProduct(input.product, known);
  if (product) out.product = product;
  out.title = cleanField(input.title, { field: "title", max: LIMITS.title });
  out.what = cleanField(input.what, { field: "--what", max: LIMITS.what, multiline: true });
  out.fix = cleanField(input.fix, { field: "--fix", max: LIMITS.fix, multiline: true });
  const ref = validLessonRef(input.ref);
  if (ref) out.ref = ref;
  return out;
}

// ---------- files ----------

export function lessonPaths(stateDir) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new LessonError("STUDIO_STATE_DIR must be an absolute path", 1);
  const dir = join(stateDir, "lessons");
  // director (the folder) and lock: the names director.js withLock expects.
  return { state: stateDir, dir, director: dir, file: join(dir, "lessons.jsonl"), audit: join(dir, "audit.jsonl"), ids: join(dir, "ids"), lock: join(dir, ".lock") };
}

// allocateId: the next free id, claimed by creating ids/L-n exclusively. Removed lessons keep their id file, so an
// id is never given out twice.
function allocateId(p) {
  ensureDir(p.ids);
  let n = 0;
  for (const name of readdirSync(p.ids)) {
    const m = /^L-([1-9][0-9]{0,8})$/.exec(name);
    if (m) n = Math.max(n, Number(m[1]));
  }
  for (let i = n + 1; ; i++) {
    try {
      closeSync(openSync(join(p.ids, `L-${i}`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
      return `L-${i}`;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

const private600 = (file) => {
  const st = lstatSync(file);
  if (!st.isFile()) throw new LessonError(`${file} is not a regular file`, 1);
  if ((st.mode & 0o777) !== 0o600) chmodSync(file, 0o600);
};

const sizeOf = (file) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** studioCommit(root) -> the harness checkout's short commit, or "unknown". No hooks, no caller's GIT_* variables. */
export function studioCommit(root = ROOT) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") && v !== undefined) env[k] = v;
  try {
    const out = execFileSync("git", ["-C", root, "rev-parse", "--short=12", "HEAD"], { env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[0-9a-f]{7,40}$/.test(out) ? out : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * addLesson(stateDir, input, { source, commit, known, now }) -> the stored lesson. input is validated by checkLesson;
 * source must be one of SOURCES. Under the lock: the audit line first, then the lesson line.
 */
export function addLesson(stateDir, input, { source, commit = "unknown", known = [], now = new Date() } = {}) {
  const p = lessonPaths(stateDir);
  oneOf(source, SOURCES, "source");
  const fields = checkLesson(input, { known });
  const sha = typeof commit === "string" && /^[0-9a-f]{7,40}$/.test(commit) ? commit : "unknown";
  ensureDir(p.state);
  return withLock(p, () => {
    if (sizeOf(p.file) > LIMITS.storeBytes) throw new LessonError(`the lesson store is full (${LIMITS.storeBytes} bytes); the Director removes old lessons first`, 1);
    const id = allocateId(p);
    const lesson = { id, ts: now.toISOString(), ...fields, source, commit: sha };
    appendLine(p.audit, { ts: lesson.ts, action: "add", id, source, commit: sha });
    private600(p.audit);
    appendLine(p.file, lesson);
    private600(p.file);
    return lesson;
  });
}

// shape: a stored line as a lesson, or null when it is not one (a hand-edited or torn line is skipped, never fatal).
// Text is cleaned again for display (control characters out, length capped).
function shape(o) {
  if (!o || typeof o.id !== "string" || !ID_RE.test(o.id) || !STAGES.includes(o.stage) || !KINDS.includes(o.kind) || !SOURCES.includes(o.source)) return null;
  if (typeof o.ts !== "string" || !Number.isFinite(Date.parse(o.ts)) || typeof o.title !== "string" || typeof o.what !== "string" || typeof o.fix !== "string") return null;
  const multi = (s, max) => String(s).replace(/\r\n?/g, "\n").split("\n").map((l) => clean(l, max)).join("\n").slice(0, max);
  const out = { id: o.id, ts: o.ts, stage: o.stage, kind: o.kind };
  if (typeof o.product === "string" && NAME_RE.test(o.product)) out.product = o.product;
  out.title = clean(o.title, LIMITS.title);
  out.what = multi(o.what, LIMITS.what);
  out.fix = multi(o.fix, LIMITS.fix);
  if (typeof o.ref === "string" && (QREF_RE.test(o.ref) || PR_NUMBER_RE.test(o.ref) || PR_URL_RE.test(o.ref))) out.ref = o.ref;
  out.source = o.source;
  out.commit = typeof o.commit === "string" && /^[0-9a-f]{7,40}$/.test(o.commit) ? o.commit : "unknown";
  return out;
}

/** listLessons(stateDir, { product, stage, kind }) -> lessons, newest first (by id: ids only grow). */
export function listLessons(stateDir, { product, stage, kind } = {}) {
  const p = lessonPaths(stateDir);
  const seen = new Set();
  const out = [];
  for (const line of readLines(p.file)) {
    const l = shape(line);
    if (!l || seen.has(l.id)) continue;
    seen.add(l.id);
    if (product && l.product !== product) continue;
    if (stage && l.stage !== stage) continue;
    if (kind && l.kind !== kind) continue;
    out.push(l);
  }
  return out.sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)));
}

export function findLesson(stateDir, id) {
  validId(id);
  return listLessons(stateDir).find((l) => l.id === id) ?? null;
}

/**
 * removeLesson(stateDir, id, { source, reason, now }) -> the removed lesson. The Director's only (source is one of
 * DIRECTOR_SOURCES; the CLI refuses agent sessions before it gets here). Under the lock: the audit line (id, source,
 * reason; no text), then lessons.jsonl is rewritten atomically without that lesson.
 */
export function removeLesson(stateDir, id, { source, reason, now = new Date() } = {}) {
  const p = lessonPaths(stateDir);
  validId(id);
  if (!DIRECTOR_SOURCES.includes(source)) throw new LessonError("only the Director removes a lesson (studio lesson remove in their own terminal, or the Console)");
  const why = cleanField(reason, { field: "reason", max: LIMITS.reason, required: false });
  return withLock(p, () => {
    const raw = (() => {
      try {
        return readFileSync(p.file, "utf8");
      } catch (e) {
        if (e.code === "ENOENT") return "";
        throw e;
      }
    })();
    const lines = raw.split("\n").filter(Boolean);
    let gone = null;
    const kept = lines.filter((line) => {
      let o = null;
      try {
        o = JSON.parse(line);
      } catch {
        return true; // a torn line is kept as it is (readLines skips it)
      }
      if (o && o.id === id) {
        gone ??= shape(o);
        return false;
      }
      return true;
    });
    if (!gone) throw new LessonError(`there is no lesson ${id}`, 4);
    appendLine(p.audit, { ts: now.toISOString(), action: "remove", id, source, ...(why ? { reason: why } : {}) });
    private600(p.audit);
    writeAtomic(p.file, kept.length ? `${kept.join("\n")}\n` : "", 0o600);
    return gone;
  });
}

// ---------- where a CLI lesson comes from ----------

/**
 * plannerProduct(stateDir, cwd) -> the product whose planner session works in cwd (its recorded kickoff worktree,
 * <state>/planner/<name>/target.json, which the planner can neither read nor write), else null.
 */
export async function plannerProduct(stateDir, cwd) {
  let names = [];
  try {
    names = readdirSync(join(stateDir, "planner")).filter((n) => NAME_RE.test(n));
  } catch {
    return null;
  }
  let here;
  try {
    here = realpathSync(cwd);
  } catch {
    return null;
  }
  const { readTarget } = await import("./planner.js");
  for (const name of names) {
    try {
      const t = readTarget(stateDir, name);
      if (!t) continue;
      const wt = realpathSync(t.worktree);
      if (here === wt || here.startsWith(`${wt}/`)) return name;
    } catch {
      // no usable record for this one
    }
  }
  return null;
}

/** detectSource(env, cwd, stateDir) -> { source, product? }: director-terminal without agent markers, else planner or agent. */
export async function detectSource(env, cwd, stateDir) {
  if (!agentMarkers(env).length) return { source: "director-terminal" };
  const product = await plannerProduct(stateDir, cwd);
  return product ? { source: "planner", product } : { source: "agent" };
}

/** knownProducts(env, stateDir) -> product names: those in the product monorepo (studio product list) and those with a planner record. */
export async function knownProducts(env, stateDir) {
  const names = new Set();
  try {
    const { productList } = await import("./product.js");
    for (const p of productList({ env }).products) if (NAME_RE.test(p.name)) names.add(p.name);
  } catch {
    // no product monorepo found: only planner records count
  }
  try {
    for (const n of readdirSync(join(stateDir, "planner"))) if (NAME_RE.test(n) && lstatSync(join(stateDir, "planner", n, "target.json"), { throwIfNoEntry: false })?.isFile()) names.add(n);
  } catch {
    // none
  }
  return [...names].sort();
}

// ---------- CLI: studio lesson add | list | show | remove ----------

export const USAGE = `usage: studio lesson add --stage STAGE --kind KIND [--product NAME] "title" --what TEXT --fix TEXT [--ref REF]
       studio lesson list [--product NAME] [--stage STAGE] [--kind KIND] [--json]
       studio lesson show L-n [--json]
       studio lesson remove L-n [--reason "text"]   (the Director only)
  STAGE: ${STAGES.join(" | ")}
  KIND:  correction (the Director corrected the work) | review (a reviewer or gate sent it back)
         | failure (a check, tool or process failed in a way worth remembering) | idea
  REF:   a question ref (Q-12), a pull request number (#12) or URL (https://github.com/owner/name/pull/12)
  --what - or --fix - reads that text from stdin (one of them). Limits: title ${LIMITS.title}, what and fix ${LIMITS.what} characters each.
  Never put secrets, customer data or code in a lesson: text that looks like a token or key, an email address or a
  code block is refused. Describe the cause and the fix in words and point to the PR.`;

function parse(args, spec) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out._.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const kind = spec[a];
      if (!kind) throw new LessonError(`unknown option ${a}\n${USAGE}`);
      const key = a.slice(2);
      if (kind === "bool") {
        out[key] = true;
        continue;
      }
      if (i + 1 >= args.length) throw new LessonError(`${a} needs a value`);
      if (key in out) throw new LessonError(`${a} given twice`);
      out[key] = args[++i];
    } else {
      out._.push(a);
    }
  }
  return out;
}

async function readStdin(stream) {
  const chunks = [];
  let n = 0;
  for await (const c of stream) {
    n += c.length;
    if (n > LIMITS.stdin) throw new LessonError(`stdin is longer than ${LIMITS.stdin} bytes`);
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const line = (l) => [l.id, l.ts.slice(0, 10), l.stage, l.kind, l.product ?? "-", clean(l.title, LIMITS.title)].join("\t");

async function cmdAdd(args, ctx) {
  const o = parse(args, { "--stage": "value", "--kind": "value", "--product": "value", "--what": "value", "--fix": "value", "--ref": "value" });
  if (o._.length !== 1) throw new LessonError(`give exactly one title (in quotes)\n${USAGE}`);
  if (o.what === "-" && o.fix === "-") throw new LessonError("only one of --what and --fix can be read from stdin");
  if (o.what === "-") o.what = await readStdin(ctx.stdin);
  else if (o.fix === "-") o.fix = await readStdin(ctx.stdin);
  const where = await detectSource(ctx.env, ctx.cwd, ctx.stateDir);
  const product = o.product ?? where.product;
  const known = product ? await ctx.knownProducts(ctx.env, ctx.stateDir) : [];
  const l = addLesson(ctx.stateDir, { stage: o.stage, kind: o.kind, product, title: o._[0], what: o.what, fix: o.fix, ref: o.ref }, { source: where.source, commit: ctx.commit(), known, now: ctx.now() });
  ctx.out(`${l.id}\n`);
  return 0;
}

async function cmdList(args, ctx) {
  const o = parse(args, { "--product": "value", "--stage": "value", "--kind": "value", "--json": "bool" });
  if (o._.length) throw new LessonError(USAGE);
  if (o.product !== undefined && !NAME_RE.test(o.product)) throw new LessonError("--product must be a product name");
  if (o.stage !== undefined) oneOf(o.stage, STAGES, "--stage");
  if (o.kind !== undefined) oneOf(o.kind, KINDS, "--kind");
  const list = listLessons(ctx.stateDir, { product: o.product, stage: o.stage, kind: o.kind });
  if (o.json) ctx.out(`${JSON.stringify(list)}\n`);
  else for (const l of list) ctx.out(`${line(l)}\n`);
  return 0;
}

async function cmdShow(args, ctx) {
  const o = parse(args, { "--json": "bool" });
  if (o._.length !== 1) throw new LessonError(USAGE);
  const l = findLesson(ctx.stateDir, validId(o._[0]));
  if (!l) throw new LessonError(`there is no lesson ${o._[0]}`, 4);
  if (o.json) {
    ctx.out(`${JSON.stringify(l)}\n`);
    return 0;
  }
  const indent = (s) => s.split("\n").map((x) => `  ${x}`).join("\n");
  ctx.out(`${l.id}  ${clean(l.title, LIMITS.title)}\n${l.stage} / ${l.kind}${l.product ? ` / ${l.product}` : ""}  recorded ${l.ts} from ${l.source} (studio ${l.commit})${l.ref ? `\nref ${l.ref}` : ""}\nWhat went wrong:\n${indent(l.what)}\nWhat fixed it:\n${indent(l.fix)}\n`);
  return 0;
}

async function cmdRemove(args, ctx) {
  const markers = agentMarkers(ctx.env);
  if (markers.length) throw new LessonError(agentRefusal("Removing a lesson", markers));
  const o = parse(args, { "--reason": "value" });
  if (o._.length !== 1) throw new LessonError(USAGE);
  const l = removeLesson(ctx.stateDir, validId(o._[0]), { source: "director-terminal", reason: o.reason, now: ctx.now() });
  ctx.out(`${l.id} removed\n`);
  return 0;
}

const COMMANDS = { add: cmdAdd, list: cmdList, show: cmdShow, remove: cmdRemove };

export async function main(argv, opts = {}) {
  const env = opts.env ?? process.env;
  const ctx = {
    env,
    cwd: opts.cwd ?? process.cwd(),
    stateDir: env.STUDIO_STATE_DIR,
    stdin: opts.stdin ?? process.stdin,
    out: opts.stdout ?? ((s) => process.stdout.write(s)),
    now: opts.now ?? (() => new Date()),
    commit: opts.commit ?? (() => studioCommit()),
    knownProducts: opts.knownProducts ?? knownProducts,
  };
  const err = opts.stderr ?? ((s) => process.stderr.write(s));
  const [cmd, ...args] = argv;
  try {
    if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
      ctx.out(`${USAGE}\n`);
      return cmd === undefined ? 2 : 0;
    }
    if (!Object.hasOwn(COMMANDS, cmd)) throw new LessonError(`unknown command ${clean(cmd, 40)}\n${USAGE}`);
    lessonPaths(ctx.stateDir);
    return await COMMANDS[cmd](args, ctx);
  } catch (e) {
    if (e instanceof LessonError) {
      err(`${e.message}\n`);
      return e.code;
    }
    // EPERM or EROFS on the state folder: most likely a sandboxed call (a planner's command with a redirect, a pipe or
    // an environment prefix runs inside its sandbox, which takes no write there).
    const hint = e?.code === "EPERM" || e?.code === "EROFS" ? " (the state folder took no write; from a planner, run studio lesson add on its own, with the text as arguments: no stdin, pipe or redirect)" : "";
    err(`error: ${e?.code ?? e?.name ?? "unexpected failure"}${hint}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

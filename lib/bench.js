// Local model benchmark behind `studio bench`. Built-ins only.
//   studio bench embed <model>...        retrieval quality and speed of embedding models
//   studio bench prose <model>...        summaries, routing, drafting and speed of chat models
//   studio bench concurrency <A> <B>     two models resident at once
//   studio bench list | compare [files...] [--json]
// What is enforced: requests go through node:http with a private http.Agent (no proxy support, no redirects),
// only to a loopback address from OLLAMA_HOST (anything else is refused), and every connection's remote address is
// checked to be loopback after connecting. The run is refused when Node was started with an environment proxy
// (NODE_USE_ENV_PROXY or --use-env-proxy); bin/studio also starts Node without proxy variables. Models that Ollama
// marks as remote (cloud) are refused. The runner never pulls or deletes models.
// Exit codes: 0 ok, 1 error (model missing, Ollama down), 2 invalid input.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, totalmem } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION = 1;
export const KINDS = ["embed", "prose", "concurrency"];
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DATASET = join(REPO, "benchmarks/models/datasets/default");
export const DEFAULT_OUT = join(REPO, "benchmarks/results");
const BASELINE_DIRS = ["benchmarks/models/baseline-2026-12-28"];

export class BenchError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}
const usage = (m) => new BenchError(m, 2);

// ---------- validation ----------

export function validateModelName(name) {
  if (typeof name !== "string" || name.length > 200 || !MODEL_NAME.test(name) || name.includes("..")) {
    throw usage(`invalid model name: ${JSON.stringify(String(name).slice(0, 60))}`);
  }
  const lower = name.toLowerCase();
  if (lower.endsWith("-cloud") || lower.includes(":cloud")) {
    throw usage(`refusing cloud model ${name}: the benchmark only uses models that run on this machine`);
  }
  return name;
}

// resolveHost: the Ollama URL to use. Only loopback hosts over http are accepted, whatever OLLAMA_HOST says.
export function resolveHost(value) {
  const raw = (value ?? "").trim();
  if (!raw) return "http://127.0.0.1:11434";
  let s = raw.startsWith(":") ? `127.0.0.1${raw}` : raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw usage("OLLAMA_HOST is not a valid address");
  }
  const loopback = u.hostname === "localhost" || u.hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(u.hostname);
  if (u.protocol !== "http:" || u.username || u.password || !loopback || (u.pathname !== "/" && u.pathname !== "")) {
    throw usage("refusing OLLAMA_HOST: the benchmark only talks to Ollama on this machine (127.0.0.1, localhost or [::1] over http)");
  }
  const host = u.hostname === "localhost" ? "127.0.0.1" : u.hostname;
  return `http://${host}:${u.port || "11434"}`;
}

// ---------- scoring (pure) ----------

const norm = (v) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};
export const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

// rankOf: 1-based rank of the gold passage; ties go to the earlier passage.
export function rankOf(scores, gold) {
  const g = scores[gold];
  let rank = 1;
  scores.forEach((s, i) => {
    if (s > g || (s === g && i < gold)) rank++;
  });
  return rank;
}

export function retrievalMetrics(ranks) {
  const n = ranks.length;
  if (!n) return { n: 0, r1: 0, r5: 0, mrr: 0 };
  return {
    n,
    r1: ranks.filter((r) => r === 1).length / n,
    r5: ranks.filter((r) => r <= 5).length / n,
    mrr: mean(ranks.map((r) => 1 / r)),
  };
}

export function scoreRetrieval(passageVecs, queryVecs, golds) {
  const p = passageVecs.map(norm);
  return golds.map((gold, i) => {
    const q = norm(queryVecs[i]);
    return rankOf(p.map((v) => dot(q, v)), gold);
  });
}

// Patterns come from dataset files. Keep them short, refuse nested quantifiers (catastrophic backtracking) and
// match only against bounded input. Other pathological patterns are limited by the input cap.
export const MAX_PATTERN = 200;
export const MAX_MATCH_INPUT = 20_000;
export function checkPattern(re) {
  if (typeof re !== "string" || re.length > MAX_PATTERN) throw usage(`invalid dataset: a pattern is longer than ${MAX_PATTERN} characters or not text`);
  if (/[+*}]\)?[+*{]|\([^)]*[+*}]\)[+*{]/.test(re)) throw usage("invalid dataset: pattern with nested quantifiers is refused");
  try {
    return new RegExp(re, "i");
  } catch {
    throw usage("invalid dataset: a pattern does not compile");
  }
}

// Dataset patterns run in a worker thread with a hard timeout, so a pattern that backtracks forever cannot hang the
// run: the worker is terminated and the dataset is reported as invalid.
export const REGEX_TIMEOUT_MS = 2000;
const WORKER_CODE = `const { workerData: d } = require("node:worker_threads");
const flag = new Int32Array(d.sab);
const out = d.tests.map(([re, text]) => new RegExp(re, "i").test(text));
d.port.postMessage(out);
Atomics.store(flag, 0, 1);
Atomics.notify(flag, 0);`;
export function regexBatch(tests, timeoutMs = REGEX_TIMEOUT_MS) {
  if (!tests.length) return [];
  const prepared = tests.map(([re, text]) => {
    checkPattern(re);
    return [re, String(text).slice(0, MAX_MATCH_INPUT)];
  });
  const sab = new SharedArrayBuffer(4);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(WORKER_CODE, { eval: true, workerData: { sab, port: port2, tests: prepared }, transferList: [port2] });
  worker.on("error", () => {});
  worker.unref();
  try {
    const flag = new Int32Array(sab);
    if (Atomics.wait(flag, 0, 0, timeoutMs) === "timed-out") {
      throw usage(`invalid dataset: a pattern took longer than ${timeoutMs} ms to evaluate and was stopped`);
    }
    const msg = receiveMessageOnPort(port1);
    if (!msg) throw bad("a pattern could not be evaluated");
    return msg.message;
  } finally {
    worker.terminate();
    port1.close();
  }
}

export const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;

// factHits: which planted facts (name, regex) appear in the summary.
export function factHits(summary, facts, timeoutMs) {
  const hits = regexBatch(facts.map(([, re]) => [re, summary]), timeoutMs);
  return facts.map(([name], i) => ({ name, hit: hits[i] }));
}

// unsupportedNumbers: numbers in the summary that do not appear in the source text.
export function unsupportedNumbers(summary, source) {
  const nums = (summary.match(/\d[\d,.]*/g) || []).map((x) => x.replace(/[,.]+$/, ""));
  const src = source.replace(/,/g, "");
  return [...new Set(nums.filter((n) => !src.includes(n.replace(/,/g, ""))))];
}

// parseRouting: strict = exactly {"category": <known>} and nothing else; lenient also accepts a JSON object inside other text.
export function parseRouting(raw, categories) {
  const s = String(raw).trim();
  try {
    const j = JSON.parse(s);
    if (j && typeof j.category === "string" && Object.keys(j).length === 1 && categories.includes(j.category)) {
      return { strict: true, lenient: true, pred: j.category };
    }
  } catch {
    // fall through to the lenient reading
  }
  const m = s.match(/\{[^{}]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      if (j && categories.includes(j.category)) return { strict: false, lenient: true, pred: j.category };
    } catch {
      // not JSON
    }
  }
  return { strict: false, lenient: false, pred: null };
}

export function routingSummary(rows) {
  const n = rows.length;
  const rate = (f) => (n ? rows.filter(f).length / n : 0);
  return {
    n,
    accuracy: rate((r) => r.pred === r.gold),
    strict_json_valid: rate((r) => r.strict),
    lenient_json_valid: rate((r) => r.lenient),
    errors: rows.filter((r) => r.pred !== r.gold).map((r) => ({ text: r.text, gold: r.gold, pred: r.pred, raw: String(r.raw).slice(0, 120) })),
  };
}

const EMOJI = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u;
export function scoreDraft(text, spec, timeoutMs) {
  const t = text.trim();
  const words = wordCount(t);
  return {
    words,
    within_limit: words <= spec.maxw,
    musts: regexBatch(spec.must.map((m) => [m, t]), timeoutMs),
    has_emoji: EMOJI.test(t),
  };
}

// thinkSetting: what to send as `think`, and whether the model supports it at all.
export function thinkSetting(model, capabilities, think) {
  const capable = Array.isArray(capabilities) && capabilities.includes("thinking");
  if (!capable) return { capable, sent: undefined };
  if (/^gpt-oss/i.test(model)) return { capable, sent: think === "on" ? "medium" : "low" };
  return { capable, sent: think === "on" };
}

// ---------- datasets ----------

const PREFIXES = {
  "qwen3-embedding": { q: "Instruct: Given a search query, retrieve relevant passages that answer the query\nQuery: ", p: "" },
  embeddinggemma: { q: "task: search result | query: ", p: "title: none | text: " },
  "nomic-embed-text": { q: "search_query: ", p: "search_document: " },
  "mxbai-embed-large": { q: "Represent this sentence for searching relevant passages: ", p: "" },
  "snowflake-arctic-embed2": { q: "query: ", p: "" },
};
export function embedPrefixes(model, dataset) {
  const base = model.split("/").pop().split(":")[0];
  if (dataset?.prefixes && Object.hasOwn(dataset.prefixes, base)) return dataset.prefixes[base];
  return Object.hasOwn(PREFIXES, base) ? PREFIXES[base] : null;
}

export const MAX_JSON_BYTES = 5_000_000;
export const MAX_DOC_BYTES = 200_000;
export const MAX_DOCS = 200;
const bad = (m) => usage(`invalid dataset: ${m}`);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function loadDataset(dir) {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw usage(`dataset directory not found: ${dir}`);
  const hash = createHash("sha256");
  const readText = (p, limit) => {
    if (statSync(p).size > limit) throw bad(`${basename(p)} is larger than ${limit} bytes`);
    return readFileSync(p, "utf8");
  };
  const readJson = (f) => {
    const p = join(root, f);
    if (!existsSync(p)) return undefined;
    const text = readText(p, MAX_JSON_BYTES);
    hash.update(`${f}\0${text}\0`);
    try {
      return JSON.parse(text);
    } catch {
      throw bad(`${f} is not valid JSON`);
    }
  };
  const ds = { dir: root, name: basename(root), embed: readJson("embed.json"), routing: readJson("routing.json"), drafting: readJson("drafting.json"), facts: readJson("facts.json"), prefixes: readJson("embed_prefixes.json"), docs: [] };
  if (ds.embed !== undefined) {
    if (!isObj(ds.embed) || !Array.isArray(ds.embed.passages) || !Array.isArray(ds.embed.queries) || !ds.embed.passages.length || !ds.embed.queries.length) throw bad("embed.json needs passages[] and queries[]");
    const { passages, queries } = ds.embed;
    if (!passages.every((x) => typeof x === "string")) throw bad("embed.json passages must be text");
    for (const q of queries) {
      if (!Array.isArray(q) || !Number.isInteger(q[0]) || q[0] < 0 || q[0] >= passages.length || typeof q[1] !== "string") throw bad("embed.json queries must be [passageIndex, text]");
    }
  }
  if (ds.routing !== undefined) {
    const r = ds.routing;
    if (!isObj(r) || !Array.isArray(r.categories) || !Array.isArray(r.items) || !r.categories.every((c) => typeof c === "string")
      || r.items.some((i) => !Array.isArray(i) || typeof i[0] !== "string" || !r.categories.includes(i[1]))) throw bad("routing.json needs categories[] and items [[text, category]]");
  }
  if (ds.drafting !== undefined) {
    if (!Array.isArray(ds.drafting) || ds.drafting.some((d) => !isObj(d) || typeof d.prompt !== "string" || !Number.isInteger(d.maxw) || !Array.isArray(d.must) || !d.must.every((m) => typeof m === "string"))) throw bad("drafting.json entries need prompt, maxw and must[]");
    for (const d of ds.drafting) d.must.forEach(checkPattern);
  }
  if (ds.facts !== undefined && !isObj(ds.facts)) throw bad("facts.json must be an object");
  if (ds.prefixes !== undefined) {
    if (!isObj(ds.prefixes) || Object.values(ds.prefixes).some((v) => !isObj(v) || typeof v.q !== "string" || typeof v.p !== "string")) throw bad("embed_prefixes.json must map a model name to {q, p} text");
  }
  const docsDir = join(root, "docs");
  if (existsSync(docsDir)) {
    if (!ds.facts) throw bad("docs/ needs a facts.json");
    const files = readdirSync(docsDir).filter((x) => x.endsWith(".txt")).sort();
    if (files.length > MAX_DOCS) throw bad(`more than ${MAX_DOCS} documents`);
    for (const f of files) {
      const entry = Object.hasOwn(ds.facts, f) ? ds.facts[f] : null;
      if (!isObj(entry) || !Array.isArray(entry.facts) || entry.facts.some((x) => !Array.isArray(x) || typeof x[0] !== "string")) throw bad(`facts.json has no valid entry for docs/${f}`);
      for (const [, re] of entry.facts) checkPattern(re);
      const text = readText(join(docsDir, f), MAX_DOC_BYTES);
      hash.update(`docs/${f}\0${text}\0`);
      ds.docs.push({ file: f, text, kind: typeof entry.kind === "string" ? entry.kind : "document", facts: entry.facts });
    }
  }
  if (!ds.embed && !ds.routing && !ds.drafting && !ds.docs.length) throw usage(`no benchmark files found in ${dir}`);
  ds.hash = hash.digest("hex").slice(0, 12);
  return ds;
}

// ---------- Ollama client (loopback only) ----------

async function* ndjson(body, tooBig = () => {}) {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of body) {
    tooBig(chunk.length);
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buf.trim()) yield JSON.parse(buf);
}

// assertLoopbackSocket: abort a connection whose peer is not on this machine.
export function assertLoopbackSocket(socket) {
  const a = String(socket.remoteAddress ?? "");
  if (a === "::1" || /^127(\.\d{1,3}){3}$/.test(a) || /^::ffff:127(\.\d{1,3}){3}$/i.test(a)) return;
  const e = new BenchError(`refusing connection to ${a || "an unknown address"}: the benchmark only talks to this machine`, 2);
  socket.destroy(e);
  throw e;
}

// refuseProxy: stop before any network call when Node would route requests through a proxy.
export function refuseProxy(env = process.env, execArgv = process.execArgv) {
  const flag = (env.NODE_USE_ENV_PROXY ?? "").trim();
  const opts = `${env.NODE_OPTIONS ?? ""} ${execArgv.join(" ")}`;
  if ((flag !== "" && flag !== "0") || /--use-env-proxy\b/.test(opts)) {
    throw usage("refusing to run: Node is set to use an environment proxy (NODE_USE_ENV_PROXY or --use-env-proxy), which could send prompts off this machine. Run it through bin/studio, or unset the proxy settings");
  }
}

const isRemote = (o) => Boolean(o && (o.remote_host || o.remote_model || o.details?.remote_host || o.details?.remote_model));

export const MAX_RESPONSE_BYTES = 20_000_000;

export function createClient({ host, timeoutMs = 900_000, maxBytes = MAX_RESPONSE_BYTES } = {}) {
  const base = resolveHost(host);
  const url = new URL(base);
  const agent = new http.Agent({ keepAlive: false }); // a private agent: it never uses a proxy
  function request(path, body) {
    return new Promise((resolveReq, reject) => {
      let socketError = null;
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request(
        { agent, host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port, path, method: data ? "POST" : "GET", timeout: timeoutMs, headers: data ? { "content-type": "application/json", "content-length": data.length } : {} },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400) {
            res.resume();
            reject(new BenchError(`Ollama ${path} answered with a redirect; refusing to follow it`));
          } else resolveReq(res);
        },
      );
      req.on("socket", (socket) => {
        const check = () => {
          try {
            assertLoopbackSocket(socket);
          } catch (e) {
            socketError = e;
            reject(e);
          }
        };
        if (socket.connecting) socket.once("connect", check);
        else check();
      });
      req.on("timeout", () => req.destroy(new Error("timed out")));
      req.on("error", (e) => {
        if (socketError) return;
        reject(new BenchError(`cannot reach Ollama at ${base}: ${e.code || e.message}. Start it with "ollama serve" or open the Ollama app`));
      });
      req.end(data);
    });
  }
  // counter: a response may not exceed maxBytes in total, streaming included.
  const counter = (res) => {
    let total = 0;
    return (n) => {
      total += n;
      if (total > maxBytes) {
        res.destroy();
        throw new BenchError(`Ollama sent more than ${maxBytes} bytes in one response; stopping`);
      }
    };
  };
  const readAll = async (res) => {
    const parts = [];
    const count = counter(res);
    for await (const c of res) {
      count(c.length);
      parts.push(c);
    }
    return Buffer.concat(parts).toString("utf8");
  };
  async function call(path, body) {
    const res = await request(path, body);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const err = new BenchError(`Ollama ${path} failed (${res.statusCode}): ${(await readAll(res)).slice(0, 200)}`);
      err.status = res.statusCode;
      throw err;
    }
    return res;
  }
  const json = async (path, body) => JSON.parse(await readAll(await call(path, body)));
  return {
    base,
    version: async () => (await json("/api/version")).version ?? null,
    async show(model) {
      let j;
      try {
        j = await json("/api/show", { model });
      } catch (e) {
        if (e.status === 404) throw new BenchError(`model ${model} is not installed. The benchmark never pulls models; to install it run: ollama pull ${model}`);
        throw e;
      }
      if (isRemote(j)) throw usage(`refusing ${model}: Ollama marks it as a remote (cloud) model, which would send data off this machine`);
      return j;
    },
    async info(model) {
      const tags = (await json("/api/tags")).models || [];
      const m = tags.find((t) => t.name === model || t.model === model || t.name === `${model}:latest`);
      if (isRemote(m)) throw usage(`refusing ${model}: Ollama marks it as a remote (cloud) model, which would send data off this machine`);
      return { name: model, digest: m?.digest ?? null, size_bytes: m?.size ?? null };
    },
    ps: async () => (await json("/api/ps")).models || [],
    async embed(model, input, options) {
      const t = performance.now();
      const j = await json("/api/embed", { model, input, keep_alive: "5m", truncate: true, options });
      if (!Array.isArray(j.embeddings)) throw new BenchError("Ollama returned no embeddings");
      return { embeddings: j.embeddings, ms: performance.now() - t };
    },
    async chat(body) {
      const t0 = performance.now();
      const res = await call("/api/chat", { ...body, stream: true });
      let ttft = null;
      let content = "";
      let thinking = "";
      let final = {};
      for await (const j of ndjson(res, counter(res))) {
        if (j.error) throw new BenchError(j.error);
        const m = j.message || {};
        if ((m.content || m.thinking) && ttft === null) ttft = performance.now() - t0;
        content += m.content || "";
        thinking += m.thinking || "";
        if (j.done) final = j;
      }
      return {
        content,
        thinking_chars: thinking.length,
        ttft_ms: ttft,
        wall_ms: performance.now() - t0,
        eval_count: final.eval_count ?? 0,
        prompt_count: final.prompt_eval_count ?? 0,
        prompt_s: (final.prompt_eval_duration ?? 0) / 1e9,
        load_s: (final.load_duration ?? 0) / 1e9,
        tps: final.eval_duration ? final.eval_count / (final.eval_duration / 1e9) : 0,
      };
    },
    async generate(body) {
      const t = performance.now();
      const j = await json("/api/generate", { ...body, stream: false });
      return {
        tps: j.eval_duration ? j.eval_count / (j.eval_duration / 1e9) : 0,
        load_and_prompt_s: ((j.load_duration ?? 0) + (j.prompt_eval_duration ?? 0)) / 1e9,
        wall_s: (performance.now() - t) / 1000,
      };
    },
    // stop: unload a model (keep_alive 0). This is not a delete.
    async stop(model) {
      try {
        await json("/api/generate", { model, keep_alive: 0 });
      } catch {
        // already unloaded
      }
    },
  };
}

// ---------- results ----------

export function machineClass() {
  const c = cpus();
  return { cpu: c[0]?.model?.trim() || "unknown", cores: c.length, ram_gb: Math.round(totalmem() / 2 ** 30), arch: arch(), platform: platform() };
}

export function buildResult({ kind, models, ollamaVersion, dataset, options, results, now = new Date(), machine = machineClass() }) {
  return {
    schema: SCHEMA_VERSION,
    kind,
    created: now.toISOString(),
    model: models[0],
    models,
    environment: { ollama_version: ollamaVersion, machine },
    dataset: dataset ? { name: dataset.name, hash: dataset.hash } : null,
    options,
    results,
  };
}

// validateResult: problems with a parsed result file, [] when it is usable.
export function validateResult(r) {
  const errors = [];
  if (!r || typeof r !== "object") return ["not an object"];
  if (r.schema !== SCHEMA_VERSION) errors.push(`unsupported schema ${JSON.stringify(r.schema)} (this version reads ${SCHEMA_VERSION})`);
  if (!KINDS.includes(r.kind)) errors.push(`unknown kind ${JSON.stringify(r.kind)}`);
  if (typeof r.created !== "string" || Number.isNaN(Date.parse(r.created))) errors.push("created is not a date");
  if (!r.model || typeof r.model.name !== "string") errors.push("model.name missing");
  if (!r.environment || typeof r.environment !== "object") errors.push("environment missing");
  if (!r.results || typeof r.results !== "object") errors.push("results missing");
  else if (errors.length === 0) {
    const x = r.results;
    const num = (v) => typeof v === "number" && Number.isFinite(v);
    if (r.kind === "embed" && !(Array.isArray(x.modes) && x.modes.every((m) => m && typeof m.mode === "string" && num(m.r1) && num(m.r5) && num(m.mrr)))) errors.push("embed results need modes[] with mode, r1, r5 and mrr");
    if (r.kind === "prose" && !(!x.speed || typeof x.speed === "object") ) errors.push("prose speed must be an object");
    if (r.kind === "prose" && x.drafts !== undefined && !(Array.isArray(x.drafts) && x.drafts.every((d) => d && Array.isArray(d.musts)))) errors.push("prose drafts are malformed");
    if (r.kind === "concurrency" && !(Array.isArray(x.models) && ["alone", "simultaneous"].every((k) => x[k] && num(x[k].a?.tps) && num(x[k].b?.tps)))) errors.push("concurrency results need models[], alone and simultaneous");
  }
  return errors;
}

const fileTag = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "_");
export function resultPath(out, kind, models, now = new Date(), suffix = "") {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  return join(out, `${kind}_${fileTag(models.join("+"))}_${stamp}${suffix ? `_${suffix}` : ""}.json`);
}

// checkOutDir: results never go inside the committed baseline/dataset tree by accident, and never through a symlink.
export function checkOutDir(out, { allowBaseline = false } = {}) {
  const root = resolve(out);
  // Every existing component must be a real directory. Links directly under / (macOS /var, /tmp) are system aliases and allowed.
  const parts = root.split(sep).filter(Boolean);
  let cur = sep;
  let deepest = sep;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    if (!existsSync(cur) && !lstatSyncSafe(cur)) break;
    if (i >= 1 && lstatSync(cur).isSymbolicLink()) throw usage(`refusing --out: ${parts[i]} is a symbolic link`);
    deepest = cur;
  }
  const real = join(realpathSync(deepest), ...root.slice(deepest.length).split(sep).filter(Boolean));
  const guarded = join(existsSync(join(REPO, "benchmarks", "models")) ? realpathSync(join(REPO, "benchmarks", "models")) : join(REPO, "benchmarks", "models"));
  const lexicalGuard = join(REPO, "benchmarks", "models");
  const inside = (p, g) => p === g || p.startsWith(g + sep);
  if (!allowBaseline && (inside(real, guarded) || inside(root, lexicalGuard))) {
    throw usage("refusing --out inside benchmarks/models: that tree is committed. Use another folder, or pass --allow-baseline to write a new baseline on purpose");
  }
  return real;
}
function lstatSyncSafe(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

// writeResult: exclusive create (never overwrites, never follows a link), owner-only permissions.
export function writeResult(out, result) {
  mkdirSync(out, { recursive: true });
  if (lstatSync(out).isSymbolicLink()) throw usage("refusing --out: it is a symbolic link");
  const p = resultPath(out, result.kind, result.models.map((m) => m.name), new Date(result.created), randomBytes(4).toString("hex"));
  writeFileSync(p, `${JSON.stringify(result, null, 1)}\n`, { flag: "wx", mode: 0o600 });
  return p;
}

// ---------- runners ----------

const gb = (bytes) => (bytes == null ? null : Math.round((bytes / 1e9) * 10) / 10);
const sameModel = (m, name) => m.name === name || m.model === name || m.name === `${name}:latest`;

async function residentOf(client, model) {
  const m = (await client.ps()).find((x) => sameModel(x, model));
  return m ? { size_bytes: m.size ?? null, vram_bytes: m.size_vram ?? null, context: m.context_length ?? null } : null;
}

export async function runEmbed(client, model, ds, opts, log) {
  if (!ds.embed) throw usage("the dataset has no embed.json");
  const { passages, queries } = ds.embed;
  const golds = queries.map((q) => q[0]);
  const pre = embedPrefixes(model, ds);
  const modes = [];
  await client.stop(model);
  const embedOpts = { seed: opts.seed };
  for (const mode of pre ? ["plain", "prefixed"] : ["plain"]) {
    const P = passages.map((p) => (mode === "prefixed" ? pre.p : "") + p);
    const Q = queries.map(([, q]) => (mode === "prefixed" ? pre.q : "") + q);
    const t0 = performance.now();
    await client.embed(model, ["warmup"], embedOpts);
    const load_s = (performance.now() - t0) / 1000;
    let pr;
    let qr;
    let pms = Infinity;
    let qms = Infinity;
    for (let k = 0; k < 2; k++) {
      pr = await client.embed(model, P, embedOpts);
      pms = Math.min(pms, pr.ms);
      qr = await client.embed(model, Q, embedOpts);
      qms = Math.min(qms, qr.ms);
    }
    const ranks = scoreRetrieval(pr.embeddings, qr.embeddings, golds);
    const m = retrievalMetrics(ranks);
    const row = {
      mode,
      dims: pr.embeddings[0].length,
      r1: m.r1,
      r5: m.r5,
      mrr: m.mrr,
      passages_per_s: P.length / (pms / 1000),
      queries_per_s: Q.length / (qms / 1000),
      load_s,
      memory: await residentOf(client, model),
      misses: ranks.map((rank, i) => ({ query: queries[i][1], rank })).filter((x) => x.rank > 1),
    };
    log(`${model} ${mode}: R@1 ${row.r1.toFixed(2)} R@5 ${row.r5.toFixed(2)} MRR ${row.mrr.toFixed(3)} ${row.passages_per_s.toFixed(0)} passages/s`);
    modes.push(row);
  }
  await client.stop(model);
  return { n_passages: passages.length, n_queries: queries.length, prefixes_used: Boolean(pre), modes };
}

export async function runProse(client, model, ds, opts, log) {
  const caps = (await client.show(model)).capabilities;
  const think = thinkSetting(model, caps, opts.think);
  const send = async (messages, maxTok) => {
    const body = { model, messages, keep_alive: "10m", options: { temperature: 0, seed: opts.seed, num_ctx: opts.ctx, num_predict: opts.think === "on" ? maxTok + 3500 : maxTok } };
    if (think.sent !== undefined) body.think = think.sent;
    return client.chat(body);
  };
  await client.stop(model);
  const cold = await send([{ role: "user", content: "Say OK." }], 20);
  const memory = await residentOf(client, model);
  const out = { think: { requested: opts.think, model_supports_thinking: think.capable, sent: think.sent ?? null }, cold_load_s: cold.load_s, memory };

  const summaries = [];
  for (const d of ds.docs) {
    const prompt = `Summarise the following ${d.kind} in about 150 words for a busy engineering director. Keep the concrete numbers, names, dates and decisions that matter. Do not add anything that is not in the text.\n\n---\n${d.text}\n---`;
    const r = await send([{ role: "user", content: prompt }], 600);
    const hits = factHits(r.content, d.facts);
    summaries.push({
      doc: d.file,
      kept: hits.filter((h) => h.hit).length,
      total: hits.length,
      missed: hits.filter((h) => !h.hit).map((h) => h.name),
      unsupported_numbers: unsupportedNumbers(r.content, d.text),
      words: wordCount(r.content),
      tps: r.tps,
      ttft_s: (r.ttft_ms ?? 0) / 1000,
      prompt_tokens: r.prompt_count,
      prompt_s: r.prompt_s,
      thinking_chars: r.thinking_chars,
      summary: r.content,
    });
    log(`${model} summary ${d.file}: ${hits.filter((h) => h.hit).length}/${hits.length} facts, ${r.tps.toFixed(1)} tok/s`);
  }
  if (summaries.length) {
    out.summaries = summaries;
    out.facts = { kept: summaries.reduce((a, s) => a + s.kept, 0), total: summaries.reduce((a, s) => a + s.total, 0) };
  }

  const rtimes = [];
  if (ds.routing) {
    const R = ds.routing;
    const sys = `You are a request router. Classify the user's request into exactly one of these categories: ${R.categories.join(", ")}.\nRespond with ONLY a JSON object of the form {"category": "<one category>"} and nothing else: no explanation, no markdown.`;
    const rows = [];
    for (const [text, gold] of R.items) {
      const r = await send([{ role: "system", content: sys }, { role: "user", content: text }], 60);
      rows.push({ text, gold, raw: r.content, ...parseRouting(r.content, R.categories) });
      rtimes.push((r.ttft_ms ?? 0) / 1000);
    }
    out.routing = routingSummary(rows);
    log(`${model} routing: accuracy ${out.routing.accuracy.toFixed(3)}, strict JSON ${out.routing.strict_json_valid.toFixed(2)}`);
  }

  if (ds.drafting) {
    out.drafts = [];
    for (const d of ds.drafting) {
      const r = await send([{ role: "user", content: d.prompt }], 200);
      out.drafts.push({ prompt: d.prompt, text: r.content.trim(), ...scoreDraft(r.content, d) });
    }
    log(`${model} drafts within limit: ${out.drafts.filter((d) => d.within_limit).length}/${out.drafts.length}`);
  }

  out.speed = {
    gen_tps_avg: mean(summaries.map((s) => s.tps)),
    ttft_avg_s: mean(summaries.map((s) => s.ttft_s)),
    prompt_tps_avg: mean(summaries.map((s) => (s.prompt_s ? s.prompt_tokens / s.prompt_s : 0))),
    routing_ttft_avg_s: mean(rtimes),
  };
  await client.stop(model);
  return out;
}

const CONCURRENCY_PROMPT = "Write a detailed 300-word explanation of how database indexes speed up queries, covering B-trees, covering indexes and write overhead.";

export async function runConcurrency(client, a, b, opts, log) {
  const gen = (model) => client.generate({ model, prompt: CONCURRENCY_PROMPT, keep_alive: "10m", options: { temperature: 0, seed: opts.seed, num_ctx: opts.ctx, num_predict: 400 } });
  await client.stop(a);
  await client.stop(b);
  const alone_a = await gen(a);
  const alone_b = await gen(b); // a is still resident
  const resident = (await client.ps()).map((m) => ({ name: m.name, size_bytes: m.size ?? null, vram_bytes: m.size_vram ?? null }));
  const [sa, sb] = await Promise.all([gen(a), gen(b)]);
  const rep_a = await gen(a);
  const rep_b = await gen(b);
  await client.stop(a);
  await client.stop(b);
  log(`${a}: ${alone_a.tps.toFixed(1)} tok/s alone, ${sa.tps.toFixed(1)} simultaneous; ${b}: ${alone_b.tps.toFixed(1)} alone, ${sb.tps.toFixed(1)} simultaneous`);
  return { models: [a, b], alone: { a: alone_a, b: alone_b }, simultaneous: { a: sa, b: sb }, repeat: { a: rep_a, b: rep_b }, resident, ram_bytes: totalmem() };
}

// ---------- compare ----------

// rowsOf: flatten one result into table rows (one per embedding mode, one per prose run, one per concurrency pair).
export function rowsOf(r) {
  const name = r.model.name;
  if (r.kind === "embed") {
    return (r.results.modes || []).map((m) => ({ kind: "embed", model: name, mode: m.mode, dims: m.dims, r1: m.r1, r5: m.r5, mrr: m.mrr, passages_per_s: m.passages_per_s, queries_per_s: m.queries_per_s, memory_gb: gb(m.memory?.size_bytes), date: r.created.slice(0, 10) }));
  }
  if (r.kind === "prose") {
    const x = r.results;
    const drafts = x.drafts || [];
    return [
      {
        kind: "prose",
        model: name,
        think: x.think?.sent === undefined || x.think?.sent === null ? "n/a" : String(x.think.sent),
        facts: x.facts ? `${x.facts.kept}/${x.facts.total}` : "-",
        routing_acc: x.routing?.accuracy ?? null,
        json_strict: x.routing?.strict_json_valid ?? null,
        drafts_limit: drafts.length ? `${drafts.filter((d) => d.within_limit).length}/${drafts.length}` : "-",
        drafts_musts: drafts.length ? `${drafts.filter((d) => d.musts.every(Boolean)).length}/${drafts.length}` : "-",
        tok_s: x.speed?.gen_tps_avg ?? null,
        ttft_s: x.speed?.ttft_avg_s ?? null,
        memory_gb: gb(x.memory?.size_bytes),
        date: r.created.slice(0, 10),
      },
    ];
  }
  const x = r.results;
  return [
    {
      kind: "concurrency",
      models: x.models.join(" + "),
      a_alone: x.alone.a.tps,
      b_alone: x.alone.b.tps,
      a_both: x.simultaneous.a.tps,
      b_both: x.simultaneous.b.tps,
      resident_gb: gb((x.resident || []).reduce((s, m) => s + (m.size_bytes || 0), 0)),
      date: r.created.slice(0, 10),
    },
  ];
}

const COLUMNS = {
  embed: [["model", "model"], ["mode", "mode"], ["r1", "R@1", 2], ["r5", "R@5", 2], ["mrr", "MRR", 3], ["passages_per_s", "passages/s", 0], ["queries_per_s", "queries/s", 0], ["memory_gb", "GB", 1]],
  prose: [["model", "model"], ["think", "think"], ["facts", "facts"], ["routing_acc", "routing", 3], ["json_strict", "JSON ok", 2], ["drafts_limit", "len ok"], ["drafts_musts", "musts"], ["tok_s", "tok/s", 1], ["ttft_s", "ttft s", 2], ["memory_gb", "GB", 1]],
  concurrency: [["models", "models"], ["a_alone", "A alone", 1], ["a_both", "A both", 1], ["b_alone", "B alone", 1], ["b_both", "B both", 1], ["resident_gb", "GB", 1]],
};
const SORT = { embed: (a, b) => b.mrr - a.mrr, prose: (a, b) => (parseInt(b.facts) || 0) - (parseInt(a.facts) || 0), concurrency: () => 0 };

export function formatTable(kind, rows) {
  const cols = COLUMNS[kind];
  const cell = (r, [key, , digits]) => {
    const v = r[key];
    if (v === null || v === undefined) return "-";
    return typeof v === "number" ? v.toFixed(digits ?? 0) : String(v);
  };
  const body = [...rows].sort(SORT[kind]).map((r) => cols.map((c) => cell(r, c)));
  const widths = cols.map((c, i) => Math.max(c[1].length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((s, i) => s.padEnd(widths[i])).join("  ").trimEnd();
  return [line(cols.map((c) => c[1])), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n");
}

function collectFiles(args) {
  const files = [];
  for (const a of args) {
    const p = resolve(a);
    if (!existsSync(p)) throw usage(`not found: ${a}`);
    if (statSync(p).isDirectory()) {
      for (const f of readdirSync(p).sort()) if (f.endsWith(".json") && f !== "RESULTS.json") files.push(join(p, f));
    } else files.push(p);
  }
  return files;
}

export function compare(paths, io) {
  const rows = [];
  for (const p of paths) {
    let r;
    try {
      if (statSync(p).size > 50_000_000) throw new Error("too large");
      r = JSON.parse(readFileSync(p, "utf8"));
    } catch {
      io.err(`skipping ${basename(p)}: unreadable or not JSON`);
      continue;
    }
    const problems = validateResult(r);
    if (problems.length) {
      io.err(`skipping ${basename(p)}: ${problems[0]}`);
      continue;
    }
    try {
      rows.push(...rowsOf(r));
    } catch {
      io.err(`skipping ${basename(p)}: malformed results`);
    }
  }
  return rows;
}

// ---------- CLI ----------

const SPEC = { "--out": "value", "--think": "value", "--seed": "value", "--ctx": "value", "--dataset": "value", "--json": "bool", "--dry-run": "bool", "--allow-baseline": "bool", "--help": "bool" };

export function parseArgs(args) {
  const o = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      o._.push(a);
      continue;
    }
    const kind = SPEC[a];
    if (!kind) throw usage(`unknown option ${a}`);
    if (kind === "bool") o[a.slice(2)] = true;
    else {
      if (i + 1 >= args.length) throw usage(`${a} needs a value`);
      o[a.slice(2)] = args[++i];
    }
  }
  const intOpt = (k, d) => {
    if (o[k] === undefined) return d;
    if (!/^\d{1,9}$/.test(o[k]) || Number(o[k]) < (k === "ctx" ? 256 : 0)) throw usage(`--${k} must be a whole number${k === "ctx" ? " of at least 256" : ""}`);
    return Number(o[k]);
  };
  o.seed = intOpt("seed", 42);
  o.ctx = intOpt("ctx", 8192);
  o.think = o.think ?? "off";
  if (o.think !== "on" && o.think !== "off") throw usage("--think must be on or off");
  return o;
}

export const HELP = `Usage: studio bench <task> [options]

Tasks:
  embed <model>...            retrieval quality (R@1, R@5, MRR) and speed of embedding models
  prose <model>...            summaries, routing, drafting and speed of chat models
  concurrency <modelA> <modelB>   both models resident, alone and at the same time
  list                        tasks, datasets and result files
  compare [files|dirs...]     comparison table of result files (default: the results folder); --json for machines

Options:
  --out DIR        where results are written (default: benchmarks/results, gitignored)
  --dataset DIR    dataset folder in the same format (default: benchmarks/models/datasets/default)
  --think on|off   prose: thinking for models that support it (default off; recorded in the result)
  --seed N         sampling seed (default 42)
  --ctx N          context size (default 8192)
  --allow-baseline allow --out inside benchmarks/models (only to write a new baseline)
  --dry-run        check the arguments and print the plan; contacts nothing
Ollama must be running on this machine. Models are never pulled or deleted.`;

export async function main(argv, { env = process.env, execArgv = process.execArgv, io, makeClient = createClient, now = () => new Date() } = {}) {
  const out = io?.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io?.err ?? ((s) => process.stderr.write(`${s}\n`));
  let stopAll = async () => {};
  try {
    refuseProxy(env, execArgv);
    const o = parseArgs(argv);
    const [task, ...rest] = o._;
    if (o.help || !task || task === "help") {
      out(HELP);
      return task || o.help ? 0 : 2;
    }
    const outDir = checkOutDir(o.out ?? DEFAULT_OUT, { allowBaseline: o["allow-baseline"] });
    if (task === "list") return list(outDir, out);
    if (task === "compare") {
      const files = collectFiles(rest.length ? rest : existsSync(outDir) ? [outDir] : []);
      const rows = compare(files, { err });
      if (o.json) out(JSON.stringify(rows, null, 1));
      else if (!rows.length) out("no result files found; run a task first (see: studio bench list)");
      else for (const kind of KINDS) {
        const k = rows.filter((r) => r.kind === kind);
        if (k.length) out(`${kind}\n${formatTable(kind, k)}\n`);
      }
      return 0;
    }
    if (!KINDS.includes(task)) throw usage(`unknown task ${task}; try: studio bench help`);
    if (task === "concurrency" ? rest.length !== 2 : rest.length < 1) throw usage(task === "concurrency" ? "concurrency needs exactly two models" : `${task} needs at least one model`);
    const models = rest.map(validateModelName);
    const host = resolveHost(env.OLLAMA_HOST);
    const ds = loadDataset(o.dataset ?? DEFAULT_DATASET);
    if (task === "embed" && !ds.embed) throw usage("the dataset has no embed.json");
    if (task === "prose" && !(ds.docs.length || ds.routing || ds.drafting)) throw usage("the dataset has no prose files (docs/, routing.json or drafting.json)");
    if (o["dry-run"]) {
      out(`would run ${task} on ${models.join(", ")} against ${host}`);
      out(`dataset ${ds.name} (${ds.hash}); results go to ${outDir}; seed ${o.seed}, ctx ${o.ctx}${task === "prose" ? `, think ${o.think}` : ""}`);
      return 0;
    }
    const client = makeClient({ host });
    const loaded = [];
    stopAll = () => Promise.all(loaded.map((m) => client.stop(m)));
    const version = await client.version();
    const infos = [];
    for (const m of models) {
      await client.show(m); // fails with the pull command when the model is missing, and refuses remote models
      infos.push(await client.info(m));
      loaded.push(m); // only models that passed the checks are ever unloaded
    }
    const base = { ollamaVersion: version, options: { seed: o.seed, ctx: o.ctx }, now: now() };
    const log = (s) => out(s);
    const finish = (kind, modelInfos, ds2, options, results) => {
      const r = buildResult({ ...base, kind, models: modelInfos, dataset: ds2, options, results, now: now() });
      out(`wrote ${writeResult(outDir, r)}`);
    };
    if (task === "concurrency") {
      finish("concurrency", infos, null, base.options, await runConcurrency(client, models[0], models[1], o, log));
    } else {
      for (let i = 0; i < models.length; i++) {
        if (task === "embed") finish("embed", [infos[i]], ds, base.options, await runEmbed(client, models[i], ds, o, log));
        else finish("prose", [infos[i]], ds, { ...base.options, think: o.think }, await runProse(client, models[i], ds, o, log));
      }
    }
    return 0;
  } catch (e) {
    if (!(e instanceof BenchError)) throw e;
    err(`studio bench: ${e.message}`);
    return e.code;
  } finally {
    await stopAll(); // unload what this run loaded, also after a failure
  }
}

function list(outDir, out) {
  out("tasks:\n  embed <model>...\n  prose <model>...\n  concurrency <modelA> <modelB>\n");
  const dsRoot = join(REPO, "benchmarks/models/datasets");
  out(`datasets (${dsRoot}):`);
  if (existsSync(dsRoot)) for (const d of readdirSync(dsRoot).sort()) out(`  ${d}`);
  const show = (title, dir) => {
    out(`\n${title} (${dir}):`);
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
    if (!files.length) out("  none");
    for (const f of files) out(`  ${f}`);
  };
  show("results", outDir);
  for (const b of BASELINE_DIRS) show("baseline", join(REPO, b));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}

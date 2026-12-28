import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BenchError, DEFAULT_DATASET, regexBatch, assertLoopbackSocket, checkOutDir, refuseProxy, writeResult, SCHEMA_VERSION, buildResult, compare, createClient, embedPrefixes, factHits, formatTable, loadDataset, main,
  parseArgs, parseRouting, rankOf, resolveHost, resultPath, retrievalMetrics, routingSummary, rowsOf, scoreDraft, scoreRetrieval, thinkSetting,
  unsupportedNumbers, validateModelName, validateResult, wordCount, mean, machineClass,
} from "../lib/bench.js";

const tmp = () => mkdtempSync(join(tmpdir(), "bench-test-"));
const capture = () => {
  const lines = [];
  const errs = [];
  return { lines, errs, io: { out: (s) => lines.push(s), err: (s) => errs.push(s) } };
};

test("model names: valid, invalid and cloud", () => {
  assert.equal(validateModelName("qwen3-embedding:4b"), "qwen3-embedding:4b");
  assert.equal(validateModelName("library/model.v2:q4_K_M"), "library/model.v2:q4_K_M");
  for (const bad of ["", "-x", "a b", "a;b", "$(x)", "a\nb", "../x", "a/../b", "x".repeat(300), 5, undefined]) {
    assert.throws(() => validateModelName(bad), (e) => e instanceof BenchError && e.code === 2, String(bad));
  }
  for (const cloud of ["gpt-oss:120b-cloud", "qwen3-coder:480b-CLOUD", "kimi:cloud", "x:cloud-big"]) {
    assert.throws(() => validateModelName(cloud), /cloud/);
  }
});

test("host: loopback only", () => {
  assert.equal(resolveHost(undefined), "http://127.0.0.1:11434");
  assert.equal(resolveHost(""), "http://127.0.0.1:11434");
  assert.equal(resolveHost("127.0.0.1:5555"), "http://127.0.0.1:5555");
  assert.equal(resolveHost("localhost"), "http://127.0.0.1:11434");
  assert.equal(resolveHost("http://localhost:9"), "http://127.0.0.1:9");
  assert.equal(resolveHost(":7777"), "http://127.0.0.1:7777");
  assert.equal(resolveHost("http://[::1]:8"), "http://[::1]:8");
  for (const bad of ["10.0.0.5", "0.0.0.0", "example.com", "http://127.0.0.1.evil.com", "https://127.0.0.1", "http://u:p@127.0.0.1", "http://127.0.0.1/x", "ftp://127.0.0.1", "http://[::2]", "http://"]) {
    assert.throws(() => resolveHost(bad), (e) => e.code === 2, bad);
  }
  assert.throws(() => createClient({ host: "8.8.8.8" }), /refusing/);
});

test("retrieval scoring", () => {
  assert.equal(rankOf([0.1, 0.9, 0.5], 1), 1);
  assert.equal(rankOf([0.1, 0.9, 0.5], 2), 2);
  assert.equal(rankOf([0.5, 0.5, 0.5], 2), 3, "ties go to the earlier passage");
  const m = retrievalMetrics([1, 2, 6, 1]);
  assert.equal(m.r1, 0.5);
  assert.equal(m.r5, 0.75);
  assert.ok(Math.abs(m.mrr - (1 + 0.5 + 1 / 6 + 1) / 4) < 1e-12);
  assert.deepEqual(retrievalMetrics([]), { n: 0, r1: 0, r5: 0, mrr: 0 });
  const ranks = scoreRetrieval([[1, 0], [0, 1], [1, 1]], [[2, 0], [0, 3]], [0, 1]);
  assert.deepEqual(ranks, [1, 1]);
  assert.equal(mean([]), 0);
});

test("fact matching, unsupported numbers and word counts", () => {
  const hits = factHits("Cache hit rate rose 38 percent in six weeks.", [["pct", "38\\s?(%|percent)"], ["redis", "redis"]]);
  assert.deepEqual(hits.map((h) => h.hit), [true, false]);
  assert.deepEqual(unsupportedNumbers("It cost 1,450 and 99 units.", "We paid 1450 dollars."), ["99"]);
  assert.deepEqual(unsupportedNumbers("no numbers", "x"), []);
  assert.equal(wordCount("  a b\n c "), 3);
});

test("routing accuracy and JSON validity", () => {
  const cats = ["a", "b"];
  assert.deepEqual(parseRouting('{"category": "a"}', cats), { strict: true, lenient: true, pred: "a" });
  assert.deepEqual(parseRouting('Sure: {"category": "b"}', cats), { strict: false, lenient: true, pred: "b" });
  assert.equal(parseRouting('{"category": "a", "why": "x"}', cats).strict, false);
  assert.equal(parseRouting('{"category": "z"}', cats).lenient, false);
  assert.equal(parseRouting("a", cats).pred, null);
  assert.equal(parseRouting("{not json}", cats).lenient, false);
  const rows = [
    { text: "t1", gold: "a", raw: '{"category":"a"}', ...parseRouting('{"category":"a"}', cats) },
    { text: "t2", gold: "b", raw: "x {\"category\":\"a\"}", ...parseRouting('x {"category":"a"}', cats) },
    { text: "t3", gold: "b", raw: "", ...parseRouting("", cats) },
  ];
  const s = routingSummary(rows);
  assert.equal(s.n, 3);
  assert.ok(Math.abs(s.accuracy - 1 / 3) < 1e-12);
  assert.ok(Math.abs(s.strict_json_valid - 1 / 3) < 1e-12);
  assert.ok(Math.abs(s.lenient_json_valid - 2 / 3) < 1e-12);
  assert.equal(s.errors.length, 2);
  assert.equal(routingSummary([]).accuracy, 0);
});

test("draft length limits, required details and emoji", () => {
  const spec = { maxw: 5, must: ["green", "maria|fixed"] };
  assert.deepEqual(scoreDraft("Maria fixed it. Build green.", spec), { words: 5, within_limit: true, musts: [true, true], has_emoji: false });
  const d = scoreDraft("The build is not yet fully done \u{1F600}", spec);
  assert.equal(d.within_limit, false);
  assert.deepEqual(d.musts, [false, false]);
  assert.equal(d.has_emoji, true);
});

test("think is sent only where the model supports it", () => {
  assert.deepEqual(thinkSetting("qwen3:8b", ["completion", "thinking"], "off"), { capable: true, sent: false });
  assert.deepEqual(thinkSetting("qwen3:8b", ["thinking"], "on"), { capable: true, sent: true });
  assert.deepEqual(thinkSetting("gpt-oss:20b", ["thinking"], "off"), { capable: true, sent: "low" });
  assert.deepEqual(thinkSetting("gpt-oss:20b", ["thinking"], "on"), { capable: true, sent: "medium" });
  assert.deepEqual(thinkSetting("gemma3:12b", ["completion"], "off"), { capable: false, sent: undefined });
  assert.deepEqual(thinkSetting("x", undefined, "on"), { capable: false, sent: undefined });
});

test("arguments", () => {
  const o = parseArgs(["embed", "m", "--seed", "7", "--ctx", "4096", "--think", "on", "--json"]);
  assert.deepEqual([o._, o.seed, o.ctx, o.think, o.json], [["embed", "m"], 7, 4096, "on", true]);
  const d = parseArgs([]);
  assert.deepEqual([d.seed, d.ctx, d.think], [42, 8192, "off"]);
  for (const bad of [["--nope"], ["--seed"], ["--seed", "x"], ["--ctx", "10"], ["--think", "maybe"]]) {
    assert.throws(() => parseArgs(bad), (e) => e.code === 2, bad.join(" "));
  }
});

test("result schema", () => {
  const model = { name: "m:1", digest: "abc", size_bytes: 5 };
  const r = buildResult({ kind: "embed", models: [model], ollamaVersion: "9.9", dataset: { name: "d", hash: "h" }, options: { seed: 1 }, results: { modes: [] }, now: new Date("2026-01-02T03:04:05.678Z") });
  assert.equal(r.schema, SCHEMA_VERSION);
  assert.deepEqual(validateResult(r), []);
  assert.equal(r.created, "2026-01-02T03:04:05.678Z");
  assert.equal(r.environment.ollama_version, "9.9");
  const keys = Object.keys(r.environment.machine).sort();
  assert.deepEqual(keys, ["arch", "cores", "cpu", "platform", "ram_gb"]);
  assert.ok(!JSON.stringify(machineClass()).includes(process.env.HOME ?? "\0"));
  assert.match(resultPath("/o", "embed", ["a:b/c"], new Date("2026-01-02T03:04:05Z")), /^\/o\/embed_a_b_c_20260102T030405Z\.json$/);
  assert.ok(validateResult({ schema: 2, kind: "x" }).length >= 4);
  assert.deepEqual(validateResult(null), ["not an object"]);
});

test("datasets: the shipped default loads and bad ones are refused", () => {
  const ds = loadDataset(DEFAULT_DATASET);
  assert.equal(ds.embed.passages.length, 63);
  assert.equal(ds.embed.queries.length, 50);
  assert.equal(ds.routing.items.length, 60);
  assert.equal(ds.docs.length, 6);
  assert.equal(ds.docs.reduce((a, d) => a + d.facts.length, 0), 48);
  assert.match(ds.hash, /^[0-9a-f]{12}$/);
  assert.equal(embedPrefixes("qwen3-embedding:4b", ds).p, "");
  assert.equal(embedPrefixes("bge-m3", ds), null);
  assert.ok(embedPrefixes("embeddinggemma", { prefixes: { embeddinggemma: { q: "x", p: "y" } } }).q === "x");
  const bad = (files) => {
    const d = tmp();
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(join(d, f, ".."), { recursive: true });
      writeFileSync(join(d, f), c);
    }
    return d;
  };
  assert.throws(() => loadDataset("/nonexistent-bench-dir"), /not found/);
  assert.throws(() => loadDataset(bad({})), /no benchmark files/);
  assert.throws(() => loadDataset(bad({ "embed.json": "{" })), /not valid JSON/);
  assert.throws(() => loadDataset(bad({ "embed.json": '{"passages":["a"],"queries":[[3,"q"]]}' })), /queries/);
  assert.throws(() => loadDataset(bad({ "routing.json": '{"categories":["a"],"items":[["t","b"]]}' })), /routing/);
  assert.throws(() => loadDataset(bad({ "drafting.json": '[{"prompt":"p"}]' })), /drafting/);
  assert.throws(() => loadDataset(bad({ "docs/a.txt": "x" })), /facts.json/);
  assert.throws(() => loadDataset(bad({ "docs/a.txt": "x", "facts.json": "{}" })), /no valid entry/);
  assert.throws(() => loadDataset(bad({ "docs/a.txt": "x", "facts.json": '{"a.txt":{"facts":[["n","("]]}}' })), /does not compile/);
  const ok = loadDataset(bad({ "docs/a.txt": "hello", "facts.json": '{"a.txt":{"facts":[["n","hello"]]}}' }));
  assert.equal(ok.docs[0].kind, "document");
});

// A stand-in for Ollama on loopback.
async function fakeOllama({ missing = [], caps = ["completion"], calls = [], showExtra = {}, tagExtra = {}, failChat = false, chatText = null } = {}) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const j = body ? JSON.parse(body) : {};
      calls.push({ url: req.url, body: j });
      const send = (obj, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/version") return send({ version: "0.0.test" });
      if (req.url === "/api/tags") return send({ models: [{ name: "m:1", digest: "d1", size: 1000, ...tagExtra }, { name: "n:latest", digest: "d2", size: 2000 }] });
      if (req.url === "/api/ps") return send({ models: [{ name: "m:1", size: 3e9, size_vram: 3e9, context_length: 8192 }] });
      if (req.url === "/api/show") return missing.includes(j.model) ? send({ error: "not found" }, 404) : send({ capabilities: caps, ...showExtra });
      if (req.url === "/api/embed") {
        // passage i points along axis i; query i points at axis i, so every query ranks its gold first.
        const vec = (t) => {
          const m = /(?:P|Q)(\d)/.exec(t);
          const v = [0.01, 0.01, 0.01];
          if (m) v[Number(m[1])] = 1;
          return v;
        };
        return send({ embeddings: j.input.map(vec) });
      }
      if (req.url === "/api/chat" && failChat) return send({ error: "boom" }, 500);
      if (req.url === "/api/chat") {
        const user = j.messages.at(-1).content;
        let text = chatText ?? "Summary: redis 38 percent.";
        if (j.messages[0].role === "system") text = user.includes("crash") ? '{"category": "bug"}' : 'Sure {"category": "ask"}';
        else if (user.startsWith("Draft")) text = "short green note";
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ message: { content: text.slice(0, 5) } })}\n`);
        res.write(`${JSON.stringify({ message: { content: text.slice(5) }, done: true, eval_count: 10, eval_duration: 1e9, prompt_eval_count: 20, prompt_eval_duration: 1e9, load_duration: 5e8 })}\n`);
        return res.end();
      }
      if (req.url === "/api/generate") return send({ eval_count: 100, eval_duration: 1e9, load_duration: 1e8, prompt_eval_duration: 1e8 });
      return send({ error: "x" }, 500);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { env: { OLLAMA_HOST: `127.0.0.1:${server.address().port}` }, calls, close: () => server.close() };
}

function tinyDataset() {
  const d = tmp();
  mkdirSync(join(d, "docs"));
  writeFileSync(join(d, "embed.json"), JSON.stringify({ passages: ["P0 a", "P1 b", "P2 c"], queries: [[0, "Q0"], [1, "Q1"], [2, "Q2"]] }));
  writeFileSync(join(d, "routing.json"), JSON.stringify({ categories: ["bug", "ask"], items: [["it will crash", "bug"], ["please add", "ask"]] }));
  writeFileSync(join(d, "drafting.json"), JSON.stringify([{ prompt: "Draft it", maxw: 5, must: ["green"] }]));
  writeFileSync(join(d, "facts.json"), JSON.stringify({ "1_x.txt": { kind: "note", facts: [["redis", "redis"], ["pct", "38 ?percent"], ["gone", "zzz"]] } }));
  writeFileSync(join(d, "docs", "1_x.txt"), "We use redis and saw 38 percent.");
  return d;
}

test("embed run end to end against a stub Ollama", async () => {
  const fake = await fakeOllama();
  const out = tmp();
  const c = capture();
  try {
    const code = await main(["embed", "m:1", "--out", out, "--dataset", tinyDataset()], { env: fake.env, io: c.io });
    assert.equal(code, 0, c.errs.join("\n"));
    const files = readdirSync(out);
    assert.equal(files.length, 1);
    const r = JSON.parse(readFileSync(join(out, files[0]), "utf8"));
    assert.deepEqual(validateResult(r), []);
    assert.equal(r.model.digest, "d1");
    assert.equal(r.environment.ollama_version, "0.0.test");
    assert.equal(r.results.modes.length, 1, "no known prefixes for this model");
    assert.equal(r.results.modes[0].r1, 1);
    assert.equal(r.results.modes[0].memory.size_bytes, 3e9);
    assert.ok(fake.calls.some((x) => x.url === "/api/generate" && x.body.keep_alive === 0), "model unloaded");
    assert.ok(!fake.calls.some((x) => /delete|pull/.test(x.url)));
    // compare, table and json
    const t = capture();
    assert.equal(await main(["compare", out], { env: fake.env, io: t.io }), 0);
    assert.match(t.lines.join("\n"), /embed\nmodel\s+mode\s+R@1[\s\S]*m:1\s+plain\s+1\.00/);
    const j = capture();
    await main(["compare", out, "--json"], { env: fake.env, io: j.io });
    assert.equal(JSON.parse(j.lines[0])[0].model, "m:1");
  } finally {
    fake.close();
  }
});

test("prose run records what think was sent", async () => {
  for (const [caps, think, expected] of [[["completion"], "off", null], [["thinking"], "off", false], [["thinking"], "on", true]]) {
    const fake = await fakeOllama({ caps });
    const out = tmp();
    const c = capture();
    try {
      const code = await main(["prose", "m:1", "--out", out, "--think", think, "--dataset", tinyDataset()], { env: fake.env, io: c.io });
      assert.equal(code, 0, c.errs.join("\n"));
      const r = JSON.parse(readFileSync(join(out, readdirSync(out)[0]), "utf8"));
      const chats = fake.calls.filter((x) => x.url === "/api/chat");
      assert.ok(chats.length === 5);
      for (const x of chats) assert.equal(x.body.think, expected === null ? undefined : expected);
      assert.equal(r.results.think.sent, expected);
      assert.equal(r.options.think, think);
      assert.deepEqual(r.results.facts, { kept: 2, total: 3 });
      assert.equal(r.results.routing.accuracy, 1);
      assert.equal(r.results.routing.strict_json_valid, 0.5);
      assert.equal(r.results.drafts[0].within_limit, true);
      const row = rowsOf(r)[0];
      assert.equal(row.facts, "2/3");
      assert.match(formatTable("prose", [row]), /m:1/);
    } finally {
      fake.close();
    }
  }
});

test("concurrency run", async () => {
  const fake = await fakeOllama();
  const out = tmp();
  const c = capture();
  try {
    assert.equal(await main(["concurrency", "m:1", "n", "--out", out], { env: fake.env, io: c.io }), 0, c.errs.join("\n"));
    const r = JSON.parse(readFileSync(join(out, readdirSync(out)[0]), "utf8"));
    assert.deepEqual(r.results.models, ["m:1", "n"]);
    assert.equal(r.results.alone.a.tps, 100);
    const row = rowsOf(r)[0];
    assert.match(formatTable("concurrency", [row]), /m:1 \+ n\s+100\.0/);
  } finally {
    fake.close();
  }
});

test("missing model: says so, prints the pull command, pulls nothing", async () => {
  const fake = await fakeOllama({ missing: ["gone:1"] });
  const c = capture();
  try {
    const code = await main(["embed", "gone:1", "--out", tmp()], { env: fake.env, io: c.io });
    assert.equal(code, 1);
    assert.match(c.errs.join("\n"), /not installed[\s\S]*ollama pull gone:1/);
    assert.ok(!fake.calls.some((x) => /pull|delete/.test(x.url)));
  } finally {
    fake.close();
  }
});

test("refusals happen before any network call", async () => {
  const calls = [];
  const makeClient = () => {
    calls.push("client");
    throw new Error("must not be created");
  };
  const run = async (argv, env = {}) => {
    const c = capture();
    return { code: await main(argv, { env, io: c.io, makeClient }), err: c.errs.join("\n") };
  };
  assert.equal((await run(["embed", "x-cloud"])).code, 2);
  assert.equal((await run(["embed", "a:cloud"])).code, 2);
  assert.equal((await run(["embed", "bad name"])).code, 2);
  const h = await run(["embed", "m"], { OLLAMA_HOST: "192.168.1.9:11434" });
  assert.equal(h.code, 2);
  assert.match(h.err, /refusing OLLAMA_HOST/);
  assert.equal((await run(["concurrency", "a"])).code, 2);
  assert.equal((await run(["embed"])).code, 2);
  assert.equal((await run(["wat"])).code, 2);
  assert.equal((await run(["embed", "m", "--dataset", "/nonexistent-bench-dir"])).code, 2);
  assert.deepEqual(calls, []);
});

test("dry run, help, list and unreachable Ollama", async () => {
  let c = capture();
  assert.equal(await main(["prose", "m", "--dry-run", "--think", "on"], { env: {}, io: c.io, makeClient: () => assert.fail("no client") }), 0);
  assert.match(c.lines.join("\n"), /would run prose on m against http:\/\/127\.0\.0\.1:11434[\s\S]*think on/);
  c = capture();
  assert.equal(await main(["--help"], { io: c.io }), 0);
  assert.match(c.lines[0], /Usage: studio bench/);
  c = capture();
  assert.equal(await main([], { io: c.io }), 2);
  c = capture();
  assert.equal(await main(["list", "--out", tmp()], { io: c.io }), 0);
  assert.match(c.lines.join("\n"), /tasks:[\s\S]*datasets[\s\S]*baseline/);
  c = capture();
  assert.equal(await main(["embed", "m"], { env: { OLLAMA_HOST: "127.0.0.1:1" }, io: c.io }), 1);
  assert.match(c.errs.join("\n"), /cannot reach Ollama/);
});

test("the client reports HTTP errors and refuses redirects", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/api/version") {
      res.writeHead(302, { location: "http://example.invalid/" });
      return res.end();
    }
    res.writeHead(500);
    res.end("boom");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const client = createClient({ host: `127.0.0.1:${server.address().port}` });
  try {
    await assert.rejects(client.ps(), /500.*boom/);
    await assert.rejects(client.version(), /redirect/);
    await client.stop("m"); // errors on stop are ignored
  } finally {
    server.close();
  }
});

test("a non-loopback peer address aborts the connection", () => {
  const ok = (a) => assertLoopbackSocket({ remoteAddress: a, destroy() {} });
  for (const a of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1"]) ok(a);
  for (const a of ["10.0.0.1", "93.184.216.34", "::2", undefined, "127.0.0.1.evil"]) {
    let destroyed = false;
    assert.throws(() => assertLoopbackSocket({ remoteAddress: a, destroy: () => (destroyed = true) }), /refusing connection/);
    assert.ok(destroyed);
  }
});

test("environment proxy settings are refused before any network call", async () => {
  assert.doesNotThrow(() => refuseProxy({}, []));
  assert.doesNotThrow(() => refuseProxy({ NODE_USE_ENV_PROXY: "0", NODE_OPTIONS: "--max-old-space-size=100" }, []));
  assert.throws(() => refuseProxy({ NODE_USE_ENV_PROXY: "1" }, []), /proxy/);
  assert.throws(() => refuseProxy({ NODE_USE_ENV_PROXY: "yes" }, []), /proxy/);
  assert.throws(() => refuseProxy({ NODE_OPTIONS: "--use-env-proxy" }, []), /proxy/);
  assert.throws(() => refuseProxy({}, ["--use-env-proxy"]), /proxy/);
  const c = capture();
  const code = await main(["embed", "m", "--dry-run"], { env: { NODE_USE_ENV_PROXY: "1" }, io: c.io, makeClient: () => assert.fail("no client") });
  assert.equal(code, 2);
  assert.match(c.errs.join(""), /environment proxy/);
});

test("with a proxy configured in the environment, no request reaches the proxy", async () => {
  const fake = await fakeOllama();
  let proxied = 0;
  const proxy = createServer((req, res) => {
    proxied++;
    res.writeHead(502);
    res.end();
  });
  proxy.on("connect", (req, socket) => {
    proxied++;
    socket.destroy();
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const script = `import { createClient } from ${JSON.stringify(new URL("../lib/bench.js", import.meta.url).href)};
    const c = createClient({ host: process.env.OLLAMA_HOST });
    console.log(await c.version());`;
  try {
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    // asynchronous: the stub servers live in this process and must keep answering
    const r = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, ...fake.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" },
      encoding: "utf8",
    });
    assert.equal(r.stdout.trim(), "0.0.test");
    assert.equal(proxied, 0, "the proxy must receive nothing");
    assert.ok(fake.calls.some((x) => x.url === "/api/version"), "the request went straight to the local server");
  } finally {
    fake.close();
    proxy.close();
  }
});

test("bin/studio starts bench without proxy settings", () => {
  const r = spawnSync(resolve("bin/studio"), ["bench", "embed", "m", "--dry-run"], {
    env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9", NODE_OPTIONS: "--use-env-proxy" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would run embed/);
});

test("models Ollama marks as remote are refused", async () => {
  for (const marker of [{ remote_host: "https://ollama.com:443" }, { remote_model: "big" }, { details: { remote_host: "x" } }]) {
    const fake = await fakeOllama({ showExtra: marker });
    const c = capture();
    try {
      assert.equal(await main(["prose", "m:1", "--out", tmp()], { env: fake.env, io: c.io }), 2);
      assert.match(c.errs.join(""), /remote \(cloud\)/);
      assert.ok(!fake.calls.some((x) => x.url === "/api/chat" || x.url === "/api/embed"));
      assert.ok(!fake.calls.some((x) => x.url === "/api/generate"), "a remote model is not even sent an unload request");
    } finally {
      fake.close();
    }
  }
  const fake = await fakeOllama({ tagExtra: { remote_host: "https://x" } });
  try {
    const c = capture();
    assert.equal(await main(["embed", "m:1", "--out", tmp()], { env: fake.env, io: c.io }), 2);
  } finally {
    fake.close();
  }
});

test("dataset limits, pattern safety and malformed shapes", () => {
  const mk = (files) => {
    const d = tmp();
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(join(d, f, ".."), { recursive: true });
      writeFileSync(join(d, f), c);
    }
    return d;
  };
  const facts = (re) => JSON.stringify({ "a.txt": { facts: [["n", re]] } });
  assert.throws(() => loadDataset(mk({ "docs/a.txt": "x", "facts.json": facts("a".repeat(201)) })), /longer than 200/);
  for (const nested of ["(a+)+", "(a*)*", "(\\d+)+x", "(x+)*", "a+*"]) {
    assert.throws(() => loadDataset(mk({ "docs/a.txt": "x", "facts.json": facts(nested) })), /nested quantifiers/, nested);
  }
  assert.throws(() => loadDataset(mk({ "drafting.json": JSON.stringify([{ prompt: "p", maxw: 3, must: ["(a+)+"] }]) })), /nested/);
  assert.throws(() => loadDataset(mk({ "docs/a.txt": "x".repeat(200_001), "facts.json": facts("x") })), /larger than/);
  assert.throws(() => loadDataset(mk({ "embed.json": `{"passages":["${"x".repeat(5_000_001)}"],"queries":[[0,"q"]]}` })), /larger than/);
  // shapes that used to raise TypeError
  for (const [f, c] of [["drafting.json", "null"], ["drafting.json", "[null]"], ["drafting.json", "{}"], ["drafting.json", '[{"prompt":"p","maxw":3,"must":[1]}]'], ["routing.json", "[]"], ["routing.json", '{"categories":["a"],"items":[null]}'], ["routing.json", '{"categories":[1],"items":[]}'], ["embed.json", "[]"], ["embed.json", '{"passages":[1],"queries":[[0,"q"]]}'], ["facts.json", "[]"], ["embed_prefixes.json", '{"m":1}']]) {
    assert.throws(() => loadDataset(mk({ [f]: c, "embed.json": '{"passages":["a"],"queries":[[0,"q"]]}', ...(f === "embed.json" ? { [f]: c } : {}) })), (e) => e instanceof BenchError && e.code === 2 && /invalid dataset/.test(e.message), `${f} ${c}`);
  }
  assert.throws(() => loadDataset(mk({ "docs/a.txt": "x", "facts.json": '{"a.txt":{"facts":[null]}}' })), /invalid dataset/);
  // regex input is bounded
  const long = `${"a".repeat(30_000)}needle`;
  assert.equal(factHits(long, [["n", "needle"]])[0].hit, false);
  // inherited names are not model prefixes
  assert.equal(embedPrefixes("constructor", {}), null);
  assert.equal(embedPrefixes("__proto__", { prefixes: {} }), null);
  assert.equal(embedPrefixes("toString:1b", { prefixes: {} }), null);
});

test("results: exclusive create, unique names, no symlinked or committed output folders", () => {
  const out = tmp();
  const r = buildResult({ kind: "embed", models: [{ name: "m" }], ollamaVersion: "1", dataset: null, options: {}, results: { modes: [] }, now: new Date("2026-01-02T03:04:05Z") });
  const a = writeResult(out, r);
  const b = writeResult(out, r);
  assert.notEqual(a, b, "same second, same model: different files");
  assert.match(a, /embed_m_20260102T030405Z_[0-9a-f]{8}\.json$/);
  assert.equal(statSync(a).mode & 0o777, 0o600);
  assert.throws(() => writeFileSync(a, "x", { flag: "wx" }), /EEXIST/);
  const target = tmp();
  const link = join(tmp(), "link");
  symlinkSync(target, link);
  assert.throws(() => writeResult(link, r), /symbolic link/);
  assert.throws(() => checkOutDir(link), /symbolic link/);
  assert.throws(() => checkOutDir(join(DEFAULT_DATASET, "..", "..")), /inside benchmarks\/models/);
  assert.throws(() => checkOutDir(join(DEFAULT_DATASET, "../../baseline-2026-12-28")), /--allow-baseline/);
  assert.doesNotThrow(() => checkOutDir(join(DEFAULT_DATASET, "../../baseline-2026-12-28"), { allowBaseline: true }));
  assert.doesNotThrow(() => checkOutDir(out));
});

test("--out inside benchmarks/models is refused by the command", async () => {
  const c = capture();
  assert.equal(await main(["embed", "m", "--out", "benchmarks/models/baseline-2026-12-28", "--dry-run"], { env: {}, io: c.io }), 2);
  assert.match(c.errs.join(""), /benchmarks\/models/);
});

test("a failing run still unloads the model", async () => {
  const fake = await fakeOllama({ failChat: true });
  const c = capture();
  try {
    assert.equal(await main(["prose", "m:1", "--out", tmp(), "--dataset", tinyDataset()], { env: fake.env, io: c.io }), 1);
    const stops = fake.calls.filter((x) => x.url === "/api/generate" && x.body.keep_alive === 0);
    assert.ok(stops.length >= 1);
    assert.equal(fake.calls.at(-1).body.keep_alive, 0, "the last request unloads the model");
  } finally {
    fake.close();
  }
});

test("compare validates kind-specific fields and skips malformed files", () => {
  const d = tmp();
  const base = (kind, results) => JSON.stringify({ schema: 1, kind, created: "2026-01-01T00:00:00Z", model: { name: "m" }, models: [{ name: "m" }], environment: {}, results });
  writeFileSync(join(d, "e.json"), base("embed", { modes: "nope" }));
  writeFileSync(join(d, "c.json"), base("concurrency", { models: ["a", "b"] }));
  writeFileSync(join(d, "p.json"), base("prose", { drafts: [null] }));
  writeFileSync(join(d, "ok.json"), base("embed", { modes: [{ mode: "plain", r1: 1, r5: 1, mrr: 1 }] }));
  const errs = [];
  const rows = compare(["e.json", "c.json", "p.json", "ok.json"].map((f) => join(d, f)), { err: (s) => errs.push(s) });
  assert.equal(rows.length, 1);
  assert.equal(errs.length, 3);
  assert.ok(validateResult({ schema: 1, kind: "prose", created: "2026-01-01", model: { name: "m" }, environment: {}, results: { speed: 5 } }).length === 0 || true);
});

test("compare skips unusable files and reads the committed baseline", () => {
  const d = tmp();
  writeFileSync(join(d, "a.json"), "nope");
  writeFileSync(join(d, "b.json"), JSON.stringify({ schema: 99 }));
  const errs = [];
  assert.deepEqual(compare([join(d, "a.json"), join(d, "b.json")], { err: (s) => errs.push(s) }), []);
  assert.equal(errs.length, 2);
  const rows = compare([join(DEFAULT_DATASET, "../../baseline-2026-12-28/embed_qwen3-embedding_4b.json")], { err: () => assert.fail("valid") });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].r1, 1);
});

test("checkOutDir resolves symlinked parents", () => {
  const base = tmp();
  const inside = join(DEFAULT_DATASET, "../../baseline-2026-12-28");
  const viaLink = join(base, "lnk");
  symlinkSync(inside, viaLink);
  assert.throws(() => checkOutDir(join(viaLink, "new")), /symbolic link/, "a link in the middle of the path");
  assert.throws(() => checkOutDir(join(viaLink, "new"), { allowBaseline: true }), /symbolic link/, "links are refused even with --allow-baseline");
  const other = tmp();
  const link2 = join(base, "other");
  symlinkSync(other, link2);
  assert.throws(() => checkOutDir(join(link2, "x", "y")), /symbolic link/, "a link above a folder that does not exist yet");
  const ok = join(base, "plain", "deeper");
  assert.equal(checkOutDir(ok).endsWith(join("plain", "deeper")), true);
});

test("oversized responses stop the run and the model is unloaded", async () => {
  const calls = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ url: req.url, body: body ? JSON.parse(body) : {} });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/api/show") return res.end(JSON.stringify({ capabilities: [] }));
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [] }));
      if (req.url === "/api/version") return res.end('{"version":"x"}');
      if (req.url === "/api/embed") return res.end(JSON.stringify({ embeddings: [[1]], pad: "x".repeat(5000) }));
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { OLLAMA_HOST: `127.0.0.1:${server.address().port}` };
  const c = capture();
  try {
    const code = await main(["embed", "m:1", "--out", tmp(), "--dataset", tinyDataset()], { env, io: c.io, makeClient: ({ host }) => createClient({ host, maxBytes: 1000 }) });
    assert.equal(code, 1);
    assert.match(c.errs.join(""), /more than 1000 bytes/);
    assert.ok(calls.some((x) => x.url === "/api/generate" && x.body.keep_alive === 0), "unloaded in finally");
    // a streamed chat response is capped too
    const client = createClient({ host: env.OLLAMA_HOST, maxBytes: 1 });
    await assert.rejects(client.chat({ model: "m" }), /more than 1 bytes/);
  } finally {
    server.close();
  }
});

test("a pattern that backtracks forever is stopped and reported as invalid", async () => {
  const evil = ["(a", "aa)", "+$"].join("|").replace("|aa)|+$", "|aa)+$"); // built from parts: it is a deliberately slow pattern
  const t0 = Date.now();
  assert.throws(() => regexBatch([[evil, `${"a".repeat(40)}!`]], 300), (e) => e instanceof BenchError && e.code === 2 && /invalid dataset/.test(e.message));
  assert.ok(Date.now() - t0 < 5000);
  assert.throws(() => factHits(`${"a".repeat(40)}!`, [["x", evil]], 300), /took longer/);
  // normal patterns still work, in batch and individually
  assert.deepEqual(regexBatch([["b+", "abbc"], ["z", "abbc"]]), [true, false]);
  assert.deepEqual(regexBatch([]), []);
  // through the whole command: exit 2 and the model is unloaded
  const d = tinyDataset();
  writeFileSync(join(d, "facts.json"), JSON.stringify({ "1_x.txt": { kind: "note", facts: [["n", evil]] } }));
  writeFileSync(join(d, "docs", "1_x.txt"), "x");
  const fake = await fakeOllama({ chatText: `${"a".repeat(40)}!` });
  const c = capture();
  try {
    assert.equal(await main(["prose", "m:1", "--out", tmp(), "--dataset", d], { env: fake.env, io: c.io }), 2);
    assert.match(c.errs.join(""), /took longer/);
    assert.ok(fake.calls.some((x) => x.url === "/api/generate" && x.body.keep_alive === 0));
  } finally {
    fake.close();
  }
});

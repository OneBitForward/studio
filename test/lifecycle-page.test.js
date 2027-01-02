import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lifecyclePage, productsPage, readApprovals, readProducts, waitingFor, stageIndex } from "../dashboard/lifecycle-page.js";
import { layoutLifecycle, renderLifecycleSvg, renderLifecycleStack, lifecycleDescription, lcBadge, gateLabel } from "../dashboard/lifecycle-map.js";
import { stageFromHash, initialStage, plan, keyStage } from "../dashboard/lifecycle-client.js";
import { createServer } from "../dashboard/server.js";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const HOSTILE = '<script>alert("x")</script>&\'';
const clone = (v) => structuredClone(v);
const IDS = MODEL.stages.map((s) => s.id);
const stagesOf = (states) => ["Brief", "Spec and prototype", "Architecture", "Build", "Launch", "Maintain"].map((stage, i) => ({ stage, state: states[i] ?? "not started" }));
const PRODUCT = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Spec and prototype", stages: stagesOf(["done", "waiting for Director"]), leftover: false };
const ok = (products, extra = {}) => ({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products, ...extra }), timedOut: false });

test("page: hero, legend, diagram, stage sections, products, loops, channels and planned work", () => {
  const html = lifecyclePage(MODEL, { cli: "studio" });
  assert.match(html, /<title>Product lifecycle - Studio Console<\/title>/);
  assert.match(html, /<a class="ob-nav__link" href="\/lifecycle" aria-current="page">[^]*?Product lifecycle<\/a>/);
  assert.match(html, /<link rel="stylesheet" href="\/architecture.css">\n<link rel="stylesheet" href="\/lifecycle.css">/, "reuses the Architecture styles");
  assert.match(html, /<h1>How a product goes from idea to live<\/h1>/);
  assert.match(html, /3 live &middot; 4 partly built &middot; 0 planned/);
  assert.match(html, /<div class="arch lc" data-lc data-lc-stages="brief validation spec architecture build launch maintain">/);
  assert.ok(!/data-arch[ >]/.test(html), "the Architecture script does not start here");
  assert.match(html, /<svg class="map-svg lc-svg" [^>]*role="group" aria-labelledby="lc-map-h" aria-describedby="lc-map-desc">/);
  for (const s of MODEL.stages) {
    assert.ok(html.includes(`<section class="lc-pane" id="stage-${s.id}" aria-labelledby="stage-${s.id}-h" data-pane-stage="${s.id}">`), s.id);
    assert.ok(html.includes(`href="#stage-${s.id}" data-stage="${s.id}"`), `${s.id} is selectable in the diagram`);
  }
  // Status in form and words: a pill with an icon, and the node class.
  assert.match(html, /<a class="node lc-node s-live" href="#stage-brief" data-stage="brief" aria-label="Stage 1, Brief: Live">/);
  assert.match(html, /<span class="ob-badge ob-badge--warning arch-status" data-status="partly"><svg[^]*?<\/svg>Partly built<\/span>/);
  // The two loops, drawn and described.
  assert.equal((html.match(/class="edge lc-loop"/g) ?? []).length, 2, "review loop over Build and Maintain");
  assert.match(html, /<a class="lc-link lc-lane" href="#loop-question"/);
  assert.match(html, /id="loop-review"[^]*id="loop-question"/);
  // Approvals: where the answer counts, Telegram never for Launch.
  const launch = /<section class="lc-pane" id="stage-launch"[^]*?<\/section>/.exec(html)[0];
  assert.match(launch, /Does a Telegram answer count\?<\/dt><dd><span class="ob-badge ob-badge--danger">[^]*?No, never<\/span>/);
  assert.match(launch, /High-stakes question \(dashboard tier\)/);
  const spec = /<section class="lc-pane" id="stage-spec"[^]*?<\/section>/.exec(html)[0];
  assert.match(spec, /Does a Telegram answer count\?<\/dt><dd><span class="ob-badge ob-badge--success">[^]*?Yes<\/span>/);
  assert.match(spec, /<code>products\/&lt;name&gt;\/prototype\/<\/code>/);
  assert.match(html, /Why Telegram is not a chat with the Product Lead/);
  const plannedModel = clone(MODEL);
  plannedModel.planned.push({ id: "product-frob", title: "Frob", stages: ["brief"], text: "A planned command.", commands: ["studio product frob NAME"] });
  const plannedHtml = lifecyclePage(plannedModel, { cli: "studio" });
  assert.match(plannedHtml, /id="planned-product-frob"[^]*Command, once it exists \(not available yet, so there is nothing to copy\): <span class="lc-future">studio product frob NAME<\/span>/);
  assert.ok(!/data-ob-copy-target="[^"]+"[^]{0,400}studio product frob/.test(plannedHtml), "a planned command has no Copy button");
  // The products are on the Products page; this page only links to it.
  assert.match(html, /<a class="ob-link ob-link--plain" href="\/products">Your products and what each one waits for are on the Products page\.<\/a>/);
  assert.ok(!/lc-products|lc-track|href="\/products\/new"/.test(html), "no product cards, no New product button here");
  // Products page: current stage highlighted, waiting for you; the stage links go to the lifecycle page.
  const prod = productsPage(MODEL, readProducts(ok([PRODUCT])), { cli: "studio" });
  assert.match(prod, /<title>Products - Studio Console<\/title>/);
  assert.match(prod, /<a class="ob-nav__link" href="\/products" aria-current="page">[^]*?Products<\/a>/);
  assert.equal((prod.match(/class="ob-nav__link" href="[^"]*" aria-current="page"/g) ?? []).length, 1, "aria-current on Products only");
  assert.match(prod, /<h1 class="studio-title">Products<\/h1>/);
  assert.match(prod, /<a class="ob-button ob-button--primary" href="\/products\/new">[^]*?New product<\/a>/);
  assert.match(prod, /<li class="lc-track__step is-current" aria-current="step"><a href="\/lifecycle#stage-spec">/);
  assert.match(prod, /<li class="lc-track__step is-done"><a href="\/lifecycle#stage-brief"/);
  assert.match(prod, /<p class="lc-waiting is-you">Next: answer the Spec and prototype approval question on the Questions page\.<\/p>\n<div class="lc-next"><a class="ob-button ob-button--primary" href="\/questions">Open Questions<\/a><\/div>/);
  assert.match(prod, /In its kickoff working copy, on the branch product\/pantry-kickoff/);
});

test("page: commands are code with a Copy button, written the way this machine runs studio", () => {
  const linked = productsPage(MODEL, readProducts(ok([PRODUCT])), { cli: "studio" });
  const lifecycle = lifecyclePage(MODEL, { cli: "studio" });
  assert.match(lifecycle, /data-ob-copy-target="(cmd-\d+-code)"[^]*?<code class="ob-command__code" id="\1" data-ob-copy-source>studio product new NAME<\/code>/);
  const unlinked = productsPage(MODEL, readProducts(ok([PRODUCT])), { cli: "~/studio/bin/studio" });
  const unlinkedLifecycle = lifecyclePage(MODEL, { cli: "~/studio/bin/studio" });
  assert.match(unlinked, /data-ob-copy-source>~\/studio\/bin\/studio product status pantry<\/code>/);
  assert.match(unlinkedLifecycle, /data-ob-copy-source>~\/studio\/bin\/studio answer set Q-N approve --source cli<\/code>/);
  assert.match(productsPage(MODEL, null), /data-ob-copy-source>studio product list<\/code>/, "defaults to studio");
  // Director rule: every command shown as code has a Copy button (with products, empty and failing lists too).
  for (const html of [linked, lifecycle, productsPage(MODEL, readProducts(ok([])), { cli: "studio" }), productsPage(MODEL, null, { cli: "studio" })]) {
    for (const m of html.matchAll(/<code([^>]*)>([^<]*)<\/code>/g)) {
      if (/^studio /.test(m[2])) assert.match(m[1], /^ class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source$/, m[2]);
    }
  }
});

test("page: no inline script, style or event handler (the CSP forbids them)", () => {
  const html = lifecyclePage(MODEL);
  assert.ok(!/ style=| on[a-z]+=["']/i.test(html));
  assert.deepEqual(html.match(/<script\b[^>]*>/gi), ['<script src="/vendor/design-system/theme-init.js">', '<script src="/vendor/design-system/copy.js" defer>', '<script src="/vendor/design-system/theme-switch.js" defer>', '<script src="/app.js" defer>']);
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
});

test("page: hostile model text is escaped everywhere", () => {
  const m = clone(MODEL);
  m.title = HOSTILE;
  m.intro = HOSTILE;
  m.stages[0].title = HOSTILE;
  m.stages[0].short = HOSTILE;
  m.stages[0].summary = HOSTILE;
  m.stages[0].whatYouDo = [HOSTILE];
  m.stages[0].outputs = [{ name: HOSTILE, path: HOSTILE, on: "repo" }];
  m.stages[0].evidence = [{ type: "file", value: HOSTILE }];
  m.stages[0].wouldBe = [HOSTILE];
  m.stages[1].gate.where = [HOSTILE];
  m.stages[1].gate.text = HOSTILE;
  m.roles.CI = HOSTILE;
  m.loops[0].steps[0].text = HOSTILE;
  m.channels.whyNotChat = HOSTILE;
  m.channels.list[0].name = HOSTILE;
  m.planned.push({ id: "hostile-t", title: HOSTILE, stages: ["spec"], text: "x" });
  m.planned.push({ id: "hostile-x", title: "X", stages: ["brief"], text: "x", commands: [HOSTILE] });
  m.stages[2].commands = [HOSTILE];
  const html = lifecyclePage(m);
  assert.ok(!html.includes("<script>alert"));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;"));
});

test("products: hostile names, stages and fields from the product list never reach the page raw", () => {
  const hostile = [
    { ...PRODUCT, name: HOSTILE },
    { ...PRODUCT, name: "ok-name", current: HOSTILE },
    { ...PRODUCT, name: "ok-two", location: HOSTILE },
    { ...PRODUCT, name: "ok-three", status: "pwned" },
    null,
    "text",
    { ...PRODUCT, name: "kept", branch: HOSTILE, stages: [{ stage: HOSTILE, state: "done" }, { stage: "Brief", state: HOSTILE }, ...stagesOf(["done", "in progress"])] },
  ];
  const r = readProducts(ok(hostile, { repo: HOSTILE }));
  assert.equal(r.state, "ok");
  assert.deepEqual(r.products.map((p) => p.name), ["kept"]);
  assert.equal(r.skipped, 6);
  assert.deepEqual(r.products[0].stages.map((s) => s.stage), ["Brief", "Spec and prototype", "Architecture", "Build", "Launch", "Maintain"], "unknown stages and states are dropped");
  const html = productsPage(MODEL, r);
  assert.ok(!html.includes("<script>alert"));
  assert.match(html, /6 entries in the product list could not be read and are not shown\./);
  assert.match(html, /In its kickoff working copy, on the branch &lt;script&gt;/);
  assert.match(productsPage(MODEL, readProducts(ok([null, PRODUCT]))), /One entry in the product list could not be read and is not shown\./);
});

test("products: what each product is waiting for, and where it is", () => {
  const p = (o) => ({ ...PRODUCT, ...o });
  assert.deepEqual(waitingFor(p({})), { you: true, text: "Answer the Spec and prototype approval question on the Questions page." });
  assert.match(waitingFor(p({ stages: stagesOf(["done", "changes requested"]) })).text, /making the changes you asked for in Spec and prototype/);
  assert.match(waitingFor(p({ stages: stagesOf(["done", "in progress"]) })).text, /The Product Lead is working on Spec and prototype/);
  assert.match(waitingFor(p({ stages: stagesOf(["done", "not started"]) })).text, /Spec and prototype is next/);
  assert.match(waitingFor(p({ current: "launched" })).text, /Launched\. It is in Maintain now/);
  assert.deepEqual(waitingFor(p({ current: "Maintain", stages: stagesOf(["done", "approved", "approved", "done", "approved", "in progress"]) })), { you: false, text: "Launched. Maintenance work is in progress." });
  assert.match(waitingFor(p({ current: "Maintain", stages: stagesOf(["done", "approved", "approved", "done", "approved"]) })).text, /Launched\. It is in Maintain now/);
  assert.match(waitingFor(p({ current: "Maintain", stages: stagesOf(["done", "approved", "approved", "done", "approved", "changes requested"]) })).text, /making the changes you asked for in Maintain/);
  assert.deepEqual(waitingFor(p({ current: "Maintain", stages: stagesOf(["done", "approved", "approved", "done", "approved", "waiting for Director"]) })), { you: true, text: "Answer the open question about Maintain on the Questions page." });
  for (const t of ["Build"]) {
    const w = waitingFor(p({ current: t, stages: stagesOf(["done", "approved", "approved", "waiting for Director"]) }));
    assert.deepEqual(w, { you: true, text: "Answer the open question about Build on the Questions page." }, "Build has no stage approval");
  }
  assert.match(waitingFor(p({ current: "Architecture", stages: stagesOf(["done", "approved", "waiting for Director"]) })).text, /Answer the Architecture approval question/);
  assert.match(waitingFor(p({ current: "Launch", stages: stagesOf(["done", "approved", "approved", "done", "waiting for Director"]) })).text, /Answer the Launch approval question/);
  assert.deepEqual(waitingFor(p({ current: "Brief", stages: stagesOf(["waiting for Director"]) })), { you: true, text: "Answer the Product Lead's questions about the brief on the Questions page." });
  assert.ok(!/approval/.test(waitingFor(p({ current: "Brief", stages: stagesOf(["waiting for Director"]) })).text), "Brief has no approval gate");
  const unv = readProducts(ok([p({ location: "main", branch: "try-out", unverified: 1 }), p({ name: "odd", unverified: "9" }), p({ name: "many", unverified: 99 })])).products;
  assert.deepEqual(unv.map((x) => x.unverified), [1, 0, 7], "a count, bounded; anything else is 0");
  assert.match(waitingFor(unv[0]).text, /^Approval not verified: see its stage table below\. It is shown at Spec and prototype, its last verified stage\.$/);
  const brief = readProducts(ok([p({ current: "Brief", stages: stagesOf(["done", "not started"]), unverified: 1 })])).products[0];
  assert.match(waitingFor(brief).text, /^Approval not verified: see its stage table below\. It is shown at Brief/);
  assert.match(productsPage(MODEL, { state: "ok", repo: "acme/platform", products: [brief], skipped: 0 }), /Approval not verified<\/span>/);
  const unvPage = productsPage(MODEL, { state: "ok", repo: "acme/platform", products: [unv[0]], skipped: 0 });
  assert.match(unvPage, /Approval not verified<\/span>/);
  assert.match(unvPage, /In the main checkout, on the branch try-out/);
  assert.ok(!/Needs you|merged/i.test(unvPage.slice(unvPage.indexOf('class="lc-products"'), unvPage.indexOf("</section>", unvPage.indexOf('class="lc-products"')))), "never claims merged, never asks for an approval it cannot verify");
  assert.match(waitingFor(p({ status: "missing", current: null })).text, /STATUS.md is missing/);
  assert.match(waitingFor(p({ status: "malformed", current: null })).text, /STATUS.md has a problem/);
  assert.equal(stageIndex(p({ current: "launched" })), 6);
  assert.equal(stageIndex(p({ current: "Maintain" })), 6);
  assert.equal(stageIndex(p({ current: null })), -1);
  assert.equal(stageIndex(p({ current: "Build" })), 4);
  const launched = productsPage(MODEL, readProducts(ok([p({ name: "done-one", location: "kickoff", branch: "product/done-one-kickoff", current: "launched", stages: stagesOf(["done", "approved", "approved", "done", "approved"]), leftover: true })])));
  assert.match(launched, /<li class="lc-track__step is-current" aria-current="step"><a href="\/lifecycle#stage-maintain"/);
  assert.match(launched, /In its kickoff working copy, on the branch product\/done-one-kickoff\. The main checkout also has a copy \(merged earlier\); this one is read until the kickoff working copy is removed/);
  assert.match(launched, /<span class="ob-badge">Maintain<\/span>/);
  const maintain = productsPage(MODEL, readProducts(ok([p({ name: "live-one", location: "main", branch: null, current: "Maintain", stages: stagesOf(["done", "approved", "approved", "done", "approved", "in progress"]) })])));
  assert.match(maintain, /<li class="lc-track__step is-current" aria-current="step"><a href="\/lifecycle#stage-maintain"/);
  assert.match(maintain, /<span class="ob-badge">Maintain<\/span>/);
  assert.match(maintain, /Maintenance work is in progress/);
  const unknown = productsPage(MODEL, readProducts(ok([p({ status: "malformed", current: null, stages: [] })])));
  assert.match(unknown, /Stage unknown/);
  assert.ok(!unknown.includes('aria-current="step"'));
});

test("products: an empty list shows how to start one; a failure is a short notice and the page still renders", () => {
  const empty = productsPage(MODEL, readProducts(ok([])), { cli: "studio" });
  assert.match(empty, /<h2 class="ob-empty-state__title">No products yet<\/h2>/);
  assert.match(empty, /data-ob-copy-source>studio product new NAME<\/code>/);
  const cases = [
    [{ code: 1, stdout: JSON.stringify({ ok: false, message: "no managed repositories. Add one" }) }, /no managed repositories\. Add one/],
    [{ code: -1, stdout: "", timedOut: true }, /did not answer in time/],
    [{ code: 9, stdout: "Unknown command" }, /did not return a product list/],
    [{ code: 0, stdout: "[]" }, /did not return a product list/],
    [{ code: 0, stdout: JSON.stringify({ ok: true, products: "x" }) }, /did not return a product list/],
    [{ code: 1, stdout: JSON.stringify({ ok: false }) }, /could not be read/],
    [{ code: 1, stdout: JSON.stringify({ ok: false, message: HOSTILE }) }, /&lt;script&gt;/],
    [null, /did not answer in time/],
  ];
  // Several product repositories: a clear notice with the command to copy, not an error or an empty list.
  const several = readProducts({ code: 1, stdout: JSON.stringify({ ok: false, code: "several-repos", message: "several product monorepo checkouts: a/b, c/d. Pick one with --repo owner/name" }) });
  assert.deepEqual(several, { state: "several-repos" });
  const sp = productsPage(MODEL, several, { cli: "studio" });
  assert.match(sp, /More than one product repository is managed/);
  assert.match(sp, /This page lists products of one repository at a time/);
  assert.match(sp, /More than one[^]*ob-copy__button[^]*>studio product list --repo OWNER\/NAME</);
  assert.ok(!/could not be read|No products yet/.test(sp));
  for (const [result, expected] of cases) {
    const r = readProducts(result);
    assert.equal(r.state, "error");
    const html = productsPage(MODEL, r);
    assert.match(html, /Your products could not be read/);
    assert.match(html, expected);
    assert.ok(!html.includes("<script>alert"));
    assert.match(html, /<h1 class="studio-title">Products<\/h1>/, "the rest of the page is there");
  }
});

test("diagram: layout, description, narrow stack and labels", () => {
  const l = layoutLifecycle(MODEL);
  assert.equal(l.nodes.length, 7);
  for (let i = 1; i < l.nodes.length; i++) assert.ok(l.nodes[i].x > l.nodes[i - 1].x + l.nodes[i - 1].w, "no overlap");
  assert.ok(l.nodes.at(-1).x + l.nodes.at(-1).w <= l.width - 24);
  assert.deepEqual(l.loops.map((x) => x.stage), ["build", "maintain"]);
  assert.deepEqual(l.gates.map((g) => [g.stage, g.telegram]), [["validation", true], ["spec", true], ["architecture", true], ["launch", false]]);
  assert.equal(l.arrows.length, 6);
  const d = lifecycleDescription(MODEL);
  assert.match(d, /^The stages run from left to right: 1, Brief \(Live\); 2, Validation \(Partly built\); 3, Spec and prototype \(Live\)/);
  assert.match(d, /Launch ends with your approval \(console or terminal\)/);
  assert.match(d, /A review loop runs inside Build and Maintain/);
  const stack = renderLifecycleStack(MODEL);
  assert.match(stack, /<ol class="lc-stack" aria-label="The stages, in order">/);
  assert.match(stack, /You approve: Console or terminal/);
  assert.equal(gateLabel({ kind: "product-lead" }), "");
  assert.match(lcBadge("weird"), /data-status="planned"/);
  // A model without loops or approvals still draws.
  const bare = clone(MODEL);
  bare.loops = [];
  for (const s of bare.stages) s.gate = { kind: "none", text: "x" };
  const svg = renderLifecycleSvg(bare);
  assert.ok(!svg.includes("lc-loop\""));
  assert.doesNotMatch(lifecycleDescription(bare), /review loop|approval/);
  assert.equal(layoutLifecycle({ stages: [] }).nodes.length, 0);
});

test("client: selection from the address, hiding only when the browser can find hidden text, arrow keys", () => {
  assert.equal(stageFromHash(IDS, "#stage-build"), "build");
  for (const h of ["#stage-nope", "#products", "", null, "#stage-build/x", "#c-brief"]) assert.equal(stageFromHash(IDS, h), null, String(h));
  assert.equal(initialStage(IDS, "#stage-launch"), "launch");
  assert.equal(initialStage(IDS, "#products"), "brief");
  assert.equal(initialStage([], ""), null);
  assert.deepEqual(plan(["a", "b"], "b", true), [{ id: "a", selected: false, hidden: true }, { id: "b", selected: true, hidden: false }]);
  assert.deepEqual(plan(["a", "b"], "b", false), [{ id: "a", selected: false, hidden: false }, { id: "b", selected: true, hidden: false }]);
  assert.equal(keyStage(IDS, "brief", "ArrowRight"), "validation");
  assert.equal(keyStage(IDS, "brief", "ArrowDown"), "validation");
  assert.equal(keyStage(IDS, "brief", "ArrowLeft"), "brief");
  assert.equal(keyStage(IDS, "maintain", "ArrowRight"), "maintain");
  assert.equal(keyStage(IDS, "launch", "ArrowUp"), "build");
  assert.equal(keyStage(IDS, "launch", "Home"), "brief");
  assert.equal(keyStage(IDS, "brief", "End"), "maintain");
  assert.equal(keyStage(IDS, "brief", "Enter"), null);
  assert.equal(keyStage(IDS, "ghost", "ArrowRight"), null);
});

// ---------- the route, through the real server ----------

let server, port, cookie, dir;
function request(path, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}
const setProducts = (v) => writeFileSync(join(dir, "products.json"), typeof v === "string" ? v : JSON.stringify(v));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-lc-route-"));
  writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify(a) + "\\n");
if (a[0] === "product" && a[1] === "list" && a[2] === "--json") { if (fs.existsSync(${JSON.stringify(join(dir, "slow"))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); const t = fs.readFileSync(${JSON.stringify(join(dir, "products.json"))}, "utf8"); process.stdout.write(t); process.exit(t.includes('"ok":false') ? 1 : 0); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  setProducts({ ok: true, repo: "acme/platform", products: [PRODUCT] });
  server = createServer({ studioBin: stub, studioCommand: () => "studio", lifecycleFile: join(dir, "model.json"), harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
});
after(() => server.close());

test("route: needs a session, like every other page", async () => {
  const r = await request("/lifecycle", { headers: { Cookie: undefined } });
  assert.equal(r.status, 401);
  assert.ok(!r.body.includes("idea to live"));
  assert.equal((await request("/products", { headers: { Cookie: undefined } })).status, 401);
});

test("route: the Products page renders the products with the security headers; the menu has Work and Reference groups", async () => {
  const r = await request("/products");
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  assert.match(r.body, /<code>pantry<\/code>/);
  assert.match(readFileSync(join(dir, "calls.log"), "utf8"), /\["product","list","--json"\]/);
  const links = [...r.body.matchAll(/<a class="ob-nav__link" href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links, ["/", "/products", "/questions", "/health", "/health/machine", "/lessons", "/costs", "/lifecycle", "/architecture", "/design-system", "/settings"]);
  assert.match(r.body, /href="\/products" aria-current="page"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-products"\/>/, "Products has its own box icon, not the Copy icon");
  assert.match(r.body, /<p class="ob-nav__heading">Work<\/p>[^]*<div class="studio-nav__ref"><p class="ob-nav__heading">Reference<\/p>/);
  // The Product lifecycle page reads no products and starts no process.
  const before = readFileSync(join(dir, "calls.log"), "utf8").length;
  const lc = await request("/lifecycle");
  assert.equal(lc.status, 200);
  assert.ok(!/<code>pantry<\/code>/.test(lc.body));
  assert.equal(readFileSync(join(dir, "calls.log"), "utf8").length, before);
});

test("route: an old Product lifecycle address with a one-shot toast goes on to Products", async () => {
  const r = await request("/lifecycle?done=product-lead-started");
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/products?done=product-lead-started");
  assert.equal((await request("/lifecycle?done=product-lead-started", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
});

test("route: a hostile product list and a failing one still render the page", async () => {
  try {
    setProducts({ ok: true, repo: "acme/platform", products: [{ ...PRODUCT, name: HOSTILE }, { ...PRODUCT, name: "fine", current: HOSTILE }] });
    let r = await request("/products");
    assert.equal(r.status, 200);
    assert.ok(!r.body.includes("<script>alert"));
    assert.match(r.body, /2 entries in the product list could not be read/);
    setProducts({ ok: false, message: "no product monorepo checkout found" });
    r = await request("/products");
    assert.equal(r.status, 200);
    assert.match(r.body, /Your products could not be read[^]*no product monorepo checkout found/);
    setProducts("not json <script>");
    r = await request("/products");
    assert.equal(r.status, 200);
    assert.match(r.body, /did not return a product list/);
    assert.ok(!r.body.includes("not json <script>"));
  } finally {
    setProducts({ ok: true, repo: "acme/platform", products: [PRODUCT] });
  }
});

test("route: concurrent page loads share one product list run (single flight, no cache)", async () => {
  writeFileSync(join(dir, "slow"), "1");
  const count = () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter((l) => l.includes('"product","list"')).length;
  try {
    const before = count();
    const pages = await Promise.all([request("/products"), request("/products"), request("/products")]);
    for (const r of pages) assert.match(r.body, /<code>pantry<\/code>/);
    assert.equal(count() - before, 1, "one run for three concurrent loads");
    await request("/products");
    assert.equal(count() - before, 2, "the next load runs it again");
  } finally {
    rmSync(join(dir, "slow"), { force: true });
  }
});

test("hidden=until-found stays findable: the Console's CSS exempts it from the reset's display: none", () => {
  const css = readFileSync(new URL("../dashboard/console.css", import.meta.url), "utf8");
  const reset = readFileSync(new URL("../dashboard/vendor/design-system/design-system.css", import.meta.url), "utf8");
  assert.match(reset, /@layer reset \{[^]*\[hidden\] \{ display: none !important; \}/, "the rule this exception answers");
  // Same layer, same specificity, later in the cascade: the exception wins only inside the reset layer.
  assert.match(css, /@layer reset \{\n {2}\[hidden="until-found"\] \{ display: revert !important; \}\n\}/);
  assert.match(readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8"), /setAttribute\("hidden", "until-found"\)/);
});

test("route: only GET, only same-origin page loads", async () => {
  const post = await request("/lifecycle", { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, "GET");
  assert.equal((await request("/products", { method: "POST" })).status, 405);
  assert.equal((await request("/products", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await request("/lifecycle", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await request("/lifecycle", { headers: { "Sec-Fetch-Site": "same-site" } })).status, 403);
  assert.equal((await request("/lifecycle", { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 200);
  assert.equal((await request("/lifecycle", { headers: { Host: "evil.example" } })).status, 421);
});

test("route: an unreadable or invalid model is a 502 with a hint, not a crash", async () => {
  try {
    for (const broken of ["{ not json", JSON.stringify({ ...MODEL, stages: "nope" }), JSON.stringify({ ...MODEL, title: "" }), "[]", "null", JSON.stringify({ ...MODEL, stages: MODEL.stages.slice(1) })]) {
      writeFileSync(join(dir, "model.json"), broken);
      for (const [path, title] of [["/lifecycle", "Product lifecycle"], ["/products", "Products"]]) {
        const r = await request(path);
        assert.equal(r.status, 502, broken.slice(0, 30));
        assert.match(r.body, new RegExp(`${title} unavailable`));
        assert.match(r.body, /npm run lifecycle:check/);
        assert.match(r.body, new RegExp(`<a class="ob-nav__link" href="${path}" aria-current="page">`));
      }
    }
  } finally {
    writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  }
  assert.equal((await request("/lifecycle")).status, 200);
});

test("route: the page's own assets are served without a session", async () => {
  for (const [p, type] of [["/lifecycle.css", /text\/css/], ["/lifecycle-client.js", /text\/javascript/], ["/architecture.css", /text\/css/]]) {
    const r = await request(p, { headers: { Cookie: undefined } });
    assert.equal(r.status, 200, p);
    assert.match(r.headers["content-type"], type);
  }
  const css = readFileSync(new URL("../dashboard/lifecycle.css", import.meta.url), "utf8");
  assert.match(css, /^@layer product \{/m);
  assert.doesNotMatch(css, /#[0-9a-f]{3,6}\b|rgb\(/i, "design system tokens only");
});

test("approvals on a card: a stopped Validation shows its date and no-go; one without a date is not shown", () => {
  const a = readApprovals({ validation: { state: "stopped", ref: "Q-4", stoppedAt: "2026-12-30T10:00:00.000Z" }, spec: { state: "not-approved" } });
  assert.deepEqual(a.validation, { state: "stopped", ref: "Q-4", date: "2026-12-30" });
  assert.equal(readApprovals({ validation: { state: "stopped", ref: "Q-4" } }), null);
  assert.equal(readApprovals({ validation: { state: "halted", ref: "Q-4", stoppedAt: "2026-12-30T10:00:00.000Z" } }), null);
});

test("page: the Build stage is titled Build (Software Factory) and lists the factory's steps in order", () => {
  const html = lifecyclePage(MODEL, { cli: "studio" });
  assert.match(html, /<h3 id="stage-build-h"><span class="lc-step-num" aria-hidden="true">5<\/span><span class="ob-visually-hidden">Stage 5: <\/span>Build \(Software Factory\)<\/h3>/);
  const block = /<section class="lc-factory" aria-labelledby="stage-build-factory-h">[^]*?<\/section>/.exec(html)?.[0];
  assert.ok(block, "the factory block is there");
  assert.match(block, /<h4 id="stage-build-factory-h">How the Software Factory works<\/h4>/);
  const steps = [...block.matchAll(/<li>([^<:]+):/g)].map((m) => m[1]);
  assert.deepEqual(steps, ["Plan a slice", "Implement", "Security and Architecture Reviewers", "Open the pull request", "Checks", "Code Reviewer and a security review", "Merge"]);
  assert.match(block, /<span class="step-parts">Senior Engineer, Engineer, Product Lead<\/span>/);
  // The steps with no working mechanism yet carry a Planned badge; the others none.
  const items = [...block.matchAll(/<li>([^]*?)<\/li>/g)].map((x) => x[1]);
  assert.deepEqual(items.map((x) => /data-status="planned"/.test(x)), [false, false, false, false, false, false, false]);
  assert.equal((html.match(/class="lc-factory"/g) ?? []).length, 1, "only Build has one");
  assert.match(html, /Next: Build \(Software Factory\)/, "the pager uses the same title");
  // A hostile factory name is escaped.
  const m = clone(MODEL);
  m.stages.find((s) => s.id === "build").factory.name = '<img src=x onerror=alert(1)>';
  assert.ok(!lifecyclePage(m, { cli: "studio" }).includes("<img src=x"));
});

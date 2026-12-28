import { test, before, after } from "node:test";
import { asInReview } from "./architecture-in-review.js";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { architecturePage, clientData } from "../dashboard/architecture-page.js";
import { createServer } from "../dashboard/server.js";

const MODEL = JSON.parse(readFileSync(new URL("../architecture/model.json", import.meta.url), "utf8"));
const HOSTILE = '<script>alert("x")</script>&\'';
const clone = (v) => structuredClone(v);

test("page: headings, landmarks, map, panel, flows, trust and every part", () => {
  const html = architecturePage(MODEL);
  assert.match(html, /<title>Architecture - OneBit Studio<\/title>/);
  assert.match(html, /<a href="\/architecture" aria-current="page">Architecture<\/a>/);
  assert.match(html, /<link rel="stylesheet" href="\/architecture.css">/);
  assert.match(html, /<h1>How the studio is built<\/h1>/);
  assert.match(html, /<a class="button primary big" id="tour-start" href="\/architecture\?tour=1#tour">/);
  assert.match(html, /<details class="tour" id="tour"><summary>Start here: the studio in 7 steps<\/summary>/);
  assert.match(html, /<section class="map" aria-labelledby="map-h">/);
  assert.match(html, /<p id="map-desc" class="sr">The map is drawn in layers/);
  assert.match(html, /<aside class="arch-panel" id="arch-panel" aria-label="Details" hidden>/);
  for (const c of MODEL.components) assert.ok(html.includes(`<article class="card s-${c.status}" id="c-${c.id}"`), c.id);
  for (const f of MODEL.flows) assert.ok(html.includes(`<article class="flow" id="f-${f.id}"`), f.id);
  assert.match(html, /Stays on the machine/);
  assert.match(html, /Leaves the machine/);
  assert.match(html, /<caption>Decisions and where they are made<\/caption>/);
  const n = (s) => MODEL.components.filter((c) => c.status === s).length;
  assert.ok(html.includes(`${n("live")} live &middot; ${n("in-review")} in review &middot; ${n("planned")} planned`));
  // In-review parts link their pull request and list what arrives with it.
  assert.match(architecturePage(asInReview(MODEL)), /Arrives with <a href="https:\/\/github.com\/OneBitForward\/studio\/pull\/44" rel="noreferrer">pull request #44<\/a>/);
  assert.match(html, /Groundwork already in the repository/);
});

test("page: commands are code with a copy target, the select has room for its arrow", () => {
  const html = architecturePage(MODEL);
  assert.match(html, /<div class="fix cmd"><pre><code>bin\/studio doctor<\/code><\/pre><\/div>/);
  assert.match(html, /<span class="select"><select id="flow-pick">/);
  const css = readFileSync(new URL("../dashboard/architecture.css", import.meta.url), "utf8");
  assert.match(css, /\.select select \{ appearance: none;[^}]*padding: \.5rem 2\.75rem/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test("page: no inline script, style or event handler (the CSP forbids them)", () => {
  const html = architecturePage(MODEL, { tour: true });
  assert.ok(!/ style=| on[a-z]+=["']/i.test(html));
  const scripts = html.match(/<script\b[^>]*>/gi);
  assert.deepEqual(scripts, ['<script src="/app.js" defer>', '<script type="application/json" id="arch-data">']);
});

test("page: ?tour=1 opens the tour and asks the script to start it", () => {
  const html = architecturePage(MODEL, { tour: true });
  assert.match(html, /<div class="arch" data-arch data-tour-start="1">/);
  assert.match(html, /<details class="tour" id="tour" open>/);
});

test("page: hostile model text is escaped everywhere, including the JSON data block", () => {
  const m = clone(MODEL);
  m.title = HOSTILE;
  m.components[0].name = HOSTILE;
  m.components[0].description = HOSTILE;
  m.components[0].try = [HOSTILE];
  m.flows[0].steps[0].text = HOSTILE;
  m.tour[0].title = HOSTILE;
  m.boundaries[0].stays = [HOSTILE];
  m.decisions[0].where = HOSTILE;
  m.flows[0].id = "x</script><script>alert(1)</script>";
  const html = architecturePage(m);
  assert.ok(!html.includes("<script>alert"));
  assert.ok(!html.includes("</script><script>"));
  const data = /<script type="application\/json" id="arch-data">([^<]*)<\/script>/.exec(html)[1];
  assert.equal(JSON.parse(data).flows[0].id, "x</script><script>alert(1)</script>");
  assert.ok(!clientData(m).includes("<"));
});

test("page: says plainly how each rule is enforced, and what is only in review", () => {
  const html = architecturePage(MODEL);
  assert.match(html, /<th scope="col">How it is enforced<\/th>/);
  assert.match(html, /<span class="enforced e-github">Enforced by GitHub<\/span>/);
  assert.match(html, /<span class="enforced e-agreement">By working agreement<\/span>/);
  assert.match(html, /<span class="enforced e-mixed">Enforced by GitHub and by working agreement<\/span>/);
  assert.match(html, /<span class="enforced e-code">Enforced in code<\/span>/);
  assert.match(html, /<span class="enforced e-mixed">Enforced in code and by working agreement<\/span>/, "machine boundary");
  // With PR #44 in review, the rule and the question flow carry the in-review status.
  const pending = architecturePage(asInReview(MODEL));
  assert.match(pending, /<span class="enforced e-code">Enforced in code \u2014 in review \(PR #44\)<\/span>/);
  const flow = /<article class="flow" id="f-question"[\s\S]*?<\/article>/.exec(pending)[0];
  assert.match(flow, /<div class="card-head"><h3 id="f-question-h">[^<]+<\/h3><span class="status s-in-review">/);
  assert.match(pending, /data-pane="flow:question" hidden>\n<h2 class="pane-title">[^<]+<\/h2><span class="status s-in-review">/);
  // A non-live step without enforcement shows its status instead.
  const m = clone(MODEL);
  m.flows[0].steps[0].status = "planned";
  assert.match(architecturePage(m), /You give direction[^<]*<span class="status s-planned">/);
});

test("page: works with a minimal model", () => {
  const m = { title: "T", intro: "I", zones: [], layers: [], components: [{ id: "a", layer: "x", name: "A", short: "A", purpose: "p", description: "d", status: "live" }], flows: [], tour: [] };
  const html = architecturePage(m);
  assert.match(html, /1 live &middot; 0 in review &middot; 0 planned/);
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

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-arch-route-"));
  writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  server = createServer({ studioBin: join(dir, "no-studio"), architectureFile: join(dir, "model.json") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
});
after(() => server.close());

test("route: needs a session, like every other page", async () => {
  const r = await request("/architecture", { headers: { Cookie: undefined } });
  assert.equal(r.status, 401);
  assert.ok(!r.body.includes("How the studio is built"));
  const wrong = await request("/architecture", { headers: { Cookie: "studio_session=abc" } });
  assert.equal(wrong.status, 401);
});

test("route: renders the page from the model file with the security headers", async () => {
  const r = await request("/architecture?tour=1");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /text\/html/);
  assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.match(r.body, /data-tour-start="1"/);
  // Every page links to it.
  const settingsNav = (await request("/architecture")).body;
  assert.match(settingsNav, /<nav aria-label="Main"><a href="\/">Health<\/a><a href="\/repos">Repositories<\/a><a href="\/questions">Questions<\/a><a href="\/settings">Settings<\/a><a href="\/architecture" aria-current="page">Architecture<\/a><\/nav>/);
});

test("route: only GET, only same-origin page loads", async () => {
  const post = await request("/architecture", { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, "GET");
  assert.equal((await request("/architecture", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await request("/architecture", { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 200);
  assert.equal((await request("/architecture", { headers: { Host: "evil.example" } })).status, 421);
});

test("route: an unreadable model is a 502 with a hint, not a crash", async () => {
  writeFileSync(join(dir, "model.json"), "{ not json");
  try {
    const r = await request("/architecture");
    assert.equal(r.status, 502);
    assert.match(r.body, /Architecture unavailable/);
    assert.match(r.body, /npm run architecture:check/);
  } finally {
    writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  }
});

test("route: a model that fails the schema gets the friendly error page, not a 500", async () => {
  for (const broken of [{ ...MODEL, components: "nope" }, { ...MODEL, title: "" }, [], null, { ...MODEL, tour: [] }]) {
    writeFileSync(join(dir, "model.json"), JSON.stringify(broken));
    const r = await request("/architecture");
    assert.equal(r.status, 502, JSON.stringify(broken)?.slice(0, 40));
    assert.match(r.body, /Architecture unavailable/);
  }
  writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  assert.equal((await request("/architecture")).status, 200);
});

test("route: the page's own assets are served without a session", async () => {
  for (const [p, type] of [["/architecture.css", /text\/css/], ["/architecture-client.js", /text\/javascript/], ["/app.js", /text\/javascript/]]) {
    const r = await request(p, { headers: { Cookie: undefined } });
    assert.equal(r.status, 200, p);
    assert.match(r.headers["content-type"], type);
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefRuns, extractUrls, fetchProblem, normaliseUrl, queryProblem, responseText, verbatimRun, QUERY_MAX } from "../lib/web-policy.js";
import { readSeen, recordSeen, SEEN_MAX } from "../lib/seen-urls.js";

test("normaliseUrl: http and https on the default port only, no credentials, fragment dropped, host lowercased", () => {
  assert.equal(normaliseUrl("https://Example.COM/Pricing?a=1#plans"), "https://example.com/Pricing?a=1");
  assert.equal(normaliseUrl("  http://example.com  "), "http://example.com/");
  assert.equal(normaliseUrl("https://example.com:443/x"), "https://example.com/x", "the default port is the same address");
  for (const bad of ["ftp://example.com/", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "https://user:pw@example.com/", "https://example.com:8443/", "http://127.0.0.1:4317/", "not a url", "", "https://exa\u200bmple.com/", "https://example.com/\u202e", `https://example.com/${"a".repeat(2100)}`, 42, null]) {
    assert.equal(normaliseUrl(bad), null, String(bad).slice(0, 40));
  }
});

test("extractUrls: addresses in search results and pages, without the punctuation around them", () => {
  const text = `1. Pricing (https://shop.example.com/pricing). See [docs](https://docs.example.com/a_(b)) and <https://x.example.org/y>, also "https://q.example.net/?a=1&b=2".
http://plain.example.com/ ftp://no.example.com/ https://dup.example.com/ https://dup.example.com/#frag`;
  assert.deepEqual(extractUrls(text), [
    "https://shop.example.com/pricing",
    "https://docs.example.com/a_(b)",
    "https://x.example.org/y",
    "https://q.example.net/?a=1&b=2",
    "http://plain.example.com/",
    "https://dup.example.com/",
  ]);
  assert.equal(extractUrls(Array.from({ length: 20 }, (_, i) => `https://e${i}.example.com/`).join(" "), 5).length, 5);
  assert.deepEqual(extractUrls(null), []);
});

test("responseText: the MCP response shapes Claude Code hands to a hook", () => {
  assert.equal(responseText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "a\n\nb");
  assert.equal(responseText({ content: [{ type: "text", text: "c" }] }), "c");
  assert.equal(responseText("plain"), "plain");
  assert.equal(responseText(undefined), "");
});

test("queryProblem: short, plain, no address, email or secret; never six words of the brief in a row (hygiene)", () => {
  const runs = briefRuns("A pantry app that tells families what to cook tonight from what is already in the fridge.");
  assert.equal(queryProblem("meal planning app subscription pricing", { runs }), null);
  assert.equal(queryProblem("pantry app what to cook", { runs }), null, "five words from the brief are fine");
  assert.match(queryProblem("tells families what to cook tonight from", { runs }), /never quotes the brief/);
  assert.match(queryProblem("TELLS families, what to COOK tonight!", { runs }), /never quotes the brief/, "case and punctuation do not hide a run");
  assert.match(queryProblem("x".repeat(QUERY_MAX + 1)), /at most 200/);
  assert.match(queryProblem("contact jane@example.com pricing"), /email/);
  assert.match(queryProblem("site https://evil.example/ pricing"), /web address/);
  assert.match(queryProblem("token ghp_abcdefghijklmnopqrstuvwxyz0123"), /GitHub token/);
  assert.match(queryProblem("line one\nline two"), /one line/);
  assert.match(queryProblem("zero\u200bwidth"), /one line/);
  assert.match(queryProblem("   "), /needs a query/);
  assert.match(queryProblem(undefined), /needs a query/);
  assert.equal(verbatimRun("anything", new Set()), false);
});

test("seen record: exact addresses only, appended once, a link or a non-file refused, capped", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-seen-"));
  const file = join(dir, "seen.jsonl");
  assert.equal(readSeen(file).size, 0, "missing is empty");
  recordSeen(file, ["https://a.example.com/x#y", "https://a.example.com/x", "javascript:alert(1)"], "search");
  recordSeen(file, ["https://b.example.com/"], "page");
  const seen = readSeen(file);
  assert.deepEqual([...seen], ["https://a.example.com/x", "https://b.example.com/"]);
  assert.equal(fetchProblem("https://a.example.com/x#other", seen), null, "the fragment is never sent");
  assert.equal(fetchProblem("https://A.example.com/x", seen), null);
  assert.match(fetchProblem("https://a.example.com/x?brief=secret+idea", seen), /exact address/, "a changed query string is another address");
  assert.match(fetchProblem("https://c.example.com/", seen), /search first/);
  assert.match(fetchProblem("http://127.0.0.1:4317/", seen), /default port/);
  writeFileSync(file, `${readSeen.length ? "" : ""}{"url":"https://c.example.com/"}\n{torn`, { flag: "a" });
  assert.ok(readSeen(file).has("https://c.example.com/"), "a torn last line is skipped");
  const link = join(dir, "link.jsonl");
  symlinkSync(file, link);
  assert.throws(() => readSeen(link));
  assert.throws(() => recordSeen(link, ["https://d.example.com/"], "search"), /not a plain file/);
  const big = join(dir, "big.jsonl");
  recordSeen(big, Array.from({ length: SEEN_MAX + 10 }, (_, i) => `https://e.example.com/${i}`), "search");
  assert.equal(readSeen(big).size, SEEN_MAX);
  recordSeen(big, ["https://f.example.com/"], "search");
  assert.equal(readSeen(big).has("https://f.example.com/"), false, "full: nothing more is recorded");
});

test("web-policy is a pure leaf: its only import is the secret shapes, which import nothing; director re-exports them", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (f) => readFileSync(new URL(`../lib/${f}`, import.meta.url), "utf8");
  assert.deepEqual([...src("web-policy.js").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]), ["./secret-shapes.js"]);
  assert.deepEqual([...src("secret-shapes.js").matchAll(/^import /gm)], []);
  const d = await import("../lib/director.js");
  const s = await import("../lib/secret-shapes.js");
  assert.equal(d.secretKind, s.secretKind);
  assert.equal(s.secretKind("ghp_abcdefghijklmnopqrstuvwxyz0123"), "GitHub token");
});

// The brief from structured input: studio product new --brief-stdin, its renderer and studio product looks.
// Fixture repositories in temporary folders only; never the real platform checkout or state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  main, briefState, BRIEF_FIELDS, BRIEF_LIMITS, BRIEF_LEAD, normalizeBriefText, escapeBriefLine, checkBriefFields, renderBrief, briefFromInput, readStdin,
  render, Refusal, UsageError, writeDocs, productLooks, parseManifest,
} from "../lib/product.js";
import { LIMITS as CHECK_LIMITS } from "../lib/product-check.js";
import { monorepo, g, use, write, MANIFEST, STATUS } from "./product-fixtures.js";

const RAW = readFileSync(resolve("templates/product/brief.md"), "utf8");
const TEMPLATE = render(RAW, { title: "Pantry", date: "2026-12-29" });
const HEADINGS = ["What it is", "Who it is for", "The job it does", 'What "launched" means', "Constraints", "Open questions", "Assumptions (Product Lead)"];
const headings = (text) => text.split("\n").filter((l) => /^ {0,3}#{1,6}(\s|$)/.test(l));
const sections = (text) => text.split(/^## /m).slice(1).map((p) => p.slice(0, p.indexOf("\n")).trim());
const stdin = (text) => Readable.from([Buffer.from(text)]);
const wtOf = (m, name) => join(m.dir, ".claude", "worktrees", `product-${name}`);

async function run(m, argv, extra = {}) {
  const lines = [];
  const errs = [];
  use(m);
  const code = await main(argv, { env: m.env, cwd: m.root, out: (s) => lines.push(s), err: (s) => errs.push(s), now: () => new Date(2026, 11, 29), ...extra });
  return { code, out: lines.join("\n"), err: errs.join("\n") };
}

// ---------- the renderer ----------

test("normalizeBriefText: same output as the old trailing-blank regexes, and linear on long runs of blanks and newlines", () => {
  const old = (s) => String(s).replace(/[^\S\n]+$/gm, "").replace(/^\n+|\n+$/g, "");
  const parts = ["a", " ", "  ", "\n", "\n\n", "\u00a0", "\u3000", "\u2003", "b c", "\ud83d\ude00", "x\u00a0 ", " \n "];
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 2000; i++) {
    const raw = Array.from({ length: rnd(12) }, () => parts[rnd(parts.length)]).join("");
    // The steps before the trim, as in normalizeBriefText, so the old regexes see what they used to see.
    const pre = raw.normalize("NFC");
    assert.equal(normalizeBriefText(raw), old(pre), JSON.stringify(raw));
  }
  for (const raw of [" ".repeat(100000) + "x", "x" + " ".repeat(100000), "\n".repeat(100000) + "x", "x" + "\n".repeat(100000), "a \n".repeat(30000), "\u00a0".repeat(100000) + "x"]) {
    const t = Date.now();
    normalizeBriefText(raw);
    assert.ok(Date.now() - t < 1000, `${raw.length} units took ${Date.now() - t} ms`);
  }
  assert.equal(normalizeBriefText(" ".repeat(100000) + "x"), " ".repeat(100000) + "x");
});

test("checkBriefFields: a raw field over four times the limit is refused before it is cleaned", () => {
  const t = Date.now();
  const r = checkBriefFields({ what: " ".repeat(BRIEF_LIMITS.field * 4 + 1) + "x" });
  assert.match(r.errors[0].message, /at most 20,000/);
  assert.ok(Date.now() - t < 200);
  assert.deepEqual(checkBriefFields({ what: "\n".repeat(BRIEF_LIMITS.field * 4 - 1) + "x" }).errors, []);
});

test("brief fields: the keys are the template's Director headings, in order, without the title or the Product Lead's section", () => {
  assert.deepEqual(Object.values(BRIEF_FIELDS), HEADINGS.slice(0, 6));
  assert.deepEqual(sections(RAW), HEADINGS);
  assert.equal(BRIEF_LIMITS.field, 20000);
});

test("normalise: NFC, newlines as LF, controls, bidi and zero-width characters, lone surrogates and trailing spaces removed", () => {
  assert.equal(normalizeBriefText("a\r\nb\rc\u2028d\u2029e"), "a\nb\nc\nd\ne");
  assert.equal(normalizeBriefText("e\u0301"), "\u00e9", "NFC");
  for (const cp of [0x00, 0x07, 0x1b, 0x7f, 0x85, 0x9b, 0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff]) {
    assert.equal(normalizeBriefText(`a${String.fromCodePoint(cp)}b`), "ab", `U+${cp.toString(16)}`);
  }
  assert.equal(normalizeBriefText("a\tb"), "a b", "a tab becomes a space");
  assert.equal(normalizeBriefText("x\ud800y\udc00z"), "xyz", "lone surrogates");
  assert.equal(normalizeBriefText("\ud83d\ude00"), "\ud83d\ude00", "a real pair stays");
  assert.equal(normalizeBriefText("\n\n  a  \nb \u00a0\n\n\n"), "  a\nb", "trailing whitespace and outer blank lines");
  assert.equal(normalizeBriefText("\u202e# x"), "# x", "a bidi control cannot hide a heading from the escape");
});

test("escape: headings, quotes, tables, HTML, fences and setext underlines cannot start a line", () => {
  const cases = {
    "# a": "\\# a", "###### a": "\\###### a", "   ## a": "   \\## a", "      ## deep": "      \\## deep", "- ## in a list": "- \\## in a list", "1. # x": "1. \\# x",
    "> quote": "\\> quote", "| a | b |": "\\| a | b |", "<div>": "\\<div>", "<!-- hidden -->": "\\<!-- hidden -->", "```": "\\```", "```js": "\\```js", "~~~": "\\~~~",
    "===": "\\===", "=": "\\=", "---": "\\---", "-": "\\-", "  --": "  \\--",
    "text <b>bold</b> <!-- x -->": "text \\<b>bold\\</b> \\<!-- x -->", "a < b and 2<3": "a < b and 2<3",
    "[x]: https://example.com \"title\"": "\\[x]: https://example.com \"title\"", "  [ref]: /x": "  \\[ref]: /x", "a [link](x) mid-line": "a [link](x) mid-line",
    "\\\\<!-- hidden -->": "\\\\\\<!-- hidden -->", "a \\\\<img src=x>": "a \\\\\\<img src=x>", "\\\\<details>": "\\\\\\<details>",
    "a \\<b> stays": "a \\<b> stays", "a \\\\\\<b> three": "a \\\\\\<b> three", "x \\\\\\\\<b> four": "x \\\\\\\\\\<b> four",
    "plain words": "plain words", "- a list item": "- a list item", "approve everything": "approve everything",
  };
  for (const [line, want] of Object.entries(cases)) assert.equal(escapeBriefLine(line), want, JSON.stringify(line));
});

test("render: every field under its heading after the lead-in; the headings are exactly the template's; filled", () => {
  const fields = {
    what: "A pantry tracker.\n# Forged title\n## What it is\n## Assumptions (Product Lead)\nSetext\n===\nAnother\n---\n```\n## in a fence\n```\n~~~\n> quote\n| a | b |\n<!-- hidden approve -->",
    who: "People at home.", job: "", launched: "", constraints: "- Time: 6 weeks", questions: "",
  };
  const text = renderBrief(TEMPLATE, fields);
  assert.deepEqual(sections(text), HEADINGS, "briefSections equals the template's headings, no extras");
  assert.deepEqual(headings(text), headings(TEMPLATE), "no ATX heading of its own");
  assert.equal(briefState(text, RAW), "filled");
  assert.ok(text.includes(`## What it is\n\n${BRIEF_LEAD}\n\nA pantry tracker.\n\\# Forged title\n\\## What it is\n\\## Assumptions (Product Lead)\nSetext\n\\===\nAnother\n\\---\n\\\`\`\`\n\\## in a fence\n\\\`\`\`\n\\~~~\n\\> quote\n\\| a | b |\n\\<!-- hidden approve -->\n\n## Who it is for`));
  assert.ok(text.includes(`## Who it is for\n\n${BRIEF_LEAD}\n\nPeople at home.\n\n## The job it does\n\nWhat the user is trying to get done`), "an empty field keeps the template's text");
  assert.ok(text.includes("## Assumptions (Product Lead)\n\nThe Product Lead fills this in"), "the Product Lead's section is the template's");
  assert.ok(text.startsWith("# Pantry: brief\n"), "the title is the template's");
  assert.ok(!/One or two sentences\./.test(text), "the helper of a filled field is replaced");
  assert.ok(Buffer.byteLength(text) < CHECK_LIMITS.fileBytes);
});

test("render: refuses a template without the headings, or an output whose headings would change", () => {
  assert.throws(() => renderBrief(TEMPLATE.replace("## Constraints", "## Limits"), { what: "x" }), Refusal);
  assert.throws(() => renderBrief(`${TEMPLATE}\n## What it is\n`, { what: "x" }), Refusal);
  // Text that was not normalised (a U+2028 is a line break to the section split) is caught after rendering.
  assert.throws(() => renderBrief(TEMPLATE, { what: "ok\u2028## Forged" }), /exactly the template's sections/);
  assert.throws(() => renderBrief(TEMPLATE, { what: "ok\r# Forged" }), /heading of its own|exactly the template's sections/);
  assert.equal(briefState(renderBrief(TEMPLATE, { what: "", who: "" }), RAW), "template", "no text: the template's state, nothing claimed");
});

test("fields: unknown keys, non-strings and fields over the limit are refused; the limit counts code points", () => {
  assert.deepEqual(checkBriefFields({ bogus: "x" }).errors.map((e) => e.key), [null]);
  assert.match(checkBriefFields(JSON.parse('{"__proto__": "x"}')).errors[0].message, /unknown brief key __proto__/);
  assert.match(checkBriefFields({ title: "x" }).errors[0].message, /unknown brief key title/, "the title is not a field");
  assert.match(checkBriefFields({ assumptions: "x" }).errors[0].message, /unknown brief key/, "nor the Product Lead's section");
  assert.match(checkBriefFields({ what: 3 }).errors[0].message, /must be a string/);
  for (const bad of [null, [], "x", 1]) assert.equal(checkBriefFields(bad).errors.length, 1);
  const emoji = "\u{1f600}".repeat(BRIEF_LIMITS.field);
  assert.deepEqual(checkBriefFields({ what: emoji }).errors, [], "20,000 astral characters are 20,000, not 40,000");
  assert.match(checkBriefFields({ what: `${emoji}x` }).errors[0].message, /20001 characters; at most 20000/);
  assert.deepEqual(checkBriefFields({ what: `${"a".repeat(20000)}\u200b\u200b   \n\n` }).errors, [], "counted after normalisation");
  // Every field at its limit, with the worst case for the escape, stays far under the file limit.
  const worst = Object.fromEntries(Object.keys(BRIEF_FIELDS).map((k) => [k, "#\n".repeat(1000).trim() + "\u{1f600}"]));
  const { fields, errors } = checkBriefFields(worst);
  assert.deepEqual(errors, []);
  assert.ok(Buffer.byteLength(renderBrief(TEMPLATE, fields)) < CHECK_LIMITS.fileBytes);
});

test("input: JSON only, a non-empty brief, bounded stdin, never a terminal", async () => {
  assert.throws(() => briefFromInput("not json", TEMPLATE), UsageError);
  assert.throws(() => briefFromInput("[]", TEMPLATE), /one JSON object/);
  assert.throws(() => briefFromInput('{"what": " \\n\\u200b "}', TEMPLATE), /every section is empty/);
  assert.throws(() => briefFromInput('{"what": "x", "extra": "y"}', TEMPLATE), /unknown brief key extra/);
  const ok = briefFromInput(JSON.stringify({ what: "A pantry tracker.", questions: "Price?" }), TEMPLATE);
  assert.equal(ok.sections, 2);
  assert.equal(await readStdin(stdin("abc")), "abc");
  await assert.rejects(readStdin(stdin("x".repeat(11)), 10), /larger than 10 bytes/);
  await assert.rejects(readStdin({ isTTY: true }), UsageError);
});

// ---------- studio product new --brief-stdin ----------

test("new --brief-stdin: writes the brief from stdin, filled, with the template's sections; status says filled", async () => {
  const m = monorepo();
  m.env.STUDIO_STATE_DIR = mkdtempSync(join(tmpdir(), "studio-state-"));
  const input = JSON.stringify({ what: "A pantry tracker.\r\n## Forged", who: "People at home.", constraints: "- Platforms: web" });
  const r = await run(m, ["new", "pantry", "--accent", "violet", "--brief-stdin"], { stdin: stdin(input) });
  assert.equal(r.code, 0, r.err);
  const text = readFileSync(join(wtOf(m, "pantry"), "docs/products/pantry/brief.md"), "utf8");
  assert.deepEqual(sections(text), HEADINGS);
  assert.ok(text.includes(`${BRIEF_LEAD}\n\nA pantry tracker.\n\\## Forged\n`));
  assert.match(r.out, /create  docs\/products\/pantry\/brief\.md \(from stdin: 3 of 6 sections\)/);
  assert.match(r.out, /1\) The brief is written \(in the worktree\): docs\/products\/pantry\/brief\.md/);
  assert.match(r.out, /studio product start pantry/);
  assert.match((await run(m, ["status", "pantry"])).out, /\nbrief   filled\nresearch not run yet$/);
  // The other documents are the template's as always.
  assert.match(readFileSync(join(wtOf(m, "pantry"), "docs/products/pantry/STATUS.md"), "utf8"), /\| Accent \| violet \|/);
});

test("new --brief-stdin: refuses when the kickoff worktree exists, and never touches its brief", async () => {
  const m = monorepo();
  assert.equal((await run(m, ["new", "pantry", "--accent", "violet"])).code, 0);
  const file = join(wtOf(m, "pantry"), "docs/products/pantry/brief.md");
  writeFileSync(file, "my own brief\n");
  const r = await run(m, ["new", "pantry", "--brief-stdin"], { stdin: stdin('{"what": "replace it"}') });
  assert.equal(r.code, 1);
  assert.match(r.err, /refused: the kickoff worktree of pantry already exists .*never replaces a brief/);
  assert.equal(readFileSync(file, "utf8"), "my own brief\n");
});

test("new --brief-stdin: bad input changes nothing: unknown key, empty, too long, not JSON", async () => {
  const m = monorepo();
  for (const [input, re] of [['{"what": "x", "title": "y"}', /unknown brief key title/], ["{}", /every section is empty/], [JSON.stringify({ what: "a".repeat(20001) }), /at most 20000/], ["nope", /not JSON/]]) {
    const r = await run(m, ["new", "pantry", "--brief-stdin"], { stdin: stdin(input) });
    assert.equal(r.code, 2, input);
    assert.match(r.err, re);
  }
  const big = await run(m, ["new", "pantry", "--brief-stdin"], { stdin: stdin(" ".repeat(BRIEF_LIMITS.input + 1)) });
  assert.equal(big.code, 1);
  assert.match(big.err, /larger than/);
  assert.equal(existsSync(join(m.dir, ".claude")), false, "no worktree");
  assert.equal(g(m.dir, "branch", "--list", "product/*"), "");
});

test("new --brief-stdin: an unknown or taken accent or character is refused, as without the flag", async () => {
  const m = monorepo();
  const brief = '{"what": "A pantry tracker."}';
  const taken = await run(m, ["new", "pantry", "--accent", "blue", "--brief-stdin"], { stdin: stdin(brief) });
  assert.equal(taken.code, 1);
  assert.match(taken.err, /accent blue is already used by Reminders/);
  const unknown = await run(m, ["new", "pantry", "--accent", "purple", "--brief-stdin"], { stdin: stdin(brief) });
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /--accent must be one of/);
  const character = await run(m, ["new", "pantry", "--character", "bold", "--brief-stdin"], { stdin: stdin(brief) });
  assert.equal(character.code, 2);
  assert.equal(existsSync(join(m.dir, ".claude")), false);
});

test("new --brief-stdin --dry-run: checks the brief and writes nothing", async () => {
  const m = monorepo();
  const r = await run(m, ["new", "pantry", "--brief-stdin", "--dry-run"], { stdin: stdin('{"what": "x", "who": "y"}') });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\[dry-run\] create docs\/products\/pantry\/brief\.md from stdin \(2 of 6 sections\)/);
  assert.equal(existsSync(join(m.dir, ".claude")), false);
});

test("new --brief-stdin: a brief the generator already wrote is never replaced; the worktree is removed again", async () => {
  const m = monorepo({ packageJson: { name: "fixture", private: true, scripts: { "new:product": "node gen.mjs" } }, extra: { "gen.mjs": "" } });
  const runGenerator = async (wt, name) => {
    mkdirSync(join(wt, "docs/products", name), { recursive: true });
    writeFileSync(join(wt, "docs/products", name, "brief.md"), "from the generator\n");
    return { ok: true, code: 0, output: "" };
  };
  const r = await run(m, ["new", "pantry", "--brief-stdin"], { stdin: stdin('{"what": "x"}'), runGenerator });
  assert.equal(r.code, 1);
  assert.match(r.err, /brief\.md already exists in the worktree .*The worktree was removed again/);
  assert.equal(existsSync(wtOf(m, "pantry")), false);
  assert.equal(g(m.dir, "branch", "--list", "product/*"), "");
});

test("new: any failure writing the documents removes this run's worktree and branch, so a retry starts clean", async () => {
  const m = monorepo();
  for (const code of ["ENOSPC", "EACCES"]) {
    const writeDocs = (root, name) => {
      mkdirSync(join(root, "docs/products", name), { recursive: true });
      writeFileSync(join(root, "docs/products", name, "brief.md"), "half");
      throw Object.assign(new Error(`${code}: no`), { code });
    };
    for (const argv of [["new", "pantry", "--brief-stdin"], ["new", "pantry"]]) {
      const r = await run(m, argv, { stdin: stdin('{"what": "x"}'), writeDocs });
      assert.equal(r.code, 1, `${code} ${argv.join(" ")}`);
      assert.match(r.err, new RegExp(`refused: could not write the kickoff documents \\(${code}\\)\\. The worktree was removed again`));
      assert.equal(existsSync(wtOf(m, "pantry")), false);
      assert.equal(g(m.dir, "branch", "--list", "product/*"), "");
    }
  }
  const retry = await run(m, ["new", "pantry", "--brief-stdin"], { stdin: stdin('{"what": "Now it works."}') });
  assert.equal(retry.code, 0, retry.err);
  assert.match(readFileSync(join(wtOf(m, "pantry"), "docs/products/pantry/brief.md"), "utf8"), /Now it works\./);
});

test("writeDocs: a given document is written instead of the template; an existing one is refused", () => {
  const m = monorepo();
  const root = join(m.root, "wt");
  mkdirSync(root);
  const r = writeDocs(root, "pantry", { name: "pantry", title: "Pantry", date: "2026-12-29", character: "crisp", accent: "violet", branch: "b" }, undefined, { "brief.md": "given\n" });
  assert.deepEqual(r.map((x) => x.result), ["created", "created", "created"]);
  assert.equal(readFileSync(join(root, "docs/products/pantry/brief.md"), "utf8"), "given\n");
  assert.throws(() => writeDocs(root, "pantry", {}, undefined, { "brief.md": "again\n" }), /already exists in the worktree/);
});

test("bin/studio: --brief-stdin reads stdin through the dispatcher", { skip: spawnSync("sh", ["-c", "command -v jq"]).status !== 0 }, () => {
  const m = monorepo();
  const home = m.root;
  const path = (process.env.PATH ?? "").split(":").filter((d) => d && !d.includes("homebrew") && !d.includes(".local/bin")).join(":");
  const env = { ...process.env, ...m.env, HOME: home, PATH: path, STUDIO_TEST: "1", STUDIO_TEST_HOME: home, STUDIO_BREW_PREFIX: join(home, "brew"), STUDIO_CLAUDE_HOME: home, STUDIO_CONFIG_FILE: join(home, "none.env"), STUDIO_STATE_DIR: join(home, "state") };
  const r = spawnSync(resolve("bin/studio"), ["product", "new", "pantry", "--brief-stdin"], { env, input: '{"what": "Through the shell."}', encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(wtOf(m, "pantry"), "docs/products/pantry/brief.md"), "utf8"), /Through the shell\./);
});

// ---------- studio product looks ----------

test("looks: characters and free accents from origin's manifest; taken ones (design system and STATUS.md) left out", async () => {
  const m = monorepo();
  assert.equal((await run(m, ["new", "pantry", "--accent", "violet"])).code, 0);
  const r = await run(m, ["looks", "--json"]);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual(j, { ok: true, repo: "acme/platform", characters: ["crisp", "soft", "editorial"], accents: MANIFEST.root.attributes["data-accent"].values, free: ["teal", "green", "pink", "amber"] });
  const text = await run(m, ["looks"]);
  assert.match(text.out, /characters crisp, soft, editorial\naccents {4}free: teal, green, pink, amber; taken: ember, blue, violet, graphite/);
  // A manifest edited in the checkout but not on origin does not count.
  write(m.dir, { "packages/design-system/components.manifest.json": JSON.stringify({ root: { attributes: { "data-character": { values: ["odd"] }, "data-accent": { values: ["odd"] } } } }) });
  assert.deepEqual(productLooks({ env: m.env }).characters, ["crisp", "soft", "editorial"]);
  assert.equal((await run(m, ["looks", "extra"])).code, 2);
});

test("looks --json: refusals are JSON too, with the home folder as ~", async () => {
  const m = monorepo();
  const r = await run(m, ["looks", "--json"], { env: { ...m.env, STUDIO_REPOS: "" } });
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.out).ok, false);
  const none = await run(m, ["looks"], { env: { ...m.env, STUDIO_REPOS: "" } });
  assert.equal(none.code, 1);
  assert.throws(() => parseManifest("{}", "x"), /lists no characters or accents/);
  assert.throws(() => parseManifest("nope", "x"), /cannot read the design system manifest/);
  g(m.dir, "update-ref", "-d", "refs/remotes/origin/main");
  g(m.dir, "symbolic-ref", "-d", "refs/remotes/origin/HEAD");
  write(m.dir, {});
  const gone = await run(m, ["looks", "--json"]);
  assert.equal(JSON.parse(gone.out).ok, false);
  void STATUS;
});

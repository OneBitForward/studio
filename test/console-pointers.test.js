import { test } from "node:test";
import assert from "node:assert/strict";
import { machineParts, pointerList } from "../dashboard/health-pages.js";
import { countsOf, createStatusBoard } from "../dashboard/health-status.js";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const HOUR = 3_600_000;
const pointer = (repo, status, { title, at = new Date(NOW - 2 * HOUR).toISOString(), manual = false } = {}) => ({
  id: `repo-${repo.replace("/", "-")}`,
  group: "github",
  status,
  title: title ?? `repository ${repo}: 1 failing, 1 warning, 6 need you (checked 2h ago)`,
  detail: "",
  fix: "",
  manual,
  kind: "pointer",
  href: `/health/repos/${repo}`,
  checkedAt: at,
  details: `studio repo check ${repo}`,
});
const machineCheck = { id: "gh-auth", group: "github", status: "pass", title: "gh authenticated", detail: "", fix: "", manual: false };

test("repository pointers are compact links to their pages, with no fix block and no command", () => {
  const html = pointerList([pointer("example-org/platform", "warn")], { now: NOW, freshMs: 3 * HOUR });
  assert.match(html, /<a class="studio-pointer" href="\/health\/repos\/example-org\/platform" data-status="warn">/);
  assert.match(html, /<span class="studio-pointer__name">example-org\/platform<\/span>/);
  assert.match(html, /Needs attention/);
  assert.match(html, /<span class="studio-pointer__counts">1 failing, 1 warning, 6 need you<\/span>/);
  assert.match(html, />checked <time datetime="2026-12-29T10:00:00.000Z"/);
  assert.doesNotMatch(html, /How to fix|ob-command|repo check|<details/);
  // needs-you only, all good, not checked yet.
  assert.match(pointerList([pointer("a/b", "warn", { manual: true })], { now: NOW, freshMs: 3 * HOUR }), /Needs you/);
  assert.match(pointerList([pointer("a/b", "pass", { title: "repository a/b: all 4 pass (checked 2h ago)" })], { now: NOW, freshMs: 3 * HOUR }), /All good.*all 4 pass/);
  const never = pointerList([pointer("a/b", "info", { title: "repository a/b: not checked yet", at: null })], { now: NOW });
  assert.match(never, /Not checked yet/);
  assert.doesNotMatch(never, /checked <time/);
});

test("an old repository result is shown neutral with 'last checked', never as a warning from old data", () => {
  const html = pointerList([pointer("a/b", "warn", { at: new Date(NOW - 5 * HOUR).toISOString() })], { now: NOW, freshMs: HOUR });
  assert.match(html, /data-status="unknown"/);
  assert.match(html, /Out of date/);
  assert.match(html, /last checked <time/);
  assert.doesNotMatch(html, /Needs attention/);
});

test("pointers with an unexpected href are dropped; titles are escaped", () => {
  for (const href of ["/health/repos/a", "https://evil.example/a/b", "/health/repos/a/b/c", "/health/repos/a/<b>", "/health/machine", 7]) {
    assert.equal(pointerList([{ ...pointer("a/b", "warn"), href }], { now: NOW }), "", String(href));
  }
  const html = pointerList([pointer("a/b", "warn", { title: "repository a/b: <img src=x onerror=1> (checked 2h ago)" })], { now: NOW, freshMs: 3 * HOUR });
  assert.ok(html.includes("&lt;img src=x onerror=1&gt;"));
  assert.ok(!html.includes("<img"));
});

test("This machine counts machine checks only; repositories keep their own menu entries", () => {
  const report = { checks: [machineCheck, pointer("a/b", "warn"), pointer("c/d", "warn", { manual: true })] };
  assert.deepEqual(countsOf(report.checks), { pass: 1, warn: 0, fail: 0, manual: 0, info: 0 });
  const board = createStatusBoard({ now: () => NOW });
  board.recordMachine(report, NOW);
  board.setManaged(["a/b"]);
  board.recordRepos({ at: new Date(NOW).toISOString(), repos: [{ repo: "a/b", counts: { pass: 1, warn: 1, fail: 0, manual: 0, info: 0 } }] }, NOW);
  const [machine, repo] = board.view().areas;
  assert.equal(machine.status, "pass", "the repository pointers do not make This machine amber");
  assert.equal(repo.status, "warn", "the repository's own entry carries its status");
  const parts = machineParts(report, {}, {}, { now: NOW, freshMs: 3 * HOUR });
  assert.match(parts.summary, /1<\/[^>]+>[^]*Passed|Passed[^]*1/);
  assert.match(parts.list, /<h2 class="ob-check-group__title" id="g-repositories">Repositories<\/h2>/);
  assert.equal((parts.list.match(/class="studio-pointer"/g) || []).length, 2);
  // The GitHub group keeps only the machine's own check.
  assert.match(parts.list, /gh authenticated/);
  assert.doesNotMatch(parts.list.slice(0, parts.list.indexOf("g-repositories")), /repository a\/b/);
});

test("design system page: one scroll area (the frame fills a locked shell when wide; a link to the gallery page when narrow)", async () => {
  const { designSystemPage } = await import("../dashboard/pages.js");
  const { readFileSync } = await import("node:fs");
  const html = designSystemPage({}, { version: "0.3.0", commit: "a".repeat(40) });
  assert.match(html, /<main[^>]*class="[^"]*studio-main--fill/);
  assert.ok(html.indexOf("studio-licences") < html.indexOf("<iframe"), "the typeface note sits above the frame");
  assert.match(html, /<p class="studio-gallery-narrow">[^]*href="\/design-system\/gallery"/);
  assert.doesNotMatch(html, /style=/);
  const css = readFileSync(new URL("../dashboard/console.css", import.meta.url), "utf8");
  const wide = css.slice(css.indexOf("@media (width >= 760px)"));
  assert.match(wide, /\.studio-shell:has\(\.studio-main--fill\) \{ block-size: 100vh; block-size: 100dvh; overflow-y: auto; \}/);
  assert.match(wide, /\.studio-main--fill > \.studio-gallery \{ flex: 1 1 auto; min-block-size: 20rem; \}/);
  assert.match(wide, /\.studio-gallery-narrow \{ display: none; \}/);
});

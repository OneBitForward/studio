// Self-test for check-pinned-actions.mjs. Run: node .github/scripts/check-pinned-actions.selftest.mjs
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findUnpinned, scanTree, targets } from "./check-pinned-actions.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const pinned = [
  `      - uses: actions/checkout@${SHA} # v1`,
  `      - "uses": actions/checkout@${SHA}`,
  `      - 'uses': actions/checkout@${SHA}`,
  `      - uses : actions/checkout@${SHA}`,
  `      -   uses:    actions/checkout@${SHA}   `,
  `      - uses: "actions/checkout@${SHA}"`,
  `      - uses: 'actions/checkout@${SHA}' # c`,
  `    uses: org/repo/.github/workflows/w.yml@${SHA}`,
  `    "uses": org/repo/.github/workflows/w.yml@${SHA}`,
  `      - {uses: actions/checkout@${SHA}}`,
  `      - uses: ./local-action`,
  `    uses: ./.github/workflows/w.yml`,
  `    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@${SHA} # v1.2.3`,
  `      - uses: docker://alpine@sha256:${"a".repeat(64)}`,
  `      - run: echo uses: not a key`,
];
const unpinned = [
  `      - uses: actions/checkout@v4`,
  `      - "uses": actions/checkout@v4`,
  `      - 'uses': actions/checkout@v4`,
  `      - uses : actions/checkout@v4`,
  `      -   uses:    actions/checkout@main   `,
  `      - uses: "actions/checkout@v4"`,
  `      - uses: 'actions/checkout@v4' # ${SHA}`,
  `      - uses: actions/checkout@${SHA.slice(0, 39)}`,
  `      - uses: actions/checkout@${SHA}0`,
  `      - uses: actions/checkout`,
  `    uses: org/repo/.github/workflows/w.yml@main`,
  `    "uses" : org/repo/.github/workflows/w.yml@v1`,
  `      - {uses: actions/checkout@v4}`,
  `    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@__STUDIO_SHA__ # v1.2.3`,
  `    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@v1 # ${SHA}`,
  `      - {name: x, uses: actions/checkout@v4}`,
  `      - uses: docker://alpine:3`,
  `      - uses: docker://alpine@sha256:abc`,
  // lines the parser cannot classify with certainty fail
  `      - *u : actions/checkout@${SHA}`,
  `k: &u uses\n      - *u : actions/checkout@v4`,
  `      ? uses`,
  `      - ? uses\n        : actions/checkout@v4`,
  `      - "u\\x73es": actions/checkout@v4`,
  `      - 'u\\u0073es': actions/checkout@v4`,
  `      - Uses: actions/checkout@v4`,
  `      - [uses: actions/checkout@v4]`,
  // unusual line breaks hide a second key from a naive split
  `      - name: a\r      uses: actions/checkout@v4`,
  `      - name: a\u0085      uses: actions/checkout@v4`,
  `      - name: a\u2028      uses: actions/checkout@v4`,
  `      - name: a\u2029      uses: actions/checkout@v4`,
];
for (const s of pinned) assert.equal(findUnpinned(s).length, 0, `should pass: ${s}`);
for (const s of unpinned) assert.ok(findUnpinned(s).length >= 1, `should fail: ${s}`);
// block scalar content is script text, not keys
assert.equal(findUnpinned("      - run: |\n          uses: not a key\n      - uses: actions/checkout@" + SHA).length, 0);
assert.equal(findUnpinned("      - run: |\n          echo\n      - uses: actions/checkout@v4").length, 1);
// a plain key whose value mentions uses: is text
assert.equal(findUnpinned("      - name: reusing uses: here").length, 0);

// directories: nested workflow dirs, composite actions and symbolic links
const root = mkdtempSync(join(tmpdir(), "pinned-"));
try {
  const mk = (rel, text) => {
    const p = join(root, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
  };
  const good = `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${SHA}\n`;
  const bad = `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n`;
  mk("clean/.github/workflows/a.yml", good);
  mk("clean/.github/actions/x/action.yml", good);
  assert.equal(scanTree(join(root, "clean/.github/workflows")).length, 0);
  assert.equal(targets(join(root, "clean/.github/workflows")).length, 2);
  assert.equal(targets(join(root, "clean/.github/actions")).length, 1);
  mk("nested/.github/workflows/sub/deeper/b.yaml", bad);
  assert.equal(scanTree(join(root, "nested/.github/workflows")).length, 1);
  mk("comp/.github/workflows/a.yml", good);
  mk("comp/.github/actions/x/action.yml", bad);
  assert.equal(targets(join(root, "comp/.github/workflows")).flatMap((t) => scanTree(t)).length, 1);
  mk("link/.github/workflows/a.yml", good);
  symlinkSync(join(root, "link/.github/workflows/a.yml"), join(root, "link/.github/workflows/b.yml"));
  assert.match(scanTree(join(root, "link/.github/workflows"))[0].problems[0].why, /symbolic link/);
  mk("big/.github/workflows/a.yml", "# " + "x".repeat(1024 * 1024 + 1));
  assert.match(scanTree(join(root, "big/.github/workflows"))[0].problems[0].why, /too large/);
  // the command exits 1 for a bad composite action and 0 for a clean tree
  const cli = fileURLToPath(new URL("./check-pinned-actions.mjs", import.meta.url));
  const exit = (d) => { try { execFileSync("node", [cli, d], { stdio: "pipe" }); return 0; } catch (e) { return e.status; } };
  assert.equal(exit(join(root, "clean/.github/workflows")), 0);
  assert.equal(exit(join(root, "comp/.github/workflows")), 1);
  assert.equal(exit(join(root, "nested/.github/workflows")), 1);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`ok: ${pinned.length} pinned and ${unpinned.length} unpinned fixtures, plus directory cases`);

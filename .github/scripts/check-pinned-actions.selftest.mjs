// Self-test for check-pinned-actions.mjs. Run: node .github/scripts/check-pinned-actions.selftest.mjs
import assert from "node:assert/strict";
import { findUnpinned } from "./check-pinned-actions.mjs";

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
];
for (const s of pinned) assert.equal(findUnpinned(s).length, 0, `should pass: ${s}`);
for (const s of unpinned) assert.equal(findUnpinned(s).length, 1, `should fail: ${s}`);
console.log(`ok: ${pinned.length} pinned and ${unpinned.length} unpinned fixtures`);

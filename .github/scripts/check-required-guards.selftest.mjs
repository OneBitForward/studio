// Self-test for check-required-guards.mjs.
import assert from "node:assert/strict";
import { findUnguarded } from "./check-required-guards.mjs";

const job = (extra, first) => `jobs:
  a:
    runs-on: x
    steps:
      - run: true
  b:
    needs: a
${extra}    runs-on: x
    steps:
${first}      - run: true
`;
const G = "      - name: g\n        env:\n          N: ${{ toJSON(needs) }}\n        run: true\n";
assert.equal(findUnguarded(job("    if: ${{ !cancelled() }}\n", G)).length, 0, "guarded passes");
assert.equal(findUnguarded(job("", G)).length, 1, "no if fails");
assert.equal(findUnguarded(job("    if: ${{ github.event_name == 'pull_request' }}\n", G)).length, 1, "if without !cancelled fails");
assert.equal(findUnguarded(job("    if: ${{ !cancelled() }}\n", "")).length, 1, "no guard step fails");
assert.equal(findUnguarded(job("    if: ${{ !cancelled() }}\n", "      - run: true\n" + G)).length, 1, "guard not first fails");
assert.equal(findUnguarded("jobs:\n  coverage-comment:\n    needs: x\n    steps:\n      - run: true\n").length, 0, "optional job skipped");
assert.equal(findUnguarded("jobs:\n  a:\n    steps:\n      - run: true\n").length, 0, "no needs passes");
console.log("ok: required-guard fixtures");

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const f of [".github/workflows/tests.yml", ".github/workflows/reusable-quality.yml"]) {
  test(`${f}: coverage cache save and restore keys share the versioned prefix`, () => {
    const keys = [...readFileSync(f, "utf8").matchAll(/^\s*key: (coverage-base-.*)$/gm)].map((m) => m[1]);
    assert.equal(keys.length, 2, "one save key and one restore key");
    for (const k of keys) assert.match(k, /^coverage-base-v\d+-\$\{\{ /);
    assert.equal(keys[0].split("-${{")[0], keys[1].split("-${{")[0]);
    assert.match(keys[0], /github\.sha \}\}$/);
    assert.match(keys[1], /pull_request\.base\.sha \}\}$/);
  });
}

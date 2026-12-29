// The `resolve` job of both reusable workflows, run as the shell script it is, with a fake `gh` on PATH:
// refused events, the studio self-test allowance and the "studio commit is on main" check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const hasTools = spawnSync("sh", ["-c", "command -v jq && command -v timeout"]).status === 0;
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);

function script(file) {
  const wf = parse(readFileSync(`.github/workflows/${file}`, "utf8"));
  return { run: wf.jobs.resolve.steps[0].run, env: wf.jobs.resolve.steps[0].env };
}

// Runs the resolve step. `refs` is what the run's referenced_workflows lists; `compare` is what the compare
// API answers (a status string, or null for an API error).
function resolve(file, { event = "push", repo = "example-org/product", runSha = OTHER, prHead = "", refs, compare = "ahead" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "resolve-"));
  try {
    const name = file;
    const list = refs ?? [{ path: `OneBitForward/studio/.github/workflows/${name}@refs/heads/main`, sha: SHA }];
    writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$2" in
  repos/*/actions/runs/*) printf '%s' '${JSON.stringify(list)}' ;;
  repos/OneBitForward/studio/compare/*) ${compare === null ? "exit 1" : `printf '%s\\n' '${compare}'`} ;;
  *) exit 1 ;;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    const out = join(dir, "out");
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", script(file).run], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: "x", RUN_REPO: repo, RUN_ID: "1", EVENT_NAME: event, RUN_SHA: runSha, PR_HEAD_SHA: prHead, RUNNER_TEMP: dir, GITHUB_OUTPUT: out },
    });
    let calls = "";
    try {
      calls = readFileSync(join(dir, "calls"), "utf8");
    } catch {
      calls = "";
    }
    return { status: r.status, text: r.stdout + r.stderr, output: readFileSync(out, "utf8"), calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const file of ["reusable-quality.yml", "reusable-security.yml"]) {
  test(`${file} resolve: only listed events run; any other is refused before anything is read`, { skip: !hasTools }, () => {
    for (const event of ["pull_request_target", "workflow_run", "issue_comment", "release", "repository_dispatch", "", "push ", "Pull_Request"]) {
      const r = resolve(file, { event });
      assert.equal(r.status, 1, event);
      assert.ok(r.text.includes(`do not run on '${event}' events`), event);
      assert.equal(r.calls, "", "no API call");
    }
    for (const event of ["pull_request", "push", "merge_group", "workflow_dispatch", "schedule"]) {
      const r = resolve(file, { event });
      assert.equal(r.status, 0, `${event}: ${r.text}`);
    }
    assert.deepEqual(Object.keys(script(file).env).sort(), ["EVENT_NAME", "GH_TOKEN", "PR_HEAD_SHA", "RUN_ID", "RUN_REPO", "RUN_SHA"]);
  });

  test(`${file} resolve: a product's pinned studio commit must be on studio main`, { skip: !hasTools }, () => {
    for (const status of ["ahead", "identical"]) {
      const r = resolve(file, { compare: status });
      assert.equal(r.status, 0, r.text);
      assert.match(r.output, new RegExp(`sha=${SHA}`));
      assert.match(r.calls, new RegExp(`compare/${SHA}\\.\\.\\.main\\?per_page=1`));
    }
    for (const status of ["behind", "diverged", "", "weird"]) {
      const r = resolve(file, { compare: status });
      assert.equal(r.status, 1, status);
      assert.match(r.text, /is not on studio main/);
      assert.equal(r.output, "", "no output on failure");
    }
    const err = resolve(file, { compare: null });
    assert.equal(err.status, 1);
    assert.match(err.text, /could not confirm that studio commit/);
    // a product cannot borrow the self-test allowance, even when its own commit equals the pinned SHA
    const borrow = resolve(file, { runSha: SHA, prHead: SHA, compare: "diverged", event: "pull_request" });
    assert.equal(borrow.status, 1);
  });

  test(`${file} resolve: studio's own self-test may use the run's own commit, nothing else`, { skip: !hasTools }, () => {
    const studio = "OneBitForward/studio";
    const own = resolve(file, { repo: studio, runSha: SHA, compare: null });
    assert.equal(own.status, 0, own.text);
    assert.match(own.text, /studio self-test/);
    assert.doesNotMatch(own.calls, /compare/);
    const head = resolve(file, { repo: studio, event: "pull_request", prHead: SHA, compare: null });
    assert.equal(head.status, 0, head.text);
    // another commit in studio's own run still has to be on main
    const other = resolve(file, { repo: studio, runSha: OTHER, prHead: OTHER, compare: "diverged" });
    assert.equal(other.status, 1);
    assert.match(other.text, /is not on studio main/);
  });

  test(`${file} resolve: the referenced workflow must come from the studio repository, once`, { skip: !hasTools }, () => {
    const two = resolve(file, { refs: [{ path: `OneBitForward/studio/.github/workflows/${file}@x`, sha: SHA }, { path: `OneBitForward/studio/.github/workflows/${file}@y`, sha: SHA }] });
    assert.equal(two.status, 1);
    const fork = resolve(file, { refs: [{ path: `evil/studio/.github/workflows/${file}@x`, sha: SHA }] });
    assert.equal(fork.status, 1);
    const short = resolve(file, { refs: [{ path: `OneBitForward/studio/.github/workflows/${file}@x`, sha: "abc" }] });
    assert.equal(short.status, 1);
    // the whole value must be the SHA: a line-based match would accept a valid first line
    for (const sha of [`${SHA}\nzz`, `zz\n${SHA}`, `${SHA} `, SHA.toUpperCase()]) {
      const r = resolve(file, { refs: [{ path: `OneBitForward/studio/.github/workflows/${file}@x`, sha }] });
      assert.equal(r.status, 1, JSON.stringify(sha));
      assert.match(r.text, /not a 40-character commit SHA/);
      assert.equal(r.output, "");
    }
  });
}

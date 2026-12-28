// Sanitised, recorded-shape GitHub API answers for the repo health tests. No real people or tokens.
import { loadJson } from "../lib/repos.js";

export const rules = loadJson("repo-rules.json");
export const catalogue = loadJson("repo-checks.json");
export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const HEAD = "c".repeat(40);

export const ok = (data) => ({ ok: true, status: data === null ? 204 : 200, kind: "ok", data, message: "" });
export const err = (kind, status = 0, message = "") => ({ ok: false, status, kind, data: null, message });

export const ACTIONS = 15368;
export const SCANNING = 57789;
export const runsPath = (repo) => `repos/${repo}/actions/runs?branch=main&event=push&head_sha=${HEAD}&per_page=100`;
export const runsOf = (repo, list) => ({ workflow_runs: list.map((r, i) => ({ id: 100 + i, workflow_id: 10 + i, event: "push", status: "completed", head_sha: HEAD, head_repository: { full_name: repo }, ...r })) });
// stable check run ids for the named jobs, so a check run and its job can be matched
const JOB_IDS = { "quality / coverage-check": 9000, "quality / test": 9001, "security / workflow-lint": 9002 };
export const crOf = (...list) => ({ total_count: list.length, check_runs: list.map((c, i) => ({ id: JOB_IDS[c.name] || 9100 + i, app: { id: ACTIONS }, status: "completed", conclusion: "success", ...c })) });
export const SUITE_Q = 5001;
export const SUITE_S = 5002;
// the jobs of a run: one job per named check, ids equal to the check run ids
export const jobsOf = (...list) => ({ total_count: list.length, jobs: list.map((j, i) => ({ id: 9000 + i, status: "completed", conclusion: "success", ...j })) });
export const refOf = (file, sha = SHA_A, extra = {}) => ({ path: `${HARNESS}/.github/workflows/${file}@${sha}`, sha, ...extra });

export const ruleSet = (checks, { pr = true, threads = true, nff = true, del = true, id = 1, integration = ACTIONS } = {}) => {
  const out = [];
  const add = (r) => out.push({ ruleset_id: id, ...r });
  if (del) add({ type: "deletion" });
  if (nff) add({ type: "non_fast_forward" });
  if (pr) add({ type: "pull_request", parameters: { required_review_thread_resolution: threads } });
  if (checks) {
    add({
      type: "required_status_checks",
      parameters: { required_status_checks: checks.map((context) => (integration === null ? { context } : { context, integration_id: context === "CodeQL" ? SCANNING : integration })) },
    });
  }
  return out;
};

export const b64 = (text) => Buffer.from(text).toString("base64");
export const file = (name, text) => ({ name, path: `.github/workflows/${name}`, type: "file", encoding: "base64", content: b64(text) });

export const callerText = (sha, repo = "example-org/studio-example") => `jobs:
  quality:
    uses: ${repo}/.github/workflows/reusable-quality.yml@${sha} # v1
  security:
    uses: ${repo}/.github/workflows/reusable-security.yml@${sha} # v1
`;
export const PINNED_OTHER = `steps:\n  - uses: actions/checkout@${SHA_A}\n`;
export const LOOSE_OTHER = `steps:\n  - uses: actions/checkout@v4\n  - uses: 'actions/setup-node@main'\n  - uses: docker://alpine:3\n`;

// A fake gh: routes by exact path, falls back to a 404.
export function fakeGh(routes, calls = []) {
  return async (path) => {
    calls.push(path);
    const hit = routes[path];
    if (typeof hit === "function") return hit(path);
    return hit || err("notfound", 404, "Not Found");
  };
}

export const HARNESS = "example-org/studio-example";
export const PRODUCT = "example-org/example-repo";

// Routes for a healthy repository of the given kind; override pieces by spreading.
export function healthyRoutes(repo, kind, over = {}) {
  const required = rules.kinds[kind].requiredChecks;
  const workflows =
    kind === "product"
      ? [file("studio-quality.yml", callerText(SHA_A, HARNESS)), file("other.yml", PINNED_OTHER)]
      : [file("tests.yml", PINNED_OTHER)];
  const r = {
    [`repos/${repo}`]: ok({ default_branch: "main", visibility: "public", private: false, security_and_analysis: null, delete_branch_on_merge: true }),
    [`repos/${repo}/rules/branches/main`]: ok(ruleSet(required)),
    [`repos/${repo}/contents/.github/workflows?ref=main`]: ok(workflows.map((f) => ({ type: "file", path: f.path }))),
    [`repos/${repo}/rulesets/1`]: ok({ name: "main rules", enforcement: "active", bypass_actors: [] }),
    [`repos/${repo}/branches/main`]: ok({ commit: { sha: HEAD, commit: { committer: { date: new Date().toISOString() } } } }),
    [runsPath(repo)]: ok(runsOf(repo, [
      { name: "Tests", conclusion: "success", html_url: `https://github.com/${repo}/actions/runs/1`, path: ".github/workflows/tests.yml", check_suite_id: SUITE_Q },
      { name: "Security", conclusion: "success", html_url: `https://github.com/${repo}/actions/runs/2`, path: ".github/workflows/security.yml", check_suite_id: SUITE_S },
    ])),
    [`repos/${repo}/actions/runs/100`]: ok({ id: 100, check_suite_id: SUITE_Q, referenced_workflows: kind === "product" ? [refOf("reusable-quality.yml")] : [] }),
    [`repos/${repo}/actions/runs/100/jobs?per_page=100`]: ok(jobsOf({ name: "quality / coverage-check", id: 9000 }, { name: "quality / test", id: 9001 })),
    [`repos/${repo}/actions/runs/101/jobs?per_page=100`]: ok(jobsOf({ name: "security / workflow-lint", id: 9002 })),
    [`repos/${repo}/actions/runs/101`]: ok({ id: 101, check_suite_id: SUITE_S, referenced_workflows: kind === "product" ? [refOf("reusable-security.yml")] : [] }),
    [`repos/${repo}/commits/${HEAD}/check-runs?per_page=100`]: ok(
      kind === "product"
        ? crOf({ name: "quality / coverage-check", check_suite: { id: SUITE_Q } }, { name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })
        : crOf({ name: "coverage-check", check_suite: { id: SUITE_Q } }, { name: "workflow-lint", check_suite: { id: SUITE_S } }),
    ),
    [`repos/${repo}/pulls?state=open&per_page=100`]: ok([]),
    [`repos/${repo}/dependency-graph/sbom`]: ok({ sbom: {} }),
    [`repos/${repo}/vulnerability-alerts`]: ok(null),
    [`repos/${repo}/automated-security-fixes`]: ok({ enabled: true }),
    [`repos/${HARNESS}/compare/${SHA_A}...main`]: ok({ ahead_by: 0, behind_by: 0, status: "identical", merge_base_commit: { sha: SHA_A } }),
  };
  for (const f of workflows) r[`repos/${repo}/contents/${f.path}?ref=main`] = ok(f);
  return { ...r, ...over };
}

// Sanitised, recorded-shape GitHub API answers for the repo health tests. No real people or tokens.
import { loadJson } from "../lib/repos.js";

export const rules = loadJson("repo-rules.json");
export const catalogue = loadJson("repo-checks.json");
export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const HEAD = "c".repeat(40);

export const ok = (data) => ({ ok: true, status: data === null ? 204 : 200, kind: "ok", data, message: "" });
export const err = (kind, status = 0, message = "") => ({ ok: false, status, kind, data: null, message });

export const ruleSet = (checks, { pr = true, threads = true, nff = true, del = true } = {}) => {
  const out = [];
  if (del) out.push({ type: "deletion" });
  if (nff) out.push({ type: "non_fast_forward" });
  if (pr) out.push({ type: "pull_request", parameters: { required_review_thread_resolution: threads } });
  if (checks) out.push({ type: "required_status_checks", parameters: { required_status_checks: checks.map((context) => ({ context })) } });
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
export const PINNED_OTHER = `steps:\n  - uses: actions/checkout@${SHA_A}\n  - uses: ./local\n`;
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
    [`repos/${repo}`]: ok({ default_branch: "main", visibility: "public", private: false, security_and_analysis: null }),
    [`repos/${repo}/rules/branches/main`]: ok(ruleSet(required)),
    [`repos/${repo}/contents/.github/workflows?ref=main`]: ok(workflows.map((f) => ({ type: "file", path: f.path }))),
    [`repos/${repo}/actions/runs?branch=main&status=completed&per_page=30`]: ok({
      workflow_runs: [
        { name: "Tests", conclusion: "success", head_sha: HEAD, html_url: `https://github.com/${repo}/actions/runs/1` },
        { name: "Security", conclusion: "success", head_sha: HEAD, html_url: `https://github.com/${repo}/actions/runs/2` },
      ],
    }),
    [`repos/${repo}/commits/${HEAD}/check-runs?per_page=100`]: ok({ check_runs: [{ name: required.find((n) => n.endsWith("coverage-check")), status: "completed", conclusion: "success" }] }),
    [`repos/${repo}/pulls?state=open&per_page=20`]: ok([]),
    [`repos/${repo}/dependency-graph/sbom`]: ok({ sbom: {} }),
    [`repos/${repo}/vulnerability-alerts`]: ok(null),
    [`repos/${repo}/automated-security-fixes`]: ok({ enabled: true }),
    [`repos/${HARNESS}/compare/${SHA_A}...main`]: ok({ ahead_by: 0, status: "identical" }),
  };
  for (const f of workflows) r[`repos/${repo}/contents/${f.path}?ref=main`] = ok(f);
  return { ...r, ...over };
}

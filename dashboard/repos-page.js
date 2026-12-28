// The Repositories page: one overall line, a card per repository, then each repository's checks.
import { esc, layout } from "./pages.js";
import { statusBadge, checkList, countsLine, STATUS_LABEL } from "./health-ui.js";

const anchor = (repo) => `r-${String(repo).replace(/[^A-Za-z0-9_.-]/g, "-")}`;
const norm = (s) => (Object.hasOwn(STATUS_LABEL, s) ? s : "info");

export function reposPage(report, catalogue, csrf, { throttled = false } = {}) {
  const repos = Array.isArray(report.repos) ? report.repos : [];
  const total = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 };
  for (const r of repos) total[norm(r.status) === "info" ? "pass" : norm(r.status)]++;
  const notice = throttled ? `<div class="error" role="status"><p>The last check is less than a minute old, so it was not repeated. GitHub limits how often it can be asked. Try again in a minute.</p></div>` : "";
  const head = `<link rel="stylesheet" href="/repos.css">
<div class="titlebar"><h1>Repositories</h1>
<form method="post" action="/repos/recheck"><input type="hidden" name="csrf" value="${esc(csrf)}"><button type="submit">Re-check</button></form></div>
${notice}`;
  if (!repos.length) {
    return layout({
      title: "Repositories",
      current: "repos",
      body: `${head}
<div class="empty"><p>No repositories are managed yet.</p>
<p>Add one in <a href="/settings">Settings</a> (<code>STUDIO_REPOS</code>), or run:</p>
<div class="fix"><pre><code>studio repo add example-org/example-repo</code></pre></div></div>`,
    });
  }
  const overallStatus = total.fail ? "fail" : total.warn ? "warn" : total.manual ? "manual" : "pass";
  const line = `<p class="summary overall ${overallStatus}" role="status">${statusBadge(overallStatus)}
<span>${repos.length} repositor${repos.length === 1 ? "y" : "ies"}: ${total.pass} passing, ${total.warn} with warnings, ${total.fail} failing, ${total.manual} need you.</span>
<span class="meta">Checked ${esc(report.at)}</span></p>`;
  const cards = repos
    .map(
      (r) => `<li class="card ${norm(r.status)}"><a href="#${esc(anchor(r.repo))}"><span class="rname">${esc(r.repo)}</span>
<span class="kind">${esc(r.kind)}</span>${statusBadge(r.status)}<span class="counts">${esc(countsLine(r.counts))}</span></a></li>`,
    )
    .join("\n");
  const sections = repos
    .map(
      (r) => `<section class="repo" aria-labelledby="${esc(anchor(r.repo))}"><h2 id="${esc(anchor(r.repo))}">${esc(r.repo)} ${statusBadge(r.status)}</h2>
<p class="meta">${esc(r.kind)} repository. ${esc(countsLine(r.counts))}.</p>
${checkList(r.checks, catalogue)}</section>`,
    )
    .join("\n");
  return layout({ title: "Repositories", current: "repos", body: `${head}\n${line}\n<ul class="cards">${cards}</ul>\n${sections}` });
}

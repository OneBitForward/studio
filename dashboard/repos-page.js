// The Repositories page: one overall line, a card per repository, then each repository's checks.
import { esc, layout } from "./pages.js";
import { statusBadge, checkList, countsLine, relativeTime, STATUS_LABEL } from "./health-ui.js";

const anchor = (repo) => `r-${String(repo).replace(/[^A-Za-z0-9_.-]/g, "-")}`;
const norm = (s) => (Object.hasOwn(STATUS_LABEL, s) ? s : "info");

export function reposPage(report, catalogue, csrf, { throttled = false, now = Date.now() } = {}) {
  const repos = Array.isArray(report.repos) ? report.repos : [];
  // Count items (checks), not repositories, so the line agrees with the cards below it.
  const items = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 };
  let worst = "pass";
  const rank = { pass: 0, manual: 1, warn: 2, fail: 3 };
  for (const r of repos) {
    for (const k of Object.keys(items)) items[k] += Number(r.counts && r.counts[k]) || 0;
    const st = Object.hasOwn(rank, r.status) ? r.status : "pass";
    if (rank[st] > rank[worst]) worst = st;
  }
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
  const noun = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const line = `<p class="summary overall ${worst}" role="status">${statusBadge(worst)}
<span>${noun(repos.length, "repository", "repositories")} &middot; ${items.fail} failing &middot; ${noun(items.warn, "warning", "warnings")} &middot; ${items.manual} need you &middot; ${items.pass} passed</span>
<span class="meta">Checked ${relativeTime(report.at, now)}</span></p>`;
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

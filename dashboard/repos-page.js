// The Repositories page: one overall line, a card per repository, then each repository's checks.
import { esc, layout, titlebar, recheckForm, cliCommand } from "./pages.js";
import { callout, emptyState, codeBlock } from "./ui.js";
import { plural, statusBadge, checkList, countsLine, relativeTime, STATUS_LABEL } from "./health-ui.js";

const anchor = (repo) => `r-${String(repo).replace(/[^A-Za-z0-9_.-]/g, "-")}`;
const norm = (s) => (Object.hasOwn(STATUS_LABEL, s) ? s : "info");

export function reposPage(report, catalogue, ctx = {}, { throttled = false, now = Date.now() } = {}) {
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
  const notice = throttled
    ? callout("warning", "Not checked again yet", "The last check is less than a minute old, so it was not repeated. GitHub limits how often it can be asked. Try again in a minute.", { role: "status" })
    : "";
  const head = `${titlebar("Repositories", recheckForm("/repos/recheck", ctx.csrf), "Whether each managed repository follows the harness rules.")}
${notice}`;
  if (!repos.length) {
    return layout({
      title: "Repositories",
      current: "repos",
      ctx,
      body: `${head}
<div class="ob-card">${emptyState("No repositories are managed yet", "Add a repository from the terminal, then check again. The list is in Settings (STUDIO_REPOS).", codeBlock(cliCommand(ctx, "repo add example-org/example-repo"), { label: "Add a repository" }))}</div>`,
    });
  }
  const line = `<div class="ob-card ob-card__body studio-overall" data-status="${worst}" role="status">${statusBadge(worst)}
<p class="studio-overall__sentence">${plural(repos.length, "repository", "repositories")} &middot; ${items.fail} failing &middot; ${plural(items.warn, "warning")} &middot; ${items.manual} need you &middot; ${items.pass} passed</p>
<p class="ob-text-tertiary">Checked ${relativeTime(report.at, now)}</p></div>`;
  const cards = repos
    .map(
      (r) => `<li><a class="ob-card ob-card--interactive studio-repo-card" data-status="${norm(r.status)}" href="#${esc(anchor(r.repo))}"><span class="ob-card__body ob-stack"><span class="studio-repo-card__name">${esc(r.repo)}</span>
<span class="ob-text-tertiary studio-kind">${esc(r.kind)}</span>${statusBadge(r.status)}<span class="ob-text-secondary">${esc(countsLine(r.counts))}</span></span></a></li>`,
    )
    .join("\n");
  const sections = repos
    .map(
      (r) => `<section class="ob-card studio-repo" aria-labelledby="${esc(anchor(r.repo))}"><header class="ob-card__header"><h2 class="ob-card__title" id="${esc(anchor(r.repo))}">${esc(r.repo)}</h2>${statusBadge(r.status)}</header>
<div class="ob-card__body ob-stack"><p class="ob-text-secondary">${esc(r.kind)} repository. ${esc(countsLine(r.counts))}.</p>
${checkList(r.checks, catalogue)}</div></section>`,
    )
    .join("\n");
  return layout({ title: "Repositories", current: "repos", ctx, body: `${head}\n${line}\n<ul class="studio-repo-cards">${cards}</ul>\n${sections}` });
}

// Server-rendered HTML. Every dynamic value goes through esc().

// One place for "1 warning" / "2 warnings".
export const plural = (n, one, many = `${one}s`) => `${Number(n) || 0} ${Number(n) === 1 ? one : many}`;

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const GROUPS = [
  ["machine", "Machine"],
  ["agents", "Agents"],
  ["local-models", "Local models"],
  ["secrets", "Secrets"],
  ["channel", "Channel"],
  ["github", "GitHub"],
  ["settings", "Settings"],
];

const STATUS = {
  pass: ["\u2713", "Pass"],
  warn: ["!", "Warning"],
  fail: ["\u2715", "Fail"],
  info: ["i", "Info"],
};

export function layout({ title, current, body, nav = true }) {
  const link = (href, label, key) =>
    `<a href="${href}"${current === key ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} - OneBit Studio</title>
<link rel="stylesheet" href="/styles.css">
<script src="/app.js" defer></script>
</head>
<body>
<header class="top"><strong>OneBit Studio</strong>
${nav ? `<nav aria-label="Main">${link("/", "Health", "health")}${link("/repos", "Repositories", "repos")}${link("/questions", "Questions", "questions")}${link("/settings", "Settings", "settings")}${link("/architecture", "Architecture", "architecture")}</nav>` : ""}</header>
<main>
${body}
</main>
</body>
</html>
`;
}

function checkItem(c) {
  const status = Object.hasOwn(STATUS, c.status) ? c.status : "info";
  const [icon, label] = STATUS[status];
  const needsYou = c.manual === true && status !== "pass";
  return `<li class="check ${status}">
<div class="head"><span class="badge ${status}"><span aria-hidden="true">${icon}</span> ${label}</span>
<h3>${esc(c.title)}</h3>${needsYou ? '<span class="needs">Needs you</span>' : ""}</div>
${c.detail ? `<p>${esc(c.detail)}</p>` : ""}
${c.fix ? `<div class="fix${/pbpaste|pbcopy|wl-paste|xclip|xsel/.test(c.fix) ? " noclip" : ""}"><pre><code>${esc(c.fix)}</code></pre></div>` : ""}
</li>`;
}

export function healthPage(report, csrf) {
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const counts = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const c of checks) counts[Object.hasOwn(counts, c.status) ? c.status : "info"]++;
  const needsYou = checks.filter((c) => c.manual === true && c.status !== "pass").length;
  const known = new Set(GROUPS.map(([id]) => id));
  const groups = [...GROUPS];
  for (const c of checks) if (!known.has(c.group)) { known.add(c.group); groups.push([c.group, String(c.group)]); }
  const sections = groups
    .map(([id, label]) => {
      const items = checks.filter((c) => c.group === id);
      if (items.length === 0) return "";
      return `<section aria-labelledby="g-${esc(id)}"><h2 id="g-${esc(id)}">${esc(label)}</h2><ul class="checks">${items.map(checkItem).join("\n")}</ul></section>`;
    })
    .join("\n");
  const body = `<div class="titlebar"><h1>Health</h1>
<form method="post" action="/recheck"><input type="hidden" name="csrf" value="${esc(csrf)}"><button type="submit">Re-check</button></form></div>
<p class="summary" role="status">${counts.pass} passed, ${plural(counts.warn, "warning")}, ${counts.fail} failed, ${counts.info} info.
${needsYou > 0 ? `<strong>${needsYou} need${needsYou === 1 ? "s" : ""} you.</strong>` : "Nothing needs you."}
<span class="meta">${esc(report.version)} &middot; ${esc(report.os)}</span></p>
${sections}`;
  return layout({ title: "Health", current: "health", body });
}

export function unauthorizedPage() {
  const body = `<h1>Open the dashboard link</h1>
<div class="error" role="alert"><p>This page needs a session. Open the link printed by <code>studio dashboard</code> in the terminal where it is running.</p></div>`;
  return layout({ title: "Sign in needed", current: "", body, nav: false });
}

// statusPage: a small page for refused or unknown requests, with a way back to Health.
export function statusPage(title, message) {
  const body = `<div class="titlebar"><h1>${esc(title)}</h1></div>
<div class="error" role="alert"><p>${esc(message)}</p></div>
<p><a href="/">Back to Health</a></p>`;
  return layout({ title, current: "", body });
}

export function errorPage(title, message) {
  const body = `<div class="titlebar"><h1>${esc(title)}</h1>
<form method="get" action="/"><button type="submit">Try again</button></form></div>
<div class="error" role="alert"><p>${esc(message)}</p></div>`;
  return layout({ title, current: "health", body });
}

function settingRow(row, csrf) {
  if (row.cliOnly !== false) {
    return `<tr>
<th scope="row"><code>${esc(row.key)}</code><span class="desc">${esc(row.description)}</span></th>
<td><code>${row.value === "" ? "(empty)" : esc(row.value)}</code>
${row.key === "STUDIO_REPOS"
  ? `<p class="cli">Monitored repositories change only on the command line:</p><div class="fix"><pre><code>studio repo add owner/name</code></pre></div><div class="fix"><pre><code>studio repo remove owner/name</code></pre></div>`
  : `<p class="cli">Change with: <code>studio config set ${esc(row.key)} VALUE</code></p>`}</td>
<td class="default">${row.default === "" ? "(empty)" : esc(row.default)}</td>
</tr>`;
  }
  const id = `v-${esc(row.key)}`;
  let input;
  if (Array.isArray(row.allowed)) {
    const opts = row.allowed
      .map((a) => `<option value="${esc(a)}"${a === row.value ? " selected" : ""}>${a === "" ? "(empty)" : esc(a)}</option>`)
      .join("");
    input = `<select id="${id}" name="value">${opts}</select>`;
  } else {
    input = `<input id="${id}" name="value" type="text" value="${esc(row.value)}" autocomplete="off" maxlength="500">`;
  }
  return `<tr>
<th scope="row"><code>${esc(row.key)}</code><span class="desc">${esc(row.description)}</span></th>
<td><form method="post" action="/settings" class="inline">
<input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="key" value="${esc(row.key)}">
<label class="sr" for="${id}">Value of ${esc(row.key)}</label>${input}
<button type="submit">Save</button></form></td>
<td class="default">${row.default === "" ? "(empty)" : esc(row.default)}</td>
</tr>`;
}

export function settingsPage(rows, csrf, result) {
  const banner = result
    ? `<div class="${result.ok ? "ok" : "error"}" role="${result.ok ? "status" : "alert"}"><p>${esc(result.message)}</p></div>`
    : "";
  const body = `<div class="titlebar"><h1>Settings</h1></div>
<p>Per-machine settings from <code>studio config</code>. Secrets are never kept here.</p>
${banner}
<div class="tablewrap"><table class="settings">
<thead><tr><th scope="col">Setting</th><th scope="col">Value</th><th scope="col">Default</th></tr></thead>
<tbody>
${rows.map((r) => settingRow(r, csrf)).join("\n")}
</tbody></table></div>`;
  return layout({ title: "Settings", current: "settings", body });
}

// age SECONDS: short human age such as "5 min" or "3 h".
export function age(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} d`;
}

const KIND_LABEL = { question: "Question", blocker: "Blocker", approval: "Approval" };

function questionItem(q) {
  const kind = Object.hasOwn(KIND_LABEL, q.kind) ? q.kind : "question";
  const dashboardTier = q.tier === "dashboard";
  const options = Array.isArray(q.options) && q.options.length
    ? `<ol class="options">${q.options.map((o) => `<li>${esc(o)}</li>`).join("")}</ol>`
    : "";
  const how = dashboardTier
    ? `<p class="tier dashboard"><strong>Approve at the Studio machine's terminal for now:</strong> <code>studio answer set ${esc(q.ref)} ANSWER --source cli</code> (you type the ref to confirm). Approving here comes later. Telegram answers are not accepted for this question.</p>`
    : `<p class="tier chat">Answer in Telegram: <code>${esc(q.ref)} &lt;answer&gt;</code>, or in a terminal: <code>studio answer set ${esc(q.ref)} VALUE --source cli</code></p>`;
  return `<li class="question ${kind}">
<div class="head"><span class="badge ${kind === "question" ? "info" : "warn"}">${KIND_LABEL[kind]}</span>
<h3><code>${esc(q.ref)}</code> ${esc(q.summary)}</h3></div>
<p class="meta">Project <code>${esc(q.project)}</code> &middot; ${dashboardTier ? "Dashboard tier" : "Chat tier"} &middot; asked ${esc(age(q.ageSeconds))}${age(q.ageSeconds) === "just now" ? "" : " ago"}</p>
${options}
${how}
</li>`;
}

export function questionsPage(list) {
  const open = list.filter((q) => q && q.status === "open");
  const body = `<div class="titlebar"><h1>Questions</h1></div>
<p>Open questions from agents for the Product Director. Routine questions can be answered in Telegram; high-stakes ones only here, once approvals arrive in the dashboard.</p>
${open.length === 0 ? '<p class="summary" role="status">No open questions.</p>' : `<p class="summary" role="status">${open.length} open.</p><ul class="checks questions">${open.map(questionItem).join("\n")}</ul>`}`;
  return layout({ title: "Questions", current: "questions", body });
}

// Studio Console progressive enhancement. Every page works without this file: filters, the in-place
// re-check, the gallery frame, confirmation dialogs, toasts and loading skeletons only add to it.
// Copy buttons and the colour-mode switch are the design system's own scripts (copy.js and
// theme-switch.js). The logic that can be tested without a browser is in console-client.js.
const client = import("/console-client.js");

// A prefetched page that has been waiting longer than a few seconds is rendered again once (see
// prefetchIsStale). The reload is a normal navigation, so it is never prefetched itself; the one-shot
// guard in sessionStorage is a second safety against a loop.
client.then((m) => {
  try {
    const nav = performance.getEntriesByType("navigation")[0];
    const main = document.getElementById("main");
    const key = "studio-prefetch-reload";
    const reloaded = sessionStorage.getItem(key) === location.href;
    sessionStorage.removeItem(key);
    if (!nav || !main || !m.prefetchIsStale({ type: nav.type, delivery: nav.deliveryType, renderedAt: main.dataset.renderedAt, now: Date.now(), reloaded })) return;
    sessionStorage.setItem(key, location.href);
    location.reload();
  } catch {
    // no storage or no timing entry: the page stays as it is
  }
});

// announce: a polite, visually hidden live region (one per page, from layout()).
function announce(text) {
  const region = document.querySelector("[data-announce]");
  if (!region || !text) return;
  region.textContent = "";
  setTimeout(() => (region.textContent = text), 50);
}
function svgIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "ob-icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#ob-icon-${name}`); // the sprite is in the page
  svg.append(use);
  return svg;
}

// ---------- Copy feedback: Escape hides the "Copied" tooltip without moving focus (WCAG 1.4.13) ----------
// copy.js shows it for two seconds; it comes back with the next copy.
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  for (const t of document.querySelectorAll(".ob-copy:has(> [data-state])")) t.classList.add("ob-tooltip--dismissed");
});
document.addEventListener("click", (ev) => {
  const wrap = ev.target instanceof Element && ev.target.closest(".ob-copy");
  if (wrap) wrap.classList.remove("ob-tooltip--dismissed");
}, true);

// ---------- Health filters: the summary cards filter the list in place ----------
// Without script the cards submit ?status= and the server filters; with it the same buttons switch the
// filter here and the address is updated, so it can still be bookmarked.
function applyFilter(m, filter) {
  const list = document.querySelector("[data-health-list]");
  if (!list) return;
  const sections = [...list.querySelectorAll("[data-group]")];
  const rows = sections.map((g) => [...g.querySelectorAll("li[data-key]")]);
  const plan = m.planFilter(rows.map((rs) => rs.map((li) => ({ status: li.dataset.status, needsYou: li.hasAttribute("data-needs-you"), confirmed: li.hasAttribute("data-confirmed") }))), filter);
  sections.forEach((g, i) => {
    g.hidden = plan.groups[i].hidden;
    rows[i].forEach((li, j) => (li.hidden = plan.groups[i].rows[j]));
  });
  const empty = list.querySelector("[data-filter-empty]");
  if (empty) empty.hidden = !plan.empty;
  let note = "";
  for (const btn of document.querySelectorAll("#health-filter [data-filter-value]")) {
    const pressed = btn.dataset.filterValue === filter;
    btn.setAttribute("aria-pressed", String(pressed));
    btn.value = pressed ? "" : btn.dataset.filterValue;
    if (pressed) note = btn.dataset.filterNote;
  }
  const bar = list.querySelector("[data-filter-note]");
  if (bar) {
    bar.hidden = !filter;
    bar.querySelector("[data-filter-text]").textContent = filter ? `Showing ${note} only.` : "";
  }
  // "Mark all N" covers exactly the checks now shown.
  for (const form of document.querySelectorAll("form[data-confirm-group]")) {
    let n = 0;
    for (const input of form.querySelectorAll("input[data-check]")) {
      const row = document.getElementById(`check-${input.dataset.check}`);
      input.disabled = !row || row.hidden;
      if (!input.disabled) n++;
    }
    const count = form.querySelector("[data-count]");
    if (count) count.textContent = String(n);
    form.hidden = n < 2;
  }
  for (const input of document.querySelectorAll("form[data-recheck] input[name=status], form.studio-confirm-form input[name=status]")) input.value = filter;
  history.replaceState(null, "", m.filterUrl(location.href, filter));
  announce(filter ? `Showing ${note} only: ${plan.shown} of ${plan.total}.` : `Showing all ${plan.total} checks.`);
}
document.addEventListener("submit", (ev) => {
  const form = ev.target;
  if (!(form instanceof HTMLFormElement) || form.id !== "health-filter" || !document.querySelector("[data-health-list]")) return;
  ev.preventDefault();
  const value = ev.submitter && ev.submitter.name === "status" ? ev.submitter.value : "";
  client.then((m) => applyFilter(m, m.parseFilter(value)));
});

// ---------- Re-check in place ----------
// The same protected POST as the form (CSRF token, same origin), asking for the server's fixed-shape JSON.
// The summary, the list and the menu are replaced; the filter and the open details stay. One run at a time.
let rechecking = false;
function calloutEl(kind, title, text) {
  const box = document.createElement("div");
  box.className = `ob-callout ob-callout--${kind}`;
  box.setAttribute("role", kind === "danger" ? "alert" : "status");
  const t = document.createElement("p");
  t.className = "ob-callout__title";
  t.textContent = title;
  const body = document.createElement("div");
  body.className = "ob-callout__text studio-callout__body";
  const p = document.createElement("p");
  p.textContent = text;
  body.append(p);
  box.append(svgIcon(kind === "danger" ? "fail" : "warn"), t, body);
  return box;
}
function showToast(message) {
  const region = document.querySelector(".ob-toast-region");
  if (!region || !message) return;
  const t = document.createElement("div");
  t.className = "ob-toast ob-toast--success";
  const msg = document.createElement("span");
  msg.className = "ob-toast__message";
  msg.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "ob-toast__action";
  close.setAttribute("aria-label", "Dismiss");
  close.append(svgIcon("close"));
  close.addEventListener("click", () => t.remove());
  t.append(svgIcon("pass"), msg, close);
  region.replaceChildren(t);
  setTimeout(() => t.remove(), 6000);
}
function swap(selector, html) {
  const old = document.querySelector(selector);
  if (!old) return;
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  old.replaceWith(tpl.content);
}
async function recheckInPlace(form) {
  if (rechecking) return;
  rechecking = true;
  const m = await client;
  const btn = form.querySelector("button[type=submit]");
  const label = btn.textContent;
  const main = document.getElementById("main");
  const notice = document.querySelector("[data-recheck-notice]");
  const spinner = document.createElement("span");
  spinner.className = "ob-spinner";
  spinner.setAttribute("role", "status");
  spinner.setAttribute("aria-label", form.dataset.busy || "Checking");
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  btn.replaceChildren(spinner, document.createTextNode(form.dataset.busy || "Checking"));
  main.setAttribute("aria-busy", "true");
  try {
    let res;
    try {
      res = await fetch(form.action, { method: "POST", body: new URLSearchParams(new FormData(form)), headers: { Accept: "application/json" }, credentials: "same-origin", redirect: "error", cache: "no-store" });
    } catch {
      throw new Error("The Console did not answer. Check that it is still running, then try again.");
    }
    const json = (res.headers.get("content-type") || "").startsWith("application/json");
    const data = json ? m.readRecheck(await res.json().catch(() => null)) : null;
    if (!data) throw new Error(m.recheckError(res.status));
    if (!data.ok) throw new Error(data.message);
    const open = new Set([...document.querySelectorAll("[data-health-list] li[data-key] > details[open]")].map((d) => d.parentElement.dataset.key));
    swap("[data-health-summary]", data.summary);
    swap("[data-health-list]", data.list);
    swap('.ob-sidebar nav[aria-label="Console"]', data.nav);
    syncBarCount();
    for (const li of document.querySelectorAll("[data-health-list] li[data-key]")) if (open.has(li.dataset.key)) li.querySelector("details").open = true;
    if (notice) notice.replaceChildren(...(data.notice ? [calloutEl("warning", "Not checked again yet", data.notice)] : []));
    showToast(data.message);
    announce(data.message || data.notice);
  } catch (err) {
    if (notice) notice.replaceChildren(calloutEl("danger", "Could not check again", err.message));
    announce(`Could not check again. ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    btn.replaceChildren(label);
    main.removeAttribute("aria-busy");
    rechecking = false;
  }
}
document.addEventListener("submit", (ev) => {
  const form = ev.target;
  if (!(form instanceof HTMLFormElement) || !form.hasAttribute("data-recheck") || ev.defaultPrevented || typeof fetch !== "function") return;
  ev.preventDefault();
  recheckInPlace(form);
});

// ---------- Products: a card's Check again, in place ----------
// The form is a plain GET of the Products page (it works without script). With script only that card is fetched
// again and replaced: the rest of the page, its open disclosures and the scroll position stay. One at a time.
let refreshing = false;
document.addEventListener("submit", async (ev) => {
  const form = ev.target;
  if (!(form instanceof HTMLFormElement) || !form.hasAttribute("data-refresh-card") || ev.defaultPrevented || typeof fetch !== "function" || typeof DOMParser !== "function") return;
  ev.preventDefault();
  if (refreshing) return;
  const m = await client;
  const part = m.pendingPart(form.dataset.refreshCard);
  if (!part || part.main) return;
  refreshing = true;
  const btn = form.querySelector("button[type=submit]");
  const label = btn ? btn.textContent : "";
  if (btn) {
    btn.setAttribute("aria-disabled", "true");
    btn.textContent = "Checking";
  }
  try {
    const res = await fetch("/products", { credentials: "same-origin", redirect: "error", cache: "no-store" });
    if (!res.ok) throw new Error("unexpected answer");
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    const fresh = doc.getElementById(part.id);
    const old = document.getElementById(part.id);
    if (!fresh || !old) throw new Error("card gone");
    const open = [...old.querySelectorAll("details")].map((d) => d.open);
    const card = document.importNode(fresh, true);
    card.querySelectorAll("details").forEach((d, i) => (d.open = Boolean(open[i])));
    card.querySelectorAll("[data-draft-clear]").forEach((el) => el.remove());
    old.replaceWith(card);
    const nav = doc.querySelector('.ob-sidebar nav[aria-label="Console"]');
    if (nav) document.querySelector('.ob-sidebar nav[aria-label="Console"]')?.replaceWith(nav);
    syncBarCount();
    card.querySelector("[data-refresh-card] button")?.focus();
    announce(`Checked again. ${card.querySelector(".lc-lead")?.textContent ?? ""}. ${card.querySelector(".lc-waiting")?.textContent ?? ""}`);
  } catch {
    if (btn) {
      btn.removeAttribute("aria-disabled");
      btn.textContent = label;
    }
    announce("Could not check again. Reload the page.");
  } finally {
    refreshing = false;
  }
});
// A product created a moment ago: the address's fragment brings its card into view (and Tab starts there); the
// notice is announced once more, since a live region present at load is not read by every screen reader.
{
  const made = document.querySelector(".lc-product[data-created] .ob-callout--success");
  if (made) announce(`${made.textContent.trim()} ${made.closest(".lc-product").querySelector(".lc-waiting")?.textContent ?? ""}`);
}

// ---------- Narrow screens: the menu sheet (a popover opened by the Menu button, no script needed to open) ----------
// The popover gives Escape, focus return to the button and the top layer. Script adds what it lacks: the page
// behind is inert while the sheet is open, the sheet is announced as a dialog, a link closes it at once, and a
// page restored from the back/forward cache or a window grown to the wide layout never shows it open.
const sheet = document.getElementById("studio-menu");
const menuButton = document.querySelector("[popovertarget=studio-menu].studio-bar__menu");
const behind = () => [document.getElementById("main"), document.querySelector(".studio-skip"), document.querySelector(".studio-bar")].filter(Boolean);
function syncBarCount() {
  const bar = document.querySelector("[data-bar-count]");
  if (!bar) return;
  const n = document.querySelector("[data-needs-count]")?.firstChild?.textContent ?? "0";
  bar.firstChild.textContent = n;
  bar.hidden = !(Number(n) > 0);
}
if (sheet && typeof sheet.showPopover === "function") {
  // setOpen: the one place that sets or clears everything the open sheet changes (also used to reset it).
  const setOpen = (open) => {
    for (const el of behind()) el.toggleAttribute("inert", open);
    document.documentElement.classList.toggle("studio-menu-open", open);
    if (open) {
      sheet.setAttribute("role", "dialog");
      sheet.setAttribute("aria-modal", "true");
      sheet.setAttribute("aria-label", "Menu");
    } else {
      for (const a of ["role", "aria-modal", "aria-label"]) sheet.removeAttribute(a);
    }
    menuButton?.setAttribute("aria-expanded", String(open));
  };
  setOpen(false);
  sheet.addEventListener("beforetoggle", (ev) => setOpen(ev.newState === "open"));
  sheet.addEventListener("toggle", (ev) => {
    if (ev.newState === "open") sheet.querySelector("[autofocus]")?.focus();
  });
  sheet.addEventListener("click", (ev) => {
    const link = ev.target instanceof Element && ev.target.closest("a[href]");
    if (link && !ev.defaultPrevented && ev.button === 0 && !(ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey)) sheet.hidePopover();
  });
  const closeIfOpen = () => {
    if (sheet.matches(":popover-open")) sheet.hidePopover();
  };
  // A page restored from the back/forward cache: close the sheet if it was open, and in any case clear what
  // an open sheet sets (inert, dialog role, scroll lock) when it is not open.
  addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    closeIfOpen();
    if (!sheet.matches(":popover-open")) setOpen(false);
  });
  matchMedia("(width >= 760px)").addEventListener("change", (ev) => ev.matches && closeIfOpen());
}

// ---------- "How to update": a disclosure for the update command below the title row ----------
// Without script the control is a link to the section, which CSS shows while it is the :target.
// initDisclosures runs again after a waiting page loaded its result in place.
function initDisclosures(root) {
  for (const ctl of root.querySelectorAll("a[data-disclose]")) {
    const target = document.getElementById(ctl.getAttribute("aria-controls") || "");
    if (!target) continue;
    const open = location.hash === `#${target.id}`;
    ctl.setAttribute("role", "button");
    ctl.setAttribute("aria-expanded", String(open));
    target.classList.add("studio-update--js"); // from here on only the button decides, not :target
    target.classList.toggle("studio-update--open", open);
    const toggle = (ev) => {
      ev.preventDefault();
      const next = ctl.getAttribute("aria-expanded") !== "true";
      ctl.setAttribute("aria-expanded", String(next));
      target.classList.toggle("studio-update--open", next);
    };
    ctl.addEventListener("click", toggle);
    // role=button: Space activates it too (Enter already follows the link and is handled by click)
    ctl.addEventListener("keydown", (ev) => {
      if (ev.key === " ") toggle(ev);
    });
  }
}
initDisclosures(document);

// ---------- Waiting for the first result: load it in place ----------
// A page without a result yet (data-health-pending) asks /health/status, which answers states and times only,
// every two seconds while the page is visible, at low priority. When the runs it waits for have ended it
// fetches this same page and replaces the content and the menu: no full reload, and the address, scroll
// position and colour mode stay. Without script the page's Reload link does the same.
// A page with forms (the home page) marks one part (data-pending-part): only that part is replaced, so
// <main>, and whatever is being typed in it, stays (console-client.js pendingPart).
const pending = document.querySelector("[data-health-pending]");
if (pending && typeof fetch === "function" && typeof DOMParser === "function") {
  client.then((m) => waitForResult(m, m.pendingKinds(pending.dataset.healthPending), pending.dataset.pendingPart));
}
async function waitForResult(m, kinds, part) {
  if (!kinds.length) return;
  const until = Date.now() + m.POLL_LIMIT_MS;
  const sleep = () => new Promise((r) => setTimeout(r, m.POLL_MS));
  const visible = () => document.visibilityState !== "hidden" || new Promise((r) => document.addEventListener("visibilitychange", r, { once: true }));
  while (Date.now() < until) {
    await sleep();
    await visible();
    let res;
    try {
      res = await fetch("/health/status", { headers: { Accept: "application/json" }, credentials: "same-origin", redirect: "error", cache: "no-store", priority: "low" });
    } catch {
      continue; // the Console may be restarting: try again
    }
    const json = res.ok && (res.headers.get("content-type") || "").startsWith("application/json");
    const status = json ? m.readStatus(await res.json().catch(() => null)) : null;
    if (!status) return pendingError(m.recheckError(res.status));
    if (!m.pendingDone(status, kinds)) continue;
    return loadInPlace(m.pendingPart(part));
  }
  pendingError("The check is taking longer than expected. Reload the page to see whether it has finished.");
}
async function loadInPlace(part) {
  const unexpected = () => pendingError("The Console did not answer as expected. Reload the page.");
  if (!part) return unexpected();
  let doc;
  try {
    const res = await fetch(location.href, { credentials: "same-origin", redirect: "error", cache: "no-store" });
    if (!res.ok && res.status !== 502) throw new Error("unexpected answer");
    doc = new DOMParser().parseFromString(await res.text(), "text/html");
  } catch {
    return unexpected();
  }
  const nav = doc.querySelector('.ob-sidebar nav[aria-label="Console"]');
  let root;
  if (part.main) {
    const main = document.getElementById("main");
    const fresh = doc.getElementById("main");
    if (!main || !fresh) return unexpected();
    main.replaceChildren(...fresh.childNodes);
    if (doc.title) document.title = doc.title;
    root = main;
  } else {
    // Only this part: <main> and its forms stay as they are.
    const old = document.getElementById(part.id);
    const fresh = doc.getElementById(part.id);
    if (!old || !fresh) return unexpected();
    root = document.importNode(fresh, true);
    old.replaceWith(root);
  }
  if (nav) document.querySelector('.ob-sidebar nav[aria-label="Console"]')?.replaceWith(nav);
  syncBarCount();
  initDisclosures(root);
  announce("The check finished. The results are shown.");
  // Still waiting (for example the overview, where another area is still running): keep going.
  const again = root.matches("[data-health-pending]") ? root : root.querySelector("[data-health-pending]");
  if (again) client.then((m) => waitForResult(m, m.pendingKinds(again.dataset.healthPending), again.dataset.pendingPart));
}
function pendingError(text) {
  const box = document.querySelector("[data-health-pending]");
  if (box) box.append(calloutEl("danger", "Could not load the result", text));
  announce(text);
}

// ---------- Design system: the gallery frame ----------
// Its "Back to Studio Console" link leaves the frame instead of loading the Console inside it.
const gallery = document.querySelector("iframe[data-gallery]");
if (gallery) {
  const fix = () => {
    try {
      for (const a of gallery.contentDocument.querySelectorAll('a[href="/"]')) a.target = "_top";
    } catch {
      // not loaded yet
    }
  };
  gallery.addEventListener("load", fix);
  fix();
}

// ---------- Light, dark or system: the gallery frame follows ----------
// theme-switch.js (loaded before this file, so its listener runs first) saves the choice and applies it
// here. The gallery reads the same saved choice when it loads, unless its address carries its own
// ?mode= (set by the gallery's own control): galleryUrl drops that so it follows the Console again.
document.addEventListener("change", (ev) => {
  const input = ev.target;
  if (!(input instanceof HTMLInputElement) || input.type !== "radio" || !input.closest(".ob-theme-switch")) return;
  if (!gallery || !gallery.contentWindow) return;
  let href = "";
  try {
    href = gallery.contentWindow.location.href;
  } catch {
    // not readable: start again from the gallery page
  }
  client.then((m) => gallery.contentWindow.location.replace(m.galleryUrl(href)));
});

// ---------- Confirmation dialog for settings that deserve one ----------
const dialog = document.getElementById("confirm-dialog");
if (dialog && typeof dialog.showModal === "function") {
  let pending = null;
  document.addEventListener("submit", (ev) => {
    const form = ev.target;
    if (!(form instanceof HTMLFormElement) || !form.dataset.confirm || form.dataset.confirmed === "1") return;
    ev.preventDefault();
    pending = form;
    document.getElementById("confirm-body").textContent = form.dataset.confirm;
    dialog.returnValue = "";
    dialog.showModal();
  });
  dialog.addEventListener("close", () => {
    const form = pending;
    pending = null;
    if (form && dialog.returnValue === "confirm") {
      form.dataset.confirmed = "1";
      form.requestSubmit();
    }
  });
}

// ---------- Busy state for slow actions (Re-check) ----------
document.addEventListener("submit", (ev) => {
  const form = ev.target;
  if (!(form instanceof HTMLFormElement) || !form.dataset.busy || ev.defaultPrevented) return;
  const btn = form.querySelector("button[type=submit]");
  if (!btn) return;
  if (btn.getAttribute("aria-disabled") === "true") return ev.preventDefault();
  btn.setAttribute("aria-disabled", "true");
  const spinner = document.createElement("span");
  spinner.className = "ob-spinner";
  spinner.setAttribute("role", "status");
  spinner.setAttribute("aria-label", form.dataset.busy);
  btn.replaceChildren(spinner, document.createTextNode(form.dataset.busy));
});

// ---------- Skeleton while a page loads (pages render from kept results, so this is rarely seen) ----------
const loading = document.getElementById("studio-loading");
document.addEventListener("click", (ev) => {
  // The menu's Health areas.
  const link = ev.target instanceof Element && ev.target.closest(".ob-sidebar .ob-nav__sub a.ob-nav__link");
  if (!link || !loading || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  const main = document.getElementById("main");
  const status = document.createElement("p");
  status.className = "ob-visually-hidden";
  status.setAttribute("role", "status");
  status.textContent = "Loading";
  main.replaceChildren(status, loading.content.cloneNode(true));
});
// Coming back with the browser's Back button: show the real page again, not the skeleton.
addEventListener("pageshow", (ev) => {
  if (ev.persisted && document.querySelector("#main .studio-loading")) location.reload();
});

// ---------- Toasts ----------
for (const t of document.querySelectorAll("[data-toast]")) {
  const remove = () => t.remove();
  t.querySelector("[data-dismiss]")?.addEventListener("click", remove);
  // An error stays until it is dismissed: it says why something did not happen.
  if (t.dataset.toast !== "error") setTimeout(remove, 6000);
}

// Architecture page: the logic lives in architecture-client.js (pure, tested); this only touches the DOM.
const archPage = document.querySelector("[data-arch][data-arch-data]");
if (archPage) {
  import("/architecture-client.js").then((m) => startArchitecture(m, JSON.parse(archPage.dataset.archData)));
}

function startArchitecture(m, data) {
  const page = document.querySelector("[data-arch]");
  const panel = document.getElementById("arch-panel");
  const pick = document.getElementById("flow-pick");
  const player = panel.querySelector(".player");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let state = m.initialState(data, { tour: page.hasAttribute("data-tour-start"), hash: location.hash });
  let timer = null;

  page.classList.add("js");
  panel.hidden = false;

  function apply(focusPanel) {
    const v = m.view(data, state);
    page.classList.toggle("dimmed", v.dim);
    page.classList.toggle("motion", !still.matches);
    for (const el of page.querySelectorAll(".node[data-id]")) {
      const cls = v.nodes[el.dataset.id];
      el.classList.toggle("current", cls === "current");
      el.classList.toggle("path", cls === "path");
      el.classList.toggle("selected", cls === "selected");
      const badge = v.badges[el.dataset.id] ?? "";
      el.classList.toggle("has-badge", badge !== "");
      const t = el.querySelector(".badge text") ?? el.querySelector(".badge");
      if (t) t.textContent = badge;
    }
    for (const el of page.querySelectorAll(".edge")) {
      const cls = v.edges[m.edgeKey(el.dataset.from, el.dataset.to)];
      el.classList.toggle("current", cls === "current");
      el.classList.toggle("path", cls === "path");
    }
    for (const pane of panel.querySelectorAll("[data-pane]")) pane.hidden = pane.dataset.pane !== v.pane;
    if (v.pane === "component") {
      const card = document.getElementById(`c-${state.component}`);
      const body = panel.querySelector('[data-pane="component"] .pane-body');
      body.replaceChildren();
      if (card) {
        const copy = card.cloneNode(true);
        copy.removeAttribute("id");
        copy.removeAttribute("tabindex");
        // Ids stay unique: every id in the copy gets a suffix, and the attributes that point at an id in
        // the copy (Copy buttons, their tooltips, labels) follow, so command blocks keep working.
        const renamed = new Set([...copy.querySelectorAll("[id]")].map((el) => el.id));
        for (const el of copy.querySelectorAll("[id]")) el.id = `${el.id}-panel`;
        for (const attr of ["data-ob-copy-target", "aria-describedby", "aria-labelledby"]) {
          for (const el of copy.querySelectorAll(`[${attr}]`)) {
            el.setAttribute(attr, el.getAttribute(attr).split(" ").map((id) => (renamed.has(id) ? `${id}-panel` : id)).join(" "));
          }
        }
        body.append(copy);
      }
    }
    const active = panel.querySelector(`[data-pane="${v.pane}"]`);
    if (v.flow) {
      for (const li of active.querySelectorAll("[data-step]")) {
        const i = Number(li.dataset.step);
        li.classList.toggle("done", i < v.step);
        if (i === v.step) li.setAttribute("aria-current", "step");
        else li.removeAttribute("aria-current");
      }
    }
    pick.value = v.pick;
    player.hidden = !v.flow;
    player.querySelector(".step-count").textContent = v.stepLabel;
    const play = player.querySelector('[data-player="play"]');
    play.querySelector(".play-label").textContent = v.playing ? "Pause" : "Play";
    panel.classList.toggle("docked", v.pane !== "intro");
    clearTimeout(timer);
    if (v.playing) timer = setTimeout(() => dispatch({ type: "tick" }), m.PLAY_MS);
    if (focusPanel && active) {
      const heading = active.querySelector(".pane-title, h3");
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
      const behavior = still.matches ? "auto" : "smooth";
      if (panel.classList.contains("docked") && getComputedStyle(panel).position === "sticky" && matchMedia("(max-width: 81.99rem)").matches) {
        // Narrow screens: the panel is docked at the bottom, so bring the highlighted part into view.
        const lit = [...page.querySelectorAll(".node.current, .node.selected")].find((el) => el.getClientRects().length > 0);
        if (lit) lit.scrollIntoView({ block: "center", behavior });
      } else panel.scrollIntoView({ block: "nearest", behavior });
    }
  }
  function dispatch(action, focusPanel = false) {
    state = m.reduce(data, state, action);
    apply(focusPanel);
  }

  page.addEventListener("click", (ev) => {
    const node = ev.target.closest(".node[data-id], [data-select]");
    if (node) {
      ev.preventDefault();
      dispatch({ type: "select", id: node.dataset.id ?? node.dataset.select });
      return;
    }
    const btn = ev.target.closest("button, a#tour-start");
    if (!btn) return;
    if (btn.id === "tour-start") {
      ev.preventDefault();
      dispatch({ type: "tour-start" }, true);
    } else if (btn.dataset.tour) dispatch({ type: `tour-${btn.dataset.tour}`.replace("tour-close", "close") }, true);
    else if (btn.dataset.player === "play") dispatch({ type: "toggle-play" });
    else if (btn.dataset.player) dispatch({ type: "step", delta: btn.dataset.player === "next" ? 1 : -1 });
    else if (btn.dataset.goto) dispatch({ type: "goto", index: Number(btn.dataset.goto) });
    else if (btn.dataset.showFlow) dispatch({ type: "flow", id: btn.dataset.showFlow }, true);
    else if (btn.dataset.showGroup) dispatch({ type: "group", id: btn.dataset.showGroup }, true);
    else if (btn.hasAttribute("data-clear")) dispatch({ type: "close" });
  });
  pick.addEventListener("change", () => dispatch({ type: "pick", value: pick.value }));
  document.addEventListener("keydown", (ev) => {
    if (ev.target instanceof Element && ev.target.closest("select, input, textarea")) return;
    const action = m.keyAction(state, ev.key);
    if (action) dispatch(action, action.type === "close" ? false : true);
  });
  apply(state.mode !== "idle");
}

// Product lifecycle page: the logic lives in lifecycle-client.js (pure, tested); this only touches the DOM.
// Without this script every stage's section is on the page and the diagram's links jump to it.
const lcPage = document.querySelector("[data-lc][data-lc-stages]");
// A product card's address from before the planner was renamed the Product Lead (#planner-<name>) goes to its card.
if (!lcPage && /^#planner-[a-z0-9-]{1,32}$/.test(location.hash)) location.replace(`#product-lead-${location.hash.slice("#planner-".length)}`);
if (lcPage && /^#(products$|planner-|product-lead-)/.test(location.hash)) {
  // The products moved to the Products page: an old #products, #planner-<name> or #product-lead-<name> address goes there.
  location.replace(`/products${location.hash === "#products" ? "" : location.hash}`);
} else if (lcPage) {
  import("/lifecycle-client.js").then((m) => startLifecycle(m, lcPage));
}

function startLifecycle(m, page) {
  const ids = page.dataset.lcStages.split(" ").filter(Boolean);
  // hidden="until-found" keeps hidden sections reachable by Find in page; without it nothing is hidden.
  const canHide = "onbeforematch" in HTMLElement.prototype;
  const panes = new Map(ids.map((id) => [id, document.getElementById(`stage-${id}`)]));
  let current = m.initialStage(ids, location.hash);
  page.classList.add("js");

  function show(id, { focus = false, scroll = focus, address = false } = {}) {
    if (!panes.get(id)) return;
    current = id;
    for (const p of m.plan(ids, id, canHide)) {
      const pane = panes.get(p.id);
      if (!pane) continue;
      if (p.hidden) pane.setAttribute("hidden", "until-found");
      else pane.removeAttribute("hidden");
      pane.classList.toggle("is-selected", p.selected);
    }
    for (const el of page.querySelectorAll(".node[data-stage]")) {
      const on = el.dataset.stage === id;
      el.classList.toggle("selected", on);
      if (on) el.setAttribute("aria-current", "step");
      else el.removeAttribute("aria-current");
    }
    if (address) history.replaceState(null, "", `#stage-${id}`);
    const card = panes.get(id).querySelector(".lc-stage");
    if (focus) card.focus({ preventScroll: true });
    if (scroll) card.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  page.addEventListener("click", (ev) => {
    const link = ev.target instanceof Element && ev.target.closest('a[href^="#stage-"]');
    if (!link || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const id = m.stageFromHash(ids, link.getAttribute("href"));
    if (!id) return;
    ev.preventDefault();
    // From the diagram, focus stays on the stage (arrow keys keep working); from elsewhere it moves to the details.
    show(id, { focus: !link.closest(".node[data-stage]"), scroll: true, address: true });
  });
  // Arrow keys move between the stages of the diagram and select them.
  page.addEventListener("keydown", (ev) => {
    const node = ev.target instanceof Element && ev.target.closest(".node[data-stage]");
    if (!node) return;
    const id = m.keyStage(ids, node.dataset.stage, ev.key);
    if (!id) return;
    ev.preventDefault();
    const box = node.closest(".map-wide, .map-narrow");
    const next = box && box.querySelector(`.node[data-stage="${id}"]`);
    show(id, { address: true });
    if (next) next.focus();
  });
  // Find in page reached a hidden section: select its stage.
  page.addEventListener("beforematch", (ev) => {
    const id = m.stageFromHash(ids, `#${ev.target.id}`);
    if (id) show(id, { address: true });
  });
  addEventListener("hashchange", () => {
    const id = m.stageFromHash(ids, location.hash);
    if (id && id !== current) show(id, { focus: true });
  });
  show(current, { focus: m.stageFromHash(ids, location.hash) !== null });
}

// ---------- Drafts: what is typed into a form with data-draft="<key>" is kept in this browser ----------
// localStorage only, never sent anywhere; one versioned key per form (rules and shapes: console-client.js).
// Listeners are on the document and registered once, so a form that appears later (a part of the page that is
// replaced in place) is covered and nothing is added twice. Every storage access can fail (private mode, quota,
// disabled): then the form simply works as it does without this. Without script nothing here exists.
{
  let M = null; // console-client.js, once loaded
  const timers = new Map(); // form -> pending save
  const early = new Set(); // forms typed into before the module was loaded
  const ready = new WeakSet(); // forms already restored
  const store = (fn) => {
    try {
      return fn(localStorage);
    } catch {
      return undefined;
    }
  };
  const fieldsOf = (form) => [...form.elements].filter((el) => M.draftable({ name: el.name, type: el.type, skip: el.hasAttribute("data-draft-skip") || Boolean(el.closest("[data-draft-skip]")) }));
  const sameAsDefault = (el) =>
    el instanceof HTMLSelectElement ? [...el.options].every((o) => o.selected === o.defaultSelected)
      : el.type === "checkbox" || el.type === "radio" ? el.checked === el.defaultChecked
        : el.value === el.defaultValue;
  // snapshot: { name: string } (text, select, radio) or { name: string[] } (checkboxes: the ticked values).
  function snapshot(form) {
    const out = {};
    for (const el of fieldsOf(form)) {
      if (el.type === "checkbox") (out[el.name] ??= []), el.checked && out[el.name].push(el.value);
      else if (el.type === "radio") el.checked && (out[el.name] = el.value);
      else out[el.name] = el.value;
    }
    return out;
  }
  function save(form) {
    timers.delete(form);
    if (!M || !form.isConnected) return;
    const sk = M.draftStorageKey(form.dataset.draft);
    if (!sk) return;
    // Nothing written: no draft. A form the server filled in (data-draft-server: the answer's second page, a refused
    // form) shows what the draft already holds, so leaving it unchanged (Cancel, Back) keeps the draft as it is.
    if (fieldsOf(form).every(sameAsDefault)) return void (form.hasAttribute("data-draft-server") || store((s) => s.removeItem(sk)));
    const text = M.encodeDraft(snapshot(form), Date.now());
    if (text) store((s) => s.setItem(sk, text)); // too large: the last saved one stays
  }
  function later(form) {
    clearTimeout(timers.get(form));
    timers.set(form, setTimeout(() => save(form), M ? M.DRAFT_DEBOUNCE_MS : 400));
  }
  const flush = () => {
    for (const form of document.querySelectorAll("form[data-draft]")) {
      if (timers.has(form)) clearTimeout(timers.get(form));
      save(form);
    }
  };
  // restore: into the fields that still hold what the server rendered. Returns how many were filled.
  function restore(form, fields) {
    let n = 0;
    const group = (name) => fieldsOf(form).filter((el) => el.name === name);
    for (const [name, saved] of Object.entries(fields)) {
      const els = group(name);
      if (!els.length || !els.every(sameAsDefault)) continue; // unknown or renamed field, or already changed
      const first = els[0];
      if (first.type === "checkbox" && Array.isArray(saved)) {
        const want = els.map((el) => saved.includes(el.value));
        if (want.some((w, i) => w !== els[i].checked)) {
          els.forEach((el, i) => (el.checked = want[i]));
          n++;
        }
      } else if (typeof saved === "string") {
        if (first.type === "radio") {
          const hit = els.find((el) => el.value === saved);
          if (hit && !hit.checked) (hit.checked = true), n++;
        } else if (first instanceof HTMLSelectElement) {
          const hit = [...first.options].find((o) => o.value === saved);
          if (hit && !hit.selected) (hit.selected = true), n++;
        } else if (first.value !== saved) {
          first.value = saved;
          n++;
        }
      }
    }
    return n;
  }
  function showNote(form, sk, at) {
    const note = document.createElement("p");
    note.className = "ob-field__hint studio-draft";
    note.setAttribute("role", "status");
    note.tabIndex = -1;
    const text = document.createElement("span");
    text.textContent = `Restored what you had written (saved ${M.draftAge(at, Date.now())}).`;
    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "ob-button ob-button--ghost ob-button--sm";
    discard.textContent = "Discard draft";
    discard.addEventListener("click", () => {
      store((s) => s.removeItem(sk));
      clearTimeout(timers.get(form));
      timers.delete(form);
      form.reset(); // back to what the server rendered
      note.replaceChildren(document.createTextNode("Draft discarded."));
      note.focus();
    });
    note.append(text, discard);
    form.prepend(note);
  }
  function setup(form) {
    if (ready.has(form)) return;
    ready.add(form);
    const sk = M.draftStorageKey(form.dataset.draft);
    // A page the server rendered with the Director's values and the problems found: those values win.
    if (!sk || form.hasAttribute("data-draft-server")) return;
    const draft = store((s) => M.parseDraft(s.getItem(sk), Date.now()));
    if (draft && restore(form, draft.fields) > 0) showNote(form, sk, draft.at);
  }
  function sweep() {
    // Drafts older than 30 days or not ours go; on a page that lists every open question, so do the answers of
    // questions that are no longer open.
    const scopes = [...document.querySelectorAll("[data-draft-scope]")].map((el) => ({
      prefix: el.dataset.draftScope,
      keep: new Set([...document.querySelectorAll("form[data-draft]")].map((f) => f.dataset.draft)),
    }));
    store((s) => {
      const entries = [];
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i);
        if (k && k.startsWith(M.DRAFT_PREFIX)) entries.push([k, s.getItem(k)]);
      }
      for (const k of M.staleDraftKeys(entries, Date.now(), scopes)) s.removeItem(k);
    });
  }
  // The clear marker is acted on once, when the page first loads: a page left open must never erase a newer
  // draft (another tab) on a later change of the page.
  let first = true;
  function init() {
    if (!M) return;
    if (first) {
      first = false;
      for (const el of document.querySelectorAll("[data-draft-clear]")) {
        const sk = M.draftStorageKey(el.dataset.draftClear);
        if (sk) store((s) => s.removeItem(sk)); // the thing was created: its draft is done
      }
    }
    // A refused POST page: say what is true about the draft in this browser.
    for (const box of document.querySelectorAll("[data-draft-refused]")) {
      if (ready.has(box)) continue;
      ready.add(box);
      const prefix = M.draftStorageKey(box.dataset.draftRefused) ?? "";
      const found = prefix && store((s) => {
        for (let i = 0; i < s.length; i++) {
          const k = s.key(i);
          if (k && k.startsWith(prefix) && M.parseDraft(s.getItem(k), Date.now())) return true;
        }
        return false;
      });
      const text = box.querySelector("[data-draft-text]");
      if (found && text) text.textContent = "What you wrote is saved in this browser. Nothing was sent.";
      else if (text) {
        text.textContent = "Nothing was sent. Go back with the browser's Back button to keep what you typed.";
        box.querySelector("[data-draft-back]")?.remove();
      }
    }
    for (const form of document.querySelectorAll("form[data-draft]")) setup(form);
  }
  const onTyping = (ev) => {
    const form = ev.target instanceof Element && ev.target.closest("form[data-draft]");
    if (!form) return;
    if (M) later(form);
    else early.add(form); // typed before console-client.js arrived: saved as soon as it has
  };
  document.addEventListener("input", onTyping);
  document.addEventListener("change", onTyping);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flush());
  addEventListener("pagehide", flush);
  client.then((m) => {
    M = m;
    sweepOnce();
    init();
    for (const form of early) later(form);
    early.clear();
    // Parts of the page replaced in place can bring a form: set it up too (cheap check, once per change burst).
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => ((queued = false), init()));
    }).observe(document.body, { childList: true, subtree: true });
  });
  // The whole-store sweep (old drafts) runs once per page load, not on every in-place change.
  let swept = false;
  function sweepOnce() {
    if (swept) return;
    swept = true;
    sweep();
  }
}

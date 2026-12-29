// Studio Console progressive enhancement. Every page works without this file:
// copy buttons, the colour-mode control, filters, the in-place re-check, confirmation dialogs, toasts
// and loading skeletons only add to it. The logic that can be tested without a browser is in console-client.js.
const SPRITE = "/vendor/design-system/icons.svg";
const client = import("/console-client.js");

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
  use.setAttribute("href", `${SPRITE}#ob-icon-${name}`);
  svg.append(use);
  return svg;
}

// ---------- Copy buttons (Director rule: every command is copyable) ----------
// The clipboard write happens inside the click handler (user activation). Without clipboard access the
// command text is selected instead, so the keyboard shortcut copies it. The button never changes size:
// only its icon and its tooltip change (see applyCopyState in console-client.js).
function selectText(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}
document.addEventListener("click", (ev) => {
  const btn = ev.target instanceof Element && ev.target.closest("button[data-copy]");
  if (!btn) return;
  const code = document.getElementById(btn.dataset.copy);
  if (!code) return;
  const tip = btn.parentElement && btn.parentElement.querySelector("[data-copy-tip]");
  const text = code.textContent;
  const show = (state) =>
    client.then((m) => {
      announce(m.applyCopyState(btn, tip, state, SPRITE).announce);
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => m.applyCopyState(btn, tip, "idle", SPRITE), m.COPY_RESET_MS);
    });
  const fallback = () => {
    selectText(code);
    show("failed");
  };
  if (!navigator.clipboard || !window.isSecureContext) return fallback();
  navigator.clipboard.writeText(text).then(() => show("copied"), fallback);
});
// Escape hides a tooltip without moving focus (WCAG 1.4.13); it comes back on the next hover or focus.
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  for (const t of document.querySelectorAll(".ob-tooltip:hover, .ob-tooltip:focus-within, .studio-tip-show")) t.classList.add("ob-tooltip--dismissed");
});
for (const type of ["mouseleave", "focusout"]) {
  document.addEventListener(type, (ev) => {
    if (ev.target instanceof Element && ev.target.classList.contains("ob-tooltip")) ev.target.classList.remove("ob-tooltip--dismissed");
  }, true);
}

// ---------- Health filters: the four summary cards filter the list in place ----------
// Without script the cards submit ?status= and the server filters; with it the same buttons switch the
// filter here and the address is updated, so it can still be bookmarked.
function applyFilter(m, filter) {
  const list = document.querySelector("[data-health-list]");
  if (!list) return;
  const sections = [...list.querySelectorAll("[data-group]")];
  const rows = sections.map((g) => [...g.querySelectorAll("li[data-key]")]);
  const plan = m.planFilter(rows.map((rs) => rs.map((li) => ({ status: li.dataset.status, needsYou: li.hasAttribute("data-needs-you") }))), filter);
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
  for (const input of document.querySelectorAll("form[data-recheck] input[name=status]")) input.value = filter;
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
    const nav = document.querySelector("[data-studio-nav]");
    if (nav) nav.innerHTML = data.nav;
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

// ---------- "How to update": a disclosure for the update command below the title row ----------
// Without script the control is a link to the section, which CSS shows while it is the :target.
for (const ctl of document.querySelectorAll("a[data-disclose]")) {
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

// ---------- Light, dark or system (character and accent are fixed by the product) ----------
const themeControls = [...document.querySelectorAll("[data-theme-control]")];
if (themeControls.length) {
  import("/vendor/design-system/theme.mjs").then(({ getThemePreference, setThemePreference }) => {
    const sync = (value) => {
      for (const set of themeControls) for (const input of set.querySelectorAll("input[type=radio]")) input.checked = input.value === value;
    };
    sync(getThemePreference());
    for (const set of themeControls) {
      set.hidden = false;
      set.addEventListener("change", (ev) => {
        if (!(ev.target instanceof HTMLInputElement)) return;
        sync(setThemePreference(ev.target.value));
        // The gallery reads the same saved choice when it loads, unless its address carries its own
        // ?mode= (set by the gallery's own control): galleryUrl drops that so it follows the Console again.
        if (gallery && gallery.contentWindow) {
          let href = "";
          try {
            href = gallery.contentWindow.location.href;
          } catch {
            // not readable: start again from the gallery page
          }
          client.then((m) => gallery.contentWindow.location.replace(m.galleryUrl(href)));
        }
      });
    }
  });
}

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

// ---------- Skeleton while a slow page loads (This machine and repository pages may run checks) ----------
const loading = document.getElementById("studio-loading");
document.addEventListener("click", (ev) => {
  const link = ev.target instanceof Element && ev.target.closest("a[data-slow]");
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
  setTimeout(remove, 6000);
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
        // Code blocks keep working in the copy: give each a fresh id and point its Copy button at it.
        for (const code of copy.querySelectorAll("code[id]")) {
          const btn = copy.querySelector(`[data-copy="${code.id}"]`);
          code.id = `${code.id}-panel`;
          if (btn) {
            btn.dataset.copy = code.id;
            btn.setAttribute("aria-describedby", code.id);
          }
        }
        for (const el of copy.querySelectorAll("[id]:not(code)")) el.removeAttribute("id");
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
    pick.value = v.flow;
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
    else if (btn.hasAttribute("data-clear")) dispatch({ type: "close" });
  });
  pick.addEventListener("change", () => dispatch({ type: "flow", id: pick.value }));
  document.addEventListener("keydown", (ev) => {
    if (ev.target instanceof Element && ev.target.closest("select, input, textarea")) return;
    const action = m.keyAction(state, ev.key);
    if (action) dispatch(action, action.type === "close" ? false : true);
  });
  apply(state.mode !== "idle");
}

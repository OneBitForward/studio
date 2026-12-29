// Studio Console progressive enhancement. Every page works without this file:
// copy buttons, the colour-mode control, confirmation dialogs, toasts and loading skeletons only add to it.

// ---------- Copy buttons (Director rule: every command is copyable) ----------
// The clipboard write happens inside the click handler (user activation). Without clipboard access the
// command text is selected instead, so the keyboard shortcut copies it. Either way the button says so.
function selectText(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}
function feedback(btn, text) {
  const label = btn.querySelector("[data-copy-label]") ?? btn;
  label.setAttribute("aria-live", "polite");
  label.textContent = text;
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => (label.textContent = "Copy"), 2500);
}
document.addEventListener("click", (ev) => {
  const btn = ev.target instanceof Element && ev.target.closest("button[data-copy]");
  if (!btn) return;
  const code = document.getElementById(btn.dataset.copy);
  if (!code) return;
  const text = code.textContent;
  const fallback = () => {
    selectText(code);
    feedback(btn, "Selected: press Ctrl+C or Cmd+C");
  };
  if (!navigator.clipboard || !window.isSecureContext) return fallback();
  navigator.clipboard.writeText(text).then(() => feedback(btn, "Copied"), fallback);
});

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

// ---------- Skeleton while a slow page loads (Health and Repositories run checks) ----------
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

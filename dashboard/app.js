// Progressive enhancement. Every page works without this file.

// Copy buttons for commands and fix hints (not for hints that themselves use the clipboard).
function addCopyButtons(root) {
  if (!navigator.clipboard) return;
  for (const box of root.querySelectorAll(".fix:not(.noclip)")) {
    if (box.querySelector("button.copy")) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "copy";
    btn.textContent = "Copy";
    box.append(btn);
  }
}
document.addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button.copy");
  if (!btn) return;
  await navigator.clipboard.writeText(btn.parentElement.querySelector("code").textContent);
  btn.textContent = "Copied";
});
addCopyButtons(document);

// Architecture page: the logic lives in architecture-client.js (pure, tested); this only touches the DOM.
const archData = document.getElementById("arch-data");
if (archData) {
  import("/architecture-client.js").then((m) => startArchitecture(m, JSON.parse(archData.textContent)));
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
        for (const el of copy.querySelectorAll("[id]")) el.removeAttribute("id");
        for (const btn of copy.querySelectorAll("button.copy")) btn.remove();
        body.append(copy);
        addCopyButtons(body);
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
    play.classList.toggle("playing", v.playing);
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

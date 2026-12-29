// Studio Console client logic that app.js uses: filters, the copy button's feedback and the shape of
// a re-check answer. No DOM access of its own (elements are passed in), so it is unit-tested in Node.

export const FILTERS = ["pass", "warn", "fail", "manual"];
export const parseFilter = (value) => (typeof value === "string" && FILTERS.includes(value) ? value : "");

// rowMatches: a check row's status and needs-you flag against the filter ("" shows everything).
export const rowMatches = (row, filter) => !filter || (filter === "manual" ? Boolean(row.needsYou) : row.status === filter);

// planFilter GROUPS FILTER: GROUPS is a list of groups, each a list of rows ({status, needsYou}).
// Returns which rows and groups to hide, and how many rows stay visible.
export function planFilter(groups, filter) {
  let shown = 0;
  let total = 0;
  const plan = groups.map((rows) => {
    const hidden = rows.map((r) => !rowMatches(r, filter));
    const visible = hidden.filter((h) => !h).length;
    shown += visible;
    total += rows.length;
    return { hidden: visible === 0, rows: hidden };
  });
  return { groups: plan, shown, total, empty: Boolean(filter) && total > 0 && shown === 0 };
}

// filterUrl: the page address with ?status= set, or removed for "all"; other parameters stay, the toast code goes.
export function filterUrl(href, filter) {
  const url = new URL(href);
  url.searchParams.delete("done");
  url.searchParams.delete("notice");
  if (filter) url.searchParams.set("status", filter);
  else url.searchParams.delete("status");
  return `${url.pathname}${url.search}${url.hash}`;
}

// ---------- the design system frame ----------
// galleryUrl: where the frame reloads after the Console's colour mode changes. The gallery's own mode
// control writes ?mode= into its address, and that parameter beats the saved choice, so it is removed;
// the gallery then reads the saved choice the Console just wrote. Its other choices (character, accent,
// products) and the section anchor stay. Anything that is not the gallery page goes back to it.
export const GALLERY_PATH = "/design-system/gallery";
export function galleryUrl(href) {
  let url;
  try {
    url = new URL(href, "http://127.0.0.1/");
  } catch {
    return GALLERY_PATH;
  }
  if (url.pathname !== GALLERY_PATH) return GALLERY_PATH;
  url.searchParams.delete("mode");
  return `${url.pathname}${url.search}${url.hash}`;
}

// ---------- the copy button ----------
// Feedback never changes the button's text or size: only the icon (<use href>), a class that colours it
// green, and the tooltip bubble's text (positioned outside the layout) change. A visually hidden live
// region announces the result.
export const COPY_RESET_MS = 2000;
export const COPY_STATES = {
  idle: { icon: "copy", tip: "Copy to clipboard", announce: "" },
  copied: { icon: "check", tip: "Copied to clipboard", announce: "Copied to clipboard" },
  failed: { icon: "copy", tip: "Select and copy manually", announce: "Could not copy. The command is selected: copy it manually." },
};

export function applyCopyState(button, tip, name, sprite) {
  const state = Object.hasOwn(COPY_STATES, name) ? COPY_STATES[name] : COPY_STATES.idle;
  const use = button.querySelector("use");
  if (use) use.setAttribute("href", `${sprite}#ob-icon-${state.icon}`);
  button.classList.toggle("studio-copied", state === COPY_STATES.copied);
  if (tip) {
    tip.textContent = state.tip;
    if (tip.parentElement) tip.parentElement.classList.toggle("studio-tip-show", state !== COPY_STATES.idle);
  }
  return state;
}

// ---------- the in-place re-check ----------

// readRecheck: the server's JSON answer, checked for its fixed shape; anything else is null.
export function readRecheck(data) {
  if (!data || typeof data !== "object" || typeof data.ok !== "boolean" || typeof data.message !== "string") return null;
  if (!data.ok) return { ok: false, message: data.message || "The check did not finish." };
  for (const k of ["notice", "summary", "list", "nav"]) if (typeof data[k] !== "string") return null;
  if (!data.summary.includes("data-health-summary") || !data.list.includes("data-health-list")) return null;
  return { ok: true, message: data.message, notice: data.notice, summary: data.summary, list: data.list, nav: data.nav };
}

// recheckError: what to say when the answer was not the JSON we expect.
export function recheckError(status) {
  if (status === 401) return "Your session has ended. Open the Console link from the terminal again.";
  if (status === 403) return "The Console refused the request. Reload the page and try again.";
  return "The Console did not answer as expected. Reload the page and try again.";
}

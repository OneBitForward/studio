// Browser logic for the Product lifecycle page, as pure functions (tested in node).
// dashboard/app.js imports this module and applies plan() to the page; nothing here touches the DOM.

// stageFromHash: the stage a #stage-<id> address names, or null.
export function stageFromHash(ids, hash) {
  const m = /^#stage-([a-z][a-z0-9-]*)$/.exec(String(hash ?? ""));
  return m && ids.includes(m[1]) ? m[1] : null;
}

// initialStage: the stage named in the address, otherwise the first one.
export function initialStage(ids, hash) {
  return stageFromHash(ids, hash) ?? ids[0] ?? null;
}

// plan: for every stage, whether it is the selected one and whether its section is hidden. Sections are
// hidden (until found) only when the browser supports hidden="until-found", so Find in page and links
// still reach them; otherwise every section stays visible and only the selection changes.
export function plan(ids, selected, canHide) {
  return ids.map((id) => ({ id, selected: id === selected, hidden: Boolean(canHide) && id !== selected }));
}

// keyStage: the stage an arrow key on the diagram moves to (Home and End go to the ends), or null.
export function keyStage(ids, current, key) {
  const i = ids.indexOf(current);
  if (i < 0) return null;
  if (key === "ArrowRight" || key === "ArrowDown") return ids[Math.min(ids.length - 1, i + 1)];
  if (key === "ArrowLeft" || key === "ArrowUp") return ids[Math.max(0, i - 1)];
  if (key === "Home") return ids[0];
  if (key === "End") return ids[ids.length - 1];
  return null;
}

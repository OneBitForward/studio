// Typed controls for the Settings page (Director rule: a setting with a known set of values is a
// dropdown or picker, never free text) and the matching server-side validation. Validation here is
// in addition to `studio config set`, which validates again; it never relaxes it.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { esc, select } from "./ui.js";

export const MAX_MODELS_FILE = 2 * 1024 * 1024;
const MAX_MODELS = 100;
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const LABEL_PATTERN = /^[\p{L}\p{N} ._()+:-]{1,64}$/u;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// readBounded: a regular file no larger than `max`, read with a hard cap (a FIFO or device never blocks
// the server: it is refused before reading). Returns null when missing, not a file or too large.
export function readBounded(path, max) {
  let fd;
  try {
    fd = openSync(path, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// codexModels: the models Codex lists, read as data from Codex's own cache (CODEX_HOME or ~/.codex).
// Only entries whose slug matches a strict pattern are kept; hidden models are left out.
// Returns [{ value, label }] or null when the file is absent or unusable.
export function codexModels(codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  const text = readBounded(join(codexHome, "models_cache.json"), MAX_MODELS_FILE);
  if (text === null) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.models) ? data.models : null;
  if (!list) return null;
  const seen = new Set();
  const out = [];
  for (const m of list.slice(0, 1000)) {
    if (!m || typeof m !== "object") continue;
    const slug = m.slug;
    if (typeof slug !== "string" || !MODEL_PATTERN.test(slug) || seen.has(slug)) continue;
    if (m.visibility !== undefined && m.visibility !== "list") continue;
    seen.add(slug);
    const name = typeof m.display_name === "string" && LABEL_PATTERN.test(m.display_name) ? m.display_name : "";
    out.push({ value: slug, label: name && name !== slug ? `${name} (${slug})` : slug });
    if (out.length >= MAX_MODELS) break;
  }
  return out.length ? out : null;
}

// timezones: IANA zone names this Node knows, plus UTC.
export function timezones() {
  let zones = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {
    zones = [];
  }
  return [...new Set([...zones, "UTC"])].sort();
}

// knownTimezone: a canonical zone, or an alias such as Europe/Kiev that Intl accepts and that has the IANA shape.
export function knownTimezone(v) {
  if (timezones().includes(v)) return true;
  if (!/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(v)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

const ENUM_LABELS = {
  STUDIO_SKIP_MODELS: { "": "No, pull the local models", 1: "Yes, skip model pulls" },
};
const enumLabel = (key, v) => ENUM_LABELS[key]?.[v] ?? (v === "" ? "Not set" : v);

// What the page shows for each editable setting, and how the form is read back.
// kind: "enum" | "model" | "model-text" | "timezone" | "timerange" | "port" | "text"
export function controlKind(row, models) {
  if (row.key === "STUDIO_CODEX_MODEL") return models ? "model" : "model-text";
  if (Array.isArray(row.allowed)) return "enum";
  if (row.kind === "timezone") return "timezone";
  if (row.kind === "timerange") return "timerange";
  if (row.key === "STUDIO_DASHBOARD_PORT") return "port";
  return "text";
}

// control: the form control(s) for one editable row. `hint` is the id of the description paragraph.
export function control(row, { models = null, hint = "" } = {}) {
  const id = `v-${row.key}`;
  const kind = controlKind(row, models);
  const described = hint ? ` aria-describedby="${esc(hint)}"` : "";
  switch (kind) {
    case "enum":
      return select({ id, name: "value", value: row.value, describedBy: hint, options: row.allowed.map((a) => ({ value: a, label: enumLabel(row.key, a) })) });
    case "model": {
      const options = [{ value: "", label: "Codex's own configured model" }, ...models];
      if (row.value && !models.some((m) => m.value === row.value)) options.push({ value: row.value, label: `${row.value} (current, not in Codex's list)` });
      return select({ id, name: "value", value: row.value, describedBy: hint, options });
    }
    case "timezone":
      return `<input class="ob-input" id="${esc(id)}" name="value" type="text" list="tz-list" value="${esc(row.value)}" autocomplete="off" spellcheck="false" maxlength="64" placeholder="System time zone"${described}>
<datalist id="tz-list">${timezones().map((z) => `<option value="${esc(z)}"></option>`).join("")}</datalist>`;
    case "timerange": {
      const [start, end] = TIME.test((row.value ?? "").split("-")[0] ?? "") ? row.value.split("-") : ["", ""];
      return `<div class="studio-timerange">
<div class="ob-field"><label class="ob-field__label" for="${esc(id)}-start">From</label><input class="ob-input" id="${esc(id)}-start" name="start" type="time" value="${esc(start)}"${described}></div>
<div class="ob-field"><label class="ob-field__label" for="${esc(id)}-end">Until</label><input class="ob-input" id="${esc(id)}-end" name="end" type="time" value="${esc(end)}"${described}></div>
</div>`;
    }
    case "port":
      return `<input class="ob-input" id="${esc(id)}" name="value" type="number" inputmode="numeric" min="1024" max="65535" step="1" value="${esc(row.value)}"${described}>`;
    default:
      return `<input class="ob-input" id="${esc(id)}" name="value" type="text" value="${esc(row.value)}" autocomplete="off" maxlength="${kind === "model-text" ? 64 : 500}"${kind === "model-text" ? ' spellcheck="false" placeholder="Codex\'s own configured model"' : ""}${described}>`;
  }
}

// readValue: the value to pass to `studio config set`, or { error } with a message for the page.
export function readValue(row, form, { models = null } = {}) {
  const kind = controlKind(row, models);
  const invalid = (why) => ({ error: `Invalid value for ${row.key}: ${why}` });
  if (kind === "timerange") {
    const start = form.get("start") ?? "";
    const end = form.get("end") ?? "";
    if (start === "" && end === "") return { value: "" };
    if (!TIME.test(start) || !TIME.test(end)) return invalid("enter both times as HH:MM, or clear both.");
    if (start === end) return invalid("the start and end times are the same.");
    return { value: `${start}-${end}` };
  }
  const value = form.get("value") ?? "";
  if (value.length > 500 || value.includes("\0")) return invalid("too long or contains a null byte.");
  switch (kind) {
    case "enum":
      return row.allowed.includes(value) ? { value } : invalid("choose one of the listed values.");
    case "model":
      if (value === "" || value === row.value || models.some((m) => m.value === value)) return { value };
      return invalid("choose a model from the list.");
    case "model-text":
      return value === "" || MODEL_PATTERN.test(value) ? { value } : invalid("use letters, digits, dot, dash, colon or underscore.");
    case "timezone":
      return value === "" || knownTimezone(value) ? { value } : invalid("choose a time zone from the list, such as Europe/Bucharest.");
    case "port": {
      if (!/^\d{1,5}$/.test(value)) return invalid("enter a port number from 1024 to 65535.");
      const n = Number(value);
      return n >= 1024 && n <= 65535 ? { value: String(n) } : invalid("enter a port number from 1024 to 65535.");
    }
    default:
      return { value };
  }
}

// confirmText: settings whose change deserves a confirmation dialog (shown by app.js), or "".
export function confirmText(row) {
  if (row.key === "STUDIO_CHANNEL") return "Changing the channel affects how agents reach you. With none, questions and notifications wait in the Console and the terminal.";
  if (row.key === "STUDIO_DASHBOARD_PORT") return "The Console keeps running on its current port. The new port applies the next time the Console is started from the terminal.";
  return "";
}

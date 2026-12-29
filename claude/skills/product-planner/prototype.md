# Prototype rules

The prototype demonstrates the spec. The Director clicks through it before any architecture or code. `studio product check <name>` enforces the rules marked (checked).

## Files

1. Folder: `products/<name>/prototype/`. Real files and folders only, no symbolic links (checked).
2. `index.html` is the entry page (checked). Every page is reachable from it by links (checked).
3. One page per screen id, named after it: `s-01.html`, `s-02.html`, ... (flat, lowercase). A state can be its own page (`s-01-empty.html`) or an element on the screen's page reached by a fragment (`s-01.html#error`) (checked: the page and the id exist).
4. Product CSS in one stylesheet such as `prototype.css`, every rule inside `@layer product { ... }` (checked: the layer is present). Never redefine `--ob-*` tokens.
5. JavaScript only when a native element cannot do it (`<details>`, `popover` with `popovertarget`, `:target`, radio groups and `:checked`, links to state pages; the browser target is Baseline 2024). Then one small file next to the pages, and no network APIs (checked: no `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, dynamic `import()`, `http://` or `https://`).

## Each page

```html
<!doctype html>
<html lang="en" data-character="CHARACTER" data-accent="ACCENT">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>S-01 Today · Product</title>
  <script src="/ds/theme-init.js"></script>
  <link rel="preload" href="/ds/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/ds/fonts-inter.css">
  <link rel="stylesheet" href="/ds/design-system.css">
  <link rel="stylesheet" href="prototype.css">
  <script src="/ds/theme-switch.js" defer></script>
</head>
```

1. `<html>` carries the character and accent from `STATUS.md` (checked). Use the fonts stylesheet of that character (AGENT-GUIDE.md, Fonts).
2. Reach the design system ONLY through absolute `/ds/<file>` URLs (`/ds/design-system.css`, `/ds/fonts-inter.css`, `/ds/copy.js`, `/ds/theme-switch.js`, `/ds/masks/…`, `/ds/fonts/…`). `studio product preview` maps `/ds/` to `packages/design-system/dist/`. The links must name real files there (checked). Never a relative path into the monorepo (`../../packages/…`), never `/node_modules/…`, `/packages/…`, `/products/…` or `/design-system/…`, and never another product (checked). The AGENT-GUIDE's examples use `/design-system/`; write `/ds/` instead.
3. Only `ob-` classes and tokens from AGENT-GUIDE.md; the HTML renderers in `packages/design-system/html.mjs` show the exact markup. Run `node packages/design-system/validate.mjs products/<name>/prototype`.
4. A theme switch (the design system's `themeSwitch` markup) on every page, so light and dark can be checked.
5. No inline `<script>`, `<style>`, `style=` or `on…=` attributes (checked). No `<base>` or meta refresh (checked).
6. No remote or `data:` URLs, no `javascript:` URLs, no empty `#` links (checked). Links point to files that exist and fragments to ids that exist (checked).
7. Realistic sample content: plausible names, dates, amounts and messages for the product's users. Never lorem ipsum. Never real personal data: invent people, use example.com addresses and 555 phone numbers.
8. Keyboard: every action reachable with Tab, visible focus, logical order. Works at 390 pixels wide.
9. No backend and no network requests. Forms submit with `method="get"` to the next screen's page, so the flow works without code.

## States

Give each screen the states that matter for it, at least the ones the spec names: empty, loading, error, success, plus any domain state (paused, overdue, offline). Each is reachable by a link or a native element from the screen. List them in `map.json`.

## map.json

```json
{
  "product": "meals",
  "screens": {
    "S-01": {
      "page": "s-01.html",
      "states": { "empty": "s-01-empty.html", "error": "s-01.html#error" },
      "requirements": ["R-01", "R-02"]
    },
    "S-02": { "page": "s-02.html", "requirements": ["R-02"] }
  },
  "flows": {
    "F-01": ["S-01", "S-02"]
  },
  "requirements": {
    "R-01": { "shownBy": ["S-01", "S-01:empty"] },
    "R-02": { "shownBy": ["S-01", "S-02"] },
    "R-03": { "notShown": "Retried requests deliver one reminder: server behaviour with no visible state." }
  }
}
```

The check fails when (all checked):

1. a screen, flow or requirement defined in `spec.md` is missing from `map.json`, or `map.json` has one the spec does not define;
2. an id is defined twice in `spec.md`, or mentioned but never defined;
3. a screen's page or state does not exist, or names something other than a flat page with an optional `#id`;
4. a requirement has neither `shownBy` nor `notShown`, or both; `notShown` needs a real reason (at least 10 characters);
5. `shownBy` names a screen or `screen:state` that does not exist;
6. the two directions disagree: a screen lists a requirement whose `shownBy` does not name that screen, or the other way round;
7. a flow names an unknown screen, or a page of one step has no link to a page of the next step;
8. a page in the folder is not a screen or state in `map.json` (orphan), or cannot be reached from `index.html`;
9. `map.json` is not valid JSON, is over 256 KB, or keys are not ids (`S-01`, `F-01`, `R-01`);
10. `STATUS.md` is malformed, or the character or accent is undecided or not in the design system.

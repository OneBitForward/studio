# Working in this repository

This repository is managed by the OneBit Studio harness. The working agreements
live in the studio repository (OneBitForward/studio): `AGENTS.md` and
`claude/STUDIO.md`. Read them first; they apply here.

- Develop in a git worktree on a feature branch and open a PR against `main`.
  Never work in the installed harness folder.
- CI gates (tests with coverage, secret scan, dependency review, CodeQL, workflow
  lint) come from the studio reusable workflows. Do not copy, weaken or bypass
  them. A product may only make them stricter.
- Dependencies: install from the lockfile only (`npm ci --ignore-scripts`, never
  `npm install` in CI or scripts), exact versions in every package.json, and no
  release younger than 14 days. Install scripts stay off (`.npmrc`); a package
  that needs one, or a security fix that cannot wait 14 days, is listed in
  `.studio/dependencies.json` with a reason and the Product Director's approval.
  The `security / dependency-policy` check enforces this.
- Before changing HTML, CSS or client-side JavaScript, look up current practice
  with `studio web-guidance search "<query>"` and `studio web-guidance retrieve
  <id>` (Chrome's Modern Web Guidance at the studio's pinned version). Never run
  `npx modern-web-guidance@latest` or install the upstream plugin.
- Keep real credentials, production data and local databases out of Git.
- Production deploys, schema migrations, spending, public publishing and security
  exceptions need the Product Director.

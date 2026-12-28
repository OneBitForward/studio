# Working in this repository

This repository is managed by the OneBit Studio harness. The working agreements
live in the studio repository (OneBitForward/studio): `AGENTS.md` and
`claude/STUDIO.md`. Read them first; they apply here.

- Develop in a git worktree on a feature branch and open a PR against `main`.
  Never work in the installed harness folder.
- CI gates (tests with coverage, secret scan, dependency review, CodeQL, workflow
  lint) come from the studio reusable workflows. Do not copy, weaken or bypass
  them. A product may only make them stricter.
- Keep real credentials, production data and local databases out of Git.
- Production deploys, schema migrations, spending, public publishing and security
  exceptions need the Product Director.

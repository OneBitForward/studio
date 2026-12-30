# {{title}}: status

The stage tracker for `{{name}}`. The planner updates it at every gate; `studio product status {{name}}` and `studio doctor` read it.

- State is one of: not started, in progress, waiting for Director, changes requested, approved, done.
- Spec and prototype, Architecture and Launch finish only as approved, with the `studio ask` ref of the Director's approval (Q-n). Brief and Build may be done. Maintain is not a gate and never finishes: once Launch is approved it is in progress for as long as the product lives.
- A stage starts only after the stage above it is finished. Dates are YYYY-MM-DD.

| Field | Value |
| --- | --- |
| Product | {{name}} |
| Character | {{character}} |
| Accent | {{accent}} |
| Branch | {{branch}} |

| Stage | State | Date | Director approval |
| --- | --- | --- | --- |
| Brief | in progress | {{date}} | |
| Spec and prototype | not started | | |
| Architecture | not started | | |
| Build | not started | | |
| Launch | not started | | |
| Maintain | not started | | |

## Decisions

Durable decisions the Director made, newest first: date, decision, `studio ask` ref.

## Next step

What the planner does next, so a new session can pick up from here.

- Read brief.md and send the Director one batch of clarifying questions.

# {{title}}: status

The stage tracker for `{{name}}`. The Product Lead updates it at every gate; `studio product status {{name}}` and `studio doctor` read it.

- State is one of: not started, in progress, waiting for Director, changes requested, approved, done, stopped.
- Validation, Spec and prototype, Architecture and Launch finish only as approved, with the ref (Q-n) of the Director's approval, asked with `studio product approval request <name> <gate>`. Brief and Build may be done. Validation is approved only with the ref of a validation request the Director answered go; on no-go it is stopped (with that ref) and nothing after it starts until the Director answers a newer validation request go or change direction (an open question does not lift it). Maintain is not a gate and never finishes: once Launch is approved it is in progress for as long as the product lives.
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
| Validation | not started | | |
| Spec and prototype | not started | | |
| Architecture | not started | | |
| Build | not started | | |
| Launch | not started | | |
| Maintain | not started | | |

## Decisions

Durable decisions the Director made, newest first: date, decision, `studio ask` ref.

## Next step

What the Product Lead does next, so a new session can pick up from here.

- Read brief.md and send the Director one batch of clarifying questions.
